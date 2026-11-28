import fs from 'node:fs/promises';
import path from 'node:path';
import type { Project } from '@app/shared';
import { notFound, validationError } from '../lib/errors.ts';

/** The folders directly under the workspace root: what project names refer to. */
export async function listProjects(root: string): Promise<Project[]> {
  const entries = await fs.readdir(root, { withFileTypes: true });
  const projects = await Promise.all(
    entries
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map(async (entry) => {
        const full = path.join(root, entry.name);
        const git = await fs.stat(path.join(full, '.git')).then(
          () => true,
          () => false,
        );
        return { name: entry.name, path: full, git };
      }),
  );
  return projects.sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * Turns a project name (or a relative path such as "homelab/docs") into a
 * folder inside the workspace root. No project = the root itself.
 * Top-level names match case-insensitively, because speech-to-text rarely gets
 * the case right. Absolute paths, `..` and escapes through symlinks are
 * refused.
 */
export async function resolveProject(
  root: string,
  project: string | undefined,
): Promise<{ project: string; cwd: string }> {
  const realRoot = await fs.realpath(root);
  const name = project?.trim().replace(/\/+$/, '') ?? '';
  if (!name || name === '.') return { project: '.', cwd: realRoot };
  if (path.isAbsolute(name) || name.split(/[\\/]/).includes('..')) {
    throw validationError({ project: 'Use a folder name or a relative path inside the workspace.' });
  }

  let candidate = path.join(realRoot, name);
  // "The repositories folder" names the workspace root itself: voice callers
  // say it when they want a new project created there (2026-11-20). A real
  // folder of that name inside the root still wins.
  if (!(await exists(candidate)) && name.toLowerCase() === path.basename(realRoot).toLowerCase()) {
    return { project: '.', cwd: realRoot };
  }
  if (!(await exists(candidate)) && !name.includes('/')) {
    const match = (await listProjects(realRoot)).find(
      (entry) => entry.name.toLowerCase() === name.toLowerCase(),
    );
    if (match) candidate = match.path;
  }

  let real: string;
  try {
    real = await fs.realpath(candidate);
  } catch {
    const candidates = (await listProjects(realRoot)).map((entry) => entry.name).slice(0, 10);
    throw notFound(
      `No project "${name}".${candidates.length > 0 ? ` Try one of: ${candidates.join(', ')}.` : ''} GET /api/projects lists them.`,
    );
  }
  if (real !== realRoot && !real.startsWith(realRoot + path.sep)) {
    throw validationError({ project: 'The project resolves outside the workspace.' });
  }
  if (!(await fs.stat(real)).isDirectory()) {
    throw validationError({ project: `"${name}" is not a folder.` });
  }
  return { project: path.relative(realRoot, real) || '.', cwd: real };
}

async function exists(target: string): Promise<boolean> {
  return fs.stat(target).then(
    () => true,
    () => false,
  );
}
