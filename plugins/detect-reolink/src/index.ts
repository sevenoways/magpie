import { randomUUID } from 'node:crypto';
import type { DetectionEvent, MagpiePlugin, PluginHost } from '@magpie/sdk';

import { HaConnection } from './connection.js';
import { entityIds, parseSensorLinks, type SensorLink } from './sensors.js';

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
  /** Override only for testing against a Home Assistant outside the add-on. */
  url?: string;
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
  }

  async onUnload(): Promise<void> {
    this.connection?.stop();
    this.connection = undefined;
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
  private async opened(link: SensorLink, at: number): Promise<void> {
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
      hasClip: false,
      hasSnapshot: false,
    };

    this.open.set(link.entityId, event);
    host.log.info(`the camera saw a ${link.label} on ${link.cameraId}`);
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
