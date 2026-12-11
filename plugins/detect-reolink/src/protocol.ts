/**
 * The Home Assistant websocket conversation, with no socket in it.
 *
 * Kept transport-free so the handshake can be tested without standing up a
 * server. The handshake is the part that goes wrong — a token that is not
 * accepted, a subscription that is never confirmed — and those are exactly
 * the failures that otherwise show up only as "no events, no errors".
 */

export interface Fired {
  entityId: string;
  /** True when the sensor turned on, false when it cleared. Both are wanted:
   *  the first opens an event and the second closes it, which is what gives
   *  the event a real duration instead of leaving it open for ever. */
  on: boolean;
  /** Epoch ms, taken from Home Assistant's own timestamp rather than ours:
   *  it is when the camera said so, not when this process got around to it. */
  at: number;
}

export type Step =
  | { send: unknown }
  | { fired: Fired }
  | { ready: true }
  | { failed: string }
  | { ignore: true };

const SUBSCRIPTION_ID = 1;

/**
 * Advance the conversation by one message.
 *
 * Home Assistant speaks first (`auth_required`), so there is nothing to send
 * until it does.
 */
export function step(message: unknown, opts: { token: string; entityIds: string[] }): Step {
  if (typeof message !== 'object' || message === null) return { ignore: true };
  const msg = message as Record<string, unknown>;

  switch (msg.type) {
    case 'auth_required':
      return { send: { type: 'auth', access_token: opts.token } };

    case 'auth_invalid':
      return {
        failed: typeof msg.message === 'string' ? msg.message : 'the token was not accepted',
      };

    case 'auth_ok':
      // A state trigger rather than a firehose of state_changed: the cameras
      // are a handful of entities in a house that may have hundreds, and
      // there is no reason to wake this process for a light switch. No `to`
      // filter, because the clearing edge is wanted as well as the firing
      // one.
      return {
        send: {
          id: SUBSCRIPTION_ID,
          type: 'subscribe_trigger',
          trigger: { platform: 'state', entity_id: opts.entityIds },
        },
      };

    case 'result':
      if (msg.id !== SUBSCRIPTION_ID) return { ignore: true };
      if (msg.success === true) return { ready: true };
      return { failed: describeError(msg.error) };

    case 'event': {
      const fired = readTrigger(msg.event);
      return fired ? { fired } : { ignore: true };
    }

    default:
      return { ignore: true };
  }
}

function describeError(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const message = (error as Record<string, unknown>).message;
    if (typeof message === 'string') return message;
  }
  return 'the subscription was refused';
}

/** Dig the entity and its timestamp out of a trigger event. */
function readTrigger(event: unknown): Fired | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const variables = (event as Record<string, unknown>).variables;
  if (typeof variables !== 'object' || variables === null) return undefined;
  const trigger = (variables as Record<string, unknown>).trigger;
  if (typeof trigger !== 'object' || trigger === null) return undefined;

  const entityId = (trigger as Record<string, unknown>).entity_id;
  if (typeof entityId !== 'string') return undefined;

  const toState = (trigger as Record<string, unknown>).to_state;
  const state = typeof toState === 'object' && toState !== null
    ? (toState as Record<string, unknown>)
    : undefined;

  // Anything that is neither on nor off — "unavailable" when the camera
  // drops off the network — is not news about a person, so it is dropped
  // rather than read as the sensor clearing.
  const value = state?.state;
  if (value !== 'on' && value !== 'off') return undefined;

  return { entityId, on: value === 'on', at: readWhen(state?.last_changed) };
}

/**
 * Home Assistant's timestamp, falling back to now.
 *
 * Worth preferring over the local clock because it is the moment the camera
 * reported, and everything downstream lines a held frame up against it.
 */
function readWhen(value: unknown): number {
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return Date.now();
}
