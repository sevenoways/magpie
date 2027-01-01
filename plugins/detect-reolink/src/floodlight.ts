/**
 * Turning the drive's light on for long enough to see a face.
 *
 * Why this exists. On the night of 1 January 2027 a family of three walked up
 * the front drive. Magpie found them, cropped the right part of the right
 * frame, ran both models, and got nothing — because the camera's infrared
 * illuminator had burnt the nearest face to flat white. There were no
 * gradients left to find. Nothing in this repository can recover that: the
 * detail was destroyed in the sensor before any of it was saved.
 *
 * What fixes it is white light. The camera has a floodlight and Home
 * Assistant can switch it; its own `auto` mode fires on the camera's motion
 * detection, which that night produced one colour frame and, a minute later,
 * an infrared one. So the light cannot be relied on to be lit at the moment a
 * face matters, and Magpie is the only thing in the house that knows a face
 * is about to matter.
 *
 * Three rules, each learned from something that would otherwise go wrong.
 *
 * Only after dark, because a light that comes on every time somebody walks up
 * in daylight is a fault report, not a feature.
 *
 * Never switch off a light this did not switch on. Somebody standing in their
 * own drive with the floodlight on deliberately should not have it taken away
 * from them by a person detection, and a light that was already on needs
 * nothing from us anyway.
 *
 * And a cooldown, because the alternative is a cat, a hedge in wind, or a
 * camera re-triggering on a parked car strobing somebody's front garden all
 * night. That is the failure that would get Magpie uninstalled, and it would
 * be the neighbours who noticed first.
 */

import type { Logger } from '@magpie/sdk';
import type { HaCore } from './core.js';

/** Which light belongs to which camera. */
export interface FloodlightLink {
  cameraId: string;
  entityId: string;
}

/** Domains a floodlight can plausibly be. Reolink's integration exposes the
 *  floodlight as a `light`; some setups wire a relay as a `switch`. */
const DOMAINS = new Set(['light', 'switch']);

/**
 * Parse `cameraId=light.entity` pairs.
 *
 * The same flat-string shape as the sensor mapping, for the same reason: the
 * add-on options page does scalars and nothing else.
 */
export function parseFloodlights(raw: string): {
  lights: FloodlightLink[];
  problems: string[];
} {
  const lights: FloodlightLink[] = [];
  const problems: string[] = [];

  for (const piece of raw.split(/[,\n]/)) {
    const entry = piece.trim();
    if (!entry) continue;

    const at = entry.indexOf('=');
    if (at === -1) {
      problems.push(`"${entry}" is not cameraId=entity_id`);
      continue;
    }
    const cameraId = entry.slice(0, at).trim();
    const entityId = entry.slice(at + 1).trim();
    if (!cameraId || !entityId) {
      problems.push(`"${entry}" is not cameraId=entity_id`);
      continue;
    }
    const domain = entityId.split('.')[0] ?? '';
    if (!DOMAINS.has(domain)) {
      problems.push(`"${entityId}" is not a light or a switch`);
      continue;
    }

    // Last one wins, so a camera listed twice drives one light rather than
    // two fighting over the same few seconds.
    const already = lights.findIndex((l) => l.cameraId === cameraId);
    if (already !== -1) lights.splice(already, 1);

    lights.push({ cameraId, entityId });
  }

  return { lights, problems };
}

export interface FloodlightOptions {
  lights: FloodlightLink[];
  core: HaCore;
  log: Logger;
  /** How long to hold the light on after the last person seen. */
  holdMs: number;
  /** The least time between one hold ending and the next beginning. */
  cooldownMs: number;
  /** Entity whose state says whether it is dark. `sun.sun` by default, which
   *  every Home Assistant has and which answers the actual question. */
  darkEntity: string;
  /** The state of that entity that means dark. */
  darkState: string;
  now?: () => number;
}

/** What is currently true of one camera's light. */
interface Held {
  /** When the current hold ends, if we are holding it. */
  until: number;
  /** When the last hold finished, for the cooldown. */
  lastOff: number;
  timer?: NodeJS.Timeout;
}

export class Floodlights {
  private readonly state = new Map<string, Held>();
  private readonly now: () => number;
  /** Cached answer to "is it dark", with when it was asked. Darkness does not
   *  change minute to minute, and asking Home Assistant on the path of every
   *  detection would put a network round trip in front of the light. */
  private dark?: { value: boolean; at: number };

  constructor(private readonly opts: FloodlightOptions) {
    this.now = opts.now ?? Date.now;
  }

  /** Cached for five minutes. Dusk is not that sharp. */
  private static readonly DARK_TTL_MS = 5 * 60_000;

  private async isDark(): Promise<boolean> {
    const at = this.now();
    if (this.dark && at - this.dark.at < Floodlights.DARK_TTL_MS) return this.dark.value;
    const state = await this.opts.core.stateOf(this.opts.darkEntity);
    if (state === undefined) {
      // Unknown is not dark. Getting this backwards means the light comes on
      // at noon whenever Home Assistant is briefly unreachable, which is the
      // more embarrassing of the two failures and the harder to diagnose.
      this.opts.log.debug(
        `cannot tell whether it is dark (${this.opts.darkEntity} did not answer), ` +
          `so leaving the floodlight alone`,
      );
      this.dark = { value: false, at };
      return false;
    }
    const value = state === this.opts.darkState;
    this.dark = { value, at };
    return value;
  }

  /**
   * Somebody has been detected on this camera.
   *
   * Safe to call on every detection: it is a no-op for a camera with no
   * light, in daylight, during a cooldown, and while a hold is already
   * running — in that last case it extends the hold rather than restarting
   * it, so somebody standing at the door keeps their light.
   */
  async personSeen(cameraId: string): Promise<void> {
    const light = this.opts.lights.find((l) => l.cameraId === cameraId);
    if (!light) return;

    const at = this.now();
    const held = this.state.get(cameraId);

    // Already holding it: push the end out and spend no network on it.
    if (held?.timer) {
      held.until = at + this.opts.holdMs;
      return;
    }

    if (held && at - held.lastOff < this.opts.cooldownMs) {
      this.opts.log.debug(
        `not lighting ${light.entityId} again yet: ` +
          `${Math.round((this.opts.cooldownMs - (at - held.lastOff)) / 1000)}s of cooldown left`,
      );
      return;
    }

    if (!(await this.isDark())) return;

    // Whoever already had it on keeps it. Asked rather than assumed, because
    // this is the difference between helping and interfering.
    const already = await this.opts.core.stateOf(light.entityId);
    if (already === 'on') {
      this.opts.log.debug(`${light.entityId} is already on, so leaving it be`);
      return;
    }

    const domain = light.entityId.split('.')[0] ?? 'light';
    if (!(await this.opts.core.callService(domain, 'turn_on', light.entityId))) {
      this.opts.log.warn(`could not switch ${light.entityId} on for ${cameraId}`);
      return;
    }
    this.opts.log.info(
      `lit ${light.entityId} for ${cameraId}, for ${Math.round(this.opts.holdMs / 1000)}s`,
    );

    const entry: Held = { until: at + this.opts.holdMs, lastOff: held?.lastOff ?? 0 };
    this.state.set(cameraId, entry);
    this.arm(cameraId, light.entityId, entry);
  }

  /**
   * Wait out the hold, then put it back.
   *
   * Re-arms rather than trusting one timer, because `personSeen` extends
   * `until` while this is pending: a light held for somebody still walking up
   * would otherwise go out on the first timer regardless.
   */
  private arm(cameraId: string, entityId: string, entry: Held): void {
    const left = Math.max(0, entry.until - this.now());
    entry.timer = setTimeout(() => {
      if (entry.until > this.now()) {
        this.arm(cameraId, entityId, entry);
        return;
      }
      entry.timer = undefined;
      entry.lastOff = this.now();
      const domain = entityId.split('.')[0] ?? 'light';
      void this.opts.core
        .callService(domain, 'turn_off', entityId)
        .then((ok) => {
          if (ok) this.opts.log.debug(`${entityId} back off`);
          else this.opts.log.warn(`could not switch ${entityId} back off`);
        })
        .catch((err: Error) => this.opts.log.warn(`switching ${entityId} off: ${err.message}`));
    }, left);
    // A held light must never keep the process alive on its own account.
    entry.timer.unref?.();
  }

  /** Put every light back and stop, for shutdown. */
  stop(): void {
    for (const [cameraId, entry] of this.state) {
      if (!entry.timer) continue;
      clearTimeout(entry.timer);
      entry.timer = undefined;
      const light = this.opts.lights.find((l) => l.cameraId === cameraId);
      if (!light) continue;
      const domain = light.entityId.split('.')[0] ?? 'light';
      void this.opts.core.callService(domain, 'turn_off', light.entityId).catch(() => {});
    }
  }
}
