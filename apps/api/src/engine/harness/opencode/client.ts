import type { OpenCodeEvent } from './types.ts';

/** A non-2xx answer from the OpenCode server. */
export class OpenCodeError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = 'OpenCodeError';
    this.status = status;
  }
}

type SseWaiter = (event: OpenCodeEvent | null) => void;

interface Subscriber {
  sessionID: string;
  deliver(event: OpenCodeEvent): void;
  close(): void;
}

/**
 * A minimal typed client over the OpenCode v2.3.0 HTTP surface. Auth is HTTP
 * Basic with username `opencode` and the server password. One SSE connection to
 * `/api/event` is shared by all subscribers and fanned out by `sessionID`.
 */
export class OpenCodeClient {
  private readonly baseUrl: string;
  private readonly password: string;
  private readonly fetchFn: typeof fetch;
  private readonly subscribers = new Set<Subscriber>();
  private sseLoop: Promise<void> | null = null;
  private sseAbort: AbortController | null = null;

  constructor(baseUrl: string, password: string, fetchFn: typeof fetch = fetch) {
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.password = password;
    this.fetchFn = fetchFn;
  }

  private authHeaders(): Record<string, string> {
    const token = Buffer.from(`opencode:${this.password}`).toString('base64');
    return { Authorization: `Basic ${token}` };
  }

  /** One request; returns the parsed JSON body (or null on 204). Throws OpenCodeError on failure. */
  async request(method: string, path: string, body?: unknown): Promise<unknown> {
    const response = await this.fetchFn(`${this.baseUrl}${path}`, {
      method,
      headers: {
        ...this.authHeaders(),
        ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (response.status === 204) return null;
    const text = await response.text();
    const parsed = text ? JSON.parse(text) : null;
    if (!response.ok) {
      const message = (parsed as { message?: string } | null)?.message ?? `OpenCode ${response.status}`;
      throw new OpenCodeError(response.status, message);
    }
    return parsed;
  }

  // --- session ---------------------------------------------------------------

  async info(): Promise<Record<string, unknown>> {
    return (await this.request('GET', '/api/info')) as Record<string, unknown>;
  }

  async createSession(body: {
    title?: string;
    agent?: string;
    model?: { id: string; providerID: string };
    location: { directory: string };
  }): Promise<{ id: string }> {
    const res = (await this.request('POST', '/api/session', body)) as { data: { id: string } };
    return res.data;
  }

  async getSession(id: string): Promise<Record<string, unknown>> {
    const res = (await this.request('GET', `/api/session/${id}`)) as { data: Record<string, unknown> };
    return res.data;
  }

  async deleteSession(id: string): Promise<void> {
    await this.request('DELETE', `/api/session/${id}`);
  }

  async prompt(id: string, text: string): Promise<void> {
    await this.request('POST', `/api/session/${id}/prompt`, { text });
  }

  async interrupt(id: string): Promise<void> {
    await this.request('POST', `/api/session/${id}/interrupt`);
  }

  /**
   * Replaces the environment of the session's shell commands. OpenCode keeps it
   * in memory only, so it is lost when the server restarts.
   */
  async setEnvironment(id: string, variables: Record<string, string>): Promise<void> {
    await this.request('PUT', `/api/session/${id}/environment`, { variables });
  }

  async setAgent(id: string, agent: string): Promise<void> {
    await this.request('POST', `/api/session/${id}/agent`, { agent });
  }

  async setModel(id: string, model: { id: string; providerID: string }): Promise<void> {
    await this.request('POST', `/api/session/${id}/model`, { model });
  }

  // --- permissions & forms ---------------------------------------------------

  async replyPermission(
    id: string,
    requestId: string,
    decision: 'once' | 'reject',
    message?: string,
  ): Promise<void> {
    await this.request('POST', `/api/session/${id}/permission/${requestId}/reply`, {
      decision,
      ...(message ? { message } : {}),
    });
  }

  async listPermissions(id: string): Promise<Record<string, unknown>[]> {
    const res = (await this.request('GET', `/api/session/${id}/permission`)) as {
      data: Record<string, unknown>[];
    };
    return res.data;
  }

  async replyForm(id: string, formId: string, answer: Record<string, unknown>): Promise<void> {
    await this.request('POST', `/api/session/${id}/form/${formId}/reply`, { answer });
  }

  /** Cancels a pending form; the question tool returns `message` to the model as the reason. */
  async cancelForm(id: string, formId: string, message?: string): Promise<void> {
    const query = message ? `?message=${encodeURIComponent(message)}` : '';
    await this.request('DELETE', `/api/session/${id}/form/${formId}${query}`);
  }

  // --- providers, credentials, models ----------------------------------------

  async listModels(): Promise<{ id: string; name: string; providerID: string }[]> {
    const res = (await this.request('GET', '/api/model')) as {
      data: { id: string; name: string; providerID: string }[];
    };
    return res.data;
  }

  async listKeyIntegrations(): Promise<{ id: string; name: string }[]> {
    // The provider endpoint only lists active providers. First-time setup needs the integration catalog.
    const res = (await this.request('GET', '/api/integration')) as {
      data: { id: string; name: string; methods: { type: string }[] }[];
    };
    return res.data.filter(
      (integration) =>
        integration.id !== 'opencode' && integration.methods.some((method) => method.type === 'key'),
    );
  }

  async listCredentials(): Promise<{ id: string; integrationID: string; active?: boolean }[]> {
    const res = (await this.request('GET', '/api/credential')) as {
      data: { id: string; integrationID: string; active?: boolean }[];
    };
    return res.data;
  }

  async connectKey(integrationID: string, key: string): Promise<void> {
    await this.request('POST', `/api/integration/${integrationID}/connect/key`, { key });
  }

  async deleteCredential(id: string): Promise<void> {
    await this.request('DELETE', `/api/credential/${id}`);
  }

  // --- SSE -------------------------------------------------------------------

  /** Subscribe to events for one session id (or '*' for all). */
  subscribe(sessionID: string, signal?: AbortSignal): AsyncIterable<OpenCodeEvent> {
    const subscribers = this.subscribers;
    const queue: OpenCodeEvent[] = [];
    const waiters: SseWaiter[] = [];
    const subscriber: Subscriber = {
      sessionID,
      deliver(event) {
        const waiter = waiters.shift();
        if (waiter) waiter(event);
        else queue.push(event);
      },
      close() {
        for (const waiter of waiters.splice(0)) waiter(null);
      },
    };
    const onAbort = () => {
      subscriber.close();
      subscribers.delete(subscriber);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    subscribers.add(subscriber);
    this.startSse();

    return {
      [Symbol.asyncIterator]() {
        return {
          next: async (): Promise<IteratorResult<OpenCodeEvent>> => {
            const queued = queue.shift();
            if (queued !== undefined) return { value: queued, done: false };
            const event = await new Promise<OpenCodeEvent | null>((resolve) => waiters.push(resolve));
            if (event === null) return { value: undefined, done: true };
            return { value: event, done: false };
          },
          return: async (): Promise<IteratorResult<OpenCodeEvent>> => {
            signal?.removeEventListener('abort', onAbort);
            subscribers.delete(subscriber);
            subscriber.close();
            return { value: undefined, done: true };
          },
        };
      },
    };
  }

  private startSse(): void {
    if (this.sseLoop) return;
    this.sseAbort = new AbortController();
    this.sseLoop = this.runSse(this.sseAbort.signal).finally(() => {
      this.sseLoop = null;
      this.sseAbort = null;
    });
  }

  private async runSse(signal: AbortSignal): Promise<void> {
    try {
      const response = await this.fetchFn(`${this.baseUrl}/api/event`, {
        headers: this.authHeaders(),
        signal,
      });
      if (!response.ok || !response.body) throw new OpenCodeError(response.status, 'SSE connect failed');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let boundary = buffer.indexOf('\n\n');
        while (boundary >= 0) {
          const block = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const event = parseSseBlock(block);
          if (event) this.dispatch(event);
          boundary = buffer.indexOf('\n\n');
        }
      }
    } catch {
      // Connection dropped (server crash) or aborted: end every subscriber.
    } finally {
      this.abortSse();
      for (const subscriber of [...this.subscribers]) subscriber.close();
      this.subscribers.clear();
    }
  }

  private dispatch(event: OpenCodeEvent): void {
    const sessionID = eventSessionId(event);
    for (const subscriber of [...this.subscribers]) {
      if (subscriber.sessionID === '*' || subscriber.sessionID === sessionID) subscriber.deliver(event);
    }
  }

  private abortSse(): void {
    this.sseAbort?.abort();
    this.sseAbort = null;
  }

  /** Stops the SSE connection (used on shutdown). */
  close(): void {
    this.abortSse();
    for (const subscriber of [...this.subscribers]) subscriber.close();
    this.subscribers.clear();
  }
}

/**
 * The session an event belongs to. Most session events carry `data.sessionID`,
 * but `form.created` (the question tool) nests it as `data.form.sessionID`:
 * routing only by the top-level id dropped every question, so OpenCode waited
 * on a form nobody saw and the turn never ended.
 */
export function eventSessionId(event: OpenCodeEvent): string {
  if (typeof event.data.sessionID === 'string') return event.data.sessionID;
  const form = event.data.form as { sessionID?: unknown } | undefined;
  if (form && typeof form.sessionID === 'string') return form.sessionID;
  return '';
}

/**
 * Parses one SSE block (`event:` / `data:` lines) into a normalized event. The
 * OpenCode `data` payload is a JSON object whose `type` is the event name and
 * whose `data` holds the payload (with `sessionID`); a double-encoded string is
 * unwrapped defensively.
 */
function parseSseBlock(block: string): OpenCodeEvent | null {
  let name = 'message';
  const dataLines: string[] = [];
  for (const line of block.split('\n')) {
    if (line.startsWith('event:')) name = line.slice(6).trim();
    else if (line.startsWith('data:')) dataLines.push(line.slice(5).trimStart());
  }
  if (dataLines.length === 0) return null;
  const raw = dataLines.join('\n');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return null;
    }
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const envelope = parsed as { type?: unknown; data?: unknown };
  return {
    name: typeof envelope.type === 'string' ? envelope.type : name,
    data: (typeof envelope.data === 'object' && envelope.data !== null ? envelope.data : {}) as Record<
      string,
      unknown
    >,
  };
}
