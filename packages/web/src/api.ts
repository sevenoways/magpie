import { useCallback, useEffect, useRef, useState } from 'react';

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface Point {
  x: number;
  y: number;
}

export interface Zone {
  name: string;
  polygon: Point[];
  labels?: string[];
  minArea?: number;
}

export interface CameraSummary {
  id: string;
  name: string;
  status: 'online' | 'offline' | 'starting' | 'error';
  message?: string;
  motion: boolean;
  lastFrameAt?: number;
  framesReceived: number;
  detectionsRun: number;
  framesDropped: number;
  /** Optional because a partial update over the WebSocket carries only what
   *  changed, and an older server did not send zones from /api/status at all. */
  zones?: string[];
}

export interface DetectionEvent {
  id: string;
  cameraId: string;
  label: string;
  topScore: number;
  startedAt: number;
  endedAt?: number;
  zones: string[];
  box?: BoundingBox;
  hasSnapshot: boolean;
  /** Who was recognised on this event, if anyone. Arrives a second or two
   *  after the event itself, so a row is often drawn before it is known. */
  personName?: string;
  /** How close that match was, 0..1. */
  personScore?: number;
  /** Everyone recognised on this event, best first.
   *
   *  One event is one detection, not one person: a family walking up the
   *  drive together is reported once and all of them belong on it.
   *  {@link personName} is the first of these. Absent on events stored
   *  before 3.8.0, so read it defensively. */
  personNames?: { name: string; score?: number }[];
  /** The plate read off a vehicle on this event, if one was. */
  plateText?: string;
  /** The weakest character in that reading, 0..1. */
  plateScore?: number;
  /** What the plate was called when this happened. */
  plateName?: string;
}

export interface KnownPlate {
  text: string;
  name?: string;
  count: number;
  bestScore: number;
  firstSeen: number;
  lastSeen: number;
}

export interface PlatesResponse {
  enabled: boolean;
  ready: boolean;
  max: number;
  plates: KnownPlate[];
}

export interface FaceSighting {
  cameraId: string;
  eventId: string;
  personId?: string;
  name?: string;
  similarity?: number;
  at: number;
}

export interface KnownPerson {
  id: string;
  name: string;
  /** How many faces of them are remembered. */
  examples: number;
  /** How many pictures are kept, which may be fewer than the examples. */
  photos: number;
  /**
   * Whether each example has a picture, in order.
   *
   * One entry per example rather than a count, because a tile has to be shown
   * for every example — including the ones with no picture — or the examples
   * that cannot be looked at are also the ones that cannot be removed, which
   * is precisely backwards.
   */
  pictures?: boolean[];
  createdAt: number;
}

export interface WaitingFace {
  id: string;
  cameraId: string;
  eventId: string;
  at: number;
  /** Whether the wider picture — the whole person — was kept alongside the
   *  face. Older entries, written before it was, have only the face. */
  hasScene?: boolean;
}

export interface PeopleState {
  /** False until the plugin is switched on in config. */
  enabled: boolean;
  /** True once both models are loaded. */
  ready: boolean;
  people: KnownPerson[];
  unknown: WaitingFace[];
}

export interface PreviousStorage {
  present: boolean;
  path: string;
  exists: boolean;
  /** Magpie's own directories found there. */
  entries: string[];
  /** Anything else, which blocks removal. */
  unexpected: string[];
  bytes: number;
}

export interface UpdateCheck {
  enabled: boolean;
  current: string;
  latest?: string;
  updateAvailable?: boolean;
  checkedAt?: number;
  source?: string;
  error?: string;
}

export interface OnvifProfile {
  token: string;
  name: string;
  width?: number;
  height?: number;
  encoding?: string;
  fps?: number;
  streamUri?: string;
}

export interface SuggestedCamera {
  id: string;
  name: string;
  options: { main: string; sub?: string };
  /** Credentialed URLs, which the server puts in the gitignored file. */
  secrets?: { main: string; sub?: string };
  profiles: OnvifProfile[];
}

export interface ProbeResult {
  device: {
    host: string;
    port: number;
    manufacturer?: string;
    model?: string;
    firmware?: string;
    serial?: string;
    profiles: OnvifProfile[];
  };
  cameras: SuggestedCamera[];
}

export interface DiscoveredDevice {
  xaddr: string;
  host: string;
  port: number;
  name?: string;
  hardware?: string;
}

export interface LogLine {
  level: 'debug' | 'info' | 'warn' | 'error';
  scope: string;
  message: string;
  at: number;
}

export interface StatusResponse {
  ok: boolean;
  version: string;
  uptimeSeconds: number;
  /** Absolute path of the config file in use. Optional because an older
   *  server will not send it. */
  configFile?: string;
  cameras: CameraSummary[];
  plugins: string[];
  devices: Array<{ id: string; name: string; interfaces: string[]; pluginId?: string }>;
  store: { events: number; oldestEvent?: number };
}

/**
 * Where the page itself is served from.
 *
 * Served straight off Magpie's own port this is "/", and nothing below it
 * matters. Behind a Home Assistant ingress the dashboard lives at
 * /api/hassio_ingress/<token>/ and the Supervisor strips that prefix before
 * the request arrives, so the server still sees "/api/status" — but a client
 * that asks for an absolute "/api/status" is asking Home Assistant itself for
 * a route it does not have. Every URL in this file is therefore built relative
 * to the document, which is correct in both cases and needs no configuration.
 *
 * The document URL is treated as a directory because the UI has no routes: a
 * missing trailing slash would otherwise resolve every request one level too
 * high.
 */
function pageBase(): URL {
  const here = new URL(document.baseURI);
  if (!here.pathname.endsWith('/')) here.pathname += '/';
  return new URL('.', here);
}

/** Resolve an API path against the page base. Leading slashes are stripped so
 *  the rest of this file can keep reading as absolute paths. */
export function apiUrl(path: string): string {
  return new URL(path.replace(/^[/]+/, ''), pageBase()).toString();
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(apiUrl(path));
  if (!response.ok) {
    throw new Error(`${path} failed: ${response.status} ${response.statusText}`);
  }
  return (await response.json()) as T;
}

export const api = {
  status: () => getJson<StatusResponse>('/api/status'),
  cameras: () => getJson<CameraSummary[]>('/api/cameras'),
  config: () => getJson<Record<string, unknown>>('/api/config'),
  events: (params: Record<string, string | number | undefined> = {}) => {
    const search = new URLSearchParams();
    for (const [key, value] of Object.entries(params)) {
      if (value !== undefined && value !== '') search.set(key, String(value));
    }
    const query = search.toString();
    return getJson<DetectionEvent[]>(`/api/events${query ? `?${query}` : ''}`);
  },
  /** Save a camera's zones.
   *
   *  `renames` is sent separately from the zones themselves because the
   *  server cannot tell a rename from a delete-and-add by comparing the
   *  two lists, and only the editor knows which it did. It decides whether
   *  past events follow the new name. Returns how many did. */
  saveZones: async (
    cameraId: string,
    zones: Zone[],
    renames: { from: string; to: string }[] = [],
  ): Promise<{ renamedEvents: number; shadowed: boolean }> => {
    const response = await fetch(apiUrl(`/api/cameras/${cameraId}/zones`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ zones, renames }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`could not save zones: ${response.status} ${detail}`);
    }
    const data = (await response.json().catch(() => ({}))) as {
      renamedEvents?: number;
      shadowed?: boolean;
    };
    // shadowed means config.local.yaml also sets zones for this camera and
    // will win at the next restart. The server has always said so and the
    // dashboard has always dropped it, which makes for a save that reports
    // success and then quietly undoes itself hours later.
    return { renamedEvents: data.renamedEvents ?? 0, shadowed: data.shadowed === true };
  },
  /** Rename a camera. Only the label: the id stays, because it is the
   *  snapshot folder, the MQTT topic and the key on every stored event. */
  renameCamera: async (cameraId: string, name: string): Promise<void> => {
    const response = await fetch(apiUrl(`/api/cameras/${cameraId}/name`), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `could not rename camera: ${response.status}`);
    }
  },
  plates: async (): Promise<PlatesResponse> => {
    const response = await fetch(apiUrl('/api/plugins/recognise-faces/plates'));
    if (!response.ok) throw new Error(`could not load plates: ${response.status}`);
    return (await response.json()) as PlatesResponse;
  },
  /** Name a plate, or clear its name by passing an empty string. */
  namePlate: async (text: string, name: string): Promise<void> => {
    const response = await fetch(apiUrl('/api/plugins/recognise-faces/plates/name'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text, name }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `could not name plate: ${response.status}`);
    }
  },
  forgetPlate: async (text: string): Promise<void> => {
    const response = await fetch(apiUrl('/api/plugins/recognise-faces/plates/forget'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text }),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `could not forget plate: ${response.status}`);
    }
  },
  /** Ask one address what cameras it has. The reply carries no password,
   *  even though the request did. */
  removeCamera: async (cameraId: string): Promise<void> => {
    const response = await fetch(apiUrl(`/api/cameras/${cameraId}`), { method: 'DELETE' });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `could not remove camera: ${response.status}`);
    }
  },

  /** Remove an event, and the still kept for it. */
  deleteEvent: async (eventId: string): Promise<void> => {
    const response = await fetch(apiUrl(`/api/events/${eventId}`), { method: 'DELETE' });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `could not delete the event: ${response.status}`);
    }
  },

  people: () => getJson<PeopleState>('/api/plugins/recognise-faces/people'),


  nameFace: async (body: { faceId: string; name?: string; personId?: string }): Promise<void> => {
    const response = await fetch(apiUrl('/api/plugins/recognise-faces/name'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `could not name that face: ${response.status}`);
    }
  },

  forgetFace: async (body: { faceId?: string; personId?: string }): Promise<void> => {
    const response = await fetch(apiUrl('/api/plugins/recognise-faces/forget'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      const data = (await response.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `could not forget that: ${response.status}`);
    }
  },

  /** Remove one example of a person: the picture and the numbers behind it. */
  forgetExample: async (body: { personId: string; n: number }): Promise<{ forgotten: boolean }> => {
    const response = await fetch(apiUrl('/api/plugins/recognise-faces/forget-example'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await response.json().catch(() => ({}))) as {
      error?: string;
      forgotten?: boolean;
    };
    if (!response.ok) {
      throw new Error(data.error ?? `could not remove that picture: ${response.status}`);
    }
    return { forgotten: Boolean(data.forgotten) };
  },

  previousStorage: () => getJson<PreviousStorage>('/api/storage/previous'),

  /** The path is sent back only so the server can refuse if it disagrees —
   *  it deletes the directory it recorded, not one chosen here. */
  cleanupPreviousStorage: async (
    expected: string,
  ): Promise<{ path: string; removed: string[]; bytes: number }> => {
    const response = await fetch(apiUrl('/api/storage/cleanup'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ confirm: true, path: expected }),
    });
    const data = (await response.json()) as {
      path?: string;
      removed?: string[];
      bytes?: number;
      error?: string;
    };
    if (!response.ok) throw new Error(data.error ?? `cleanup failed: ${response.status}`);
    return { path: data.path ?? expected, removed: data.removed ?? [], bytes: data.bytes ?? 0 };
  },

  /** Only called when someone presses the button; never on a timer. */
  checkForUpdate: () => getJson<UpdateCheck>('/api/update/check'),

  probeOnvif: async (body: {
    host: string;
    port?: number;
    username?: string;
    password?: string;
  }): Promise<ProbeResult> => {
    const response = await fetch(apiUrl('/api/plugins/discover-onvif/probe'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = (await response.json()) as ProbeResult & { error?: string };
    if (!response.ok) throw new Error(data.error ?? `probe failed: ${response.status}`);
    return data;
  },

  discoverOnvif: () =>
    getJson<{ devices: DiscoveredDevice[]; note?: string }>(
      '/api/plugins/discover-onvif/discover',
    ),

  addCamera: async (camera: SuggestedCamera): Promise<{ restartRequired: boolean }> => {
    const response = await fetch(apiUrl('/api/cameras'), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        id: camera.id,
        name: camera.name,
        options: camera.options,
        secrets: camera.secrets,
      }),
    });
    const data = (await response.json()) as { restartRequired?: boolean; error?: string };
    if (!response.ok) throw new Error(data.error ?? `could not add camera: ${response.status}`);
    return { restartRequired: data.restartRequired ?? true };
  },

  snapshotUrl: (cameraId: string) => apiUrl(`/api/cameras/${cameraId}/snapshot.jpg?t=${Date.now()}`),
  streamUrl: (cameraId: string, fps = 4) => apiUrl(`/api/cameras/${cameraId}/stream.mjpeg?fps=${fps}`),
  eventSnapshotUrl: (eventId: string) => apiUrl(`/api/events/${eventId}/snapshot.jpg`),
};

/** Poll an async value on an interval, with the in-flight request cancelled on
 *  unmount so a slow response cannot set state on a dead component. */
export function usePolled<T>(
  loader: () => Promise<T>,
  intervalMs: number,
): { data?: T; error?: string; reload: () => void } {
  const [data, setData] = useState<T>();
  const [error, setError] = useState<string>();
  const alive = useRef(true);
  const loaderRef = useRef(loader);
  loaderRef.current = loader;

  const run = useCallback(async () => {
    try {
      const value = await loaderRef.current();
      if (alive.current) {
        setData(value);
        setError(undefined);
      }
    } catch (err) {
      if (alive.current) setError((err as Error).message);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void run();
    const timer = setInterval(() => void run(), intervalMs);
    return () => {
      alive.current = false;
      clearInterval(timer);
    };
  }, [run, intervalMs]);

  return { data, error, reload: () => void run() };
}

type SocketMessage =
  | { event: 'hello'; payload: { cameras: CameraSummary[]; recent: DetectionEvent[] } }
  | { event: 'camera.state'; payload: { cameraId: string; status: CameraSummary['status']; message?: string } }
  | { event: 'camera.motion'; payload: { cameraId: string; motion: boolean; magnitude: number } }
  | { event: 'event.new' | 'event.update' | 'event.end'; payload: DetectionEvent }
  | { event: 'face.recognised'; payload: FaceSighting }
  | { event: 'log'; payload: LogLine }
  | { event: string; payload: unknown };

export interface LiveState {
  connected: boolean;
  cameras: Map<string, Partial<CameraSummary>>;
  events: DetectionEvent[];
  logs: LogLine[];
  /** Drop an event from the live list, once the server has deleted it. The
   *  server sends nothing when an event is removed — there is no such message
   *  — so the list would otherwise keep showing it until the page reloads. */
  forget: (eventId: string) => void;
}

const MAX_LIVE_EVENTS = 100;
const MAX_LOG_LINES = 200;

/**
 * Subscribe to the server's event stream.
 *
 * Reconnects on its own, because the dev server restarts constantly and a
 * dashboard that needs a manual refresh to come back to life is worse than no
 * live updates at all.
 */
export function useLiveFeed(): LiveState {
  const [connected, setConnected] = useState(false);
  const [cameras, setCameras] = useState<Map<string, Partial<CameraSummary>>>(new Map());
  const [events, setEvents] = useState<DetectionEvent[]>([]);
  const [logs, setLogs] = useState<LogLine[]>([]);

  useEffect(() => {
    let socket: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let closed = false;

    const connect = (): void => {
      // Relative to the page for the same reason the API calls are, and the
      // scheme follows the page's: an ingress served over https needs wss.
      const url = new URL(apiUrl('/ws'));
      url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(url);

      socket.onopen = () => setConnected(true);
      socket.onclose = () => {
        setConnected(false);
        if (!closed) retry = setTimeout(connect, 2_000);
      };
      socket.onerror = () => socket?.close();

      socket.onmessage = (raw) => {
        let message: SocketMessage;
        try {
          message = JSON.parse(raw.data as string) as SocketMessage;
        } catch {
          return;
        }

        switch (message.event) {
          case 'hello': {
            const payload = message.payload as { cameras: CameraSummary[]; recent: DetectionEvent[] };
            setCameras(new Map(payload.cameras.map((c) => [c.id, c])));
            setEvents(payload.recent);
            break;
          }
          case 'camera.state':
          case 'camera.motion': {
            const payload = message.payload as { cameraId: string } & Partial<CameraSummary>;
            setCameras((prev) => {
              const next = new Map(prev);
              next.set(payload.cameraId, { ...next.get(payload.cameraId), ...payload });
              return next;
            });
            break;
          }
          case 'event.new': {
            const event = message.payload as DetectionEvent;
            setEvents((prev) => [event, ...prev].slice(0, MAX_LIVE_EVENTS));
            break;
          }
          case 'event.update':
          case 'event.end': {
            const event = message.payload as DetectionEvent;
            setEvents((prev) => {
              const index = prev.findIndex((e) => e.id === event.id);
              if (index === -1) return [event, ...prev].slice(0, MAX_LIVE_EVENTS);
              const next = [...prev];
              // Merge rather than replace: an 'end' payload may not carry the
              // snapshot flag yet, and we do not want to lose what we already knew.
              next[index] = { ...next[index], ...event };
              return next;
            });
            break;
          }
          // The name, landing on a row that is usually already on screen.
          case 'face.recognised': {
            const sighting = message.payload as FaceSighting;
            setEvents((prev) => {
              const index = prev.findIndex((e) => e.id === sighting.eventId);
              if (index === -1) return prev;
              const next = [...prev];
              next[index] = {
                ...next[index],
                personName: sighting.name,
                personScore: sighting.similarity,
              };
              return next;
            });
            break;
          }
          case 'log': {
            const line = message.payload as LogLine;
            setLogs((prev) => [line, ...prev].slice(0, MAX_LOG_LINES));
            break;
          }
          default:
            break;
        }
      };
    };

    connect();
    return () => {
      closed = true;
      if (retry) clearTimeout(retry);
      socket?.close();
    };
  }, []);

  const forget = useCallback((eventId: string) => {
    setEvents((prev) => prev.filter((event) => event.id !== eventId));
  }, []);

  return { connected, cameras, events, logs, forget };
}

/** "3 minutes ago", for event timestamps. Absolute times are noise in a feed
 *  that updates while you watch it. */
export function relativeTime(at: number): string {
  const seconds = Math.round((Date.now() - at) / 1000);
  if (seconds < 5) return 'just now';
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return new Date(at).toLocaleString();
}

export function formatClock(at: number): string {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
