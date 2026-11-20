import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { openDatabase } from '../apps/api/src/db/client.ts';
import { runMigrations } from '../apps/api/src/db/migrate.ts';
import { OpenCodeClient } from '../apps/api/src/engine/harness/opencode/client.ts';
import { importSessionsJson } from '../apps/api/src/engine/store.ts';
import { loadConfig, REPO_ROOT } from '../apps/api/src/env.ts';
import { createRunner } from '../apps/api/src/runtime.ts';
import { FakeOpenCodeServer } from '../apps/api/test/fake-opencode.ts';
import { fakeQuery, type TurnScript } from '../apps/api/test/helpers.ts';

/**
 * The e2e entry: the production build, one port, and a fake Claude. It is the
 * ONLY server entry that imports the fake; apps/api/src/server.ts never does
 * and there is no environment switch.
 */
const PORT = 3200;
const TOKEN = 'e2e-token-0123456789';
const workspace = path.join(REPO_ROOT, 'data/e2e-workspace');
fs.mkdirSync(path.join(workspace, 'homelab'), { recursive: true });
fs.mkdirSync(path.join(workspace, 'EchoDotClientV1', '.git'), { recursive: true });

const script: TurnScript = async (text, { ask }) => {
  if (text.includes('crash')) throw new Error('Fake Claude crashed on purpose');
  if (text.includes('slow')) {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return `Done: ${text}`;
  }
  if (text.toLowerCase().includes('restart grafana')) {
    const decision = await ask('Bash', { command: 'docker restart grafana', description: 'Restart Grafana' });
    return decision.behavior === 'allow' ? 'Grafana is back up.' : 'I did not restart Grafana.';
  }
  if (text.includes('choose')) {
    const decision = await ask('AskUserQuestion', {
      questions: [
        {
          question: 'Which host?',
          header: 'Host',
          multiSelect: false,
          options: [
            { label: 'main', description: 'The Proxmox host' },
            { label: 'servarr', description: 'The media VM' },
          ],
        },
        {
          question: 'Which checks?',
          header: 'Checks',
          multiSelect: true,
          options: [
            { label: 'disk', description: 'Disk space' },
            { label: 'docker', description: 'Containers' },
            { label: 'network', description: 'Interfaces' },
          ],
        },
        {
          question: 'Anything else?',
          header: 'Notes',
          multiSelect: false,
          options: [
            { label: 'Nothing', description: '' },
            { label: 'Details', description: '' },
          ],
        },
      ],
    });
    if (decision.behavior === 'deny') return 'Skipped.';
    const answers = (decision as unknown as { updatedInput: { answers: Record<string, string> } })
      .updatedInput.answers;
    return `Answers: ${Object.values(answers).join(' | ')}`;
  }
  return `Done: ${text}`;
};

const config = loadConfig({
  ...process.env,
  API_TOKEN: TOKEN,
  NODE_ENV: 'production',
  HOST: '127.0.0.1',
  PORT: String(PORT),
  WORKSPACE_ROOT: workspace,
  DATABASE_PATH: path.join(REPO_ROOT, 'data/e2e.db'),
  DATA_DIR: path.join(REPO_ROOT, 'data/e2e-home'),
  ALLOW_BYPASS_PERMISSIONS: 'false',
  // Tests leave sessions waiting on purpose; do not let the runner's real
  // three-slot limit turn the rest of the suite into a capacity test.
  MAX_ACTIVE_SESSIONS: '50',
});

const { db, sqlite } = openDatabase(config.databasePath);
runMigrations(db);
importSessionsJson(db, config.dataDir);

const fake = fakeQuery(script);

// A fake OpenCode server, reachable only from this e2e entry (like the fake
// Claude); the production server.ts never constructs one. It answers any
// prompt with a single successful turn so the harness picker/badge flows run.
const fakeOpenCode = new FakeOpenCodeServer();
await fakeOpenCode.listen();
fakeOpenCode.onPrompt = (sessionID, text) => {
  fakeOpenCode.emit('session.text.ended', { sessionID, text: `OpenCode done: ${text}` });
  fakeOpenCode.emit('session.execution.succeeded', { sessionID });
};
const opencodeClient = new OpenCodeClient(fakeOpenCode.baseUrl, fakeOpenCode.password);

const runner = createRunner({
  db,
  config,
  queryFn: fake.fn,
  opencodeBackend: {
    availability: async () => ({ available: true, reason: null }),
    ensureClient: async () => opencodeClient,
    shutdown: () => {},
  },
  webDistDir: path.join(REPO_ROOT, 'apps/web/dist'),
});

const server = serve({ fetch: runner.app.fetch, port: PORT, hostname: '127.0.0.1' }, () => {
  console.log(`e2e server on http://127.0.0.1:${PORT} (fake Claude + fake OpenCode)`);
});

const shutdown = () => {
  runner.shutdown();
  void fakeOpenCode.close();
  server.close(() => {
    sqlite.close();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5_000).unref();
};
process.once('SIGTERM', shutdown);
process.once('SIGINT', shutdown);
