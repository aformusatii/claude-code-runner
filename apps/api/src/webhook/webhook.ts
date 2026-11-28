import type { Prompt, PromptOutcome, SessionView } from '@app/shared';
import type { Bus } from '../engine/bus.ts';

export type WebhookPayload =
  | { event: 'prompt'; session: SessionView; prompt: Prompt }
  | { event: 'turn_done' | 'failed'; session: SessionView }
  | { event: 'prompt_closed'; session: SessionView; promptId: string; outcome: PromptOutcome };

const RETRY_DELAYS_MS = [1_000, 5_000, 20_000];

/**
 * Subscribes to the event bus and POSTs each event to WEBHOOK_URL, retrying a
 * few times. Fire and forget: a receiver that is down never blocks Claude,
 * and the API still has everything.
 */
export function attachWebhook({
  bus,
  url,
  token,
  lookupSession,
  fetchFn = fetch,
}: {
  bus: Bus;
  url: string | undefined;
  token: string | undefined;
  lookupSession: (id: string) => SessionView | undefined;
  fetchFn?: typeof fetch;
}): () => void {
  if (!url) return () => {};

  const send = (payload: WebhookPayload) => {
    const body = JSON.stringify(payload);
    void (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          const response = await fetchFn(url, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              ...(token ? { authorization: `Bearer ${token}` } : {}),
            },
            body,
            signal: AbortSignal.timeout(5_000),
          });
          if (response.ok) return;
          throw new Error(`HTTP ${response.status}`);
        } catch (error) {
          const delay = RETRY_DELAYS_MS[attempt];
          if (delay === undefined) {
            console.warn(
              `webhook ${payload.event} for ${payload.session.id} failed: ${error instanceof Error ? error.message : error}`,
            );
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
      }
    })();
  };

  const offPrompt = bus.on('prompt', ({ session, prompt }) => send({ event: 'prompt', session, prompt }));
  const offDone = bus.on('turn_done', (session) => send({ event: 'turn_done', session }));
  const offFailed = bus.on('failed', (session) => send({ event: 'failed', session }));
  const offClosed = bus.on('prompt_closed', ({ sessionId, promptId, outcome }) => {
    // The voice assistant may have announced this question; tell it to drop it.
    const session = lookupSession(sessionId);
    if (session) send({ event: 'prompt_closed', session, promptId, outcome });
  });

  return () => {
    offPrompt();
    offDone();
    offFailed();
    offClosed();
  };
}
