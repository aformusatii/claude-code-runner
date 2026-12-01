import {
  appendFileSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  applyDeploy,
  backupSuffix,
  type DeployDeps,
  type DeployFs,
  hostDbPath,
  migrationsCount,
  nowStamp,
  parseArgs,
  parseDigest,
  parseJournal,
  readEnvFile,
  readHealth,
  setEnvKeys,
  shortDigest,
} from './lib.ts';

const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'runner-deploy-test-'));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const realFs: DeployFs = {
  exists: (path) => existsSync(path),
  readFile: (path) => readFileSync(path, 'utf8'),
  writeFile: (path, text, mode = 0o600) => writeFileSync(path, text, { mode }),
  appendFile: (path, text) => appendFileSync(path, text),
  copyFile: (src, dest) => copyFileSync(src, dest),
  rename: (src, dest) => renameSync(src, dest),
  remove: (path, opts) => rmSync(path, { recursive: opts?.recursive ?? false, force: opts?.force ?? false }),
  mkdir: (path) => mkdirSync(path, { recursive: true }),
  readdir: (path) => (existsSync(path) ? readdirSync(path) : []),
  size: (path) => statSync(path).size,
};

type FakeOptions = {
  health?: Array<{ ok: boolean; activeSessions: number }>;
  upStatuses?: number[];
};

function fakeDeps(options: FakeOptions = {}): {
  deps: DeployDeps;
  calls: string[];
  advance: () => void;
} {
  const calls: string[] = [];
  const health = options.health ?? [{ ok: true, activeSessions: 0 }];
  const upStatuses = [...(options.upStatuses ?? [0])];
  let healthIndex = 0;
  let nowMs = Date.parse('2026-12-01T00:00:00Z');

  const deps: DeployDeps = {
    run: (cmd, args) => {
      calls.push([cmd, ...args].join(' '));
      if (cmd === 'docker' && args[0] === 'exec') {
        const value = health[Math.min(healthIndex, health.length - 1)] ?? {
          ok: true,
          activeSessions: 0,
        };
        healthIndex += 1;
        return { status: 0, stdout: JSON.stringify(value), stderr: '' };
      }
      if (cmd === 'docker' && args[0] === 'compose' && args.includes('up')) {
        const status = upStatuses.shift() ?? 0;
        return { status, stdout: '', stderr: status === 0 ? '' : 'unhealthy' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
    sleep: (ms) => {
      nowMs += ms;
    },
    now: () => new Date(nowMs),
    fs: realFs,
    log: () => {},
  };
  return {
    deps,
    calls,
    advance: () => {
      nowMs += 1;
    },
  };
}

function stageFixture(): { dir: string; dbPath: string } {
  const dir = tempDir();
  writeFileSync(
    join(dir, '.env'),
    [
      'STAGE_DIR=/home/aform/apps/claude-code-runner',
      'APP_PORT=8064',
      'DOCKER_GID=999',
      'WORKSPACE_DIR=/home/aform',
      'RUNNER_IMAGE=old:tag',
      'PREVIOUS_IMAGE=',
      '',
    ].join('\n'),
  );
  writeFileSync(join(dir, 'docker-compose.yml'), 'name: test\n');
  const dbDir = join(dir, 'home', '.claude-code-runner');
  mkdirSync(dbDir, { recursive: true });
  const dbPath = join(dbDir, 'runner.db');
  writeFileSync(dbPath, 'old-db');
  writeFileSync(`${dbPath}-wal`, 'old-wal');
  writeFileSync(`${dbPath}-shm`, 'old-shm');
  return { dir, dbPath };
}

const target = `ghcr.io/aformusatii/claude-code-runner@sha256:${'a'.repeat(64)}`;

describe('parseArgs', () => {
  it('parses commands and options in any order', () => {
    const parsed = parseArgs(['pr', '42', '--dir', '/stage', '--no-follow', '--force'], {
      isTTY: true,
    });
    expect(parsed.command).toBe('pr');
    expect(parsed.arg).toBe('42');
    expect(parsed.dir).toBe('/stage');
    expect(parsed.force).toBe(true);
    expect(parsed.follow).toBe(false);
    expect(parsed.idleTimeoutMin).toBe(15);
  });

  it('defaults follow to the TTY and validates the arguments', () => {
    expect(parseArgs(['status', '--dir', '/s'], { isTTY: true }).follow).toBe(true);
    expect(parseArgs(['status', '--dir', '/s'], { isTTY: false }).follow).toBe(false);
    expect(() => parseArgs(['pr', 'x', '--dir', '/s'])).toThrow(/usage/);
    expect(() => parseArgs(['version', '0.1', '--dir', '/s'])).toThrow(/usage/);
    expect(() => parseArgs(['main', 'extra', '--dir', '/s'])).toThrow(/takes no argument|unexpected/);
    expect(() => parseArgs(['status', '--dir', '/s', '--wat'])).toThrow(/unknown option/);
  });

  it('parses apply only with a target and stamp', () => {
    const parsed = parseArgs([
      'apply',
      '--dir',
      '/s',
      '--target',
      target,
      '--stamp',
      '20261201T000000Z',
      '--restore-db',
    ]);
    expect(parsed.command).toBe('apply');
    expect(parsed.target).toBe(target);
    expect(parsed.restoreDb).toBe(true);
    expect(() => parseArgs(['apply', '--dir', '/s', '--target', target])).toThrow(/stamp/);
  });
});

describe('env files', () => {
  it('replaces keys atomically and preserves comments/other lines', () => {
    const dir = tempDir();
    const path = join(dir, '.env');
    writeFileSync(path, '# head\nA=1\nB=2\nC=3\n');
    setEnvKeys(path, { B: '20', D: '40' });
    expect(readFileSync(path, 'utf8')).toBe('# head\nA=1\nB=20\nC=3\nD=40');
    expect(readEnvFile(path).get('B')).toBe('20');
  });

  it('refuses a duplicate key and leaves the file untouched', () => {
    const dir = tempDir();
    const path = join(dir, '.env');
    const original = 'A=1\nRUNNER_IMAGE=a\nRUNNER_IMAGE=b\n';
    writeFileSync(path, original);
    expect(() => readEnvFile(path)).toThrow(/duplicate key RUNNER_IMAGE/);
    expect(() => setEnvKeys(path, { RUNNER_IMAGE: 'c' })).toThrow(/duplicate key/);
    expect(readFileSync(path, 'utf8')).toBe(original);
  });
});

describe('digests, journal and paths', () => {
  it('parses and shortens digests', () => {
    const digest = `sha256:${'b'.repeat(64)}`;
    expect(parseDigest(`x ${digest} y`)).toBe(digest);
    expect(shortDigest(digest)).toBe(`sha-${'b'.repeat(12)}`);
    expect(backupSuffix('old:tag')).toBe('old-tag');
    expect(nowStamp(new Date('2026-12-01T09:10:11.123Z'))).toBe('20261201T091011Z');
  });

  it('counts journal entries and applied migrations', () => {
    expect(parseJournal('{"entries":[{"tag":"0000"},{"tag":"0001"}]}')).toBe(2);
    expect(() => parseJournal('nope')).toThrow(/journal/);

    const dir = tempDir();
    const dbPath = join(dir, 'runner.db');
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE __drizzle_migrations (id INTEGER PRIMARY KEY, hash TEXT, created_at INTEGER)');
    db.exec("INSERT INTO __drizzle_migrations (hash, created_at) VALUES ('a', 1), ('b', 2)");
    db.close();
    expect(migrationsCount(dbPath)).toBe(2);
    expect(migrationsCount(join(dir, 'missing.db'))).toBe(0);
  });

  it('maps /home/node paths into the stage home', () => {
    expect(hostDbPath('/stage', new Map())).toBe('/stage/home/.claude-code-runner/runner.db');
    expect(hostDbPath('/stage', new Map([['DATA_DIR', '/home/node/.data']]))).toBe(
      '/stage/home/.data/runner.db',
    );
    expect(hostDbPath('/stage', new Map([['DATABASE_PATH', '/home/node/db/x.db']]))).toBe(
      '/stage/home/db/x.db',
    );
  });
});

describe('applyDeploy', () => {
  it('waits, stops, backs up, pins the image, starts and verifies', () => {
    const { dir, dbPath } = stageFixture();
    const { deps, calls } = fakeDeps();
    const result = applyDeploy(
      {
        dir,
        target,
        previous: 'old:tag',
        stamp: '20261201T000000Z',
        force: false,
        restoreDb: false,
        idleTimeoutMin: 15,
        composeProject: 'test',
        container: 'runner',
        dbPath,
      },
      deps,
    );

    expect(result.ok).toBe(true);
    expect(result.action).toBe('deployed');
    const env = readEnvFile(join(dir, '.env'));
    expect(env.get('RUNNER_IMAGE')).toBe(target);
    expect(env.get('PREVIOUS_IMAGE')).toBe('old:tag');
    expect(existsSync(join(result.backupDir, 'runner.db'))).toBe(true);
    expect(existsSync(join(result.backupDir, 'runner.db-wal'))).toBe(true);
    expect(existsSync(join(dir, 'last-deploy.json'))).toBe(true);
    expect(calls.some((call) => call.includes('compose') && call.includes('stop'))).toBe(true);
    expect(calls.some((call) => call.includes('up -d --wait'))).toBe(true);
  });

  it('restores the previous image and DB when the new image is unhealthy', () => {
    const { dir, dbPath } = stageFixture();
    const { deps } = fakeDeps({ upStatuses: [1, 0] });
    // Simulate a failed new image touching the DB before the rollback, but only
    // on the first `up`; the rollback's `up` must leave the restored DB alone.
    const originalRun = deps.run;
    let ups = 0;
    deps.run = (cmd, args, opts) => {
      if (cmd === 'docker' && args[0] === 'compose' && args.includes('up')) {
        ups += 1;
        if (ups === 1) writeFileSync(dbPath, 'new-db');
      }
      return originalRun(cmd, args, opts);
    };

    const result = applyDeploy(
      {
        dir,
        target,
        previous: 'old:tag',
        stamp: '20261201T000001Z',
        force: false,
        restoreDb: false,
        idleTimeoutMin: 15,
        composeProject: 'test',
        container: 'runner',
        dbPath,
      },
      deps,
    );

    expect(result.ok).toBe(false);
    expect(result.action).toBe('rolled-back');
    expect(readEnvFile(join(dir, '.env')).get('RUNNER_IMAGE')).toBe('old:tag');
    expect(readEnvFile(join(dir, '.env')).get('PREVIOUS_IMAGE')).toBe('');
    expect(readFileSync(dbPath, 'utf8')).toBe('old-db');
  });

  it('aborts on timeout without stopping anything', () => {
    const { dir, dbPath } = stageFixture();
    const { deps, calls } = fakeDeps({
      health: [{ ok: true, activeSessions: 2 }],
    });
    const result = applyDeploy(
      {
        dir,
        target,
        previous: 'old:tag',
        stamp: '20261201T000002Z',
        force: false,
        restoreDb: false,
        idleTimeoutMin: 0,
        composeProject: 'test',
        container: 'runner',
        dbPath,
      },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(result.action).toBe('aborted');
    expect(result.error).toMatch(/sessions/);
    expect(calls.some((call) => call.includes('compose') && call.includes('stop'))).toBe(false);
  });

  it('refuses to change anything when .env has a duplicate key', () => {
    const { dir, dbPath } = stageFixture();
    writeFileSync(join(dir, '.env'), 'STAGE_DIR=/x\nRUNNER_IMAGE=a\nRUNNER_IMAGE=b\nPREVIOUS_IMAGE=\n');
    const { deps, calls } = fakeDeps();
    const result = applyDeploy(
      {
        dir,
        target,
        previous: 'old:tag',
        stamp: '20261201T000003Z',
        force: false,
        restoreDb: false,
        idleTimeoutMin: 15,
        composeProject: 'test',
        container: 'runner',
        dbPath,
      },
      deps,
    );
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/duplicate key/);
    expect(calls.some((call) => call.includes('compose') && call.includes('stop'))).toBe(false);
  });
});

describe('readHealth', () => {
  it('parses the health JSON and fails loudly on a broken container', () => {
    const ok = fakeDeps({ health: [{ ok: true, activeSessions: 0 }] }).deps;
    expect(readHealth(ok, 'runner')).toEqual({ ok: true, activeSessions: 0 });

    const broken = fakeDeps().deps;
    broken.run = () => ({ status: 1, stdout: '', stderr: 'no such container' });
    expect(() => readHealth(broken, 'runner')).toThrow(/no such container/);
  });
});
