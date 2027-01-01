import {
  labelForKind,
  parseAiState,
  parseLogin,
  type AiState,
  type NvrAuth,
  type NvrTarget,
} from './nvr.js';

/**
 * Asking the NVR, over and over, what its AI can see.
 *
 * The HTTP is here and the parsing is in nvr.ts, so the awkward part is
 * testable without a camera and this part stays short enough to read.
 */

/** How often to ask. A second is well inside the time a person is in shot. */
export const DEFAULT_POLL_MS = 1_000;

/** How long to wait on one request before giving up on it. */
const REQUEST_MS = 4_000;

/**
 * How long to stay quiet about repeated failures.
 *
 * An NVR that is rebooting, or a password that is wrong, would otherwise
 * write a line a second for ever and bury everything else in the log.
 */
const COMPLAIN_EVERY = 60;

export interface PollerOpts {
  auth: NvrAuth;
  targets: NvrTarget[];
  pollMs?: number;
  /** A kind started or stopped alarming on a channel. */
  onChange: (cameraId: string, label: string, on: boolean, at: number) => void;
  onProblem: (why: string) => void;
  onReady: (what: string) => void;
  fetcher?: typeof fetch;
}

export class NvrPoller {
  private timer: NodeJS.Timeout | undefined;
  private token: { token: string; expiresAt: number } | undefined;
  private stopped = false;
  private failures = 0;
  /** Last seen alarm state, keyed `cameraId\u0000label`, so only edges fire. */
  private last = new Map<string, boolean>();

  constructor(private readonly opts: PollerOpts) {}

  private get base(): string {
    const { host, port, https } = this.opts.auth;
    const scheme = https ? 'https' : 'http';
    const suffix = port ? `:${port}` : '';
    return `${scheme}://${host}${suffix}/cgi-bin/api.cgi`;
  }

  private get fetcher(): typeof fetch {
    return this.opts.fetcher ?? fetch;
  }

  /**
   * One call to the NVR.
   *
   * The token rides in the query string because that is where Reolink looks
   * for it; the password never does — it goes in the body of the login
   * call and nowhere else, so it cannot end up in a proxy log or an error
   * message built from a URL.
   */
  private async call(cmd: string, body: unknown, withToken = true): Promise<unknown> {
    const query = new URLSearchParams({ cmd });
    if (withToken && this.token) query.set('token', this.token.token);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_MS);
    try {
      const response = await this.fetcher(`${this.base}?${query.toString()}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return await response.json();
    } finally {
      clearTimeout(timer);
    }
  }

  private async ensureToken(): Promise<void> {
    if (this.token && this.token.expiresAt > Date.now()) return;
    const body = [
      {
        cmd: 'Login',
        param: {
          User: {
            userName: this.opts.auth.username,
            password: this.opts.auth.password,
          },
        },
      },
    ];
    const parsed = parseLogin(await this.call('Login', body, false));
    if (!parsed) throw new Error('the NVR refused the login');
    this.token = parsed;
  }

  private async aiState(channel: number): Promise<AiState | undefined> {
    const body = [{ cmd: 'GetAiState', action: 0, param: { channel } }];
    return parseAiState(await this.call('GetAiState', body));
  }

  /** One sweep of every channel. */
  private async sweep(): Promise<void> {
    await this.ensureToken();

    const at = Date.now();
    for (const target of this.opts.targets) {
      const state = await this.aiState(target.channel);
      if (!state) continue;

      for (const [kind, on] of state.alarms) {
        const label = labelForKind(kind);
        if (!label) continue;
        const key = `${target.cameraId}\u0000${label}`;
        const was = this.last.get(key);
        if (was === on) continue;
        this.last.set(key, on);
        // Nothing is announced on the first sweep: an NVR that happens to
        // be alarming when Magpie starts is reporting something that began
        // before Magpie could have seen it, and firing on it produces an
        // event whose frames do not exist.
        if (was === undefined && on) continue;
        this.opts.onChange(target.cameraId, label, on, at);
      }
    }
  }

  start(): void {
    this.stopped = false;
    const tick = async (): Promise<void> => {
      if (this.stopped) return;
      try {
        await this.sweep();
        if (this.failures) {
          this.opts.onReady(`the NVR is answering again after ${this.failures} failure(s)`);
          this.failures = 0;
        }
      } catch (err) {
        // The token is the likeliest thing to have gone stale, and throwing
        // it away costs one extra login rather than a silent dead poller.
        this.token = undefined;
        if (this.failures % COMPLAIN_EVERY === 0) {
          this.opts.onProblem(`${(err as Error).message}`);
        }
        this.failures += 1;
      }
      if (!this.stopped) {
        this.timer = setTimeout(() => void tick(), this.opts.pollMs ?? DEFAULT_POLL_MS);
        this.timer.unref?.();
      }
    };
    void tick();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.token = undefined;
    this.last.clear();
  }
}
