import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';
import { type DatabaseConnection, openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { OpenCodeClient } from '../src/engine/harness/opencode/client.ts';
import type { Config } from '../src/env.ts';
import { createRunner, type Runner } from '../src/runtime.ts';
import { FakeOpenCodeServer } from './fake-opencode.ts';
import { fakeQuery, TOKEN, testConfig } from './helpers.ts';

type Started = {
  runner: Runner;
  fakeOc: FakeOpenCodeServer;
  request: (method: string, route: string, body?: unknown) => Promise<{ status: number; body: unknown }>;
  connect: () => Promise<{ client: Client; close: () => Promise<void> }>;
  close: () => Promise<void>;
};

function contentText(result: { content?: unknown }): string {
  return (result.content as { text: string }[])[0]?.text ?? '';
}

const apps: Started[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function start({
  models = [{ id: 'deepseek-flash', name: 'DeepSeek Flash', providerID: 'deepseek' }],
  available = true,
  configOverrides = {},
}: {
  models?: { id: string; name: string; providerID: string }[];
  available?: boolean;
  configOverrides?: Partial<Config>;
} = {}): Promise<Started> {
  const config = testConfig({ enabledHarnesses: ['claude', 'opencode'], ...configOverrides });
  const connection: DatabaseConnection = openDatabase(':memory:');
  runMigrations(connection.db);
  const fakeOc = new FakeOpenCodeServer();
  fakeOc.models = models;
  await fakeOc.listen();
  const client = new OpenCodeClient(fakeOc.baseUrl, fakeOc.password);
  const fake = fakeQuery(async () => 'ok');
  const runner = createRunner({
    db: connection.db,
    config,
    queryFn: fake.fn,
    opencodeBackend: {
      availability: async () =>
        available ? { available: true, reason: null } : { available: false, reason: 'opencode is down' },
      ensureClient: async () => client,
      shutdown: () => {},
    },
  });
  const httpServer = serve({ fetch: runner.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => {
    if (httpServer.listening) resolve();
    else httpServer.once('listening', () => resolve());
  });
  const port = (httpServer.address() as AddressInfo).port;

  const started: Started = {
    runner,
    fakeOc,
    request: async (method, route, body) => {
      const response = await runner.app.request(route, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return { status: response.status, body: text ? JSON.parse(text) : null };
    },
    connect: async () => {
      const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        authProvider: { token: async () => TOKEN },
      });
      const mcp = new Client({ name: 'catalog-test', version: '1.0.0' });
      await mcp.connect(transport, { mode: 'auto' });
      return { client: mcp, close: () => mcp.close() };
    },
    close: async () => {
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      runner.shutdown();
      await fakeOc.close();
      connection.sqlite.close();
    },
  };
  apps.push(started);
  return started;
}

describe('MCP catalog', () => {
  it('lists the live harnesses, models and canonical defaults in initialize', async () => {
    const app = await start({
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', providerID: 'deepseek' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat', providerID: 'deepseek' },
      ],
    });
    // The live deployment stores this legacy bare id.
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');

    const first = await app.connect();
    const instructions = first.client.getInstructions() ?? '';
    expect(instructions).toContain('claude (Claude, available): models sonnet, opus, haiku');
    expect(instructions).toContain('opencode (OpenCode, available)');
    expect(instructions).toContain('deepseek/deepseek-flash, deepseek/deepseek-chat');
    expect(instructions).toContain('default deepseek/deepseek-flash');
    await first.close();

    // A new model and default through the service must invalidate the cache.
    app.fakeOc.models = [
      { id: 'deepseek-pro', name: 'DeepSeek Pro', providerID: 'deepseek' },
      { id: 'grok-code', name: 'Grok Code', providerID: 'opencode' },
    ];
    const set = await app.request('PUT', '/api/harnesses/opencode/default-model', {
      model: 'deepseek-pro',
    });
    expect(set.status).toBe(204);

    const second = await app.connect();
    const updated = second.client.getInstructions() ?? '';
    expect(updated).toContain('deepseek/deepseek-pro, opencode/grok-code');
    expect(updated).toContain('default deepseek/deepseek-pro');
    expect(updated).not.toContain('deepseek/deepseek-flash');
    await second.close();
  });

  it('refuses an unknown model before creating or starting anything', async () => {
    const app = await start();
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');
    const mcp = await app.connect();

    const refused = await mcp.client.callTool({
      name: 'start_session',
      arguments: {
        task: 'say hi',
        project: 'homelab',
        harness: 'opencode',
        model: 'deepseek/deepseek-chat',
      },
    });
    expect(refused.isError).toBe(true);
    const text = contentText(refused);
    expect(text).toContain('Unknown model "deepseek/deepseek-chat" for harness opencode');
    expect(text).toContain('deepseek/deepseek-flash');
    expect(text).toContain('or omit model to use the default (deepseek/deepseek-flash)');

    const listed = await mcp.client.callTool({ name: 'list_sessions', arguments: {} });
    expect((listed.structuredContent as { sessions: unknown[] }).sessions).toHaveLength(0);
    expect(app.fakeOc.prompts).toHaveLength(0);
    await mcp.close();
  });

  it('reports an unavailable harness and refuses it clearly', async () => {
    const app = await start({ available: false });
    const mcp = await app.connect();

    const instructions = mcp.client.getInstructions() ?? '';
    expect(instructions).toContain('opencode (OpenCode, unavailable: opencode is down): do not use.');

    const refused = await mcp.client.callTool({
      name: 'start_session',
      arguments: { task: 'say hi', project: 'homelab', harness: 'opencode' },
    });
    expect(refused.isError).toBe(true);
    const text = contentText(refused);
    expect(text).toContain('Harness "opencode" is unavailable: opencode is down');
    expect(text).toContain('Use one of: claude');

    const unknown = await mcp.client.callTool({
      name: 'start_session',
      arguments: { task: 'say hi', project: 'homelab', harness: 'codex' },
    });
    expect(unknown.isError).toBe(true);
    expect(contentText(unknown)).toContain('claude');
    await mcp.close();
  });

  it('validates REST models and stores a unique bare id provider-qualified', async () => {
    const app = await start({ configOverrides: { model: 'sonnet' } });

    const bad = await app.request('POST', '/api/sessions', {
      prompt: 'x',
      harness: 'opencode',
      model: 'not-a-model',
    });
    expect(bad.status).toBe(400);
    const error = (bad.body as { error: { message: string; fields: Record<string, string> } }).error;
    expect(error.fields.model).toContain('not-a-model');
    expect(error.fields.model).toContain('deepseek/deepseek-flash');
    expect(error.fields.model).toContain('or omit model to use the harness default');
    expect((await app.request('GET', '/api/sessions')).body).toEqual([]);

    const created = await app.request('POST', '/api/sessions', {
      prompt: 'x',
      harness: 'opencode',
      model: 'deepseek-flash',
    });
    expect(created.status).toBe(201);
    const session = created.body as { harness: string; options: { model?: string } };
    expect(session.harness).toBe('opencode');
    expect(session.options.model).toBe('deepseek/deepseek-flash');

    // DEFAULT_MODEL is claude-only; an omitted OpenCode model stays unset.
    const omitted = await app.request('POST', '/api/sessions', {
      prompt: 'x',
      harness: 'opencode',
    });
    expect(omitted.status).toBe(201);
    expect((omitted.body as { options: { model?: string } }).options.model).toBeUndefined();
  });
});
