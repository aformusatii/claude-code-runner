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
  it('lists only the offered models and keeps the instructions compact', async () => {
    const app = await start({
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', providerID: 'deepseek' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat', providerID: 'deepseek' },
      ],
    });
    app.fakeOc.credentials = [{ id: 'cred_1', integrationID: 'deepseek', active: true }];
    // The live deployment stores this legacy bare id.
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');

    const first = await app.connect();
    const instructions = first.client.getInstructions() ?? '';
    expect(instructions).toContain('claude: sonnet, opus, haiku');
    expect(instructions).toContain('opencode: deepseek/deepseek-flash (default), deepseek/deepseek-chat');
    expect(instructions.length).toBeLessThanOrEqual(450);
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
    expect(updated).toContain('opencode: deepseek/deepseek-pro (default).');
    expect(updated).not.toContain('opencode/grok-code');
    expect(updated).not.toContain('deepseek/deepseek-flash');
    expect(updated.length).toBeLessThanOrEqual(450);
    await second.close();
  });

  it('uses configured providers for the automatic offered list, then the picked list', async () => {
    const app = await start({
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', providerID: 'deepseek' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat', providerID: 'deepseek' },
        { id: 'grok-code', name: 'Grok Code', providerID: 'opencode' },
      ],
    });
    app.fakeOc.credentials = [{ id: 'cred_1', integrationID: 'deepseek', active: true }];
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');

    const automatic = await app.request('GET', '/api/harnesses/opencode/mcp-models');
    expect(automatic.body).toEqual({
      models: null,
      offered: ['deepseek/deepseek-flash', 'deepseek/deepseek-chat'],
    });

    const picked = await app.request('PUT', '/api/harnesses/opencode/mcp-models', {
      models: ['deepseek/deepseek-chat'],
    });
    expect(picked.status).toBe(204);
    const custom = await app.request('GET', '/api/harnesses/opencode/mcp-models');
    expect(custom.body).toEqual({
      models: ['deepseek/deepseek-chat'],
      offered: ['deepseek/deepseek-flash', 'deepseek/deepseek-chat'],
    });

    const reset = await app.request('PUT', '/api/harnesses/opencode/mcp-models', { models: null });
    expect(reset.status).toBe(204);
    expect((await app.request('GET', '/api/harnesses/opencode/mcp-models')).body).toEqual({
      models: null,
      offered: ['deepseek/deepseek-flash', 'deepseek/deepseek-chat'],
    });
  });

  it('skips a picked model that vanished and always keeps the default first', async () => {
    const app = await start({
      models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', providerID: 'deepseek' }],
    });
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');
    app.runner.store.setSetting('harness:opencode:mcpModels', JSON.stringify(['deepseek/deepseek-chat']));

    const got = await app.request('GET', '/api/harnesses/opencode/mcp-models');
    expect(got.body).toEqual({
      models: ['deepseek/deepseek-chat'],
      offered: ['deepseek/deepseek-flash'],
    });
  });

  it('validates picked models, invalidates the cache and follows the instructions', async () => {
    const app = await start({
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', providerID: 'deepseek' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat', providerID: 'deepseek' },
        { id: 'deepseek-extra', name: 'DeepSeek Extra', providerID: 'deepseek' },
      ],
    });
    app.fakeOc.credentials = [{ id: 'cred_1', integrationID: 'deepseek', active: true }];
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');

    const first = await app.connect();
    expect(first.client.getInstructions()).toContain('deepseek/deepseek-extra');
    await first.close();

    const bad = await app.request('PUT', '/api/harnesses/opencode/mcp-models', {
      models: ['nope'],
    });
    expect(bad.status).toBe(400);
    const detail = (bad.body as { error: { message: string; fields: Record<string, string> } }).error;
    expect(detail.fields.model).toContain('nope');
    expect(detail.fields.model).toContain('deepseek/deepseek-extra');

    const picked = await app.request('PUT', '/api/harnesses/opencode/mcp-models', {
      models: ['deepseek/deepseek-chat', 'deepseek/deepseek-chat'],
    });
    expect(picked.status).toBe(204);
    const got = await app.request('GET', '/api/harnesses/opencode/mcp-models');
    expect(got.body).toEqual({
      models: ['deepseek/deepseek-chat'],
      offered: ['deepseek/deepseek-flash', 'deepseek/deepseek-chat'],
    });

    const second = await app.connect();
    const updated = second.client.getInstructions() ?? '';
    expect(updated).toContain('opencode: deepseek/deepseek-flash (default), deepseek/deepseek-chat');
    expect(updated).not.toContain('deepseek/deepseek-extra');
    await second.close();
  });

  it('refuses an offered-only rule for MCP but lets REST use any live model', async () => {
    const app = await start({
      models: [
        { id: 'deepseek-flash', name: 'DeepSeek Flash', providerID: 'deepseek' },
        { id: 'deepseek-chat', name: 'DeepSeek Chat', providerID: 'deepseek' },
      ],
    });
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');
    await app.request('PUT', '/api/harnesses/opencode/mcp-models', {
      models: ['deepseek/deepseek-flash'],
    });
    const mcp = await app.connect();

    const refused = await mcp.client.callTool({
      name: 'start_session_advanced',
      arguments: {
        task: 'say hi',
        project: 'homelab',
        harness: 'opencode',
        model: 'deepseek/deepseek-chat',
      },
    });
    expect(refused.isError).toBe(true);
    const text = contentText(refused);
    expect(text).toContain('not offered over MCP');
    expect(text).toContain('deepseek/deepseek-flash');
    expect(text).toContain('The default is deepseek/deepseek-flash');
    await mcp.close();

    const created = await app.request('POST', '/api/sessions', {
      prompt: 'x',
      harness: 'opencode',
      model: 'deepseek/deepseek-chat',
    });
    expect(created.status).toBe(201);
    expect((created.body as { options: { model?: string } }).options.model).toBe('deepseek/deepseek-chat');
  });

  it('refuses an unknown model before creating or starting anything', async () => {
    const app = await start();
    app.runner.store.setSetting('harness:opencode:defaultModel', 'deepseek-flash');
    const mcp = await app.connect();

    const refused = await mcp.client.callTool({
      name: 'start_session_advanced',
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
    expect(instructions).toContain('opencode: unavailable (opencode is down).');

    const refused = await mcp.client.callTool({
      name: 'start_session_advanced',
      arguments: { task: 'say hi', project: 'homelab', harness: 'opencode' },
    });
    expect(refused.isError).toBe(true);
    const text = contentText(refused);
    expect(text).toContain('Harness "opencode" is unavailable: opencode is down');
    expect(text).toContain('Use one of: claude');

    const unknown = await mcp.client.callTool({
      name: 'start_session_advanced',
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
