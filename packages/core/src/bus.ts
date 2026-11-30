import type { MagpieEventName, MagpieEvents } from '@magpie/sdk';

type Handler<K extends MagpieEventName> = (payload: MagpieEvents[K]) => void;

/**
 * The single typed event bus.
 *
 * Deliberately not Node's EventEmitter: this one is typed end to end, so a
 * plugin that subscribes to 'event.new' gets a DetectionEvent and a typo in an
 * event name is a compile error rather than a handler that silently never
 * fires. Every integration — MQTT, HomeKit, the web UI — hangs off this, which
 * means there is exactly one place to look when wiring up a new one.
 */
export class EventBus {
  private handlers = new Map<MagpieEventName, Set<Handler<never>>>();

  on<K extends MagpieEventName>(event: K, handler: Handler<K>): () => void {
    let set = this.handlers.get(event);
    if (!set) {
      set = new Set();
      this.handlers.set(event, set);
    }
    set.add(handler as Handler<never>);
    return () => {
      set?.delete(handler as Handler<never>);
    };
  }

  emit<K extends MagpieEventName>(event: K, payload: MagpieEvents[K]): void {
    const set = this.handlers.get(event);
    if (!set) return;
    // Copy before iterating: a handler that unsubscribes itself would
    // otherwise mutate the set mid-iteration.
    for (const handler of [...set]) {
      try {
        (handler as Handler<K>)(payload);
      } catch (err) {
        // One misbehaving subscriber must not stop the others from being
        // notified, and must not take the process down. Reported via console
        // directly to avoid recursing through the 'log' event.
        console.error(`[bus] handler for "${event}" threw:`, err);
      }
    }
  }

  listenerCount(event: MagpieEventName): number {
    return this.handlers.get(event)?.size ?? 0;
  }
}
