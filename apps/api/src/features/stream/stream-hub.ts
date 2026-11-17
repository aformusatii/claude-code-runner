import type { SessionView } from '@app/shared';
import type { Context } from 'hono';
import { type SSEStreamingApi, streamSSE } from 'hono/streaming';
import type { Bus, BusEventName, BusPayloads } from '../../engine/bus.ts';
import type { Service } from '../../engine/service.ts';
import { tooManyStreams } from '../../lib/errors.ts';

type Queued = { kind: 'event'; name: BusEventName; payload: BusPayloads[BusEventName] } | { kind: 'ping' };

/**
 * Keeps the open SSE connections, caps them, and closes them on shutdown.
 *
 * Browsers cannot send an Authorization header with EventSource, so the app
 * reads this with fetch(). The token is never accepted in a query string.
 */
export function createStreamHub({
  bus,
  service,
  maxStreams = 20,
}: {
  bus: Bus;
  service: Service;
  maxStreams?: number;
}) {
  const streams = new Set<SSEStreamingApi>();

  return {
    activeCount: () => streams.size,

    handle(c: Context) {
      if (streams.size >= maxStreams) throw tooManyStreams(maxStreams);
      c.header('Content-Type', 'text/event-stream');
      c.header('Cache-Control', 'no-cache, no-transform');
      // nginx buffers proxied responses by default, which would break liveness.
      c.header('X-Accel-Buffering', 'no');

      return streamSSE(c, async (stream) => {
        streams.add(stream);

        const queue: Queued[] = [];
        let wake: (() => void) | null = null;
        let closed = false;
        const wakeUp = () => {
          const resolve = wake;
          wake = null;
          resolve?.();
        };
        const enqueue = (item: Queued) => {
          // Bound the queue: a phone that stops reading must never make the
          // server grow memory without limit.
          if (queue.length >= 500) {
            closed = true;
            stream.abort();
            wakeUp();
            return;
          }
          queue.push(item);
          wakeUp();
        };

        const offSession = bus.on('session', (payload) =>
          enqueue({ kind: 'event', name: 'session', payload }),
        );
        const offDeleted = bus.on('session_deleted', (payload) =>
          enqueue({ kind: 'event', name: 'session_deleted', payload }),
        );
        const offEvent = bus.on('event', (payload) => enqueue({ kind: 'event', name: 'event', payload }));
        const offPrompt = bus.on('prompt', (payload) => enqueue({ kind: 'event', name: 'prompt', payload }));
        const offClosed = bus.on('prompt_closed', (payload) =>
          enqueue({ kind: 'event', name: 'prompt_closed', payload }),
        );
        const offTurn = bus.on('turn_done', (payload) =>
          enqueue({ kind: 'event', name: 'turn_done', payload }),
        );
        const offFailed = bus.on('failed', (payload) => enqueue({ kind: 'event', name: 'failed', payload }));

        let ping: NodeJS.Timeout | undefined;
        const cleanup = () => {
          if (closed && !streams.has(stream)) return;
          closed = true;
          streams.delete(stream);
          offSession();
          offDeleted();
          offEvent();
          offPrompt();
          offClosed();
          offTurn();
          offFailed();
          if (ping) clearInterval(ping);
          wakeUp();
        };

        ping = setInterval(() => enqueue({ kind: 'ping' }), 20_000);
        stream.onAbort(cleanup);

        // `hello` gives the client the whole state, so "load" and "listen"
        // never race. A reconnect gets a fresh hello and then re-reads the
        // open session's events with after=<last seq>.
        const hello = {
          sessions: service.listSessions() as SessionView[],
          prompts: service.listPrompts(),
          health: service.health(),
        };
        await stream.writeSSE({ event: 'hello', data: JSON.stringify(hello) });

        try {
          while (!closed && !stream.aborted) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
            }
            while (!closed && !stream.aborted && queue.length > 0) {
              const item = queue.shift()!;
              if (item.kind === 'ping') {
                // A comment keeps proxies and phones from dropping an idle stream.
                await stream.write(': ping\n\n');
              } else {
                await stream.writeSSE({ event: item.name, data: JSON.stringify(item.payload) });
              }
            }
          }
        } catch {
          // A disconnected phone is normal; the cleanup below unsubscribes.
        } finally {
          cleanup();
        }
      });
    },

    closeAll(): void {
      for (const stream of [...streams]) stream.abort();
      streams.clear();
    },
  };
}

export type StreamHub = ReturnType<typeof createStreamHub>;
