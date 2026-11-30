/**
 * Semantic version from the squashed Conventional Commits on main. The git tag
 * is the source of truth: this never writes a version anywhere except the
 * workflow's tag and image tags. Plain Node ESM (types stripped), no
 * dependencies, because release.yml runs it with `node scripts/next-version.ts`.
 *
 * GitHub keeps only one pending run per concurrency group, so a merge can cause
 * the run of an earlier merge to be dropped. Computing the bump over EVERY
 * commit since the last tag (not only HEAD) means the surviving run still
 * releases the highest bump those merges imply.
 */
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

export type Bump = 'major' | 'minor' | 'patch' | 'none';

export type CommitInput = string | { title?: string; body?: string };

type Version = { major: number; minor: number; patch: number };

/**
 * @param latestTag highest `v*` tag, e.g. `v0.3.0`
 * @param commits the squash commits since that tag, in any order (the highest
 *   bump wins)
 * @returns `X.Y.Z`, or null when none of the commits publishes
 */
export function nextVersion(
  latestTag: string | null | undefined,
  commits: CommitInput[] = [],
): string | null {
  const base = parseTag(latestTag) ?? { major: 0, minor: 0, patch: 0 };
  const bump = highestBump(commits);
  if (bump === 'none') return null;
  // While the project is 0.x, SemVer's 0.x convention bumps the minor instead
  // of the major, also for a breaking change.
  if (bump === 'major') {
    return base.major === 0 ? `${base.major}.${base.minor + 1}.0` : `${base.major + 1}.0.0`;
  }
  if (bump === 'minor') return `${base.major}.${base.minor + 1}.0`;
  return `${base.major}.${base.minor}.${base.patch + 1}`;
}

/** The strongest bump any one commit asks for: major > minor > patch > none. */
export function highestBump(commits: CommitInput[]): Bump {
  const rank: Record<Bump, number> = { none: 0, patch: 1, minor: 2, major: 3 };
  let bump: Bump = 'none';
  for (const commit of commits) {
    if (commit === null || commit === undefined) continue;
    const title = typeof commit === 'string' ? commit : (commit.title ?? '');
    const body = typeof commit === 'string' ? '' : (commit.body ?? '');
    // type(scope)!: subject. `!` is the only way a PR title can mark a breaking
    // change (a title is one line); the body can also carry the footer.
    const header = /^([a-z]+)(?:\([^)]*\))?(!)?:\s+\S/.exec(title.trim());
    if (!header) continue;
    const type = header[1];
    let wanted: Bump = 'none';
    if (header[2] === '!' || /(^|\n)BREAKING CHANGE:/.test(body)) wanted = 'major';
    else if (type === 'feat') wanted = 'minor';
    else if (type === 'fix' || type === 'perf') wanted = 'patch';
    if (rank[wanted] > rank[bump]) bump = wanted;
  }
  return bump;
}

function parseTag(tag: string | null | undefined): Version | null {
  const match = /^v(\d+)\.(\d+)\.(\d+)$/.exec((tag ?? '').trim());
  if (!match) return null;
  const [, major = '0', minor = '0', patch = '0'] = match;
  return { major: Number(major), minor: Number(minor), patch: Number(patch) };
}

/**
 * Parses `git log --format=%H%x00%s%x00%b%x1e`: one record per commit, fields
 * separated by NUL, records by the ASCII record separator. `release.yml` writes
 * this straight from git, so no per-commit API call is needed.
 */
export function parseGitLog(text: string): { sha: string; title: string; body: string }[] {
  return text
    .split('\x1e')
    .filter((record) => record.trim() !== '')
    .map((record) => {
      const [sha = '', title = '', body = ''] = record.split('\x00');
      return { sha: sha.trim(), title: title.trim(), body: body.trim() };
    });
}

function option(name: string): string | undefined {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

// Only run the CLI when executed, so the test can import the pure functions.
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  const file = option('--git-log-file');
  const commits: CommitInput[] = file
    ? parseGitLog(readFileSync(file, 'utf8'))
    : [{ title: option('--title') ?? '', body: option('--body') ?? '' }];
  const version = nextVersion(option('--latest'), commits);
  if (version !== null) process.stdout.write(`${version}\n`);
}
