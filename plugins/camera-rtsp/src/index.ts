import {
  DeviceInterface,
  type DeviceDescriptor,
  type PluginHost,
  type StreamSpec,
  type VideoCamera,
  type MagpiePlugin,
} from '@magpie/sdk';

/**
 * Per-camera options read from config.
 *
 * Two ways to declare a camera. Either give explicit stream URLs, or give a
 * host plus a vendor preset and let the plugin build them — which is the
 * difference between a config a human can write from memory and one they have
 * to look up.
 */
interface RtspOptions {
  /** Full URLs, highest fidelity first. Overrides everything else. */
  streams?: Array<{
    name?: string;
    url: string;
    record?: boolean;
    detect?: boolean;
    transport?: 'tcp' | 'udp';
  }>;
  /** Shorthand: a main stream and an optional substream. */
  main?: string;
  sub?: string;
  /** Preset-driven form. */
  host?: string;
  port?: number;
  username?: string;
  password?: string;
  /** One of the keys in PRESETS, or omitted when giving paths directly. */
  preset?: string;
  /** Override the preset's paths. */
  mainPath?: string;
  subPath?: string;
  transport?: 'tcp' | 'udp';
}

/**
 * RTSP path presets for common camera families.
 *
 * Every vendor invents its own URL scheme, and finding the right one is the
 * single most tedious part of setting up an NVR. These cover the families that
 * account for most consumer cameras; anything else can set mainPath/subPath
 * explicitly.
 */
const PRESETS: Record<string, { main: string; sub: string; port?: number }> = {
  // Hikvision and the many cameras that clone its scheme.
  hikvision: { main: '/Streaming/Channels/101', sub: '/Streaming/Channels/102' },
  // Dahua, Amcrest, Lorex and relatives.
  dahua: { main: '/cam/realmonitor?channel=1&subtype=0', sub: '/cam/realmonitor?channel=1&subtype=1' },
  amcrest: { main: '/cam/realmonitor?channel=1&subtype=0', sub: '/cam/realmonitor?channel=1&subtype=1' },
  reolink: { main: '/h264Preview_01_main', sub: '/h264Preview_01_sub' },
  // UniFi Protect publishes per-camera RTSP aliases; the path is the alias id,
  // so mainPath must be supplied. Port is non-standard.
  unifi: { main: '/', sub: '/', port: 7447 },
  tapo: { main: '/stream1', sub: '/stream2' },
  wyze: { main: '/live', sub: '/live' },
  // ONVIF Profile S default media path on many generic cameras.
  generic: { main: '/onvif1', sub: '/onvif2' },
};

class RtspCamera implements VideoCamera {
  constructor(private readonly streams: StreamSpec[]) {}

  async getStreams(): Promise<StreamSpec[]> {
    return this.streams;
  }
}

class RtspCameraPlugin implements MagpiePlugin {
  readonly id = 'camera-rtsp';
  readonly name = 'RTSP Cameras';

  private cameras = new Map<string, RtspCamera>();

  async onLoad(host: PluginHost): Promise<void> {
    const descriptors: DeviceDescriptor[] = [];

    for (const camera of host.config.cameras) {
      if (camera.enabled === false) continue;
      // Leave cameras claimed by another provider alone.
      if (camera.provider && camera.provider !== this.id) continue;

      const options = (camera.options ?? {}) as RtspOptions;
      let streams: StreamSpec[];
      try {
        streams = buildStreams(options);
      } catch (err) {
        host.log.error(`camera ${camera.id}: ${(err as Error).message}`);
        continue;
      }
      if (!streams.length) {
        host.log.error(
          `camera ${camera.id} has no usable stream. Give options.main, options.streams, ` +
            'or options.host with a preset.',
        );
        continue;
      }

      this.cameras.set(camera.id, new RtspCamera(streams));
      descriptors.push({
        id: camera.id,
        name: camera.name,
        interfaces: [DeviceInterface.VideoCamera, DeviceInterface.MotionSensor, DeviceInterface.Snapshot],
        manufacturer: options.preset ? titleCase(options.preset) : 'Generic',
        model: 'RTSP',
      });
      host.log.info(
        `camera ${camera.id}: ${streams.length} stream(s)` +
          `${streams.some((s) => s.detect) ? ' (substream used for detection)' : ''}`,
      );
    }

    host.registerDevices(descriptors);
    if (!descriptors.length) {
      host.log.warn('no RTSP cameras configured');
    }
  }

  getDevice(deviceId: string): unknown | undefined {
    return this.cameras.get(deviceId);
  }
}

/** Build the stream list from whichever config form was used. */
export function buildStreams(options: RtspOptions): StreamSpec[] {
  if (options.streams?.length) {
    return options.streams.map((s, index) => ({
      name: s.name ?? (index === 0 ? 'main' : `stream${index}`),
      url: s.url,
      // Default the first stream to recording and the last to detection, which
      // is right for the overwhelmingly common main+sub pair.
      record: s.record ?? index === 0,
      detect: s.detect ?? index === options.streams!.length - 1,
      transport: s.transport ?? options.transport ?? 'tcp',
    }));
  }

  const streams: StreamSpec[] = [];
  if (options.main || options.sub) {
    if (options.main) {
      streams.push({ name: 'main', url: options.main, record: true, transport: options.transport ?? 'tcp' });
    }
    if (options.sub) {
      streams.push({ name: 'sub', url: options.sub, detect: true, transport: options.transport ?? 'tcp' });
    }
    // With only a main stream, it has to serve both purposes.
    if (streams.length === 1) streams[0]!.detect = true;
    return streams;
  }

  if (!options.host) return [];

  const preset = options.preset ? PRESETS[options.preset] : PRESETS.generic;
  if (options.preset && !preset) {
    throw new Error(
      `unknown preset "${options.preset}". Known presets: ${Object.keys(PRESETS).join(', ')}`,
    );
  }

  const mainPath = options.mainPath ?? preset!.main;
  const subPath = options.subPath ?? preset!.sub;
  const port = options.port ?? preset!.port ?? 554;

  const base = buildBase(options, port);
  streams.push({
    name: 'main',
    url: `${base}${mainPath}`,
    record: true,
    transport: options.transport ?? 'tcp',
  });
  // Only add a substream when it differs; a preset whose main and sub are the
  // same path would otherwise open two identical connections.
  if (subPath && subPath !== mainPath) {
    streams.push({
      name: 'sub',
      url: `${base}${subPath}`,
      detect: true,
      transport: options.transport ?? 'tcp',
    });
  } else {
    streams[0]!.detect = true;
  }
  return streams;
}

function buildBase(options: RtspOptions, port: number): string {
  const auth =
    options.username !== undefined
      ? `${encodeURIComponent(options.username)}:${encodeURIComponent(options.password ?? '')}@`
      : '';
  return `rtsp://${auth}${options.host}:${port}`;
}

function titleCase(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

export default function createPlugin(): MagpiePlugin {
  return new RtspCameraPlugin();
}
