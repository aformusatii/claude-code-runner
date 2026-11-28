import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { serve } from '@hono/node-server';
import { openDatabase } from './db/client.ts';
import { runMigrations } from './db/migrate.ts';
import { importSessionsJson } from './engine/store.ts';
import { isProductionFor, loadConfig, REPO_ROOT } from './env.ts';
import { createRunner } from './runtime.ts';

const config = loadConfig();
const { db, sqlite } = openDatabase(config.databasePath);

// Migrating on every start is safe (already-applied migrations are skipped).
runMigrations(db);

// One-time import of the old runner's sessions.json, then rename it. This runs
// before the manager loads, so the imported sessions appear immediately.
importSessionsJson(db, config.dataDir);

const runner = createRunner({
  db,
  config,
  queryFn: query,
  webDistDir: isProductionFor(config.nodeEnv) ? path.join(REPO_ROOT, 'apps/web/dist') : undefined,
});

const server = serve({ fetch: runner.app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(
    `claude-code-runner on http://${config.host}:${info.port} (${config.nodeEnv}, workspace ${config.workspaceRoot}, db ${config.databasePath})`,
  );
});

// Graceful shutdown: `docker stop` sends SIGTERM, Ctrl+C sends SIGINT.
// Stop accepting connections, close streams, keep live sessions resumable,
// then close the database so the WAL is checkpointed into the main file.
let shuttingDown = false;
function shutdown(signal: NodeJS.Signals): void {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`${signal} received, shutting down...`);

  runner.shutdown();

  const forceExit = setTimeout(() => {
    console.error('Shutdown timed out, forcing exit.');
    process.exit(1);
  }, 10_000);
  forceExit.unref();

  server.close((error) => {
    sqlite.close();
    if (error) {
      console.error(error);
      process.exit(1);
    }
    process.exit(0);
  });
}

process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
