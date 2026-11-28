import type { Prompt, PromptOutcome, SessionEvent, SessionView } from '@app/shared';

/**
 * One typed in-process emitter. The engine publishes; the webhook, SSE and
 * (later) MCP task notifications subscribe. A subscriber that throws is
 * logged, never allowed to affect a session.
 */
export type BusPayloads = {
  session: SessionView;
  session_deleted: { sessionId: string };
  event: { sessionId: string; event: SessionEvent };
  prompt: { session: SessionView; prompt: Prompt };
  prompt_closed: { sessionId: string; promptId: string; outcome: PromptOutcome };
  turn_done: SessionView;
  failed: SessionView;
};

export type BusEventName = keyof BusPayloads;
export type BusHandler<K extends BusEventName> = (payload: BusPayloads[K]) => void;

export type Bus = {
  emit<K extends BusEventName>(type: K, payload: BusPayloads[K]): void;
  on<K extends BusEventName>(type: K, handler: BusHandler<K>): () => void;
  /** Number of listeners, for the "no listener leak" tests. */
  listenerCount(): number;
};

export function createBus(): Bus {
  const listeners = new Map<BusEventName, Set<(payload: never) => void>>();

  return {
    emit(type, payload) {
      const handlers = listeners.get(type);
      if (!handlers) return;
      for (const handler of [...handlers]) {
        try {
          (handler as (value: typeof payload) => void)(payload);
        } catch (error) {
          // A broken subscriber must never break the session.
          console.error(`bus subscriber for ${type} failed:`, error);
        }
      }
    },

    on(type, handler) {
      let handlers = listeners.get(type);
      if (!handlers) {
        handlers = new Set();
        listeners.set(type, handlers);
      }
      handlers.add(handler as (payload: never) => void);
      return () => {
        handlers?.delete(handler as (payload: never) => void);
        if (handlers?.size === 0) listeners.delete(type);
      };
    },

    listenerCount() {
      let total = 0;
      for (const handlers of listeners.values()) total += handlers.size;
      return total;
    },
  };
}
