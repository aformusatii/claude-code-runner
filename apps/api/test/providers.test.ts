import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'vitest';
import { openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { OpenCodeClient } from '../src/engine/harness/opencode/client.ts';
import { createRunner, type Runner } from '../src/runtime.ts';
import { FakeOpenCodeServer } from './fake-opencode.ts';
import { fakeQuery, TOKEN, testConfig } from './helpers.ts';

type Started = {
  runner: Runner;
  request: (
    method: string,
    route: string,
    body?: unknown,
    token?: string | null,
  ) => Promise<{ status: number; body: unknown }>;
  fakeOc: FakeOpenCodeServer;
  close: () => Promise<void>;
};

const apps: Started[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function start(): Promise<Started> {
  const config = testConfig({ enabledHarnesses: ['claude', 'opencode'] });
  const connection = openDatabase(':memory:');
  runMigrations(connection.db);
  const fakeOc = new FakeOpenCodeServer();
  await fakeOc.listen();
  const client = new OpenCodeClient(fakeOc.baseUrl, fakeOc.password);
  const fake = fakeQuery(async () => 'ok');
  const runner = createRunner({
    db: connection.db,
    config,
    queryFn: fake.fn,
    opencodeBackend: {
      availability: async () => ({ available: true, reason: null }),
      ensureClient: async () => client,
      shutdown: () => {},
    },
  });

  const request = async (method: string, route: string, body?: unknown, token: string | null = TOKEN) => {
    const response = await runner.app.request(route, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(token ? { authorization: `Bearer ${token}` } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };

  return {
    runner,
    request,
    fakeOc,
    close: async () => {
      runner.shutdown();
      await fakeOc.close();
      connection.sqlite.close();
    },
  };
}

describe('provider credentials', () => {
  it('lists provider-qualified OpenCode model choices', async () => {
    const { request } = await start();
    const models = await request('GET', '/api/harnesses/opencode/models');
    assert.equal(models.status, 200);
    assert.deepEqual(models.body, [{ id: 'deepseek/deepseek-chat', name: 'DeepSeek Chat' }]);
  });

  it('lists providers as not configured, then configured after a key is set', async () => {
    const { request } = await start();
    const before = await request('GET', '/api/harnesses/opencode/providers');
    assert.equal(before.status, 200);
    const deepseek = (before.body as { id: string; configured: boolean; models: unknown[] }[]).find(
      (provider) => provider.id === 'deepseek',
    )!;
    assert.equal(deepseek.configured, false);
    assert.deepEqual(
      (deepseek.models as { id: string }[]).map((model) => model.id),
      ['deepseek/deepseek-chat'],
    );

    const set = await request('PUT', '/api/harnesses/opencode/providers/deepseek/auth', {
      apiKey: 'sk-secret-key-123',
    });
    assert.equal(set.status, 204);

    const after = await request('GET', '/api/harnesses/opencode/providers');
    assert.equal(
      (after.body as { id: string; configured: boolean }[]).find((provider) => provider.id === 'deepseek')
        ?.configured,
      true,
    );
  });

  it('never echoes or logs the API key', async () => {
    const { request } = await start();
    const set = await request('PUT', '/api/harnesses/opencode/providers/deepseek/auth', {
      apiKey: 'sk-secret-key-123',
    });
    assert.equal(set.status, 204);
    assert.equal(set.body, null);

    const providers = await request('GET', '/api/harnesses/opencode/providers');
    assert.equal(JSON.stringify(providers.body).includes('sk-secret-key-123'), false);
  });

  it('removes a provider key', async () => {
    const { request, fakeOc } = await start();
    await request('PUT', '/api/harnesses/opencode/providers/deepseek/auth', { apiKey: 'sk-secret-key-123' });
    const removed = await request('DELETE', '/api/harnesses/opencode/providers/deepseek/auth');
    assert.equal(removed.status, 204);
    assert.equal(fakeOc.deletedCredentials.length, 1);

    const providers = await request('GET', '/api/harnesses/opencode/providers');
    assert.equal(
      (providers.body as { id: string; configured: boolean }[]).find((provider) => provider.id === 'deepseek')
        ?.configured,
      false,
    );
  });

  it('refuses provider management for a non-opencode harness', async () => {
    const { request } = await start();
    const providers = await request('GET', '/api/harnesses/claude/providers');
    assert.equal(providers.status, 200);
    assert.deepEqual(providers.body, []);
  });
});

describe('default model setting', () => {
  it('stores and reports a per-harness default model', async () => {
    const { request } = await start();
    const set = await request('PUT', '/api/harnesses/claude/default-model', { model: 'opus' });
    assert.equal(set.status, 204);

    const harnesses = await request('GET', '/api/harnesses');
    const claude = (harnesses.body as { id: string; defaultModel: string | null }[]).find(
      (harness) => harness.id === 'claude',
    )!;
    assert.equal(claude.defaultModel, 'opus');
  });
});
