import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseConnection, openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import { createRunner, type Runner } from '../src/runtime.ts';
import { fakeQuery, TOKEN, type TurnScript, testConfig, waitFor } from './helpers.ts';

type Harness = {
  client: Client;
  httpServer: ReturnType<typeof serve>;
  runner: Runner;
  connection: DatabaseConnection;
  close: () => Promise<void>;
};

let harness: Harness;

async function startMcp(script: TurnScript = defaultScript) {
  const config = testConfig();
  const connection = openDatabase(':memory:');
  runMigrations(connection.db);
  const fake = fakeQuery(script);
  const runner = createRunner({ db: connection.db, config, queryFn: fake.fn });
  const httpServer = serve({ fetch: runner.app.fetch, port: 0, hostname: '127.0.0.1' });
  await new Promise<void>((resolve) => {
    if (httpServer.listening) resolve();
    else httpServer.once('listening', () => resolve());
  });
  const port = (httpServer.address() as AddressInfo).port;
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    authProvider: { token: async () => TOKEN },
  });
  const client = new Client({ name: 'test-client', version: '1.0.0' });
  await client.connect(transport, { mode: 'auto' });
  const close = async () => {
    await client.close();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    runner.shutdown();
    connection.sqlite.close();
  };
  harness = { client, httpServer, runner, connection, close };
  return harness;
}

const defaultScript: TurnScript = async (text, { ask }) => {
  if (text.includes('restart')) {
    const decision = await ask('Bash', { command: 'docker restart grafana', description: 'Restart Grafana' });
    return decision.behavior === 'allow' ? 'restarted grafana' : `did not restart: ${decision.message}`;
  }
  if (text.includes('choose')) {
    const decision = await ask('AskUserQuestion', {
      questions: [
        {
          question: 'Which host?',
          header: 'Host',
          multiSelect: false,
          options: [
            { label: 'main', description: '' },
            { label: 'servarr', description: '' },
          ],
        },
      ],
    });
    return decision.behavior === 'allow'
      ? JSON.stringify((decision as { updatedInput: unknown }).updatedInput)
      : 'declined';
  }
  return `finished: ${text}`;
};

beforeEach(async () => {
  await startMcp();
});

afterEach(async () => {
  await harness.close();
});

describe('MCP endpoint', () => {
  it('lists the tools with honest annotations and no delete tool', async () => {
    const { tools } = await harness.client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    expect(names).toEqual([
      'answer_prompt',
      'get_session',
      'list_projects',
      'list_sessions',
      'send_message',
      'start_session',
      'stop_session',
    ]);
    expect(names).not.toContain('delete_session');
    const start = tools.find((tool) => tool.name === 'start_session');
    expect(start?.annotations?.destructiveHint).toBe(true);
    expect(start?.annotations?.openWorldHint).toBe(true);
    expect(tools.find((tool) => tool.name === 'list_projects')?.annotations?.readOnlyHint).toBe(true);
    expect(tools.find((tool) => tool.name === 'stop_session')?.annotations?.idempotentHint).toBe(true);
  });

  it('needs the bearer token and refuses a foreign Origin', async () => {
    const port = (harness.httpServer.address() as AddressInfo).port;
    const unauthorized = await fetch(`http://127.0.0.1:${port}/mcp`, { method: 'GET' });
    expect(unauthorized.status).toBe(401);
    const forbidden = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'GET',
      headers: { authorization: `Bearer ${TOKEN}`, origin: 'https://evil.example' },
    });
    expect(forbidden.status).toBe(403);
    const body = (await forbidden.json()) as { error: { code: string } };
    expect(body.error.code).toBe('FORBIDDEN_ORIGIN');
  });

  it('lists projects with a filter', async () => {
    const all = await harness.client.callTool({ name: 'list_projects', arguments: {} });
    expect(all.isError).toBeFalsy();
    expect(
      (all.structuredContent as { projects: { name: string }[] }).projects.map((project) => project.name),
    ).toEqual(['EchoDotClientV1', 'homelab']);
    const filtered = await harness.client.callTool({ name: 'list_projects', arguments: { query: 'home' } });
    expect(
      (filtered.structuredContent as { projects: { name: string }[] }).projects.map(
        (project) => project.name,
      ),
    ).toEqual(['homelab']);
  });

  it('starts a session, waits for a permission, answers it, and reports the source', async () => {
    const started = await harness.client.callTool({
      name: 'start_session',
      arguments: { task: 'please restart grafana', project: 'homelab' },
    });
    expect(started.isError).toBeFalsy();
    const session = (
      started.structuredContent as {
        session: { id: string; project: string; source: { kind: string; client?: string } };
      }
    ).session;
    expect(session.project).toBe('homelab');
    expect(session.source.kind).toBe('mcp');
    expect(session.source.client).toBe('test-client');
    expect((started.content as { type: string; text: string }[])[0]!.text).toContain(session.id);

    const waiting = await waitFor(async () => {
      const result = await harness.client.callTool({
        name: 'get_session',
        arguments: { session: 'homelab' },
      });
      const view = (
        result.structuredContent as { session: { status: string; prompts: { id: string; kind: string }[] } }
      ).session;
      return view.status === 'waiting' ? view : undefined;
    });
    expect(waiting.prompts[0]!.kind).toBe('permission');

    const answered = await harness.client.callTool({
      name: 'answer_prompt',
      arguments: { promptId: waiting.prompts[0]!.id, allow: true },
    });
    expect(answered.isError).toBeFalsy();

    const idle = await waitFor(async () => {
      const result = await harness.client.callTool({
        name: 'get_session',
        arguments: { session: 'homelab' },
      });
      const view = (
        result.structuredContent as { session: { status: string; lastResult: { text: string } | null } }
      ).session;
      return view.status === 'idle' ? view : undefined;
    });
    expect(idle.lastResult?.text).toBe('restarted grafana');
  });

  it('answers a question through the prompt id', async () => {
    await harness.client.callTool({
      name: 'start_session',
      arguments: { task: 'choose a host', project: 'homelab' },
    });
    const waiting = await waitFor(async () => {
      const result = await harness.client.callTool({
        name: 'get_session',
        arguments: { session: 'homelab' },
      });
      const view = (result.structuredContent as { session: { status: string; prompts: { id: string }[] } })
        .session;
      return view.status === 'waiting' ? view : undefined;
    });
    const answered = await harness.client.callTool({
      name: 'answer_prompt',
      arguments: { promptId: waiting.prompts[0]!.id, answers: ['servarr'] },
    });
    expect(answered.isError).toBeFalsy();
    const idle = await waitFor(async () => {
      const result = await harness.client.callTool({
        name: 'get_session',
        arguments: { session: 'homelab' },
      });
      const view = (
        result.structuredContent as { session: { status: string; lastResult: { text: string } | null } }
      ).session;
      return view.status === 'idle' ? view : undefined;
    });
    expect(idle.lastResult?.text).toContain('servarr');
  });

  it('refuses bypassPermissions even when REST allows it', async () => {
    await harness.close();
    const config = testConfig({ allowBypassPermissions: true, permissionMode: 'bypassPermissions' });
    const connection = openDatabase(':memory:');
    runMigrations(connection.db);
    const fake = fakeQuery(defaultScript);
    const runner = createRunner({ db: connection.db, config, queryFn: fake.fn });
    const httpServer = serve({ fetch: runner.app.fetch, port: 0, hostname: '127.0.0.1' });
    await new Promise<void>((resolve) => {
      if (httpServer.listening) resolve();
      else httpServer.once('listening', () => resolve());
    });
    const port = (httpServer.address() as AddressInfo).port;
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      authProvider: { token: async () => TOKEN },
    });
    const client = new Client({ name: 'test-client', version: '1.0.0' });
    await client.connect(transport, { mode: 'auto' });
    harness = {
      client,
      httpServer,
      runner,
      connection,
      close: async () => {
        await client.close();
        await new Promise<void>((resolve) => httpServer.close(() => resolve()));
        runner.shutdown();
        connection.sqlite.close();
      },
    };

    const refused = await client.callTool({
      name: 'start_session',
      arguments: { task: 'do everything', project: 'homelab', permissionMode: 'bypassPermissions' },
    });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0]!.text).toContain('not allowed over MCP');
  });

  it('returns readable errors for unknown sessions and projects', async () => {
    const unknownSession = await harness.client.callTool({
      name: 'get_session',
      arguments: { session: 'nope' },
    });
    expect(unknownSession.isError).toBe(true);
    expect((unknownSession.content as { text: string }[])[0]!.text).toContain('No project');

    const unknownPrompt = await harness.client.callTool({
      name: 'answer_prompt',
      arguments: { promptId: 'p_missing', allow: true },
    });
    expect(unknownPrompt.isError).toBe(true);
    expect((unknownPrompt.content as { text: string }[])[0]!.text).toContain('No open prompt');
  });

  it('sends a message and stops a session', async () => {
    const started = await harness.client.callTool({
      name: 'start_session',
      arguments: { task: 'say hello', project: 'homelab' },
    });
    const id = (started.structuredContent as { session: { id: string } }).session.id;
    await waitFor(async () => {
      const result = await harness.client.callTool({ name: 'get_session', arguments: { session: id } });
      return (result.structuredContent as { session: { status: string } }).session.status === 'idle'
        ? true
        : undefined;
    });
    const sent = await harness.client.callTool({
      name: 'send_message',
      arguments: { session: id, text: 'again' },
    });
    expect(sent.isError).toBeFalsy();
    const stopped = await harness.client.callTool({ name: 'stop_session', arguments: { session: id } });
    expect(stopped.isError).toBeFalsy();
    expect(['idle', 'stopped']).toContain(
      (stopped.structuredContent as { session: { status: string } }).session.status,
    );
  });
});
