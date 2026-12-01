/**
 * A small ONVIF client.
 *
 * ONVIF is SOAP, which sounds worse than it is: four requests answer every
 * question that matters, and the useful half of each response is three or four
 * fields. So this speaks it directly rather than pulling in a SOAP stack and an
 * XML parser — there is no dependency here that could rot, and nothing to keep
 * in step with a library's idea of the spec.
 *
 * The parsing is deliberately namespace-blind. Every vendor prefixes these
 * elements differently (`trt:`, `tds:`, `tt:`, or nothing at all) and matching
 * the local name is both simpler and more tolerant than being strict about
 * namespaces that no two devices agree on anyway.
 */
import { createHash, randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { networkInterfaces } from 'node:os';

export interface OnvifCredentials {
  username?: string;
  password?: string;
}

export interface OnvifProfile {
  /** Opaque token the device uses to identify this profile. */
  token: string;
  name: string;
  width?: number;
  height?: number;
  encoding?: string;
  fps?: number;
  /** RTSP URL as the device reports it, without credentials. */
  streamUri?: string;
}

export interface OnvifDevice {
  host: string;
  port: number;
  manufacturer?: string;
  model?: string;
  firmware?: string;
  serial?: string;
  profiles: OnvifProfile[];
}

export interface DiscoveredDevice {
  /** The device service address the device advertised. */
  xaddr: string;
  host: string;
  port: number;
  /** Scopes carry the manufacturer and model in a URL-ish form. */
  name?: string;
  hardware?: string;
}

const SOAP_ENVELOPE_OPEN =
  '<?xml version="1.0" encoding="UTF-8"?>' +
  '<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" ' +
  'xmlns:tds="http://www.onvif.org/ver10/device/wsdl" ' +
  'xmlns:trt="http://www.onvif.org/ver10/media/wsdl" ' +
  'xmlns:tt="http://www.onvif.org/ver10/schema">';

/** Pull the text of the first element with this local name. */
export function tagText(xml: string, local: string): string | undefined {
  const match = new RegExp(`<(?:[A-Za-z0-9_.-]+:)?${local}[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${local}>`).exec(
    xml,
  );
  return match ? decodeEntities(match[1]!.trim()) : undefined;
}

/** Every element with this local name, as raw inner XML. */
export function tagBlocks(xml: string, local: string): string[] {
  const pattern = new RegExp(
    `<(?:[A-Za-z0-9_.-]+:)?${local}\\b([^>]*)>([\\s\\S]*?)</(?:[A-Za-z0-9_.-]+:)?${local}>`,
    'g',
  );
  const out: string[] = [];
  for (const match of xml.matchAll(pattern)) out.push(match[1]! + '>' + match[2]!);
  return out;
}

/** Read an attribute off an element's opening tag. */
export function attr(openTag: string, name: string): string | undefined {
  const match = new RegExp(`${name}\\s*=\\s*"([^"]*)"`).exec(openTag);
  return match ? decodeEntities(match[1]!) : undefined;
}

function decodeEntities(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

/**
 * Build a WS-Security UsernameToken header.
 *
 * The digest is Base64(SHA1(nonce + created + password)) over raw bytes, with
 * the nonce sent Base64-encoded but hashed decoded — a detail worth getting
 * right, because every device rejects the alternative with the same unhelpful
 * "sender not authorized".
 *
 * `created` is the device's clock, not ours. Cameras reject a timestamp more
 * than a few seconds out, and a camera whose clock has drifted is the single
 * most common reason ONVIF authentication fails on an otherwise fine network.
 */
export function securityHeader(username: string, password: string, created: string): string {
  const nonce = randomBytes(16);
  const digest = createHash('sha1')
    .update(Buffer.concat([nonce, Buffer.from(created, 'utf8'), Buffer.from(password, 'utf8')]))
    .digest('base64');
  return (
    '<s:Header><Security s:mustUnderstand="1" ' +
    'xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-secext-1.0.xsd">' +
    '<UsernameToken>' +
    `<Username>${escapeXml(username)}</Username>` +
    '<Password Type="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-username-token-profile-1.0#PasswordDigest">' +
    `${digest}</Password>` +
    '<Nonce EncodingType="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-soap-message-security-1.0#Base64Binary">' +
    `${nonce.toString('base64')}</Nonce>` +
    `<Created xmlns="http://docs.oasis-open.org/wss/2004/01/oasis-200401-wss-wssecurity-utility-1.0.xsd">${created}</Created>` +
    '</UsernameToken></Security></s:Header>'
  );
}

/** Turn the device's reported UTC time into an ISO string. */
export function parseDeviceTime(xml: string): string | undefined {
  const utc = tagBlocks(xml, 'UTCDateTime')[0];
  if (!utc) return undefined;
  const date = tagBlocks(utc, 'Date')[0];
  const time = tagBlocks(utc, 'Time')[0];
  if (!date || !time) return undefined;
  const n = (block: string, name: string): number => Number(tagText(block, name) ?? NaN);
  const parts = [n(date, 'Year'), n(date, 'Month'), n(date, 'Day'), n(time, 'Hour'), n(time, 'Minute'), n(time, 'Second')];
  if (parts.some((p) => !Number.isFinite(p))) return undefined;
  const [year, month, day, hour, minute, second] = parts as [number, number, number, number, number, number];
  return new Date(Date.UTC(year, month - 1, day, hour, minute, second)).toISOString();
}

/** Parse GetProfilesResponse into something a person could read. */
export function parseProfiles(xml: string): OnvifProfile[] {
  const profiles: OnvifProfile[] = [];
  for (const block of tagBlocks(xml, 'Profiles')) {
    const token = attr(block, 'token');
    if (!token) continue;
    const resolution = tagBlocks(block, 'Resolution')[0];
    const rateControl = tagBlocks(block, 'RateControl')[0];
    const profile: OnvifProfile = {
      token,
      name: tagText(block, 'Name') ?? token,
    };
    const width = resolution ? Number(tagText(resolution, 'Width')) : NaN;
    const height = resolution ? Number(tagText(resolution, 'Height')) : NaN;
    if (Number.isFinite(width)) profile.width = width;
    if (Number.isFinite(height)) profile.height = height;
    const encoding = tagText(block, 'Encoding');
    if (encoding) profile.encoding = encoding;
    const fps = rateControl ? Number(tagText(rateControl, 'FrameRateLimit')) : NaN;
    if (Number.isFinite(fps)) profile.fps = fps;
    profiles.push(profile);
  }
  return profiles;
}

/** Pull the device service addresses out of a WS-Discovery ProbeMatch. */
export function parseProbeMatch(xml: string): DiscoveredDevice[] {
  const out: DiscoveredDevice[] = [];
  for (const block of tagBlocks(xml, 'ProbeMatch')) {
    const xaddrs = tagText(block, 'XAddrs');
    if (!xaddrs) continue;
    // A device may advertise several addresses, one per interface. The first
    // routable one is as good a choice as any; a device on two subnets answers
    // on both.
    const xaddr = xaddrs.split(/\s+/).find((a) => a.startsWith('http')) ?? xaddrs.split(/\s+/)[0]!;
    let host = '';
    let port = 80;
    try {
      const url = new URL(xaddr);
      host = url.hostname;
      port = url.port ? Number(url.port) : 80;
    } catch {
      continue;
    }
    const scopes = tagText(block, 'Scopes') ?? '';

    // Only ONVIF devices, and specifically video ones.
    //
    // WS-Discovery is not ONVIF's alone: Windows uses it for printers and file
    // shares, and plenty of those stacks answer any probe regardless of the
    // type asked for — a NAS answered this one during testing. Listing them as
    // cameras would be worse than finding nothing, because every one is a dead
    // end the user has to try before believing it.
    const types = tagText(block, 'Types') ?? '';
    const isVideo = /NetworkVideoTransmitter/i.test(types) || /onvif:\/\//i.test(scopes);
    if (!isVideo) continue;

    const device: DiscoveredDevice = { xaddr, host, port };
    const name = /onvif:\/\/www\.onvif\.org\/name\/([^\s]+)/.exec(scopes)?.[1];
    const hardware = /onvif:\/\/www\.onvif\.org\/hardware\/([^\s]+)/.exec(scopes)?.[1];
    if (name) device.name = decodeURIComponent(name);
    if (hardware) device.hardware = decodeURIComponent(hardware);
    out.push(device);
  }
  return out;
}

/** Put credentials into an RTSP URL the device reported without them. */
export function withCredentials(uri: string, creds: OnvifCredentials): string {
  if (!creds.username) return uri;
  try {
    const url = new URL(uri);
    url.username = encodeURIComponent(creds.username);
    if (creds.password) url.password = encodeURIComponent(creds.password);
    return url.toString();
  } catch {
    return uri;
  }
}

/** Strip credentials back out, for the copy that goes in the tracked file. */
export function withoutCredentials(uri: string): string {
  try {
    const url = new URL(uri);
    url.username = '';
    url.password = '';
    return url.toString();
  } catch {
    return uri;
  }
}

async function soap(
  endpoint: string,
  body: string,
  creds: OnvifCredentials,
  created: string | undefined,
  timeoutMs: number,
): Promise<string> {
  const header =
    creds.username && created ? securityHeader(creds.username, creds.password ?? '', created) : '';
  const envelope = `${SOAP_ENVELOPE_OPEN}${header}<s:Body>${body}</s:Body></s:Envelope>`;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response: Response;
    try {
      response = await fetch(endpoint, {
        method: 'POST',
        headers: { 'content-type': 'application/soap+xml; charset=utf-8' },
        body: envelope,
        signal: controller.signal,
        // A redirect is never a SOAP answer. Following one lands on the
        // device's HTTPS page and fails on its self-signed certificate, which
        // reads as a TLS problem when the real finding is that ONVIF is not
        // here at all.
        redirect: 'manual',
      });
    } catch (err) {
      // Node reports every transport failure as "fetch failed" and hides the
      // reason in the cause. A refused connection and an unreachable network
      // need completely different advice, so the code has to come through.
      const cause = (err as { cause?: { code?: string; message?: string } }).cause;
      const code = cause?.code ?? cause?.message;
      throw new Error(code ? `${code}` : (err as Error).message);
    }
    if (response.status >= 300 && response.status < 400) {
      throw new Error(`redirected (HTTP ${response.status}); no ONVIF service on this port`);
    }
    const text = await response.text();
    if (!response.ok) {
      // A SOAP fault carries the real reason; the HTTP status rarely does.
      const reason = tagText(text, 'Text') ?? tagText(text, 'Reason') ?? `HTTP ${response.status}`;
      throw new Error(reason);
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

export interface ProbeOptions extends OnvifCredentials {
  host: string;
  /** Omit to try the ports these devices are actually found on. */
  port?: number;
  timeoutMs?: number;
}

/**
 * Where ONVIF actually lives.
 *
 * 80 is the spec's answer and often right. Hikvision puts it on 8000, several
 * Chinese OEM recorders on 8899, some Uniview on 2020 — and Reolink uses 8000
 * with the service switched off by default. Asking someone to know this
 * defeats the point of typing one address, so all of them are tried.
 */
const COMMON_PORTS = [80, 8000, 8899, 2020];

/**
 * Ask one device what it is and what it can stream.
 *
 * An NVR answers this with one profile per channel, which is why pointing
 * Magpie at a recorder finds every camera behind it without knowing anything
 * about the recorder's own URL scheme.
 */
export async function probeDevice(opts: ProbeOptions): Promise<OnvifDevice> {
  if (opts.port) return probePort({ ...opts, port: opts.port });

  const errors: string[] = [];
  for (const port of COMMON_PORTS) {
    try {
      return await probePort({ ...opts, port });
    } catch (err) {
      errors.push(`${port}: ${(err as Error).message}`);
      // A rejected login is an answer, not a miss: the device is here and
      // speaking ONVIF, so trying the other ports would only hide that.
      if (/not authorized|unauthorized|401/i.test((err as Error).message)) throw err;
    }
  }
  throw new Error(`no ONVIF service on ${opts.host} (tried ${errors.join(', ')})`);
}

async function probePort(opts: ProbeOptions & { port: number }): Promise<OnvifDevice> {
  const port = opts.port;
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const creds: OnvifCredentials = { username: opts.username, password: opts.password };
  const deviceService = `http://${opts.host}:${port}/onvif/device_service`;

  // Unauthenticated by spec, and the answer is what makes the authenticated
  // calls work: the device's own clock.
  let created: string | undefined;
  try {
    const timeXml = await soap(
      deviceService,
      '<tds:GetSystemDateAndTime/>',
      {},
      undefined,
      timeoutMs,
    );
    created = parseDeviceTime(timeXml);
  } catch {
    // Some devices refuse this without auth, against the spec. Falling back to
    // our clock works whenever the two are roughly in step.
  }
  if (!created) created = new Date().toISOString();

  const device: OnvifDevice = { host: opts.host, port, profiles: [] };

  try {
    const infoXml = await soap(deviceService, '<tds:GetDeviceInformation/>', creds, created, timeoutMs);
    device.manufacturer = tagText(infoXml, 'Manufacturer');
    device.model = tagText(infoXml, 'Model');
    device.firmware = tagText(infoXml, 'FirmwareVersion');
    device.serial = tagText(infoXml, 'SerialNumber');
  } catch (err) {
    // Not fatal: some devices gate this behind a higher privilege level than
    // the media calls, and the media calls are the ones we actually need.
    device.model = undefined;
    if (/not authorized|unauthorized|401/i.test((err as Error).message)) throw err;
  }

  // The media service often lives at its own address. Where GetCapabilities is
  // unavailable, the device service address answers media calls too.
  let mediaService = `http://${opts.host}:${port}/onvif/media_service`;
  try {
    const capsXml = await soap(
      deviceService,
      '<tds:GetCapabilities><tds:Category>Media</tds:Category></tds:GetCapabilities>',
      creds,
      created,
      timeoutMs,
    );
    const media = tagBlocks(capsXml, 'Media')[0];
    const xaddr = media ? tagText(media, 'XAddr') : undefined;
    if (xaddr) mediaService = xaddr;
  } catch {
    // Keep the guess.
  }

  const profilesXml = await soap(mediaService, '<trt:GetProfiles/>', creds, created, timeoutMs);
  device.profiles = parseProfiles(profilesXml);

  for (const profile of device.profiles) {
    try {
      const uriXml = await soap(
        mediaService,
        '<trt:GetStreamUri><trt:StreamSetup><tt:Stream>RTP-Unicast</tt:Stream>' +
          '<tt:Transport><tt:Protocol>RTSP</tt:Protocol></tt:Transport></trt:StreamSetup>' +
          `<trt:ProfileToken>${escapeXml(profile.token)}</trt:ProfileToken></trt:GetStreamUri>`,
        creds,
        created,
        timeoutMs,
      );
      const uri = tagText(uriXml, 'Uri');
      if (uri) profile.streamUri = uri;
    } catch {
      // One profile failing should not lose the others: a device often
      // publishes a profile it cannot actually stream.
    }
  }

  return device;
}

/**
 * Shout on the local network and collect whatever answers.
 *
 * WS-Discovery is a UDP multicast probe. It does not cross subnets, and it
 * does not cross a container's network bridge either — which is why the add-on
 * documents this as needing host networking, and why probing a known address
 * stays the route that always works.
 */
export async function discover(timeoutMs = 4_000): Promise<DiscoveredDevice[]> {
  const probe =
    '<?xml version="1.0" encoding="UTF-8"?>' +
    '<e:Envelope xmlns:e="http://www.w3.org/2003/05/soap-envelope" ' +
    'xmlns:w="http://schemas.xmlsoap.org/ws/2004/08/addressing" ' +
    'xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" ' +
    'xmlns:dn="http://www.onvif.org/ver10/network/wsdl">' +
    '<e:Header>' +
    `<w:MessageID>uuid:${crypto.randomUUID()}</w:MessageID>` +
    '<w:To e:mustUnderstand="true">urn:schemas-xmlsoap-org:ws:2005:04:discovery</w:To>' +
    '<w:Action e:mustUnderstand="true">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</w:Action>' +
    '</e:Header>' +
    '<e:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></e:Body>' +
    '</e:Envelope>';

  // One socket per interface, bound to that interface's own address.
  //
  // A socket bound to 0.0.0.0 sends multicast out whichever interface the
  // routing table prefers, and that is routinely the wrong one: a machine with
  // a VPN, a Docker bridge or a hypervisor's virtual adapter will send the
  // probe somewhere no camera can hear it and report, quite confidently, that
  // the network has no cameras on it.
  const addresses = Object.values(networkInterfaces())
    .flatMap((list) => list ?? [])
    .filter((iface) => iface.family === 'IPv4' && !iface.internal)
    .map((iface) => iface.address);
  // Still try the default route even when no interface looks usable.
  if (!addresses.length) addresses.push('0.0.0.0');

  const found = new Map<string, DiscoveredDevice>();

  await Promise.all(
    addresses.map(
      (address) =>
        new Promise<void>((resolve) => {
          const socket = createSocket({ type: 'udp4', reuseAddr: true });
          let done = false;
          const finish = (): void => {
            if (done) return;
            done = true;
            try {
              socket.close();
            } catch {
              // Already closed.
            }
            resolve();
          };

          // An interface that cannot send multicast is ordinary, not an error
          // worth failing the whole scan over.
          socket.on('error', finish);
          socket.on('message', (msg) => {
            for (const device of parseProbeMatch(msg.toString('utf8'))) {
              // Keyed by address: a device answering on two interfaces, or on
              // two of our interfaces, is still one device.
              if (!found.has(device.xaddr)) found.set(device.xaddr, device);
            }
          });

          socket.bind(0, address === '0.0.0.0' ? undefined : address, () => {
            try {
              socket.setBroadcast(true);
              socket.setMulticastTTL(2);
              if (address !== '0.0.0.0') socket.setMulticastInterface(address);
            } catch {
              // Not fatal on every platform.
            }
            socket.send(Buffer.from(probe, 'utf8'), 3702, '239.255.255.250', (err) => {
              if (err) finish();
            });
            setTimeout(finish, timeoutMs);
          });
        }),
    ),
  );

  return [...found.values()];
}
