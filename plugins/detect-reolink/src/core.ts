/**
 * Talking back to Home Assistant, over its REST API rather than the socket.
 *
 * The socket in `connection.ts` is a one-way street on purpose: it subscribes
 * to a trigger and reads what arrives, and adding request/response
 * correlation to it to turn a light on would mean a second state machine in
 * the one file whose failures are already the hardest to see.
 *
 * REST instead, for three reasons. It is a request and an answer with nothing
 * to correlate. The Supervisor proxies it at the same address and accepts the
 * same token, so there is still nothing for anybody to paste in. And it works
 * when the socket is down — which matters, because the NVR poller exists
 * precisely for the times the socket path has gone quiet, and a floodlight
 * that only works when the socket works would be dark exactly then.
 */

import type { Logger } from '@magpie/sdk';

export interface CoreOptions {
  /** Base of Home Assistant's API. The Supervisor proxy, unless overridden
   *  for development against a Home Assistant elsewhere. */
  baseUrl?: string;
  token: string;
  log: Logger;
  /** Mostly for tests, which have no business making real requests. */
  fetch?: typeof fetch;
}

const DEFAULT_BASE = 'http://supervisor/core/api';

/** How long to wait on Home Assistant before giving up. Short: this is on the
 *  path of a person walking up a drive, and a light that comes on ten seconds
 *  late is worse than useless — they have already gone past. */
const TIMEOUT_MS = 4000;

export class HaCore {
  private readonly base: string;
  private readonly token: string;
  private readonly log: Logger;
  private readonly http: typeof fetch;

  constructor(opts: CoreOptions) {
    this.base = (opts.baseUrl ?? DEFAULT_BASE).replace(/\/$/, '');
    this.token = opts.token;
    this.log = opts.log;
    this.http = opts.fetch ?? fetch;
  }

  /** What Home Assistant currently thinks an entity is, or undefined if it
   *  cannot say. Undefined is not "off": callers have to decide for
   *  themselves what to do when the answer is unknown, and the two are
   *  different decisions. */
  async stateOf(entityId: string): Promise<string | undefined> {
    const body = await this.request<{ state?: unknown }>(
      'GET',
      `/states/${encodeURIComponent(entityId)}`,
    );
    return typeof body?.state === 'string' ? body.state : undefined;
  }

  /** Call a service on one entity. True when Home Assistant accepted it. */
  async callService(domain: string, service: string, entityId: string): Promise<boolean> {
    const body = await this.request(`POST`, `/services/${domain}/${service}`, {
      entity_id: entityId,
    });
    return body !== undefined;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    payload?: unknown,
  ): Promise<T | undefined> {
    const timer = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await this.http(`${this.base}${path}`, {
        method,
        signal: timer,
        headers: {
          authorization: `Bearer ${this.token}`,
          ...(payload === undefined ? {} : { 'content-type': 'application/json' }),
        },
        body: payload === undefined ? undefined : JSON.stringify(payload),
      });
      if (!response.ok) {
        this.log.debug(`Home Assistant answered ${response.status} to ${method} ${path}`);
        return undefined;
      }
      // A service call answers with a list of the states it changed, which may
      // legitimately be empty, and an empty body is not a failure.
      const text = await response.text();
      if (!text.trim()) return {} as T;
      return JSON.parse(text) as T;
    } catch (err) {
      this.log.debug(`could not reach Home Assistant for ${path}: ${(err as Error).message}`);
      return undefined;
    }
  }
}
