import { randomUUID } from 'node:crypto';
import type { DetectionEvent, MagpiePlugin, PluginHost } from '@magpie/sdk';

import { HaConnection } from './connection.js';
import { HaCore } from './core.js';
import { Floodlights, parseFloodlights } from './floodlight.js';
import { entityIds, parseSensorLinks, type SensorLink } from './sensors.js';
import { authFromOptions, channelFromPath, urlsFromOptions, type NvrTarget } from './nvr.js';
import { NvrPoller } from './poller.js';

/**
 * Detections from the camera, by way of Home Assistant.
 *
 * Magpie's own detector reads a low-resolution sub stream from the NVR five
 * times a second, for ever, and decides what it sees. That worked, but the
 * sub stream turned out to be the weak link: measured against the clock the
 * camera burns into its own picture, it ran anywhere from four seconds to
 * two minutes behind, in a sawtooth that reset every time ffmpeg gave up and
 * reconnected. A box from two minutes ago describes where somebody *was*, so
 * the face cut from it is of whatever is standing there now — on one
 * occasion, the front of a parked car, which duly arrived in the naming
 * queue.
 *
 * Both plausible causes were ruled out by measuring rather than reasoning.
 * Magpie was not falling behind: it processed 2065 frames and dropped 6, at
 * 28% CPU. The held-open main-stream connections were not loading the NVR
 * either: turning them off made the sub stream *slower*, not faster.
 *
 * What was never in doubt is that the camera already knows. These are Reolink
 * DUO 3 units, and they run person, vehicle and animal detection on the
 * camera itself, which Home Assistant already receives and publishes. So
 * this plugin stops asking the sub stream and listens to the camera instead.
 *
 * What the camera will not tell you is *where* in the frame, which the face
 * path needs in order to crop a head and enlarge it. That is worked out
 * there rather than here, on the full-resolution frame it already holds for
 * exactly this moment — so the detector runs once, on a current picture,
 * when something has actually happened, instead of five times a second
 * against a stream that is minutes stale.
 */

interface Settings {
  enabled?: boolean;
  /** `cameraId=binary_sensor.x` pairs. See sensors.ts. */
  sensors?: string;
  /**
   * Ask the NVR directly instead of waiting to be told by Home Assistant.
   *
   * On by default from 2.14.0. The Home Assistant path depends on a push
   * subscription the camera makes to an address Home Assistant guessed,
   * and when that guess goes stale nothing arrives and nothing says so.
   */
  pollNvr?: boolean;
  /** How often to ask, in milliseconds. */
  pollMs?: number;
  /** Set false if your NVR serves its API over plain HTTP. */
  nvrHttps?: boolean;
  /** Set false if you have given your NVR a certificate that verifies. */
  nvrInsecureTls?: boolean;
  /**
   * `cameraId=light.entity` pairs, for a light to switch on when somebody is
   * detected there after dark. Empty, and nothing is ever switched.
   *
   * The infrared illuminator is what burns a close face to white, so the
   * answer to an unrecognisable night face is white light rather than any
   * amount of work on the picture afterwards. See floodlight.ts.
   */
  floodlights?: string;
  /** How long to hold that light on after the last person seen, in seconds. */
  floodlightSeconds?: number;
  /** The least quiet time between one hold and the next, in seconds. Stops a
   *  cat or a hedge in wind strobing the drive all night. */
  floodlightCooldownSeconds?: number;
  /** Entity that says whether it is dark, and the state that means it is. */
  floodlightDarkEntity?: string;
  floodlightDarkState?: string;
  /** Override only for testing against a Home Assistant outside the add-on. */
  url?: string;
  coreUrl?: string;
  token?: string;
}

/**
 * How long after the camera fires we are still willing to look.
 *
 * Past this the frame no longer shows the moment, which is the whole problem
 * this plugin exists to fix; opening an event anyway would reintroduce it.
 */
const STALE_MS = 10_000;

export class DetectReolinkPlugin implements MagpiePlugin {
  readonly id = 'detect-reolink';
  readonly name = 'Camera detections';

  private host?: PluginHost;
  private connection?: HaConnection;
  private poller?: NvrPoller;
  private floodlights?: Floodlights;
  private links: SensorLink[] = [];
  /** Open events by entity, so the clearing edge can close the one it opened. */
  private open = new Map<string, DetectionEvent>();
  private settings: Settings = {};

  async onLoad(host: PluginHost): Promise<void> {
    this.host = host;
    this.settings = host.settings as Settings;

    if (this.settings.enabled !== true) {
      host.log.debug('camera detections are off; set plugins["detect-reolink"].enabled to use them');
      return;
    }

    const { links, problems } = parseSensorLinks(this.settings.sensors ?? '');
    for (const problem of problems) host.log.warn(`ignoring sensor: ${problem}`);
    this.links = links;

    if (!links.length) {
      // Loudly, because an empty mapping is indistinguishable from a working
      // plugin that nothing ever triggers.
      host.log.warn('no camera sensors configured, so nothing will be detected from the camera');
      return;
    }

    // The Supervisor hands every add-on a token and proxies the core API, so
    // there is nothing for anybody to paste in. The overrides exist only for
    // running this against a Home Assistant from a development machine.
    const token = this.settings.token ?? process.env.SUPERVISOR_TOKEN;
    const url = this.settings.url ?? 'ws://supervisor/core/api/websocket';
    if (!token) {
      host.log.warn('no Home Assistant token, so camera detections cannot be received');
      return;
    }

    this.startFloodlights(token);

    this.connection = new HaConnection({
      url,
      token,
      entityIds: entityIds(links),
      onReady: () =>
        host.log.info(
          `listening to the camera for ${links.map((l) => `${l.cameraId} ${l.label}`).join(', ')}`,
        ),
      onProblem: (why) => host.log.warn(`Home Assistant: ${why}`),
      onFired: (fired) => {
        const link = this.links.find((l) => l.entityId === fired.entityId);
        if (!link) return;
        if (fired.on) void this.opened(link, fired.at);
        else this.cleared(link, fired.at);
      },
    });
    this.connection.start();
    this.startPolling(links);
  }

  /**
   * Wire up the floodlight, if one has been named.
   *
   * Off unless configured, and it says so either way: a light that silently
   * does nothing is indistinguishable from a light that is broken, and this
   * one is only ever watched at night by somebody who has given up reading
   * logs.
   */
  private startFloodlights(token: string): void {
    const host = this.host;
    if (!host) return;

    const raw = this.settings.floodlights?.trim();
    if (!raw) return;

    const { lights, problems } = parseFloodlights(raw);
    for (const problem of problems) host.log.warn(`floodlights: ${problem}`);
    if (!lights.length) {
      host.log.warn('floodlights are configured but none of them could be read');
      return;
    }

    const holdMs = Math.max(1, this.settings.floodlightSeconds ?? 20) * 1000;
    const cooldownMs = Math.max(0, this.settings.floodlightCooldownSeconds ?? 60) * 1000;
    this.floodlights = new Floodlights({
      lights,
      core: new HaCore({ baseUrl: this.settings.coreUrl, token, log: host.log }),
      log: host.log,
      holdMs,
      cooldownMs,
      darkEntity: this.settings.floodlightDarkEntity ?? 'sun.sun',
      darkState: this.settings.floodlightDarkState ?? 'below_horizon',
    });
    host.log.info(
      `lighting ${lights.map((l) => `${l.cameraId} with ${l.entityId}`).join(', ')} ` +
        `for ${holdMs / 1000}s when somebody arrives after dark`,
    );
  }

  /**
   * Ask the NVR itself, as well as listening to Home Assistant.
   *
   * Both, not either: they raise events through the same `opened` and
   * `cleared`, and those already refuse a second event for a sensor that is
   * open, so whichever hears first wins and the other is a no-op. That is
   * the point — the Home Assistant path is lower latency when it works, and
   * this one still answers when it does not.
   */
  private startPolling(links: SensorLink[]): void {
    const host = this.host;
    if (!host) return;
    if (this.settings.pollNvr === false) {
      host.log.debug('not polling the NVR; pollNvr is off');
      return;
    }

    // Everything needed is already in the cameras' own options: the address
    // and credentials they stream with, and the channel in the stream path.
    const wanted = new Set(links.map((link) => link.cameraId));
    const targets: NvrTarget[] = [];
    let auth;
    for (const camera of host.config.cameras) {
      if (!wanted.has(camera.id)) continue;
      const options = (camera.options ?? {}) as Record<string, unknown>;
      auth ??= authFromOptions(options);
      for (const url of urlsFromOptions(options)) {
        const channel = channelFromPath(url);
        if (channel !== undefined) {
          targets.push({ cameraId: camera.id, channel });
          break;
        }
      }
    }

    if (!auth || !targets.length) {
      // Said once, plainly: this is the difference between a fallback that
      // is running and one that silently is not, and the whole reason it
      // exists is that a silent failure cost a morning.
      host.log.warn(
        'cannot poll the NVR: the cameras do not give a host, credentials and a ' +
          'Preview_NN_ stream path. Detections will come only from Home Assistant.',
      );
      return;
    }

    this.poller = new NvrPoller({
      auth: { ...auth, https: this.settings.nvrHttps, insecureTls: this.settings.nvrInsecureTls },
      targets,
      pollMs: this.settings.pollMs,
      onReady: (what) => host.log.info(what),
      onProblem: (why) => host.log.warn(`the NVR did not answer: ${why}`),
      onChange: (cameraId, label, on, at) => {
        const link = this.links.find((l) => l.cameraId === cameraId && l.label === label);
        if (!link) return;
        if (on) void this.opened(link, at, 'the NVR');
        else this.cleared(link, at);
      },
    });
    this.poller.start();
    host.log.info(
      `asking the NVR directly every ${(this.settings.pollMs ?? 1000) / 1000}s for ` +
        targets.map((t) => `${t.cameraId} (channel ${t.channel})`).join(', '),
    );
  }

  async onUnload(): Promise<void> {
    this.connection?.stop();
    this.connection = undefined;
    this.poller?.stop();
    this.poller = undefined;
    this.floodlights?.stop();
    this.floodlights = undefined;
    this.open.clear();
  }

  /**
   * The camera saw something. Find out where, then say so.
   *
   * The detector is asked about a frame taken now rather than about the
   * stream, which is the whole point: by the time this runs the camera has
   * already decided, and a snapshot is a second old at worst rather than
   * minutes.
   */
  private async opened(link: SensorLink, at: number, from = 'Home Assistant'): Promise<void> {
    const host = this.host;
    if (!host) return;

    // One at a time per sensor. Reolink holds these on for a while and can
    // re-fire; a second event for the same person helps nobody.
    if (this.open.has(link.entityId)) return;

    const age = Date.now() - at;
    if (age > STALE_MS) {
      host.log.debug(
        `${link.cameraId} ${link.label} was ${Math.round(age / 1000)}s ago, too late to look`,
      );
      return;
    }

    // First, before anything slower. A face needs light at the moment it is
    // in shot, and every line below this costs time the person spends
    // walking. Not awaited for the same reason: Home Assistant answering is
    // not something the event should queue behind.
    if (link.label === 'person') {
      void this.floodlights
        ?.personSeen(link.cameraId)
        .catch((err: Error) => host.log.debug(`floodlight: ${err.message}`));
    }

    // No box, deliberately: the camera does not provide one, and guessing
    // from a stale stream is the mistake this replaces. Whoever needs a box
    // works it out from a frame of its own.
    const event: DetectionEvent = {
      id: randomUUID(),
      cameraId: link.cameraId,
      state: 'new',
      startedAt: at,
      label: link.label,
      topScore: 1,
      zones: [],
      hasSnapshot: false,
    };

    this.open.set(link.entityId, event);
    host.log.info(`the camera saw a ${link.label} on ${link.cameraId} (via ${from})`);
    host.emit('event.new', event);
  }

  /** The sensor cleared, so the event is over. */
  private cleared(link: SensorLink, at: number): void {
    const event = this.open.get(link.entityId);
    if (!event) return;
    this.open.delete(link.entityId);
    this.host?.emit('event.end', { ...event, state: 'end', endedAt: at });
  }
}

/**
 * The loader calls this; it does not construct a class. A class as the
 * default export imports cleanly, type-checks, and then throws at startup,
 * which is how 1.23.0 shipped a plugin that was never there.
 */
export default function createPlugin(): MagpiePlugin {
  return new DetectReolinkPlugin();
}
