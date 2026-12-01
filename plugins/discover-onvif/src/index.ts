import type { MagpiePlugin, PluginHost } from '@magpie/sdk';
import {
  discover,
  probeDevice,
  withCredentials,
  withoutCredentials,
  type OnvifDevice,
  type OnvifProfile,
} from './onvif.js';

/**
 * ONVIF discovery.
 *
 * This plugin exists to delete the worst part of setting an NVR up. Finding a
 * camera's RTSP URL normally means the vendor's manual, a forum thread, or
 * guessing at paths — and getting the substream wrong quietly costs you most of
 * your CPU. ONVIF answers it properly: ask the device, and it tells you every
 * stream it has, with resolutions.
 *
 * It provides no devices of its own. It answers two questions over HTTP and
 * hands the result to whoever asked; the camera that results is an ordinary
 * camera-rtsp entry, with nothing ONVIF-specific left in the config.
 */
class OnvifDiscoveryPlugin implements MagpiePlugin {
  readonly id = 'discover-onvif';
  readonly name = 'ONVIF Discovery';

  async onLoad(host: PluginHost): Promise<void> {
    host.route('POST', '/probe', async (req) => {
      const body = (req.body ?? {}) as {
        host?: string;
        port?: number;
        username?: string;
        password?: string;
      };
      if (!body.host) {
        return { status: 400, body: { error: 'host is required' } };
      }

      try {
        const device = await probeDevice({
          host: body.host,
          // Omitted rather than defaulted: the client sends a port only when
          // someone typed one, and otherwise the usual ones are tried.
          ...(body.port ? { port: body.port } : {}),
          username: body.username,
          password: body.password,
        });
        host.log.info(
          `probed ${body.host}: ${device.manufacturer ?? 'unknown'} ${device.model ?? ''} ` +
            `with ${device.profiles.length} profile(s)`,
        );
        return {
          body: {
            device: redactDevice(device),
            cameras: suggestCameras(device, {
              username: body.username,
              password: body.password,
            }),
          },
        };
      } catch (err) {
        const message = (err as Error).message;
        host.log.warn(`probe of ${body.host} failed: ${message}`);
        // 400 rather than 500: almost every failure here is a wrong password,
        // a device that does not speak ONVIF, or a port that is not open, and
        // none of those are the server's fault.
        return { status: 400, body: { error: explain(message) } };
      }
    });

    host.route('GET', '/discover', async (req) => {
      const timeout = Number(req.query.timeoutMs ?? 4000);
      const devices = await discover(Number.isFinite(timeout) ? timeout : 4000);
      host.log.info(`discovery found ${devices.length} device(s)`);
      return {
        body: {
          devices,
          // Said plainly, because an empty list on a network full of cameras
          // is otherwise baffling.
          note: devices.length
            ? undefined
            : 'No device answered. Multicast does not cross a container network bridge, ' +
              'so inside the Home Assistant app this usually finds nothing even when ' +
              'cameras are present. Enter the address instead.',
        },
      };
    });

    host.log.debug('ready: POST probe, GET discover');
  }
}

/** Turn a probed device into camera entries ready to be written to config. */
export function suggestCameras(
  device: OnvifDevice,
  creds: { username?: string; password?: string },
): Array<{
  id: string;
  name: string;
  options: { main: string; sub?: string };
  /** The same URLs with credentials, destined for the local override file. */
  secrets?: { main: string; sub?: string };
  profiles: OnvifProfile[];
}> {
  const streamable = device.profiles.filter((p) => p.streamUri);
  if (!streamable.length) return [];

  // A camera publishes several profiles of one view; an NVR publishes profiles
  // for different cameras. Telling them apart by name is the only signal the
  // protocol gives, and grouping by it is right in both cases: a camera's
  // profiles are usually "mainStream"/"subStream" and so land together, while
  // an NVR's are named per channel and land apart.
  const groups = new Map<string, OnvifProfile[]>();
  for (const profile of streamable) {
    const key = channelKey(profile.name);
    const list = groups.get(key);
    if (list) list.push(profile);
    else groups.set(key, [profile]);
  }

  const multi = groups.size > 1;
  const base = slug(device.model ?? device.manufacturer ?? device.host);

  return [...groups.entries()].map(([key, profiles], index) => {
    // Biggest first: the main stream is what gets recorded, the smallest is
    // what detection runs on.
    const sorted = [...profiles].sort((a, b) => area(b) - area(a));
    const main = sorted[0]!;
    const sub = sorted.length > 1 ? sorted[sorted.length - 1]! : undefined;
    const id = multi ? `${base}-${slug(key) || index + 1}` : base;
    const name = multi ? `${device.model ?? device.host} ${key}` : (device.model ?? device.host);

    const options: { main: string; sub?: string } = { main: withoutCredentials(main.streamUri!) };
    const secrets: { main: string; sub?: string } = {
      main: withCredentials(main.streamUri!, creds),
    };
    if (sub) {
      options.sub = withoutCredentials(sub.streamUri!);
      secrets.sub = withCredentials(sub.streamUri!, creds);
    }

    return {
      id,
      name,
      options,
      ...(creds.username ? { secrets } : {}),
      profiles: sorted,
    };
  });
}

function area(profile: OnvifProfile): number {
  return (profile.width ?? 0) * (profile.height ?? 0);
}

/**
 * Reduce a profile name to the channel it belongs to.
 *
 * "Channel1_MainStream" and "Channel1_SubStream" are one camera; "Channel2_..."
 * is another. Stripping the stream role is what makes an NVR's twelve profiles
 * come out as six cameras rather than twelve.
 */
function channelKey(name: string): string {
  return name
    .replace(/[_\- ]*(main|sub|second|third|low|high|hd|sd)[_\- ]*stream/gi, '')
    .replace(/[_\- ]*(mainstream|substream|stream\s*\d*)/gi, '')
    .trim();
}

function slug(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
}

/** Never hand a password back to a browser, even one that just sent it. */
function redactDevice(device: OnvifDevice): OnvifDevice {
  return {
    ...device,
    profiles: device.profiles.map((p) => ({
      ...p,
      ...(p.streamUri ? { streamUri: withoutCredentials(p.streamUri) } : {}),
    })),
  };
}

/** Turn a protocol error into something worth reading. */
function explain(message: string): string {
  if (/no ONVIF service on/i.test(message)) {
    return `${message}. If the device has a web page, ONVIF is probably switched off in it — ` +
      'Reolink hides it under Settings, Network, Advanced, Port Settings, and it is off by ' +
      'default on most of them.';
  }
  if (/not authorized|unauthorized|401|sender not authorized/i.test(message)) {
    return 'The device rejected those credentials. Note that ONVIF often needs a separate user ' +
      'created in the camera, not the one you log into its web page with.';
  }
  if (/ECONNREFUSED|ECONNRESET|socket hang up|EPROTO/i.test(message)) {
    return 'Nothing is listening on that port. ONVIF is usually on 80, but Hikvision often uses ' +
      '8000 and Dahua 80 or 8899 — check the camera\'s network settings.';
  }
  if (/abort|timeout|ETIMEDOUT|ENOTFOUND|EHOSTUNREACH/i.test(message)) {
    return 'No answer from that address. Check the IP, and that the app can reach that network.';
  }
  return message;
}

export default function create(): MagpiePlugin {
  return new OnvifDiscoveryPlugin();
}
