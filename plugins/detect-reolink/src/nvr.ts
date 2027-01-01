/**
 * Talking to the Reolink NVR directly, instead of through Home Assistant.
 *
 * The original path was NVR -> ONVIF push -> Home Assistant -> websocket ->
 * Magpie, and the first arrow is a callback the camera makes to an address
 * Home Assistant guessed. On 1 January 2027 that guess went stale twice in
 * one morning: people walked past, nothing reached Home Assistant at all,
 * and Magpie's log was empty because nobody had told it anything. Reloading
 * the integration fixed it for twenty minutes.
 *
 * Polling has none of that. Magpie asks, so there is no subscription to
 * expire, no callback URL to go wrong when a server moves, and no third
 * party between the camera and the thing that cares. It costs one small
 * HTTP request per channel per second, which on a local network is nothing
 * next to the video already being decoded.
 */

/** Where the NVR is and who to be. */
export interface NvrAuth {
  host: string;
  port?: number;
  username: string;
  password: string;
  /** Defaults to true: a Reolink NVR redirects plain HTTP to HTTPS. */
  https?: boolean;
  /** Defaults to true: the certificate it presents is its own. */
  insecureTls?: boolean;
}

/** One channel of the NVR, and the camera it belongs to. */
export interface NvrTarget {
  cameraId: string;
  channel: number;
}

/** What the camera's own AI currently believes. */
export interface AiState {
  /** Label to whether it is alarming right now. */
  alarms: Map<string, boolean>;
}

/**
 * The channel number out of an RTSP path.
 *
 * Reolink writes it into the path as `Preview_01_main`, which is the only
 * place it appears in a configuration that was written for streaming. Read
 * from there rather than asked for again, so turning this on needs no new
 * settings and no second copy of the password.
 */
export function channelFromPath(url: string): number | undefined {
  const match = /Preview_(\d+)_/i.exec(url);
  if (!match) return undefined;
  const channel = Number(match[1]);
  return Number.isFinite(channel) && channel > 0 ? channel : undefined;
}

/**
 * The NVR's address and credentials out of a camera's own options.
 *
 * The camera is already configured with these for RTSP. Asking for them
 * again would mean a second copy of the password in a second file, which is
 * one more place to leak it from and one more to forget to change.
 */
export function authFromOptions(options: Record<string, unknown>): NvrAuth | undefined {
  const host = typeof options.host === 'string' ? options.host : undefined;
  const username = typeof options.username === 'string' ? options.username : undefined;
  const password = typeof options.password === 'string' ? options.password : undefined;
  // Deliberately not reading options.port: that is the RTSP port, usually
  // 554, and the API speaks HTTP on 80. Borrowing it would point every
  // request at the wrong door.
  if (host && username && password) return { host, username, password };

  // Given as a whole URL instead. Parse rather than give up: `main` is the
  // commonest way these are written.
  const url = typeof options.main === 'string' ? options.main : undefined;
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    if (!parsed.username || !parsed.password) return undefined;
    return {
      host: parsed.hostname,
      username: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
    };
  } catch {
    return undefined;
  }
}

/** The stream URLs a camera's options describe, for reading the channel from. */
export function urlsFromOptions(options: Record<string, unknown>): string[] {
  const urls: string[] = [];
  for (const key of ['main', 'sub', 'mainPath', 'subPath']) {
    const value = options[key];
    if (typeof value === 'string') urls.push(value);
  }
  const streams = options.streams;
  if (Array.isArray(streams)) {
    for (const stream of streams) {
      const url = (stream as { url?: unknown })?.url;
      if (typeof url === 'string') urls.push(url);
    }
  }
  return urls;
}

/**
 * Read the alarm flags out of a GetAiState reply.
 *
 * Pure, because the shape is awkward and undocumented enough to be worth
 * pinning down in a test rather than discovering at three in the morning.
 * Reolink answers with a list of one result whose `value` holds a key per
 * kind — `people`, `vehicle`, `dog_cat` — each an object with
 * `alarm_state` and `support`. Kinds the camera does not support are
 * present but never alarm, and the channel number is in there too and is
 * not a kind at all.
 */
export function parseAiState(body: unknown): AiState | undefined {
  const first = Array.isArray(body) ? body[0] : undefined;
  if (!first || typeof first !== 'object') return undefined;
  const record = first as Record<string, unknown>;
  if (typeof record.code === 'number' && record.code !== 0) return undefined;
  const value = record.value;
  if (!value || typeof value !== 'object') return undefined;

  const alarms = new Map<string, boolean>();
  for (const [label, state] of Object.entries(value as Record<string, unknown>)) {
    if (!state || typeof state !== 'object') continue;
    const flags = state as Record<string, unknown>;
    if (!('alarm_state' in flags)) continue;
    if (flags.support === 0) continue;
    alarms.set(label, flags.alarm_state === 1 || flags.alarm_state === true);
  }
  return alarms.size ? { alarms } : undefined;
}

/**
 * Reolink's own name for a kind, in Magpie's words.
 *
 * `dog_cat` is one flag for both, and calling it either would be a lie half
 * the time, so it becomes the label Magpie already uses for that case.
 */
export function labelForKind(kind: string): string | undefined {
  if (kind === 'people') return 'person';
  if (kind === 'vehicle') return 'car';
  if (kind === 'dog_cat') return 'animal';
  return undefined;
}

/** The token out of a Login reply, with how long it is good for. */
export function parseLogin(body: unknown): { token: string; expiresAt: number } | undefined {
  const first = Array.isArray(body) ? body[0] : undefined;
  const value = (first as { value?: unknown })?.value;
  const token = (value as { Token?: { name?: unknown; leaseTime?: unknown } })?.Token;
  if (!token || typeof token.name !== 'string' || !token.name) return undefined;
  const lease = typeof token.leaseTime === 'number' ? token.leaseTime : 3600;
  // Renewed early on purpose: a token that expires mid-poll turns into a
  // silent stream of failures, which is the failure mode this replaces.
  return { token: token.name, expiresAt: Date.now() + Math.max(lease - 60, 60) * 1000 };
}
