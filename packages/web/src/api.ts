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
  zones: string[];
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
  hasClip: boolean;
  hasSnapshot: boolean;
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
  cameras: CameraSummary[];
  plugins: string[];
  devices: Array<{ id: string; name: string; interfaces: string[]; pluginId?: string }>;
  store: { events: number; segments: number; oldestEvent?: number };
}

async function getJson<T>(path: string): Promise<T> {
  const response = await fetch(path);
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
  saveZones: async (cameraId: string, zones: Zone[]): Promise<void> => {
    const response = await fetch(`/api/cameras/${cameraId}/zones`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ zones }),
    });
    if (!response.ok) {
      const detail = await response.text().catch(() => '');
      throw new Error(`could not save zones: ${response.status} ${detail}`);
    }
  },
  snapshotUrl: (cameraId: string) => `/api/cameras/${cameraId}/snapshot.jpg?t=${Date.now()}`,
  streamUrl: (cameraId: string, fps = 4) => `/api/cameras/${cameraId}/stream.mjpeg?fps=${fps}`,
  eventSnapshotUrl: (eventId: string) => `/api/events/${eventId}/snapshot.jpg`,
  eventClipUrl: (eventId: string) => `/api/events/${eventId}/clip.mp4`,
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
  | { event: 'log'; payload: LogLine }
  | { event: string; payload: unknown };

export interface LiveState {
  connected: boolean;
  cameras: Map<string, Partial<CameraSummary>>;
  events: DetectionEvent[];
  logs: LogLine[];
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
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      socket = new WebSocket(`${protocol}//${location.host}/ws`);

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
              // clip flag yet, and we do not want to lose what we already knew.
              next[index] = { ...next[index], ...event };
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

  return { connected, cameras, events, logs };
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
