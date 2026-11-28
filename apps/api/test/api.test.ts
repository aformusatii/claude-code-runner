import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, it } from 'vitest';
import { openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { createStore, importSessionsJson } from '../src/engine/store.ts';
import { createRunner } from '../src/runtime.ts';
import { fakeQuery, gate, type Started, startApp, testConfig, waitFor } from './helpers.ts';

const apps: Started[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function app(...args: Parameters<typeof startApp>) {
  const started = await startApp(...args);
  apps.push(started);
  return started;
}

async function until(request: Started['request'], id: string, status: string) {
  return waitFor(async () => {
    const { body } = await request('GET', `/api/sessions/${id}`);
    const session = body as { status: string };
    return session.status === status ? (body as Record<string, unknown>) : undefined;
  });
}

describe('auth and discovery', () => {
  it('GET /api and /api/health are open, everything else needs the token', async () => {
    const { request } = await app(async () => 'hi');
    assert.equal((await request('GET', '/api', undefined, null)).status, 200);
    assert.equal((await request('GET', '/api/health', undefined, null)).status, 200);
    assert.equal((await request('GET', '/api/sessions', undefined, null)).status, 401);
    assert.equal((await request('GET', '/api/sessions', undefined, 'wrong-token-xxxxxxxx')).status, 401);
    const missing = await request('GET', '/api/nope');
    assert.equal(missing.status, 404);
    assert.equal((missing.body as { error: { code: string } }).error.code, 'NOT_FOUND');
  });

  it('GET /api/projects lists the folders under the workspace root', async () => {
    const { request } = await app(async () => 'hi');
    const { body } = await request('GET', '/api/projects');
    assert.deepEqual(
      (body as { name: string; git: boolean }[]).map((project) => [project.name, project.git]),
      [
        ['EchoDotClientV1', true],
        ['homelab', false],
      ],
    );
  });
});

describe('a session', () => {
  it('runs a prompt in the project folder, then continues the same conversation', async () => {
    const { request, fake } = await app(async (text, { turn }) => `answer ${turn} to ${text}`);
    const created = await request('POST', '/api/sessions', {
      prompt: 'check disk space',
      project: 'echodotclientv1',
    });
    assert.equal(created.status, 201);
    const session = created.body as { id: string; project: string; source: { kind: string } };
    assert.match(session.id, /^s_[a-z2-9]{8}$/);
    assert.equal(session.project, 'EchoDotClientV1', 'case-insensitive project match');
    assert.deepEqual(session.source, { kind: 'api' });

    const idle = await until(request, session.id, 'idle');
    assert.equal((idle.lastResult as { ok: boolean; text: string }).ok, true);
    assert.equal((idle.lastResult as { text: string }).text, 'answer 1 to check disk space');
    assert.equal(idle.claudeSessionId, 'claude-1');
    assert.equal(path.basename(fake.calls[0]!.cwd!), 'EchoDotClientV1');
    assert.equal(fake.calls[0]!.env!.API_TOKEN, undefined, "the runner's token is not passed to Claude");
    assert.equal(fake.calls[0]!.resume, undefined);

    const sent = await request('POST', `/api/sessions/${session.id}/messages`, { text: 'and memory?' });
    assert.equal(sent.status, 202);
    assert.equal((sent.body as { queued: boolean }).queued, false);
    const again = await waitFor(async () => {
      const { body } = await request('GET', `/api/sessions/${session.id}`);
      const value = body as { status: string; lastResult: { text: string } };
      return value.status === 'idle' && value.lastResult.text.includes('memory') ? value : undefined;
    });
    assert.equal(fake.calls.length, 2, 'a new process for the follow-up');
    assert.equal(fake.calls[1]!.resume, 'claude-1', 'which resumes the conversation');
    assert.match(again.lastResult.text, /answer \d+ to and memory\?/);

    const events = await request('GET', `/api/sessions/${session.id}/events?after=0`);
    assert.deepEqual(
      (events.body as { events: { type: string }[] }).events.map((event) => event.type),
      ['message', 'assistant', 'result', 'message', 'assistant', 'result'],
    );
  });

  it('accepts source "web" and runs without a project in the workspace root', async () => {
    const { request, fake, config } = await app(async () => 'ok');
    const created = await request('POST', '/api/sessions', { prompt: 'what is running?', source: 'web' });
    const session = created.body as { id: string; project: string; source: { kind: string } };
    assert.equal(session.project, '.');
    assert.deepEqual(session.source, { kind: 'web' });
    assert.equal(fake.calls[0]!.cwd, fs.realpathSync(config.workspaceRoot));
  });

  it('rejects bad input', async () => {
    const { request, config } = await app(async () => 'ok');
    fs.symlinkSync('/etc', path.join(config.workspaceRoot, 'escape'));
    const cases: [unknown, number, string][] = [
      [{}, 400, 'VALIDATION_ERROR'],
      [{ prompt: '  ' }, 400, 'VALIDATION_ERROR'],
      [{ prompt: 'x', project: '../etc' }, 400, 'VALIDATION_ERROR'],
      [{ prompt: 'x', project: '/etc' }, 400, 'VALIDATION_ERROR'],
      [{ prompt: 'x', project: 'escape' }, 400, 'VALIDATION_ERROR'],
      [{ prompt: 'x', project: 'nope' }, 404, 'NOT_FOUND'],
      [{ prompt: 'x', permissionMode: 'yolo' }, 400, 'VALIDATION_ERROR'],
      [{ prompt: 'x', permissionMode: 'bypassPermissions' }, 400, 'VALIDATION_ERROR'],
      [{ prompt: 'x', maxTurns: 1.5 }, 400, 'VALIDATION_ERROR'],
    ];
    for (const [body, status, code] of cases) {
      const response = await request('POST', '/api/sessions', body);
      assert.equal(response.status, status, JSON.stringify(body));
      assert.equal((response.body as { error: { code: string } }).error.code, code, JSON.stringify(body));
    }
    assert.equal((await request('POST', '/api/sessions/s_missing/messages', { text: 'x' })).status, 404);
    assert.equal((await request('POST', '/api/prompts/p_missing', { allow: true })).status, 404);
  });
});

describe('permission modes', () => {
  it('a bypass session blocks questions and tells Claude to decide', async () => {
    const { request, fake } = await app(async () => 'ok', { allowBypassPermissions: true });
    const created = await request('POST', '/api/sessions', {
      prompt: 'x',
      permissionMode: 'bypassPermissions',
    });
    assert.equal(created.status, 201);
    await until(request, (created.body as { id: string }).id, 'idle');
    assert.deepEqual(fake.calls[0]!.disallowedTools, ['AskUserQuestion']);
    assert.equal(fake.calls[0]!.allowDangerouslySkipPermissions, true);
    assert.match((fake.calls[0]!.systemPrompt as { append: string }).append, /nobody is answering questions/);
  });

  it('a default session keeps questions and the plain system prompt', async () => {
    const { request, fake } = await app(async () => 'ok');
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    assert.equal(created.status, 201);
    await until(request, (created.body as { id: string }).id, 'idle');
    assert.equal(fake.calls[0]!.disallowedTools, undefined);
    assert.equal(fake.calls[0]!.allowDangerouslySkipPermissions, false);
    assert.equal((fake.calls[0]!.systemPrompt as { append: string }).append, 'test');
  });
});

describe('prompts', () => {
  it('a permission request waits for an answer, then Claude continues', async () => {
    const { request } = await app(async (_text, { ask }) => {
      const decision = await ask('Bash', {
        command: 'docker restart grafana',
        description: 'Restart Grafana',
      });
      return decision.behavior === 'allow' ? 'restarted' : `not restarted: ${decision.message}`;
    });
    const created = await request('POST', '/api/sessions', { prompt: 'fix grafana' });
    const session = created.body as { id: string };
    const waiting = await until(request, session.id, 'waiting');
    const prompt = (waiting.prompts as Record<string, unknown>[])[0]!;
    assert.equal(prompt.kind, 'permission');
    assert.equal(prompt.text, 'Claude wants to run: docker restart grafana (Restart Grafana)');
    assert.equal(prompt.tool, 'Bash');
    assert.match(prompt.answerWith as string, /"allow": true/);

    const pending = await request('GET', '/api/prompts');
    assert.deepEqual(
      (pending.body as { id: string }[]).map((item) => item.id),
      [prompt.id],
    );

    assert.equal((await request('POST', `/api/prompts/${prompt.id}`, { answers: ['yes'] })).status, 400);
    const answered = await request('POST', `/api/prompts/${prompt.id}`, { allow: true });
    assert.equal(answered.status, 200);
    const idle = await until(request, session.id, 'idle');
    assert.equal((idle.lastResult as { text: string }).text, 'restarted');
    assert.equal((await request('POST', `/api/prompts/${prompt.id}`, { allow: true })).status, 404);
  });

  it('a denial passes the reason to Claude', async () => {
    const { request } = await app(async (_text, { ask }) => {
      const decision = await ask('Bash', { command: 'rm -rf data' });
      return decision.behavior === 'deny' ? `denied: ${decision.message}` : 'ran';
    });
    const created = await request('POST', '/api/sessions', { prompt: 'clean up' });
    const session = created.body as { id: string };
    const waiting = await until(request, session.id, 'waiting');
    const prompt = (waiting.prompts as { id: string }[])[0]!;
    await request('POST', `/api/prompts/${prompt.id}`, { allow: false, message: 'only delete the cache' });
    assert.equal(
      ((await until(request, session.id, 'idle')).lastResult as { text: string }).text,
      'denied: only delete the cache',
    );
  });

  it('AskUserQuestion answers map to the question text', async () => {
    const questions = [
      {
        question: 'Restart Grafana or check Prometheus first?',
        header: 'Next step',
        multiSelect: false,
        options: [
          { label: 'Restart', description: '' },
          { label: 'Check Prometheus', description: '' },
        ],
      },
    ];
    const { request } = await app(async (_text, { ask }) => {
      const result = await ask('AskUserQuestion', { questions });
      return result.behavior === 'allow' ? JSON.stringify(result.updatedInput) : 'declined';
    });
    const created = await request('POST', '/api/sessions', { prompt: 'grafana is down' });
    const session = created.body as { id: string };
    const waiting = await until(request, session.id, 'waiting');
    const prompt = (waiting.prompts as { id: string; text: string; kind: string }[])[0]!;
    assert.equal(prompt.kind, 'question');
    assert.equal(
      prompt.text,
      'Restart Grafana or check Prometheus first? Options: Restart; Check Prometheus.',
    );
    assert.equal((await request('POST', `/api/prompts/${prompt.id}`, { answers: [] })).status, 400);
    await request('POST', `/api/prompts/${prompt.id}`, { answers: ['Check Prometheus'] });
    const idle = await until(request, session.id, 'idle');
    assert.deepEqual(JSON.parse((idle.lastResult as { text: string }).text), {
      questions,
      answers: { 'Restart Grafana or check Prometheus first?': 'Check Prometheus' },
    });
  });

  it('an unanswered prompt is declined after the timeout', async () => {
    const { request } = await app(
      async (_text, { ask }) => {
        const decision = await ask('Bash', { command: 'reboot' });
        return decision.behavior === 'deny' ? decision.message : 'ran';
      },
      { promptTimeoutMs: 50 },
    );
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    const idle = await until(request, (created.body as { id: string }).id, 'idle');
    assert.match((idle.lastResult as { text: string }).text, /No answer from the user/);
  });
});

describe('concurrency and control', () => {
  it('a message sent while Claude works is queued and runs next in the same process', async () => {
    const first = gate();
    const { request, fake } = await app(async (text, { turn }) => {
      if (turn === 1) await first.opened;
      return `did ${text}`;
    });
    const created = await request('POST', '/api/sessions', { prompt: 'one' });
    const session = created.body as { id: string };
    const sent = await request('POST', `/api/sessions/${session.id}/messages`, { text: 'two' });
    assert.equal((sent.body as { queued: boolean }).queued, true);
    assert.equal((sent.body as { session: { queuedMessages: number } }).session.queuedMessages, 1);
    first.open();
    const idle = await waitFor(async () => {
      const { body } = await request('GET', `/api/sessions/${session.id}`);
      const value = body as { status: string; lastResult: { text: string }; queuedMessages: number };
      return value.status === 'idle' && value.lastResult.text === 'did two' ? value : undefined;
    });
    assert.equal(idle.queuedMessages, 0);
    assert.equal(fake.calls.length, 1);
  });

  it('interrupt ends the current turn and runs the new message', async () => {
    const never = gate();
    const { request, fake } = await app(async (text, { turn }) => {
      if (turn === 1) await never.opened;
      return `did ${text}`;
    });
    const created = await request('POST', '/api/sessions', { prompt: 'slow thing' });
    const session = created.body as { id: string };
    await request('POST', `/api/sessions/${session.id}/messages`, {
      text: 'do this instead',
      interrupt: true,
    });
    const idle = await waitFor(async () => {
      const { body } = await request('GET', `/api/sessions/${session.id}`);
      const value = body as { status: string; lastResult: { text: string } };
      return value.status === 'idle' && value.lastResult.text === 'did do this instead' ? value : undefined;
    });
    assert.equal(fake.stats.interrupts, 1);
    assert.equal(idle.lastResult.ok, true);
  });

  it('stop while waiting clears the prompt; a later message resumes', async () => {
    const { request, fake } = await app(async (_text, { ask, turn }) => {
      if (turn === 1 && fake.calls.length === 1) await ask('Bash', { command: 'sleep 1000' });
      return 'resumed fine';
    });
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    const session = created.body as { id: string };
    await until(request, session.id, 'waiting');
    const stopped = await request('POST', `/api/sessions/${session.id}/stop`);
    assert.equal(stopped.status, 200);
    const after = await until(request, session.id, 'stopped');
    assert.deepEqual(after.prompts, []);
    assert.deepEqual((await request('GET', '/api/prompts')).body, []);

    await request('POST', `/api/sessions/${session.id}/messages`, { text: 'go on' });
    const idle = await until(request, session.id, 'idle');
    assert.equal((idle.lastResult as { text: string }).text, 'resumed fine');
    assert.equal(fake.calls[1]!.resume, 'claude-1');
  });

  it('MAX_ACTIVE_SESSIONS limits live sessions; idle ones do not count', async () => {
    const hold = gate();
    const { request } = await app(
      async (text) => {
        if (text === 'hold') await hold.opened;
        return 'ok';
      },
      { maxActiveSessions: 1 },
    );
    const created = await request('POST', '/api/sessions', { prompt: 'hold' });
    const refused = await request('POST', '/api/sessions', { prompt: 'second' });
    assert.equal(refused.status, 429);
    assert.equal((refused.body as { error: { code: string } }).error.code, 'TOO_MANY_ACTIVE');
    hold.open();
    await until(request, (created.body as { id: string }).id, 'idle');
    assert.equal((await request('POST', '/api/sessions', { prompt: 'second' })).status, 201);
  });

  it('DELETE forgets the session', async () => {
    const { request } = await app(async () => 'ok');
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    const session = created.body as { id: string };
    assert.equal((await request('DELETE', `/api/sessions/${session.id}`)).status, 204);
    assert.equal((await request('GET', `/api/sessions/${session.id}`)).status, 404);
  });

  it('events long-poll returns as soon as something happens', async () => {
    const step = gate();
    const { request } = await app(async () => {
      await step.opened;
      return 'done';
    });
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    const session = created.body as { id: string };
    const first = await request('GET', `/api/sessions/${session.id}/events?after=0`);
    const last = (first.body as { events: { seq: number }[] }).events.at(-1)!.seq;
    const started = Date.now();
    setTimeout(() => step.open(), 100);
    const next = await request('GET', `/api/sessions/${session.id}/events?after=${last}&wait=5`);
    assert.ok(Date.now() - started < 3000);
    assert.equal((next.body as { events: { type: string }[] }).events[0]!.type, 'assistant');
  });
});

describe('failures and restarts', () => {
  it('a Claude Code crash marks the session failed', async () => {
    const { request } = await app(async () => 'x', {}, { throwOnStart: 'Native CLI binary not found' });
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    const failed = await until(request, (created.body as { id: string }).id, 'failed');
    assert.match(failed.error as string, /Native CLI binary/);
  });

  it('an error result ends the turn (idle, ok=false) instead of failing the session', async () => {
    const { request } = await app(async () => 'x', {}, { errorResult: 'Not logged in · Please run /login' });
    const created = await request('POST', '/api/sessions', { prompt: 'x' });
    const idle = await until(request, (created.body as { id: string }).id, 'idle');
    assert.deepEqual(
      [(idle.lastResult as { ok: boolean }).ok, (idle.lastResult as { text: string }).text, idle.error],
      [false, 'Not logged in · Please run /login', null],
    );
  });

  it('after a restart, sessions come back idle and resumable, with their events', async () => {
    const config = testConfig();
    config.databasePath = path.join(config.dataDir, 'restart.db');
    fs.mkdirSync(config.dataDir, { recursive: true });
    const firstConnection = openDatabase(config.databasePath);
    runMigrations(firstConnection.db);
    const hold = gate();
    const firstFake = fakeQuery(async () => (await hold.opened, 'x'));
    const first = createRunner({ db: firstConnection.db, config, queryFn: firstFake.fn });
    const created = await first.app.request('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${config.apiToken}` },
      body: JSON.stringify({ prompt: 'long job' }),
    });
    const session = (await created.json()) as { id: string };
    await waitFor(() => first.manager.get(session.id).toView().claudeSessionId);
    first.shutdown();
    firstConnection.sqlite.close();

    const secondConnection = openDatabase(config.databasePath);
    const secondFake = fakeQuery(async () => 'continued');
    const second = createRunner({ db: secondConnection.db, config, queryFn: secondFake.fn });
    const response = await second.app.request(`/api/sessions/${session.id}`, {
      headers: { authorization: `Bearer ${config.apiToken}` },
    });
    const restored = (await response.json()) as {
      status: string;
      error: string | null;
      claudeSessionId: string | null;
    };
    assert.equal(restored.status, 'idle');
    assert.match(restored.error ?? '', /restarted/);
    assert.equal(restored.claudeSessionId, 'claude-1');
    const events = await second.app.request(`/api/sessions/${session.id}/events?after=0`, {
      headers: { authorization: `Bearer ${config.apiToken}` },
    });
    assert.ok(((await events.json()) as { events: unknown[] }).events.length > 0);
    second.shutdown();
    secondConnection.sqlite.close();
  });
});

describe('persistence', () => {
  it('imports sessions.json once and renames it', () => {
    const config = testConfig();
    fs.mkdirSync(config.dataDir, { recursive: true });
    const legacy = [
      {
        id: 's_legacy01',
        project: 'homelab',
        cwd: '/tmp/homelab',
        title: 'old job',
        status: 'running',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        options: { permissionMode: 'default' },
        claudeSessionId: 'claude-old',
        lastText: null,
        lastResult: null,
        costUsd: 0,
        error: null,
      },
    ];
    fs.writeFileSync(path.join(config.dataDir, 'sessions.json'), JSON.stringify(legacy));
    const connection = openDatabase(config.databasePath);
    runMigrations(connection.db);
    assert.equal(importSessionsJson(connection.db, config.dataDir), 1);
    const views = createStore(connection.db).listSessions();
    assert.equal(views[0]!.id, 's_legacy01');
    assert.equal(views[0]!.status, 'idle');
    assert.deepEqual(views[0]!.source, { kind: 'api' });
    assert.ok(fs.existsSync(path.join(config.dataDir, 'sessions.json.imported')));
    assert.equal(importSessionsJson(connection.db, config.dataDir), 0);
    connection.sqlite.close();
  });

  it('health reports the permission modes the server allows', async () => {
    const normal = await app(async () => 'ok');
    const normalHealth = (await normal.request('GET', '/api/health', undefined, null)).body as {
      permissionModes: string[];
    };
    assert.ok(!normalHealth.permissionModes.includes('bypassPermissions'));

    const allowed = await app(async () => 'ok', { allowBypassPermissions: true });
    const allowedHealth = (await allowed.request('GET', '/api/health', undefined, null)).body as {
      permissionModes: string[];
    };
    assert.ok(allowedHealth.permissionModes.includes('bypassPermissions'));
  });
});

describe('webhook', () => {
  it('sends prompt_closed for an answer, a timeout and a stop', async () => {
    const calls: Record<string, unknown>[] = [];
    const fetchFn = (async (_url: string, init: RequestInit) => {
      calls.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return new Response('ok', { status: 200 });
    }) as typeof fetch;

    const answered = await app(
      async (_text, { ask }) => {
        await ask('Bash', { command: 'docker ps' });
        return 'done';
      },
      { webhookUrl: 'http://example.test/hook' },
      {},
      fetchFn,
    );
    const created = await answered.request('POST', '/api/sessions', { prompt: 'x' });
    const id = (created.body as { id: string }).id;
    const waiting = await until(answered.request, id, 'waiting');
    const prompt = (waiting.prompts as { id: string }[])[0]!;
    await answered.request('POST', `/api/prompts/${prompt.id}`, { allow: true });
    await waitFor(() => calls.find((call) => call.event === 'prompt_closed'));

    const closed = calls.find((call) => call.event === 'prompt_closed') as {
      outcome: string;
      promptId: string;
    };
    assert.equal(closed.outcome, 'answered');
    assert.equal(closed.promptId, prompt.id);

    calls.length = 0;
    const timedOut = await app(
      async (_text, { ask }) => {
        await ask('Bash', { command: 'reboot' });
        return 'done';
      },
      { webhookUrl: 'http://example.test/hook', promptTimeoutMs: 30 },
      {},
      fetchFn,
    );
    const second = await timedOut.request('POST', '/api/sessions', { prompt: 'y' });
    await until(timedOut.request, (second.body as { id: string }).id, 'idle');
    await waitFor(() => calls.find((call) => call.event === 'prompt_closed' && call.outcome === 'timeout'));

    calls.length = 0;
    const stopped = await app(
      async (_text, { ask }) => {
        await ask('Bash', { command: 'reboot' });
        return 'done';
      },
      { webhookUrl: 'http://example.test/hook' },
      {},
      fetchFn,
    );
    const third = await stopped.request('POST', '/api/sessions', { prompt: 'z' });
    const thirdId = (third.body as { id: string }).id;
    await until(stopped.request, thirdId, 'waiting');
    await stopped.request('POST', `/api/sessions/${thirdId}/stop`);
    await waitFor(() => calls.find((call) => call.event === 'prompt_closed' && call.outcome === 'stopped'));
  });
});
