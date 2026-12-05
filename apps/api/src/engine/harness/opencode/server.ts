import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { createServer } from 'node:net';
import path from 'node:path';
import type { Config } from '../../../env.ts';
import { childEnv } from '../../child-env.ts';
import type { HarnessAvailability } from '../types.ts';
import { runnerAgentsConfig } from './agents.ts';
import { OpenCodeClient } from './client.ts';

/** What the harness needs from the supervised child (or a test fake). */
export interface OpenCodeBackend {
  availability(): Promise<HarnessAvailability>;
  /** A ready client, starting the server on first use. */
  ensureClient(): Promise<OpenCodeClient>;
  shutdown(): void;
}

const HEALTH_TIMEOUT_MS = 30_000;

/**
 * Supervises one `opencode serve` child bound to 127.0.0.1 on a fixed free port
 * with a per-process password. Started lazily on first use, health-checked via
 * GET /api/info, and restarted on the next use after a crash. Sessions are
 * durable in OPENCODE_DB, so a crash mid-turn fails the turn and the next
 * message resumes by the same session id.
 */
export class OpenCodeServer implements OpenCodeBackend {
  private readonly config: Config;
  private readonly binary: string;
  private readonly password: string;
  private client: OpenCodeClient | null = null;
  private port = 0;
  private child: ChildProcess | null = null;
  private healthy = false;
  private starting: Promise<OpenCodeClient> | null = null;
  private avail: HarnessAvailability | null = null;

  constructor(config: Config) {
    this.config = config;
    this.binary = config.opencodePath ?? 'opencode';
    this.password = randomBytes(32).toString('base64url');
  }

  async availability(): Promise<HarnessAvailability> {
    if (this.avail) return this.avail;
    this.avail = await this.checkAvailability();
    return this.avail;
  }

  async ensureClient(): Promise<OpenCodeClient> {
    if (this.client && this.healthy && this.child) return this.client;
    if (this.starting) return this.starting;
    this.starting = this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  shutdown(): void {
    this.client?.close();
    this.child?.kill('SIGTERM');
    this.child = null;
    this.healthy = false;
  }

  private async checkAvailability(): Promise<HarnessAvailability> {
    // The binary check must never start the server, so GET /api/harnesses stays cheap.
    try {
      await run(this.binary, ['--version']);
      return { available: true, reason: null };
    } catch {
      return { available: false, reason: `opencode not found at "${this.binary}" (OPENCODE_PATH)` };
    }
  }

  private async start(): Promise<OpenCodeClient> {
    if (!this.client) {
      this.port = await findFreePort();
      this.client = new OpenCodeClient(`http://127.0.0.1:${this.port}`, this.password);
    }

    const dir = path.join(this.config.dataDir, 'opencode');
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    const env = opencodeChildEnv(this.config, this.password);

    const child = spawn(this.binary, ['serve', '--hostname', '127.0.0.1', '--port', String(this.port)], {
      env,
      stdio: ['ignore', 'ignore', 'ignore'],
    });
    this.child = child;
    this.healthy = false;

    // A crash after health marks the child gone; the next ensureClient() restarts.
    child.on('exit', () => {
      if (this.child === child) {
        this.child = null;
        this.healthy = false;
      }
    });

    const failed = new Promise<never>((_, reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('opencode serve exited')));
    });

    try {
      await Promise.race([this.waitForHealth(), failed]);
      this.healthy = true;
      return this.client;
    } catch (error) {
      this.healthy = false;
      this.child = null;
      throw error;
    }
  }

  private async waitForHealth(): Promise<void> {
    const client = this.client;
    if (!client) throw new Error('OpenCode client not initialised');
    const deadline = Date.now() + HEALTH_TIMEOUT_MS;
    for (;;) {
      try {
        const info = await client.info();
        if (typeof info.version === 'string') return;
      } catch {
        // not ready yet
      }
      if (Date.now() > deadline) throw new Error('opencode serve did not become healthy in time');
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

function run(binary: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(binary, args, (error) => (error ? reject(error) : resolve()));
  });
}

/**
 * The environment the OpenCode child gets: the runner's (minus its own secrets,
 * via childEnv) plus the isolated data/config dirs and the injected runner
 * agents. OpenCode v2.3.0 keeps credentials and sessions in its SQLite DB
 * (OPENCODE_DB), so that DB under DATA_DIR/opencode is what isolates the
 * runner's provider keys from the user's own OpenCode.
 *
 * The XDG_* dirs are deliberately NOT overridden: redirecting
 * XDG_CONFIG_HOME/XDG_DATA_HOME would break the agent's own commands (gh auth,
 * git global config, npm cache). Only OpenCode's logs/cache land in the normal
 * XDG dirs, and the user's global OpenCode config is loaded, which is parity
 * with Claude's `user` setting source. Exported so this invariant is testable
 * without spawning a binary.
 *
 * The agent's shell does NOT get this env: see opencodeShellEnv.
 */
export function opencodeChildEnv(config: Config, password: string): NodeJS.ProcessEnv {
  const dir = path.join(config.dataDir, 'opencode');
  return {
    ...childEnv(),
    OPENCODE_PASSWORD: password,
    OPENCODE_DB: path.join(dir, 'opencode.db'),
    OPENCODE_CONFIG_DIR: path.join(dir, 'config'),
    OPENCODE_CONFIG_CONTENT: runnerAgentsConfig(),
  };
}

/** What makes a process the runner's OpenCode server rather than the user's OpenCode. */
const SERVER_ONLY_ENV = new Set([
  'OPENCODE_DB',
  'OPENCODE_PASSWORD',
  'OPENCODE_SERVER_PASSWORD',
  'OPENCODE_CONFIG_DIR',
  'OPENCODE_CONFIG_CONTENT',
]);

/**
 * The environment of the agent's shell commands: the runner's (minus its own
 * secrets, via childEnv) WITHOUT the server's identity. OpenCode's shell tool
 * otherwise inherits the server's env, so an agent running `opencode reload`
 * or `opencode api …` started a background `opencode serve --service` on the
 * runner's database. That server then resumed every unfinished runner session
 * on its own, days later, outside the runner (issue #31). With these keys gone,
 * agent-run `opencode` behaves like the user's own OpenCode.
 */
export function opencodeShellEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const shell: Record<string, string> = {};
  for (const [key, value] of Object.entries(childEnv(env))) {
    if (value !== undefined && !SERVER_ONLY_ENV.has(key)) shell[key] = value;
  }
  return shell;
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
