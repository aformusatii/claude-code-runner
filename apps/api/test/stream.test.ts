import assert from 'node:assert/strict';
import { afterEach, describe, expect, it } from 'vitest';
import { type Started, startApp, TOKEN, waitFor } from './helpers.ts';

type SseEvent = { event: string; data: string };

function sseReader(reader: ReadableStreamDefaultReader<Uint8Array>) {
  let buffer = '';
  const decoder = new TextDecoder();
  return async function next(): Promise<SseEvent> {
    for (;;) {
      const end = buffer.indexOf('\n\n');
      if (end >= 0) {
        const block = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        if (block.startsWith(':')) continue;
        let event = 'message';
        const data: string[] = [];
        for (const line of block.split('\n')) {
          if (line.startsWith('event:')) event = line.slice(6).trim();
          else if (line.startsWith('data:')) data.push(line.slice(5).trimStart());
        }
        return { event, data: data.join('\n') };
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('stream ended');
      buffer += decoder.decode(value, { stream: true });
    }
  };
}

async function openStream(app: Started, token: string | null = TOKEN) {
  const controller = new AbortController();
  const response = await app.runner.app.request('/api/stream', {
    headers: token ? { authorization: `Bearer ${token}` } : {},
    signal: controller.signal,
  });
  const reader = response.body?.getReader();
  return { response, controller, reader, next: reader ? sseReader(reader) : null };
}

const apps: Started[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function app(...args: Parameters<typeof startApp>) {
  const started = await startApp(...args);
  apps.push(started);
  return started;
}

describe('GET /api/stream', () => {
  it('needs the bearer token', async () => {
    const started = await app(async () => 'ok');
    const response = await started.runner.app.request('/api/stream');
    expect(response.status).toBe(401);
  });

  it('sends hello with the full state first', async () => {
    const started = await app(async () => 'ok');
    const { response, next, reader } = await openStream(started);
    expect(response.status).toBe(200);
    expect(response.headers.get('x-accel-buffering')).toBe('no');
    const hello = await next!();
    expect(hello.event).toBe('hello');
    const payload = JSON.parse(hello.data) as {
      sessions: unknown[];
      prompts: unknown[];
      health: { ok: boolean };
    };
    expect(payload.sessions).toEqual([]);
    expect(payload.prompts).toEqual([]);
    expect(payload.health.ok).toBe(true);
    await reader!.cancel();
  });

  it('forwards a session, its events and prompt_closed in order', async () => {
    const started = await app(async (_text, { ask }) => {
      await ask('Bash', { command: 'docker restart grafana' });
      return 'restarted';
    });
    const { next, reader } = await openStream(started);
    await next!(); // hello

    await started.request('POST', '/api/sessions', { prompt: 'fix grafana' });

    const seen: string[] = [];
    let promptId = '';
    for (;;) {
      const event = await next!();
      seen.push(event.event);
      if (event.event === 'prompt') {
        const payload = JSON.parse(event.data) as { prompt: { id: string } };
        promptId = payload.prompt.id;
        break;
      }
    }
    expect(seen).toContain('session');
    expect(seen).toContain('event');
    expect(promptId).toMatch(/^p_/);

    await started.request('POST', `/api/prompts/${promptId}`, { allow: true });
    let closed: { outcome: string; promptId: string } | undefined;
    await waitFor(async () => {
      const event = await next!();
      if (event.event === 'prompt_closed') {
        closed = JSON.parse(event.data) as { outcome: string; promptId: string };
        return true;
      }
      return undefined;
    });
    expect(closed?.outcome).toBe('answered');
    expect(closed?.promptId).toBe(promptId);

    await waitFor(async () => {
      const event = await next!();
      return event.event === 'turn_done' ? true : undefined;
    });
    await reader!.cancel();
  });

  it('unsubscribes the bus listeners when the client aborts', async () => {
    const started = await app(async () => 'ok');
    expect(started.runner.bus.listenerCount()).toBe(0);
    const { reader } = await openStream(started);
    assert.ok(started.runner.bus.listenerCount() > 0);
    await reader!.cancel();
    await waitFor(() => started.runner.bus.listenerCount() === 0);
  });
});
