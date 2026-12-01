import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type ApplyResult,
  applyDeploy,
  createRealDeps,
  type DeployDeps,
  errorMessage,
  hostDbPath,
  migrationsCount,
  nowStamp,
  type ParsedArgs,
  parseArgs,
  parseDigest,
  parseJournal,
  readEnvFile,
  readHealth,
} from './lib.ts';

type Stage = {
  dir: string;
  env: Map<string, string>;
  runnerEnv: Map<string, string>;
  image: string;
  repo: string;
  container: string;
  project: string;
  gid: string;
  dbPath: string;
  previous: string;
};

type Target = { ref: string; digest: string };

type PrInfo = {
  isCrossRepository?: boolean;
  headRepositoryOwner?: { login?: string } | null;
  headRefOid?: string;
  mergeStateStatus?: string;
  statusCheckRollup?: Array<{ name?: string; conclusion?: string | null }>;
  url?: string;
};

const DEFAULT_IMAGE = 'ghcr.io/aformusatii/claude-code-runner';

function stripRef(value: string): string {
  const base = value.replace(/@sha256:[0-9a-f]{64}$/, '');
  const slash = base.lastIndexOf('/');
  const colon = base.lastIndexOf(':');
  return colon > slash ? base.slice(0, colon) : base;
}

function resolveImage(env: Map<string, string>): string {
  const override = process.env.RUNNER_DEPLOY_IMAGE?.trim();
  if (override) return stripRef(override);
  const current = env.get('RUNNER_IMAGE')?.trim() ?? '';
  if (current.startsWith('ghcr.io/')) return stripRef(current);
  return DEFAULT_IMAGE;
}

function loadStage(dir: string): Stage {
  const env = readEnvFile(join(dir, '.env'));
  const runnerEnv = readEnvFile(join(dir, 'runner.env'));
  const image = resolveImage(env);
  const repo = image.replace(/^ghcr\.io\//, '');
  if (!repo.includes('/')) throw new Error(`cannot derive owner/repo from image ${image}`);
  const container = process.env.RUNNER_DEPLOY_CONTAINER ?? 'claude-code-runner';
  const project = process.env.RUNNER_DEPLOY_PROJECT ?? 'claude-code-runner';
  const gid = env.get('DOCKER_GID')?.trim() ?? '';
  if (!gid) throw new Error('DOCKER_GID is missing from .env');
  return {
    dir,
    env,
    runnerEnv,
    image,
    repo,
    container,
    project,
    gid,
    dbPath: hostDbPath(dir, runnerEnv),
    previous: env.get('RUNNER_IMAGE')?.trim() ?? '',
  };
}

function finishDeploy(
  stage: Stage,
  target: Target,
  args: ParsedArgs,
  deps: DeployDeps,
  softAttest = false,
): void {
  attest(deps, stage.repo, target.ref, target.digest, softAttest);

  if (!args.dryRun) {
    const running = runningImageId(deps, stage.container);
    if (running && imageId(deps, target.ref) === running && healthy(deps, stage.container)) {
      console.log(`Already running ${target.digest} and healthy; nothing to do.`);
      return;
    }
  }

  checkMigration(deps, stage, target.ref, args.yes || args.restoreDb);
  startHelper(stage, target.ref, args, deps);
}

function deployTag(stage: Stage, tag: string, args: ParsedArgs, deps: DeployDeps): void {
  finishDeploy(stage, resolveRegistryTag(deps, stage.image, tag), args, deps);
}

function prCommand(stage: Stage, args: ParsedArgs, deps: DeployDeps): void {
  const number = Number(args.arg);
  const info = prInfo(deps, stage.repo, number);
  if (info.isCrossRepository) throw new Error('refusing to deploy a PR from a fork');
  const owner = info.headRepositoryOwner?.login;
  const expectedOwner = stage.repo.split('/')[0] ?? '';
  if (owner && owner !== expectedOwner) {
    throw new Error(`refusing to deploy PR #${number}: head owner ${owner} is not ${expectedOwner}`);
  }
  if (info.mergeStateStatus && info.mergeStateStatus !== 'CLEAN') {
    console.warn(`warning: PR #${number} state is ${info.mergeStateStatus}, not CLEAN`);
  }
  const failed = (info.statusCheckRollup ?? []).filter(
    (check) =>
      check.conclusion !== null &&
      check.conclusion !== undefined &&
      ['FAILURE', 'CANCELLED', 'TIMED_OUT', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(check.conclusion),
  );
  if (failed.length > 0) {
    console.warn(`warning: PR #${number} has failing checks: ${failed.map((c) => c.name ?? '?').join(', ')}`);
  }

  const target = resolveRegistryTag(deps, stage.image, `${stage.image}:pr-${number}`);
  const labels = imageLabels(deps, target.ref);
  const revision = labels['org.opencontainers.image.revision'];
  if (revision && info.headRefOid && revision !== info.headRefOid) {
    console.warn(`warning: image revision ${revision} does not match PR head ${info.headRefOid}`);
  }
  finishDeploy(stage, target, args, deps);
}

function rollbackCommand(stage: Stage, args: ParsedArgs, deps: DeployDeps): void {
  const previous = stage.env.get('PREVIOUS_IMAGE')?.trim() ?? '';
  if (!previous) throw new Error('PREVIOUS_IMAGE is empty in .env; nothing to roll back to');
  const target = resolveRef(deps, stage.image, previous);
  const local = !target.ref.includes('@sha256:');
  finishDeploy(stage, target, args, deps, local);
}

function statusCommand(stage: Stage, deps: DeployDeps): void {
  const config = deps.run('docker', ['inspect', stage.container, '--format', '{{json .Config}}'], {
    allowFail: true,
  });
  let running: unknown = 'not running';
  if (config.status === 0) {
    try {
      const parsed = JSON.parse(config.stdout) as {
        Image?: string;
        Labels?: Record<string, string>;
      };
      running = { tag: parsed.Image, labels: parsed.Labels };
    } catch {
      running = 'unreadable';
    }
  }
  const id = deps.run('docker', ['inspect', stage.container, '--format', '{{.Image}}'], {
    allowFail: true,
  });
  let health: unknown;
  try {
    health = readHealth(deps, stage.container);
  } catch (error) {
    health = `unreachable: ${errorMessage(error)}`;
  }
  const last = readLastDeploy(stage.dir);
  const backups = deps.fs
    .readdir(join(stage.dir, 'backups'))
    .filter((name) => /^\d{8}T\d{6}Z-/.test(name))
    .sort()
    .reverse();
  const lock = deps
    .run('docker', ['ps', '-a', '--filter', 'name=^runner-deploy-apply$', '--format', '{{.Names}}'], {
      allowFail: true,
    })
    .stdout.trim();
  console.log(
    JSON.stringify(
      {
        dir: stage.dir,
        container: stage.container,
        project: stage.project,
        image: stage.image,
        repository: stage.repo,
        running: {
          ...(typeof running === 'object' && running !== null ? running : {}),
          id: id.status === 0 ? id.stdout.trim() : null,
          state: typeof running === 'string' ? running : 'running',
        },
        previous: stage.env.get('PREVIOUS_IMAGE')?.trim() || null,
        health,
        lastDeploy: last ?? null,
        newestBackup: backups[0] ?? null,
        deployInProgress: Boolean(lock),
      },
      null,
      2,
    ),
  );
}

function resolveRegistryTag(deps: DeployDeps, image: string, tag: string): Target {
  deps.run('docker', ['pull', tag], { allowFail: true });
  const inspect = deps.run('docker', ['inspect', '--format', '{{json .RepoDigests}}', tag], {
    allowFail: true,
  });
  let refs: string[] = [];
  try {
    refs = JSON.parse(inspect.stdout.trim() || '[]') as string[];
  } catch {
    refs = [];
  }
  const match = refs.find((entry) => entry.startsWith(`${image}@`)) ?? refs[0];
  const digest = parseDigest(match ?? '');
  if (!digest) {
    throw new Error(
      `could not resolve ${tag} to a registry digest; pull said: ${(inspect.stderr || '').trim()}`,
    );
  }
  return { ref: `${image}@${digest}`, digest };
}

function resolveRef(deps: DeployDeps, image: string, ref: string): Target {
  const digest = parseDigest(ref);
  if (digest) return { ref, digest };
  if (ref.startsWith('ghcr.io/')) return resolveRegistryTag(deps, image, ref);
  const result = deps.run('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], { allowFail: true });
  const localDigest = parseDigest(result.stdout);
  if (!localDigest) throw new Error(`image ${ref} is not present locally`);
  return { ref, digest: localDigest };
}

function imageId(deps: DeployDeps, ref: string): string {
  const result = deps.run('docker', ['image', 'inspect', '--format', '{{.Id}}', ref], { allowFail: true });
  if (result.status !== 0) throw new Error(`image ${ref} is not present locally`);
  return result.stdout.trim();
}

function runningImageId(deps: DeployDeps, container: string): string | undefined {
  const result = deps.run('docker', ['inspect', container, '--format', '{{.Image}}'], {
    allowFail: true,
  });
  return result.status === 0 ? result.stdout.trim() : undefined;
}

function healthy(deps: DeployDeps, container: string): boolean {
  try {
    return readHealth(deps, container).ok;
  } catch {
    return false;
  }
}

function hasTool(deps: DeployDeps, ref: string): boolean {
  const result = deps.run(
    'docker',
    ['run', '--rm', '--entrypoint', 'sh', ref, '-c', 'test -f /app/deploy/runner-deploy.ts'],
    { allowFail: true },
  );
  return result.status === 0;
}

function attest(deps: DeployDeps, repo: string, ref: string, digest: string, soft: boolean): void {
  if (!digest) throw new Error('refusing to deploy an image without a digest');
  const result = deps.run('gh', ['attestation', 'verify', `oci://${ref}`, '-R', repo], { allowFail: true });
  if (result.status === 0) return;
  const message = `build attestation is missing or invalid: ${(result.stderr || result.stdout).trim()}`;
  if (soft) {
    console.warn(`warning: ${message}`);
    return;
  }
  throw new Error(message);
}

function imageLabels(deps: DeployDeps, ref: string): Record<string, string> {
  const result = deps.run('docker', ['image', 'inspect', '--format', '{{json .Config.Labels}}', ref], {
    allowFail: true,
  });
  if (result.status !== 0) return {};
  try {
    const labels = JSON.parse(result.stdout.trim() || '{}') as Record<string, string> | null;
    return labels ?? {};
  } catch {
    return {};
  }
}

function prInfo(deps: DeployDeps, repo: string, number: number): PrInfo {
  const result = deps.run(
    'gh',
    [
      'pr',
      'view',
      String(number),
      '-R',
      repo,
      '--json',
      'isCrossRepository,headRepositoryOwner,headRefOid,mergeStateStatus,statusCheckRollup,url',
    ],
    { allowFail: true },
  );
  if (result.status !== 0) {
    throw new Error(`gh pr view #${number} failed: ${(result.stderr || result.stdout).trim()}`);
  }
  return JSON.parse(result.stdout) as PrInfo;
}

function checkMigration(deps: DeployDeps, stage: Stage, ref: string, yes: boolean): void {
  const journal = deps.run(
    'docker',
    ['run', '--rm', '--entrypoint', 'cat', ref, '/app/apps/api/drizzle/meta/_journal.json'],
    { allowFail: true },
  );
  if (journal.status !== 0) {
    throw new Error(
      `cannot read the migration journal from ${ref}: ${(journal.stderr || journal.stdout).trim()}`,
    );
  }
  const imageCount = parseJournal(journal.stdout);
  let dbCount: number;
  try {
    dbCount = migrationsCount(stage.dbPath);
  } catch (error) {
    throw new Error(`cannot read ${stage.dbPath}: ${errorMessage(error)}`);
  }
  if (dbCount > imageCount) {
    const message = `runner.db has ${dbCount} migrations but the image knows ${imageCount}; the DB is ahead. Pass --yes to continue or --restore-db.`;
    if (!yes) throw new Error(message);
    console.warn(`warning: ${message}`);
    return;
  }
  console.log(`migrations: ${dbCount} applied, ${imageCount} in the image`);
}

function startHelper(stage: Stage, target: string, args: ParsedArgs, deps: DeployDeps): void {
  if (!stage.previous) {
    throw new Error('RUNNER_IMAGE is empty in .env; refusing a deploy without a rollback image');
  }
  const lock = deps
    .run('docker', ['ps', '-a', '--filter', 'name=^runner-deploy-apply$', '--format', '{{.Names}}'], {
      allowFail: true,
    })
    .stdout.trim();
  if (lock) throw new Error('another deploy is in progress (runner-deploy-apply exists)');

  const runningTag =
    deps
      .run('docker', ['inspect', stage.container, '--format', '{{.Config.Image}}'], {
        allowFail: true,
      })
      .stdout.trim() || stage.previous;
  const helper = hasTool(deps, target)
    ? target
    : runningTag && hasTool(deps, runningTag)
      ? runningTag
      : undefined;
  if (!helper) {
    throw new Error(
      'no image contains /app/deploy/runner-deploy.ts; follow the manual steps in specs/build-and-delivery.md Phase 3',
    );
  }

  if (args.dryRun) {
    console.log(
      JSON.stringify(
        {
          dryRun: true,
          dir: stage.dir,
          target,
          helper,
          previous: stage.previous,
          container: stage.container,
          project: stage.project,
          database: stage.dbPath,
          idleTimeoutMin: args.idleTimeoutMin,
          force: args.force,
          restoreDb: args.restoreDb,
        },
        null,
        2,
      ),
    );
    return;
  }

  const stamp = nowStamp();
  const dockerArgs = [
    'run',
    '-d',
    '--rm',
    '--name',
    'runner-deploy-apply',
    '--user',
    '1000:1000',
    '--group-add',
    stage.gid,
    '-v',
    '/var/run/docker.sock:/var/run/docker.sock',
    '-v',
    `${stage.dir}:${stage.dir}`,
    helper,
    'node',
    '/app/deploy/runner-deploy.ts',
    'apply',
    '--dir',
    stage.dir,
    '--target',
    target,
    '--stamp',
    stamp,
    '--yes',
    '--idle-timeout',
    String(args.idleTimeoutMin),
  ];
  if (args.force) dockerArgs.push('--force');
  if (args.restoreDb) dockerArgs.push('--restore-db');

  const started = deps.run('docker', dockerArgs, { allowFail: true });
  if (started.status !== 0) {
    throw new Error(`could not start the deploy helper: ${(started.stderr || started.stdout).trim()}`);
  }
  if (!args.follow) {
    console.log(
      `Deploy scheduled: the runner restarts when no session is active (max ${args.idleTimeoutMin} min). Check with: ./runner-deploy status`,
    );
    return;
  }

  spawnSync('docker', ['logs', '-f', 'runner-deploy-apply'], { stdio: 'inherit' });
  const result = readLastDeploy(stage.dir);
  if (!result || result.stamp !== stamp) {
    throw new Error(
      'the deploy helper exited without a matching last-deploy.json; check backups/ for its log',
    );
  }
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) process.exitCode = 1;
}

function readLastDeploy(dir: string): ApplyResult | undefined {
  const path = join(dir, 'last-deploy.json');
  if (!existsSync(path)) return undefined;
  try {
    return JSON.parse(readFileSync(path, 'utf8')) as ApplyResult;
  } catch {
    return undefined;
  }
}

function applyCommand(stage: Stage, args: ParsedArgs, deps: DeployDeps): void {
  if (!args.target || !args.stamp) throw new Error('apply requires --target and --stamp');
  const result = applyDeploy(
    {
      dir: stage.dir,
      target: args.target,
      previous: stage.previous,
      stamp: args.stamp,
      force: args.force,
      restoreDb: args.restoreDb,
      idleTimeoutMin: args.idleTimeoutMin,
      composeProject: stage.project,
      container: stage.container,
      dbPath: stage.dbPath,
    },
    deps,
  );
  if (!result.ok) process.exitCode = 1;
}

function printHelp(): void {
  console.log(`Usage: runner-deploy <command> [options]

Commands:
  pr <N>              deploy the image built for PR #N
  main                deploy the current :main image
  version <X.Y.Z>     deploy a release
  rollback            deploy PREVIOUS_IMAGE (optionally --restore-db)
  status              show the running image, health, last deploy and backup

Options:
  --dir <path>        stage folder (default: the current directory; the launcher passes it)
  --dry-run           print the plan, change nothing
  --yes               continue past a DB-ahead warning
  --restore-db        restore the newest DB backup during the deploy
  --force             do not wait for idle sessions
  --idle-timeout <m>  minutes to wait for idle sessions (default 15)
  --follow / --no-follow  stream the helper log (default on a TTY)

The deploy helper backs up runner.db, pins RUNNER_IMAGE, restarts, verifies and
rolls back to the previous image + DB if the new one is unhealthy.`);
}

function run(): void {
  const args = parseArgs(process.argv.slice(2), {
    isTTY: Boolean(process.stdout.isTTY),
  });
  if (args.command === 'help') {
    printHelp();
    return;
  }
  const deps = createRealDeps();
  const stage = loadStage(args.dir);

  if (args.command === 'apply') {
    applyCommand(stage, args, deps);
    return;
  }
  if (args.command === 'status') {
    statusCommand(stage, deps);
    return;
  }
  if (args.command === 'rollback') {
    rollbackCommand(stage, args, deps);
    return;
  }
  if (args.command === 'pr') {
    prCommand(stage, args, deps);
    return;
  }
  if (args.command === 'main') {
    deployTag(stage, `${stage.image}:main`, args, deps);
    return;
  }
  if (args.command === 'version') {
    deployTag(stage, `${stage.image}:${args.arg ?? ''}`, args, deps);
  }
}

try {
  run();
} catch (error) {
  console.error(`runner-deploy: ${errorMessage(error)}`);
  process.exitCode = 1;
}
