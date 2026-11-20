/**
 * Opt-in smoke check against the real local `opencode` binary. It starts a
 * throwaway `opencode serve` in an isolated temp dir, verifies the runner-agent
 * config is injected and the model-ref shape is accepted, then kills the child
 * and removes the temp dir. It needs no API key and is not part of CI.
 *
 *   npm run smoke:opencode
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { runnerAgentsConfig } from '../apps/api/src/engine/harness/opencode/agents.ts';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'smoke-opencode-'));
const password = randomUUID();
const port = await findFreePort();
const base = `http://127.0.0.1:${port}`;
const auth = { Authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` };

const env: NodeJS.ProcessEnv = {
  ...process.env,
  XDG_DATA_HOME: path.join(tmp, 'xdg-data'),
  XDG_STATE_HOME: path.join(tmp, 'xdg-state'),
  XDG_CACHE_HOME: path.join(tmp, 'xdg-cache'),
  XDG_CONFIG_HOME: path.join(tmp, 'xdg-config'),
  OPENCODE_PASSWORD: password,
  OPENCODE_DB: path.join(tmp, 'opencode.db'),
  OPENCODE_CONFIG_DIR: path.join(tmp, 'config'),
  OPENCODE_CONFIG_CONTENT: runnerAgentsConfig(),
};

let child: ChildProcess | null = null;
try {
  child = spawn('opencode', ['serve', '--hostname', '127.0.0.1', '--port', String(port)], {
    env,
    stdio: 'ignore',
  });
  await waitForHealth(base, auth);

  // The injected runner agents are selectable even though /api/agent does not
  // list config-defined agents; verify by switching a session to one.
  const session = (await (
    await fetch(`${base}/api/session`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json' },
      body: JSON.stringify({
        location: { directory: tmp },
        model: { id: 'deepseek/deepseek-chat', providerID: 'deepseek' },
      }),
    })
  ).json()) as { data: { id: string; model?: { id: string; providerID: string } } };
  if (!session.data.id.startsWith('ses_')) throw new Error(`unexpected session id ${session.data.id}`);
  if (session.data.model?.id !== 'deepseek/deepseek-chat') {
    throw new Error(`model ref not echoed: ${JSON.stringify(session.data.model)}`);
  }
  console.log(`session + model ref OK: ${session.data.id} (${session.data.model.id})`);

  const agent = await fetch(`${base}/api/session/${session.data.id}/agent`, {
    method: 'POST',
    headers: { ...auth, 'content-type': 'application/json' },
    body: JSON.stringify({ agent: 'runner-default' }),
  });
  if (agent.status !== 204) throw new Error(`setAgent runner-default failed: ${agent.status}`);
  const refreshed = (await (
    await fetch(`${base}/api/session/${session.data.id}`, { headers: auth })
  ).json()) as { data: { agent?: string } };
  if (refreshed.data.agent !== 'runner-default') {
    throw new Error(`agent not applied: ${JSON.stringify(refreshed.data.agent)}`);
  }
  console.log(`agent injection OK: runner-default applied to ${session.data.id}`);

  console.log('smoke:opencode passed');
} finally {
  child?.kill('SIGTERM');
  fs.rmSync(tmp, { recursive: true, force: true });
}

function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHealth(baseUrl: string, headers: Record<string, string>): Promise<void> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      const info = (await (await fetch(`${baseUrl}/api/info`, { headers })).json()) as {
        version?: string;
      };
      if (typeof info.version === 'string') return;
    } catch {
      // not ready
    }
    if (Date.now() > deadline) throw new Error('opencode serve did not become healthy');
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}
