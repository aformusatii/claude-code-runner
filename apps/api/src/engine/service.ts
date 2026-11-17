import {
  type Health,
  PERMISSION_MODES,
  type Project,
  type SessionEvent,
  type SessionView,
  type SourceKind,
} from '@app/shared';
import type { Config } from '../env.ts';
import { notFound } from '../lib/errors.ts';
import { listProjects, resolveProject } from './projects.ts';
import type { SessionManager } from './session.ts';

/**
 * The ONE service layer. Hono routes and MCP tools call these functions, so a
 * business rule, a validation message or a lookup exists exactly once.
 */
export type Service = ReturnType<typeof createService>;

export function createService({ manager, config }: { manager: SessionManager; config: Config }) {
  const permissionModes = PERMISSION_MODES.filter(
    (mode) => mode !== 'bypassPermissions' || config.allowBypassPermissions,
  );

  return {
    health(): Health {
      return {
        ok: true,
        activeSessions: manager.activeCount,
        maxActiveSessions: config.maxActiveSessions,
        permissionModes: [...permissionModes],
      };
    },

    async listProjects(query?: string): Promise<Project[]> {
      const projects = await listProjects(config.workspaceRoot);
      const needle = query?.trim().toLowerCase();
      if (!needle) return projects;
      return projects.filter((project) => project.name.toLowerCase().includes(needle));
    },

    async createSession(
      input: {
        prompt: string;
        project?: string;
        permissionMode?: (typeof PERMISSION_MODES)[number];
        model?: string;
        maxTurns?: number;
        maxBudgetUsd?: number;
      },
      sourceKind: SourceKind,
      client?: string,
    ): Promise<SessionView> {
      const resolved = await resolveProject(config.workspaceRoot, input.project);
      const session = await manager.create({
        prompt: input.prompt,
        project: resolved.project,
        cwd: resolved.cwd,
        source: { kind: sourceKind, ...(client ? { client } : {}) },
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.maxTurns ? { maxTurns: input.maxTurns } : {}),
        ...(input.maxBudgetUsd ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      });
      return session.toView();
    },

    listSessions(filter: { status?: string; project?: string; limit?: number } = {}): SessionView[] {
      let sessions = manager.list();
      if (filter.status) sessions = sessions.filter((session) => session.status === filter.status);
      if (filter.project) {
        const wanted = filter.project.trim().toLowerCase();
        sessions = sessions.filter(
          (session) =>
            session.project.toLowerCase() === wanted || (wanted === '.' && session.project === '.'),
        );
      }
      if (filter.limit !== undefined) sessions = sessions.slice(0, Math.max(1, filter.limit));
      return sessions;
    },

    getSession(id: string): SessionView {
      return manager.get(id).toView();
    },

    /**
     * Resolves an id or a project name for MCP. A project name means its most
     * recently updated session, because a voice model will say "homelab", not
     * an id. Unknown and ambiguous names list candidates in one sentence.
     */
    async resolveSession(name: string): Promise<SessionView> {
      const value = name.trim();
      if (!value) throw notFound('Name a session by its id (s_…) or its project folder.');

      const byId = manager.find(value);
      if (byId) return byId.toView();

      if (!value.includes('/') && value !== '.') {
        const projects = await listProjects(config.workspaceRoot);
        const matches = projects.filter((project) => project.name.toLowerCase() === value.toLowerCase());
        if (matches.length > 1) {
          throw notFound(
            `"${value}" matches ${matches.length} folders: ${matches.map((project) => project.name).join(', ')}. Use the exact name.`,
          );
        }
      }

      const resolved = await resolveProject(config.workspaceRoot, value);
      const candidates = manager
        .list()
        .filter((session) => session.project.toLowerCase() === resolved.project.toLowerCase())
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
      if (candidates.length === 0) {
        const recent = manager.list().slice(0, 5);
        throw notFound(
          `No session in "${resolved.project}".${recent.length > 0 ? ` Recent sessions: ${recent.map(describeSession).join('; ')}.` : ' Start one with start_session.'}`,
        );
      }
      return candidates[0]!;
    },

    async sendMessage(
      id: string,
      text: string,
      interrupt: boolean,
    ): Promise<{ queued: boolean; session: SessionView }> {
      const result = await manager.send(id, text, interrupt);
      return { queued: result.queued, session: result.session.toView() };
    },

    stopSession(id: string): SessionView {
      const session = manager.get(id);
      session.stop();
      return session.toView();
    },

    deleteSession(id: string): void {
      manager.remove(id);
    },

    listPrompts() {
      return manager.prompts();
    },

    answerPrompt(promptId: string, answer: Parameters<SessionManager['answer']>[1]): SessionView {
      const session = manager.answer(promptId, answer);
      return session.toView();
    },

    async events(
      id: string,
      after: number,
      waitSeconds: number,
      signal?: AbortSignal,
    ): Promise<{ status: SessionView['status']; events: SessionEvent[] }> {
      const session = manager.get(id);
      const events = await session.eventsAfter(after, waitSeconds * 1000, signal);
      return { status: session.toView().status, events };
    },
  };
}

function describeSession(session: SessionView): string {
  return `${session.id} (${session.project}, ${session.status}, "${session.title.slice(0, 40)}")`;
}
