import { isStreamEventName, type Prompt, type PromptOutcome, parseStreamPayload } from '@app/shared';
import { useQueryClient } from '@tanstack/react-query';
import { createContext, type ReactNode, useCallback, useContext, useEffect, useRef, useState } from 'react';
import { toast } from 'sonner';
import { useConnection } from '@/features/connect/connection.tsx';
import { getApiToken } from '@/lib/api-client.ts';
import { createSseParser } from '@/lib/sse-parser.ts';
import { applyStreamPayload } from './cache.ts';

export type StreamStatus = 'connecting' | 'live' | 'reconnecting' | 'offline';

export type PromptClosedNotice = {
  sessionId: string;
  promptId: string;
  outcome: PromptOutcome;
  at: number;
};

type StreamValue = {
  status: StreamStatus;
  /** Increments on every hello, so screens can refetch after a reconnect. */
  generation: number;
  lastPrompt: { sessionId: string; project: string; prompt: Prompt; at: number } | null;
  lastPromptClosed: PromptClosedNotice | null;
  restart: () => void;
};

const StreamContext = createContext<StreamValue | null>(null);

const BACKOFF_MS = [1_000, 2_000, 5_000, 10_000];

/**
 * One `/api/stream` connection. It writes events straight into the query
 * cache; nothing else stores server state. Browsers cannot put an
 * Authorization header on EventSource, so this uses fetch + a line parser.
 */
export function StreamProvider({ children }: { children: ReactNode }) {
  const queryClient = useQueryClient();
  const { status: connectionStatus, reject } = useConnection();
  const [status, setStatus] = useState<StreamStatus>('connecting');
  const [generation, setGeneration] = useState(0);
  const [lastPrompt, setLastPrompt] = useState<StreamValue['lastPrompt']>(null);
  const [lastPromptClosed, setLastPromptClosed] = useState<PromptClosedNotice | null>(null);
  const [nonce, setNonce] = useState(0);
  const statusRef = useRef<StreamStatus>('connecting');
  const restart = useCallback(() => setNonce((value) => value + 1), []);

  useEffect(() => {
    statusRef.current = status;
  }, [status]);

  useEffect(() => {
    // `nonce` is the manual restart trigger; reading it keeps the dependency
    // honest without adding another state variable.
    void nonce;
    if (connectionStatus !== 'connected') return;
    let disposed = false;
    let controller: AbortController | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let hiddenAt = 0;
    let loginNotified = false;

    const schedule = () => {
      if (disposed) return;
      const delay = BACKOFF_MS[Math.min(attempt, BACKOFF_MS.length - 1)] ?? 10_000;
      attempt += 1;
      if (attempt > 2 || !navigator.onLine) setStatus('offline');
      else setStatus('reconnecting');
      retryTimer = setTimeout(() => void connect(), delay);
    };

    const connect = async () => {
      if (disposed) return;
      controller?.abort();
      controller = new AbortController();
      setStatus((previous) => (previous === 'live' ? 'reconnecting' : 'connecting'));

      const token = getApiToken();
      let response: Response;
      try {
        response = await fetch(`${import.meta.env.BASE_URL.replace(/\/$/, '')}/api/stream`, {
          headers: {
            Accept: 'text/event-stream',
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          },
          cache: 'no-store',
          signal: controller.signal,
        });
      } catch {
        if (!disposed) schedule();
        return;
      }

      if (response.status === 401) {
        reject();
        return;
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (!response.ok || !contentType.includes('text/event-stream')) {
        if (contentType.includes('text/html') || response.ok) {
          setStatus('offline');
          if (!loginNotified) {
            loginNotified = true;
            toast.error("The runner's address answered with a login page.", {
              description: 'Reload the page to sign in again.',
              duration: Number.POSITIVE_INFINITY,
            });
          }
        }
        schedule();
        return;
      }

      if (!response.body) {
        schedule();
        return;
      }

      setStatus('live');
      attempt = 0;
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      const parser = createSseParser((message) => {
        if (!isStreamEventName(message.event)) return;
        let data: unknown;
        try {
          data = JSON.parse(message.data);
        } catch {
          return;
        }
        const payload = parseStreamPayload(message.event, data);
        if (payload === null) return;
        applyStreamPayload(queryClient, message.event, payload);

        if (message.event === 'hello') {
          setGeneration((value) => value + 1);
        } else if (message.event === 'prompt_closed') {
          const closed = payload as { sessionId: string; promptId: string; outcome: PromptOutcome };
          setLastPromptClosed({ ...closed, at: Date.now() });
        } else if (message.event === 'prompt') {
          const opened = payload as { session: { id: string; project: string }; prompt: Prompt };
          setLastPrompt({
            sessionId: opened.session.id,
            project: opened.session.project,
            prompt: opened.prompt,
            at: Date.now(),
          });
        }
      });

      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          parser.push(decoder.decode(value, { stream: true }));
        }
        parser.end();
      } catch {
        // A dropped phone connection is normal; reconnect with backoff.
      }

      if (!disposed) schedule();
    };

    const onVisibility = () => {
      if (document.visibilityState === 'hidden') {
        hiddenAt = Date.now();
        return;
      }
      // Phones silently kill background connections; reconnect on return.
      if (hiddenAt > 0 && Date.now() - hiddenAt > 5_000) restart();
    };
    const onOnline = () => restart();

    void connect();
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', onOnline);

    return () => {
      disposed = true;
      controller?.abort();
      if (retryTimer) clearTimeout(retryTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('online', onOnline);
    };
  }, [connectionStatus, nonce, queryClient, reject, restart]);

  return (
    <StreamContext.Provider value={{ status, generation, lastPrompt, lastPromptClosed, restart }}>
      {children}
    </StreamContext.Provider>
  );
}

export function useStream(): StreamValue {
  const value = useContext(StreamContext);
  if (!value) throw new Error('useStream must be used inside StreamProvider');
  return value;
}
