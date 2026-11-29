import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { type DatabaseConnection, openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import type { Config } from '../src/env.ts';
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

async function startMcp(script: TurnScript = defaultScript, configOverrides: Partial<Config> = {}) {
  const config = testConfig(configOverrides);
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
      'list_harnesses',
      'list_projects',
      'list_sessions',
      'send_message',
      'start_session',
      'start_session_advanced',
      'stop_session',
    ]);
    expect(names).not.toContain('delete_session');
    const start = tools.find((tool) => tool.name === 'start_session');
    expect(start?.annotations?.destructiveHint).toBe(true);
    expect(start?.annotations?.openWorldHint).toBe(true);
    const advanced = tools.find((tool) => tool.name === 'start_session_advanced');
    expect(advanced?.annotations?.destructiveHint).toBe(true);
    expect(advanced?.annotations?.openWorldHint).toBe(true);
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

  it('lists the allowed permission modes in the advanced start input schema', async () => {
    const { tools } = await harness.client.listTools();
    const start = tools.find((tool) => tool.name === 'start_session_advanced')!;
    const permissionMode = (
      start.inputSchema as { properties: { permissionMode: { enum?: string[]; description?: string } } }
    ).properties.permissionMode;
    expect(permissionMode.enum).toEqual(['default', 'plan', 'acceptEdits']);
    expect(permissionMode.description).toContain('default:');
    expect(permissionMode.description).toContain('acceptEdits:');
    expect(permissionMode.description).toContain('plan:');
    expect(permissionMode.description).not.toContain('bypassPermissions');
  });

  it('offers a simple preferred tool and a full advanced tool', async () => {
    const { tools } = await harness.client.listTools();
    const simple = tools.find((tool) => tool.name === 'start_session')!;
    const advanced = tools.find((tool) => tool.name === 'start_session_advanced')!;
    expect(
      Object.keys((simple.inputSchema as { properties: Record<string, unknown> }).properties).sort(),
    ).toEqual(['project', 'task']);
    expect((simple.inputSchema as { required?: string[] }).required).toEqual(['task']);
    expect(simple.description).toMatch(/preferred/i);
    const advancedSchema = advanced.inputSchema as {
      properties: Record<string, unknown>;
      required?: string[];
    };
    expect(advancedSchema.properties).toHaveProperty('harness');
    expect(advancedSchema.properties).toHaveProperty('project');
    expect(advancedSchema.required).toEqual(['task']);

    const instructions = harness.client.getInstructions() ?? '';
    expect(instructions).toContain('start_session_advanced');
    expect(instructions).toMatch(/only when the user explicitly names/i);
  });

  it('uses the runner defaults for the simple start and lets advanced override them', async () => {
    await harness.runner.service.setSessionDefaults({
      harness: 'claude',
      permissionMode: 'plan',
      model: 'opus',
      project: 'homelab',
    });

    // No project argument: the stored default folder is used.
    const simple = await harness.client.callTool({
      name: 'start_session',
      arguments: { task: 'say hi' },
    });
    expect(simple.isError).toBeFalsy();
    const fromDefaults = (simple.structuredContent as { session: { project: string; options: unknown } })
      .session;
    expect(fromDefaults.project).toBe('homelab');
    expect(fromDefaults.options).toEqual({ permissionMode: 'plan', model: 'opus' });

    const advanced = await harness.client.callTool({
      name: 'start_session_advanced',
      arguments: {
        task: 'say hi again',
        project: 'homelab',
        permissionMode: 'acceptEdits',
        model: 'haiku',
      },
    });
    expect(advanced.isError).toBeFalsy();
    expect((advanced.structuredContent as { session: { options: unknown } }).session.options).toEqual({
      permissionMode: 'acceptEdits',
      model: 'haiku',
    });
    expect(
      (advanced.structuredContent as { session: { source: { client?: string } } }).session.source.client,
    ).toBe('test-client');

    // Omitted advanced parameters still fall back to the stored defaults.
    const fallback = await harness.client.callTool({
      name: 'start_session_advanced',
      arguments: { task: 'say hi once more', project: 'homelab' },
    });
    expect(fallback.isError).toBeFalsy();
    expect((fallback.structuredContent as { session: { options: unknown } }).session.options).toEqual({
      permissionMode: 'plan',
      model: 'opus',
    });
  });

  it('treats default-like project values as the configured default folder over MCP', async () => {
    await harness.close();
    await startMcp(defaultScript, { maxActiveSessions: 20 });
    await harness.runner.service.setSessionDefaults({
      harness: 'claude',
      permissionMode: 'default',
      model: null,
      project: 'homelab',
    });

    for (const project of ['default', 'DEFAULT', ' Default ', ' ', '', '.']) {
      const started = await harness.client.callTool({
        name: 'start_session',
        arguments: { task: 'say hi', project },
      });
      expect(started.isError, JSON.stringify(project)).toBeFalsy();
      expect(
        (started.structuredContent as { session: { project: string } }).session.project,
        JSON.stringify(project),
      ).toBe('homelab');
    }

    const real = await harness.client.callTool({
      name: 'start_session',
      arguments: { task: 'say hi', project: 'EchoDotClientV1' },
    });
    expect(real.isError).toBeFalsy();
    expect((real.structuredContent as { session: { project: string } }).session.project).toBe(
      'EchoDotClientV1',
    );
  });

  it('uses the stored bypass default when MCP_PERMISSION_MODES allows it, and records the client', async () => {
    await harness.close();
    await startMcp(defaultScript, {
      allowBypassPermissions: true,
      permissionMode: 'default',
      mcpPermissionModes: ['default', 'bypassPermissions'],
    });
    await harness.runner.service.setSessionDefaults({
      harness: 'claude',
      permissionMode: 'bypassPermissions',
      model: null,
      project: 'homelab',
    });

    for (const name of ['start_session', 'start_session_advanced'] as const) {
      const started = await harness.client.callTool({ name, arguments: { task: 'say hi' } });
      expect(started.isError, name).toBeFalsy();
      const session = (
        started.structuredContent as {
          session: { options: { permissionMode: string }; source: { kind: string; client?: string } };
        }
      ).session;
      expect(session.options.permissionMode, name).toBe('bypassPermissions');
      expect(session.source.kind).toBe('mcp');
      expect(session.source.client, name).toBe('test-client');
    }
  });

  it('applies a stored bypass default even when MCP_PERMISSION_MODES omits bypass', async () => {
    await harness.close();
    // The default MCP list is default,plan,acceptEdits: bypass is NOT listed.
    await startMcp(defaultScript, { allowBypassPermissions: true });
    await harness.runner.service.setSessionDefaults({
      harness: 'claude',
      permissionMode: 'bypassPermissions',
      model: null,
      project: null,
    });

    for (const name of ['start_session', 'start_session_advanced'] as const) {
      const started = await harness.client.callTool({
        name,
        arguments: { task: 'say hi', project: 'homelab' },
      });
      expect(started.isError, name).toBeFalsy();
      const session = (
        started.structuredContent as {
          session: { options: { permissionMode: string }; source: { client?: string } };
        }
      ).session;
      expect(session.options.permissionMode, name).toBe('bypassPermissions');
      expect(session.source.client, name).toBe('test-client');
    }
  });

  it('promises a notification only when a webhook is configured', async () => {
    const quiet = await harness.client.callTool({
      name: 'start_session',
      arguments: { task: 'say hi', project: 'homelab' },
    });
    const quietText = (quiet.content as { text: string }[])[0]!.text;
    expect(quietText).toContain('do not check on it now');
    expect(quietText).not.toContain("You'll hear");

    await harness.close();
    await startMcp(defaultScript, { webhookUrl: 'http://127.0.0.1:9/hook' });
    const { tools } = await harness.client.listTools();
    expect(tools.find((tool) => tool.name === 'start_session')!.description).toContain('you will hear');
  });

  it('describes the model from the live catalog, without invented examples', async () => {
    const { tools } = await harness.client.listTools();
    const start = tools.find((tool) => tool.name === 'start_session_advanced')!;
    const model = (start.inputSchema as { properties: { model: { type?: string; description?: string } } })
      .properties.model;
    expect(model.type).toBe('string');
    expect(model.description).toContain('sonnet');
    expect(model.description).toContain('claude:');
    expect(model.description).not.toContain('deepseek/deepseek-chat');
  });

  it('refuses an explicit bypassPermissions not listed in MCP_PERMISSION_MODES', async () => {
    await harness.close();
    // REST may allow bypass, but MCP only does when it is listed AND opted in.
    await startMcp(defaultScript, {
      allowBypassPermissions: true,
      permissionMode: 'bypassPermissions',
    });

    const refused = await harness.client.callTool({
      name: 'start_session_advanced',
      arguments: { task: 'do everything', project: 'homelab', permissionMode: 'bypassPermissions' },
    });
    expect(refused.isError).toBe(true);
    expect((refused.content as { text: string }[])[0]!.text).toContain('Not allowed over MCP');
  });

  it('starts a bypassPermissions session over MCP only when opted in', async () => {
    await harness.close();
    await startMcp(defaultScript, {
      allowBypassPermissions: true,
      permissionMode: 'default',
      mcpPermissionModes: ['default', 'bypassPermissions'],
    });

    const started = await harness.client.callTool({
      name: 'start_session_advanced',
      arguments: { task: 'do everything', project: 'homelab', permissionMode: 'bypassPermissions' },
    });
    expect(started.isError).toBeFalsy();
    const session = (started.structuredContent as { session: { options: { permissionMode: string } } })
      .session;
    expect(session.options.permissionMode).toBe('bypassPermissions');
  });

  it('applies the PERMISSION_MODE bypass default regardless of the MCP list', async () => {
    await harness.close();
    await startMcp(defaultScript, {
      allowBypassPermissions: true,
      permissionMode: 'bypassPermissions',
      mcpPermissionModes: ['default'],
    });

    const started = await harness.client.callTool({
      name: 'start_session_advanced',
      arguments: { task: 'do something', project: 'homelab' },
    });
    expect(started.isError).toBeFalsy();
    const session = (started.structuredContent as { session: { options: { permissionMode: string } } })
      .session;
    expect(session.options.permissionMode).toBe('bypassPermissions');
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

  it('treats the workspace folder name as the whole workspace', async () => {
    // The test workspace root is ".../workspace"; a voice caller says "the workspace folder".
    const started = await harness.client.callTool({
      name: 'start_session',
      arguments: { task: 'make a new app', project: 'Workspace' },
    });
    expect(started.isError).toBeFalsy();
    const view = (started.structuredContent as { session: { project: string } }).session;
    expect(view.project).toBe('.');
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

  it('lists the harnesses and accepts an explicit harness on start_session_advanced', async () => {
    const listed = await harness.client.callTool({ name: 'list_harnesses', arguments: {} });
    expect(listed.isError).toBeFalsy();
    expect((listed.content as { text: string }[])[0]!.text).toContain('Claude');

    const started = await harness.client.callTool({
      name: 'start_session_advanced',
      arguments: { task: 'say hi', project: 'homelab', harness: 'claude' },
    });
    expect(started.isError).toBeFalsy();
    expect((started.structuredContent as { session: { harness: string } }).session.harness).toBe('claude');
  });

  it('refuses a harness that is not enabled', async () => {
    const refused = await harness.client.callTool({
      name: 'start_session_advanced',
      arguments: { task: 'say hi', project: 'homelab', harness: 'opencode' },
    });
    expect(refused.isError).toBe(true);
  });

  it('never offers a credential management tool', async () => {
    const { tools } = await harness.client.listTools();
    const names = tools.map((tool) => tool.name);
    expect(names.some((name) => /credential|auth|key|provider/i.test(name))).toBe(false);
  });
});
