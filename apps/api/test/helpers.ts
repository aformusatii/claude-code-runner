import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Options, PermissionResult, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { type DatabaseConnection, openDatabase } from '../src/db/client.ts';
import { runMigrations } from '../src/db/migrate.ts';
import type { QueryFn } from '../src/engine/harness/claude.ts';
import type { Config } from '../src/env.ts';
import { createRunner, type Runner } from '../src/runtime.ts';

export const TOKEN = 'test-token-0123456789';

export type Ask = (tool: string, input: Record<string, unknown>) => Promise<PermissionResult>;
/** What the fake Claude does with one user message; returns its reply text. */
export type TurnScript = (text: string, ctx: { ask: Ask; options: Options; turn: number }) => Promise<string>;

/**
 * A stand-in for the SDK's query(): reads the streaming input like the real
 * CLI, calls canUseTool for permissions/questions, emits init/assistant/
 * result messages, honours interrupt() and the abort controller.
 */
export function fakeQuery(script: TurnScript, opts: { throwOnStart?: string; errorResult?: string } = {}) {
  const calls: Options[] = [];
  const stats = { interrupts: 0 };
  const fn = (({ prompt, options }: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => {
    calls.push(options);
    if (opts.throwOnStart) throw new Error(opts.throwOnStart);
    const signal = options.abortController!.signal;
    const aborted = new Promise<never>((_, reject) =>
      signal.addEventListener('abort', () => reject(new Error('aborted'))),
    );
    aborted.catch(() => {});
    let interrupt: (() => void) | null = null;
    let turn = 0;
    async function* run() {
      yield { type: 'system', subtype: 'init', session_id: options.resume ?? `claude-${calls.length}` };
      for await (const message of prompt) {
        if (opts.errorResult) {
          // What the real SDK does: an error result, then the iterator throws.
          yield {
            type: 'result',
            subtype: 'success',
            is_error: true,
            result: opts.errorResult,
            total_cost_usd: 0,
          };
          throw new Error(`Claude Code returned an error result: ${opts.errorResult}`);
        }
        const text = message.message.content as string;
        const ask: Ask = (tool, input) =>
          options.canUseTool!(tool, input, {
            signal,
            toolUseID: 'tu',
            requestId: 'rq',
          }) as Promise<PermissionResult>;
        const interrupted = new Promise<null>((resolve) => {
          interrupt = () => resolve(null);
        });
        const reply = await Promise.race([
          script(text, { ask, options, turn: ++turn }),
          interrupted,
          aborted,
        ]);
        if (reply === null) {
          yield {
            type: 'result',
            subtype: 'error_during_execution',
            is_error: true,
            errors: ['interrupted'],
            total_cost_usd: 0.01,
          };
          continue;
        }
        yield {
          type: 'assistant',
          parent_tool_use_id: null,
          message: { content: [{ type: 'text', text: reply }] },
        };
        yield {
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: reply,
          total_cost_usd: 0.01 * turn,
        };
      }
    }
    return Object.assign(run(), {
      interrupt: async () => {
        stats.interrupts++;
        interrupt?.();
      },
    });
  }) as unknown as QueryFn;
  return { fn, calls, stats };
}

export function testConfig(overrides: Partial<Config> = {}): Config {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ccr-test-'));
  const workspaceRoot = path.join(base, 'workspace');
  fs.mkdirSync(path.join(workspaceRoot, 'EchoDotClientV1', '.git'), { recursive: true });
  fs.mkdirSync(path.join(workspaceRoot, 'homelab'), { recursive: true });
  return {
    nodeEnv: 'test',
    host: '127.0.0.1',
    port: 0,
    apiToken: TOKEN,
    workspaceRoot,
    dataDir: path.join(base, 'data'),
    databasePath: ':memory:',
    maxActiveSessions: 3,
    promptTimeoutMs: 60_000,
    permissionMode: 'default',
    allowBypassPermissions: false,
    model: undefined,
    maxTurns: undefined,
    maxBudgetUsd: undefined,
    systemPromptAppend: 'test',
    webhookUrl: undefined,
    webhookToken: undefined,
    claudePath: undefined,
    opencodePath: undefined,
    defaultHarness: 'claude',
    enabledHarnesses: ['claude'],
    mcpPermissionModes: ['default', 'plan', 'acceptEdits'],
    mcpAllowedOrigins: [],
    ...overrides,
  };
}

export type Started = {
  request: (
    method: string,
    route: string,
    body?: unknown,
    token?: string | null,
  ) => Promise<{ status: number; body: unknown; headers: Headers }>;
  config: Config;
  runner: Runner;
  connection: DatabaseConnection;
  fake: ReturnType<typeof fakeQuery>;
  close: () => Promise<void>;
};

/** Starts the Hono app on an in-memory database. `request()` sends JSON. */
export async function startApp(
  script: TurnScript,
  configOverrides: Partial<Config> = {},
  queryOpts: { throwOnStart?: string; errorResult?: string } = {},
  fetchFn?: typeof fetch,
): Promise<Started> {
  const config = testConfig(configOverrides);
  if (config.databasePath !== ':memory:')
    fs.mkdirSync(path.dirname(config.databasePath), { recursive: true });
  const connection = openDatabase(config.databasePath);
  runMigrations(connection.db);
  const fake = fakeQuery(script, queryOpts);
  const runner = createRunner({ db: connection.db, config, queryFn: fake.fn, fetchFn });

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
    return {
      status: response.status,
      body: text ? JSON.parse(text) : null,
      headers: response.headers,
    };
  };

  const close = async () => {
    runner.shutdown();
    connection.sqlite.close();
  };

  return { request, config, runner, connection, fake, close };
}

export async function waitFor<T>(
  check: () => Promise<T | undefined | false> | T | undefined | false,
  ms = 2000,
): Promise<T> {
  const until = Date.now() + ms;
  for (;;) {
    const value = await check();
    if (value) return value;
    if (Date.now() > until) throw new Error('waitFor timed out');
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** A promise you resolve from the test, to hold a fake turn open. */
export function gate() {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  return { open, opened };
}
