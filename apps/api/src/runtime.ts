import { createApp } from './app.ts';
import type { Db } from './db/client.ts';
import { createBus } from './engine/bus.ts';
import { createClaudeHarness, type QueryFn } from './engine/harness/claude.ts';
import { createOpenCodeHarness } from './engine/harness/opencode/index.ts';
import { type OpenCodeBackend, OpenCodeServer } from './engine/harness/opencode/server.ts';
import { createHarnessRegistry } from './engine/harness/registry.ts';
import { createService } from './engine/service.ts';
import { SessionManager } from './engine/session.ts';
import { createStore } from './engine/store.ts';
import type { Config } from './env.ts';
import { createStreamHub } from './features/stream/stream-hub.ts';
import { createRunnerMcpHandler } from './mcp/server.ts';
import { attachWebhook } from './webhook/webhook.ts';

/**
 * Wires the runner once: bus → store → engine → service → webhook, SSE, MCP
 * and the Hono app. Tests build the same runtime with a fake `queryFn` (the
 * claude harness's test double) and a fake opencode backend.
 */
export function createRunner({
  db,
  config,
  queryFn,
  opencodeBackend,
  webDistDir,
  fetchFn,
}: {
  db: Db;
  config: Config;
  queryFn: QueryFn;
  opencodeBackend?: OpenCodeBackend;
  webDistDir?: string;
  fetchFn?: typeof fetch;
}) {
  const bus = createBus();
  const store = createStore(db);
  const opencodeServer = config.enabledHarnesses.includes('opencode')
    ? (opencodeBackend ?? new OpenCodeServer(config))
    : undefined;
  const harnesses = createHarnessRegistry(config, [
    createClaudeHarness(config, queryFn),
    ...(opencodeServer ? [createOpenCodeHarness(config, opencodeServer)] : []),
  ]);
  const manager = new SessionManager(config, harnesses, store, bus);
  const service = createService({ manager, config, harnesses, store, opencode: opencodeServer });
  const hub = createStreamHub({ bus, service });
  const mcp = createRunnerMcpHandler(service, config);
  const unattachWebhook = attachWebhook({
    bus,
    url: config.webhookUrl,
    token: config.webhookToken,
    lookupSession: (id) => store.getSession(id),
    fetchFn,
  });
  const app = createApp({
    config,
    service,
    hub,
    mcp,
    webDistDir,
    enableCors: config.nodeEnv !== 'production',
    logRequests: config.nodeEnv !== 'test',
  });

  return {
    app,
    bus,
    store,
    manager,
    service,
    hub,
    mcp,
    shutdown(): void {
      // Close SSE first, then mark live turns idle with the restart note and
      // abort the agent processes, then stop harnesses (e.g. the opencode child).
      // The next start resumes from the DB.
      hub.closeAll();
      manager.stopAll();
      harnesses.shutdown();
      unattachWebhook();
    },
  };
}

export type Runner = ReturnType<typeof createRunner>;
