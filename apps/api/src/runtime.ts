import { createApp } from './app.ts';
import type { Db } from './db/client.ts';
import { createBus } from './engine/bus.ts';
import { createService } from './engine/service.ts';
import { type QueryFn, SessionManager } from './engine/session.ts';
import { createStore } from './engine/store.ts';
import type { Config } from './env.ts';
import { createStreamHub } from './features/stream/stream-hub.ts';
import { createRunnerMcpHandler } from './mcp/server.ts';
import { attachWebhook } from './webhook/webhook.ts';

/**
 * Wires the runner once: bus → store → engine → service → webhook, SSE, MCP
 * and the Hono app. Tests build the same runtime with a fake `queryFn`.
 */
export function createRunner({
  db,
  config,
  queryFn,
  webDistDir,
  fetchFn,
}: {
  db: Db;
  config: Config;
  queryFn: QueryFn;
  webDistDir?: string;
  fetchFn?: typeof fetch;
}) {
  const bus = createBus();
  const store = createStore(db);
  const manager = new SessionManager(config, queryFn, store, bus);
  const service = createService({ manager, config });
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
      // abort the Claude processes. The next start resumes from the DB.
      hub.closeAll();
      manager.stopAll();
      unattachWebhook();
    },
  };
}

export type Runner = ReturnType<typeof createRunner>;
