import { step, type Fired } from './protocol.js';

/**
 * A websocket to Home Assistant that keeps itself up.
 *
 * Magpie runs as an add-on, so there is no token for anybody to create: the
 * Supervisor puts one in the environment and proxies the core API at a fixed
 * address. That is the whole reason this is worth doing — the camera's own
 * detections become available with no setup beyond naming the sensors.
 */

const RETRY_MS = 5_000;
const RETRY_MAX_MS = 60_000;
/** Home Assistant pings; if nothing arrives at all, the socket is wedged. */
const SILENCE_MS = 120_000;

export interface ConnectionOptions {
  url: string;
  token: string;
  entityIds: string[];
  onFired: (fired: Fired) => void;
  onReady: () => void;
  onProblem: (why: string) => void;
}

export class HaConnection {
  private socket?: WebSocket;
  private retryMs = RETRY_MS;
  private timer?: NodeJS.Timeout;
  private watchdog?: NodeJS.Timeout;
  private stopped = false;

  constructor(private readonly opts: ConnectionOptions) {}

  start(): void {
    if (this.stopped || this.socket) return;

    let socket: WebSocket;
    try {
      socket = new WebSocket(this.opts.url);
    } catch (err) {
      this.retry(`could not open a socket: ${(err as Error).message}`);
      return;
    }
    this.socket = socket;
    this.watch();

    socket.addEventListener('message', (event) => {
      this.watch();
      let parsed: unknown;
      try {
        parsed = JSON.parse(String((event as MessageEvent).data));
      } catch {
        return;
      }
      this.handle(parsed);
    });

    socket.addEventListener('error', () => {
      // The close handler does the reconnecting; an error on its own says
      // nothing useful that close will not say again.
    });

    socket.addEventListener('close', () => {
      if (this.socket === socket) this.socket = undefined;
      this.retry('the connection closed');
    });
  }

  private handle(message: unknown): void {
    const outcome = step(message, { token: this.opts.token, entityIds: this.opts.entityIds });

    if ('send' in outcome) {
      this.socket?.send(JSON.stringify(outcome.send));
      return;
    }
    if ('ready' in outcome) {
      // Only now is the backoff genuinely earned: a socket that opens and is
      // then refused should not be treated as a healthy connection.
      this.retryMs = RETRY_MS;
      this.opts.onReady();
      return;
    }
    if ('failed' in outcome) {
      this.opts.onProblem(outcome.failed);
      this.socket?.close();
      return;
    }
    if ('fired' in outcome) this.opts.onFired(outcome.fired);
  }

  /** Reconnect if the socket goes quiet without closing. */
  private watch(): void {
    if (this.watchdog) clearTimeout(this.watchdog);
    if (this.stopped) return;
    this.watchdog = setTimeout(() => {
      this.opts.onProblem(`nothing heard in ${SILENCE_MS / 1000}s, reconnecting`);
      this.socket?.close();
    }, SILENCE_MS);
    this.watchdog.unref?.();
  }

  private retry(why: string): void {
    if (this.stopped || this.timer) return;
    this.opts.onProblem(`${why}, retrying in ${Math.round(this.retryMs / 1000)}s`);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.start();
    }, this.retryMs);
    this.timer.unref?.();
    this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    if (this.watchdog) clearTimeout(this.watchdog);
    this.timer = undefined;
    this.watchdog = undefined;
    const socket = this.socket;
    this.socket = undefined;
    socket?.close();
  }
}
