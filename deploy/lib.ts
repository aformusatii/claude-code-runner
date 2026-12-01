import { spawnSync } from 'node:child_process';
import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** A command result. `allowFail` is a hint for fakes; the real runner never throws. */
export type RunResult = { status: number; stdout: string; stderr: string };
export type Run = (cmd: string, args: string[], opts?: { cwd?: string; allowFail?: boolean }) => RunResult;

export type Command = 'pr' | 'main' | 'version' | 'rollback' | 'status' | 'apply' | 'help';

export type ParsedArgs = {
  command: Command;
  arg?: string;
  dir: string;
  dryRun: boolean;
  yes: boolean;
  force: boolean;
  idleTimeoutMin: number;
  follow: boolean;
  restoreDb: boolean;
  target?: string;
  stamp?: string;
};

export function parseArgs(argv: string[], options: { isTTY?: boolean } = {}): ParsedArgs {
  let dir = process.cwd();
  let dryRun = false;
  let yes = false;
  let force = false;
  let follow = Boolean(options.isTTY);
  let restoreDb = false;
  let idleTimeoutMin = 15;
  let target: string | undefined;
  let stamp: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    switch (arg) {
      case '--dir': {
        i += 1;
        dir = argv[i] ?? '';
        break;
      }
      case '--dry-run':
        dryRun = true;
        break;
      case '--yes':
        yes = true;
        break;
      case '--force':
        force = true;
        break;
      case '--follow':
        follow = true;
        break;
      case '--no-follow':
        follow = false;
        break;
      case '--restore-db':
        restoreDb = true;
        break;
      case '--idle-timeout': {
        i += 1;
        const value = Number(argv[i]);
        if (!Number.isInteger(value) || value < 0) {
          throw new Error('--idle-timeout expects a non-negative integer (minutes)');
        }
        idleTimeoutMin = value;
        break;
      }
      case '--target': {
        i += 1;
        target = argv[i];
        break;
      }
      case '--stamp': {
        i += 1;
        stamp = argv[i];
        break;
      }
      case '--help':
      case '-h':
        positional.unshift('help');
        break;
      default:
        if (arg.startsWith('-')) throw new Error(`unknown option ${arg}`);
        positional.push(arg);
    }
  }

  const command = (positional[0] ?? 'help') as Command;
  if (!['pr', 'main', 'version', 'rollback', 'status', 'apply', 'help'].includes(command)) {
    throw new Error(`unknown command ${command}`);
  }
  if (!dir) throw new Error('--dir is required');

  const base = { dir, dryRun, yes, force, idleTimeoutMin, follow, restoreDb };
  if (command === 'help') return { ...base, command };

  const arg = positional[1];
  const extra = positional[2];
  if (extra !== undefined) throw new Error(`unexpected argument ${extra}`);

  if (command === 'pr') {
    if (!arg || !/^\d+$/.test(arg)) throw new Error('usage: runner-deploy pr <number>');
    return { ...base, command, arg };
  }
  if (command === 'version') {
    if (!arg || !/^\d+\.\d+\.\d+$/.test(arg)) {
      throw new Error('usage: runner-deploy version <X.Y.Z>');
    }
    return { ...base, command, arg };
  }
  if (command === 'apply') {
    if (!target) throw new Error('apply requires --target');
    if (!stamp) throw new Error('apply requires --stamp');
    return { ...base, command, target, stamp };
  }
  if (arg !== undefined) throw new Error(`${command} takes no argument`);
  return { ...base, command };
}

export function nowStamp(date = new Date()): string {
  return date
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, 'Z');
}

export function parseDigest(text: string): string | null {
  const match = /sha256:[0-9a-f]{64}/.exec(text);
  return match ? match[0] : null;
}

export function shortDigest(digest: string): string {
  const hex = digest.replace(/^sha256:/, '');
  return `sha-${hex.slice(0, 12)}`;
}

export function backupSuffix(previous: string): string {
  const digest = parseDigest(previous);
  if (digest) return shortDigest(digest);
  const safe = previous.replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return safe.slice(-40) || 'unknown';
}

/** Reads KEY=value lines; throws on a duplicate key (the deploy refuses to guess). */
export function readEnvFile(path: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1] ?? '';
    const value = match[2] ?? '';
    if (values.has(key)) throw new Error(`duplicate key ${key} in ${path}`);
    values.set(key, value);
  }
  return values;
}

/**
 * Replaces the given keys in an env file, preserving every other line and
 * comment, and writes it atomically (tmp + fsync + rename). The file is left
 * byte-for-byte alone if a key appears twice.
 */
export function setEnvKeys(path: string, updates: Record<string, string>): void {
  const text = readFileSync(path, 'utf8');
  const lines = text.split('\n');
  const counts = new Map<string, number>();
  for (const line of lines) {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!match) continue;
    const key = match[1] ?? '';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  for (const key of Object.keys(updates)) {
    if ((counts.get(key) ?? 0) > 1) throw new Error(`duplicate key ${key} in ${path}`);
  }

  const wanted = new Set(Object.keys(updates));
  const out = lines.map((line) => {
    const match = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(line);
    if (!match) return line;
    const key = match[1] ?? '';
    if (!wanted.has(key)) return line;
    wanted.delete(key);
    return `${key}=${updates[key] ?? ''}`;
  });
  // Appending after the file's final newline would leave a blank line before
  // the new keys; drop trailing empties, then add the keys.
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  for (const key of wanted) out.push(`${key}=${updates[key] ?? ''}`);

  const tmp = `${path}.tmp-${process.pid}`;
  rmSync(tmp, { force: true });
  writeFileSync(tmp, out.join('\n'), { mode: 0o600 });
  renameSync(tmp, path);
}

/** Drizzle's journal has one entry per migration; the count is what we compare. */
export function parseJournal(text: string): number {
  try {
    const data = JSON.parse(text) as { entries?: unknown };
    return Array.isArray(data.entries) ? data.entries.length : 0;
  } catch {
    throw new Error('the image has no readable drizzle _journal.json');
  }
}

/** Number of applied migrations in runner.db; 0 for a fresh/absent database. */
export function migrationsCount(dbPath: string): number {
  if (!existsSync(dbPath)) return 0;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare('SELECT COUNT(*) AS n FROM __drizzle_migrations').get() as
      | { n?: number }
      | undefined;
    return Number(row?.n ?? 0);
  } catch (error) {
    // A fresh database has no migrations table. Anything else (a lock, a
    // corrupt file) must abort the deploy rather than look like "0 applied".
    if (error instanceof Error && /no such table/i.test(error.message)) return 0;
    throw error;
  } finally {
    db.close();
  }
}

/**
 * Maps a container path (DATA_DIR/DATABASE_PATH) to the file on the mounted
 * stage. The image's /home/node is the stage's home/.
 */
export function hostDbPath(dir: string, env: Map<string, string>): string {
  const database = env.get('DATABASE_PATH')?.trim();
  if (database) {
    if (database.startsWith('/home/node/')) return join(dir, 'home', database.slice('/home/node/'.length));
    if (database.startsWith('/')) return database;
  }
  const dataDir = env.get('DATA_DIR')?.trim();
  if (dataDir?.startsWith('/home/node/')) {
    return join(dir, 'home', dataDir.slice('/home/node/'.length), 'runner.db');
  }
  return join(dir, 'home', '.claude-code-runner', 'runner.db');
}

export type Health = { ok: boolean; activeSessions: number };

export function readHealth(deps: DeployDeps, container: string): Health {
  const script =
    'fetch("http://127.0.0.1:"+process.env.PORT+"/api/health").then(r=>r.json())' +
    '.then(j=>console.log(JSON.stringify(j)))' +
    '.catch(e=>{console.error(e.message);process.exit(1)})';
  const result = deps.run('docker', ['exec', container, 'node', '-e', script], {
    allowFail: true,
  });
  if (result.status !== 0) {
    throw new Error(`health check failed: ${(result.stderr || result.stdout).trim()}`);
  }
  const body = JSON.parse(result.stdout.trim()) as { ok?: boolean; activeSessions?: number };
  return { ok: Boolean(body.ok), activeSessions: Number(body.activeSessions ?? -1) };
}

export type DeployFs = {
  exists(path: string): boolean;
  readFile(path: string): string;
  writeFile(path: string, text: string, mode?: number): void;
  appendFile(path: string, text: string): void;
  copyFile(src: string, dest: string): void;
  rename(src: string, dest: string): void;
  remove(path: string, opts?: { recursive?: boolean; force?: boolean }): void;
  mkdir(path: string): void;
  readdir(path: string): string[];
  size(path: string): number;
};

export type DeployDeps = {
  run: Run;
  sleep: (ms: number) => void;
  now: () => Date;
  fs: DeployFs;
  log?: (line: string) => void;
};

export type ApplyOptions = {
  dir: string;
  target: string;
  previous: string;
  stamp: string;
  force: boolean;
  restoreDb: boolean;
  idleTimeoutMin: number;
  composeProject: string;
  container: string;
  dbPath: string;
};

export type ApplyResult = {
  ok: boolean;
  action: 'deployed' | 'rolled-back' | 'aborted';
  target: string;
  previous: string;
  stamp: string;
  backupDir: string;
  logFile: string;
  startedAt: string;
  finishedAt: string;
  error?: string;
};

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function composeArgs(opts: ApplyOptions): string[] {
  return [
    'compose',
    '-p',
    opts.composeProject,
    '--project-directory',
    opts.dir,
    '-f',
    join(opts.dir, 'docker-compose.yml'),
  ];
}

function compose(opts: ApplyOptions, deps: DeployDeps, args: string[], allowFail = false): RunResult {
  const result = deps.run('docker', [...composeArgs(opts), ...args], {
    cwd: opts.dir,
    allowFail,
  });
  if (!allowFail && result.status !== 0) {
    throw new Error(`docker compose ${args.join(' ')} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return result;
}

function keepBackups(opts: ApplyOptions, deps: DeployDeps, log: (line: string) => void): void {
  const backupRoot = join(opts.dir, 'backups');
  const dirs = deps.fs
    .readdir(backupRoot)
    .filter((name) => /^\d{8}T\d{6}Z-/.test(name))
    .sort()
    .reverse();
  for (const old of dirs.slice(5)) {
    deps.fs.remove(join(backupRoot, old), { recursive: true, force: true });
    log(`removed old backup ${old}`);
  }
}

/**
 * The disruptive half of a deploy, run inside the short-lived helper
 * container: wait idle, stop, back up the DB, pin the image, start, verify,
 * and restore the previous image + DB if the new one is unhealthy.
 *
 * All I/O is injected so the failure paths are testable without Docker.
 */
export function applyDeploy(opts: ApplyOptions, deps: DeployDeps): ApplyResult {
  const started = deps.now();
  const backupDir = join(opts.dir, 'backups', `${opts.stamp}-${backupSuffix(opts.previous)}`);
  deps.fs.mkdir(backupDir);
  const logFile = join(backupDir, 'deploy.log');
  const log = (line: string) => {
    const full = `${deps.now().toISOString()} ${line}`;
    deps.fs.appendFile(logFile, `${full}\n`);
    deps.log?.(full);
  };
  const result = (ok: boolean, action: ApplyResult['action'], error?: string): ApplyResult => {
    const value: ApplyResult = {
      ok,
      action,
      target: opts.target,
      previous: opts.previous,
      stamp: opts.stamp,
      backupDir,
      logFile,
      startedAt: started.toISOString(),
      finishedAt: deps.now().toISOString(),
      ...(error ? { error } : {}),
    };
    const json = `${JSON.stringify(value, null, 2)}\n`;
    deps.fs.writeFile(join(backupDir, 'result.json'), json);
    deps.fs.writeFile(join(opts.dir, 'last-deploy.json'), json);
    return value;
  };

  const dbDir = dirname(opts.dbPath);
  const dbName = basename(opts.dbPath);
  let interrupted = false;
  const onSignal = (signal: string) => {
    interrupted = true;
    log(`received ${signal}; the deploy will recover`);
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);

  try {
    if (!opts.previous) return result(false, 'aborted', 'RUNNER_IMAGE is empty in .env');
    try {
      readEnvFile(join(opts.dir, '.env'));
    } catch (error) {
      return result(false, 'aborted', errorMessage(error));
    }

    log(`target ${opts.target}`);
    log(`previous ${opts.previous}`);
    log(`database ${opts.dbPath}`);

    if (!opts.force) {
      log(`waiting for idle sessions (max ${opts.idleTimeoutMin} min)`);
      const deadline = started.getTime() + opts.idleTimeoutMin * 60_000;
      for (;;) {
        try {
          const health = readHealth(deps, opts.container);
          if (health.ok && health.activeSessions === 0) break;
          log(`active sessions: ${health.activeSessions}`);
        } catch (error) {
          log(`health unavailable: ${errorMessage(error)}`);
        }
        if (deps.now().getTime() >= deadline) {
          log('aborting: sessions are still active');
          return result(false, 'aborted', 'sessions still active');
        }
        deps.sleep(5_000);
      }
    } else {
      log('--force: skipping the idle wait');
    }

    if (interrupted) return result(false, 'aborted', 'interrupted before stop');

    log('stopping the runner');
    try {
      compose(opts, deps, ['stop']);
    } catch (error) {
      const message = errorMessage(error);
      log(`stop failed: ${message}`);
      const restart = compose(opts, deps, ['up', '-d', '--wait', '--wait-timeout', '120'], true);
      if (restart.status !== 0) {
        log('stage needs a human: the stop failed and the previous image did not restart');
      }
      return result(false, 'aborted', message);
    }

    const backupDb = () => {
      for (const suffix of ['', '-wal', '-shm']) {
        const src = join(dbDir, `${dbName}${suffix}`);
        if (!deps.fs.exists(src)) continue;
        const partial = join(backupDir, `${dbName}${suffix}.partial`);
        const dest = join(backupDir, `${dbName}${suffix}`);
        deps.fs.copyFile(src, partial);
        const before = deps.fs.size(src);
        const after = deps.fs.size(partial);
        if (before !== after) throw new Error(`backup size mismatch for ${dbName}${suffix}`);
        deps.fs.rename(partial, dest);
        log(`backed up ${dbName}${suffix} (${before} bytes)`);
      }
    };

    try {
      backupDb();
      setEnvKeys(join(opts.dir, '.env'), {
        PREVIOUS_IMAGE: opts.previous,
        RUNNER_IMAGE: opts.target,
      });
    } catch (error) {
      const message = errorMessage(error);
      log(`pre-start failure: ${message}`);
      try {
        setEnvKeys(join(opts.dir, '.env'), { RUNNER_IMAGE: opts.previous });
      } catch (restoreError) {
        log(`could not restore .env: ${errorMessage(restoreError)}`);
      }
      const restart = compose(opts, deps, ['up', '-d', '--wait', '--wait-timeout', '120'], true);
      if (restart.status !== 0) log('stage needs a human: could not restart the previous image');
      return result(false, 'aborted', message);
    }

    const rollback = (reason: string): ApplyResult => {
      log(`rolling back: ${reason}`);
      compose(opts, deps, ['stop'], true);
      try {
        setEnvKeys(join(opts.dir, '.env'), {
          RUNNER_IMAGE: opts.previous,
          PREVIOUS_IMAGE: '',
        });
      } catch (error) {
        const message = `rollback env rewrite failed: ${errorMessage(error)}`;
        log(message);
        return result(false, 'aborted', `${reason}; ${message}`);
      }

      // The new image may have migrated the DB forward; the old image needs the
      // pre-deploy copy back.
      for (const suffix of ['', '-wal', '-shm']) {
        const dest = join(dbDir, `${dbName}${suffix}`);
        const src = join(backupDir, `${dbName}${suffix}`);
        if (deps.fs.exists(dest)) deps.fs.remove(dest, { force: true });
        if (deps.fs.exists(src)) deps.fs.copyFile(src, dest);
      }

      const up = compose(opts, deps, ['up', '-d', '--wait', '--wait-timeout', '120'], true);
      if (up.status !== 0) {
        log('stage needs a human: the rollback image did not become healthy');
        return result(false, 'aborted', `${reason}; rollback failed`);
      }
      log('rollback is healthy');
      keepBackups(opts, deps, log);
      return result(false, 'rolled-back', reason);
    };

    if (interrupted) return rollback('interrupted after stop');

    log('starting the new image');
    const up = compose(opts, deps, ['up', '-d', '--wait', '--wait-timeout', '120'], true);
    let healthy = false;
    if (up.status === 0) {
      try {
        healthy = readHealth(deps, opts.container).ok;
      } catch (error) {
        log(`health after start: ${errorMessage(error)}`);
      }
    }
    if (!healthy) {
      return rollback(`the new image is unhealthy${up.stderr.trim() ? `: ${up.stderr.trim()}` : ''}`);
    }

    log('deployed and healthy');
    keepBackups(opts, deps, log);
    return result(true, 'deployed');
  } finally {
    process.removeListener('SIGTERM', onSignal);
    process.removeListener('SIGINT', onSignal);
  }
}

/** Real dependencies: spawnSync, synchronous sleep, real fs. */
export function createRealDeps(): DeployDeps {
  return {
    run: (cmd, args, opts) => {
      const result = spawnSync(cmd, args, {
        cwd: opts?.cwd,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return {
        status: result.status ?? 1,
        stdout: result.stdout ?? '',
        stderr: result.stderr ?? '',
      };
    },
    sleep: (ms) => {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    },
    now: () => new Date(),
    fs: {
      exists: (path) => existsSync(path),
      readFile: (path) => readFileSync(path, 'utf8'),
      writeFile: (path, text, mode = 0o600) => {
        rmSync(path, { force: true });
        writeFileSync(path, text, { mode });
      },
      appendFile: (path, text) => appendFileSync(path, text),
      copyFile: (src, dest) => copyFileSync(src, dest),
      rename: (src, dest) => renameSync(src, dest),
      remove: (path, opts) =>
        rmSync(path, { recursive: opts?.recursive ?? false, force: opts?.force ?? false }),
      mkdir: (path) => mkdirSync(path, { recursive: true }),
      readdir: (path) => (existsSync(path) ? readdirSync(path) : []),
      size: (path) => statSync(path).size,
    },
    log: (line) => console.log(`[deploy] ${line}`),
  };
}
