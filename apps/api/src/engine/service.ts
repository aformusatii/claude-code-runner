import {
  type HarnessModel,
  type HarnessProvider,
  type HarnessView,
  type Health,
  PERMISSION_MODES,
  type Project,
  type SessionEvent,
  type SessionView,
  type SourceKind,
} from '@app/shared';
import type { Config } from '../env.ts';
import { notFound } from '../lib/errors.ts';
import type { OpenCodeBackend } from './harness/opencode/server.ts';
import type { HarnessRegistry } from './harness/registry.ts';
import { listProjects, resolveProject } from './projects.ts';
import type { SessionManager } from './session.ts';
import type { Store } from './store.ts';

/**
 * The ONE service layer. Hono routes and MCP tools call these functions, so a
 * business rule, a validation message or a lookup exists exactly once.
 */
export type Service = ReturnType<typeof createService>;

/** Claude Code's model aliases; the SDK has no live model list endpoint. */
const CLAUDE_MODELS: HarnessModel[] = [
  { id: 'sonnet', name: 'Sonnet' },
  { id: 'opus', name: 'Opus' },
  { id: 'haiku', name: 'Haiku' },
];

const defaultModelKey = (harnessId: string) => `harness:${harnessId}:defaultModel`;

export function createService({
  manager,
  config,
  harnesses,
  store,
  opencode,
}: {
  manager: SessionManager;
  config: Config;
  harnesses: HarnessRegistry;
  store: Store;
  opencode?: OpenCodeBackend;
}) {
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
        harness?: string;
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
        ...(input.harness ? { harness: input.harness } : {}),
        ...(input.permissionMode ? { permissionMode: input.permissionMode } : {}),
        ...(input.model ? { model: input.model } : {}),
        ...(input.maxTurns ? { maxTurns: input.maxTurns } : {}),
        ...(input.maxBudgetUsd ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      });
      return session.toView();
    },

    async harnesses(): Promise<HarnessView[]> {
      return Promise.all(
        harnesses.list().map(async (harness) => {
          const availability = await harness.availability();
          return {
            id: harness.id,
            label: harness.label,
            available: availability.available,
            reason: availability.reason,
            capabilities: {
              ...harness.capabilities,
              permissionModes: [...harness.capabilities.permissionModes],
            },
            defaultModel: store.getSetting(defaultModelKey(harness.id)) ?? null,
          };
        }),
      );
    },

    async harnessModels(id: string): Promise<HarnessModel[]> {
      if (!harnesses.get(id)) throw notFound(`Unknown harness "${id}".`);
      if (id === 'claude') return CLAUDE_MODELS;
      if (id === 'opencode' && opencode) {
        const client = await opencode.ensureClient();
        const models = await client.listModels();
        return models.map((model) => ({ id: model.id, name: model.name }));
      }
      return [];
    },

    async harnessProviders(id: string): Promise<HarnessProvider[]> {
      if (id !== 'opencode' || !opencode) return [];
      const client = await opencode.ensureClient();
      const [providers, credentials, models] = await Promise.all([
        client.listProviders(),
        client.listCredentials(),
        client.listModels(),
      ]);
      return (
        providers
          // Key-based providers only: skip the OpenCode Console (OAuth) provider.
          .filter((provider) => provider.integrationID && provider.id !== 'opencode')
          .map((provider) => {
            const configured = credentials.some(
              (credential) =>
                credential.integrationID === provider.integrationID && credential.active !== false,
            );
            const providerModels = models
              .filter((model) => model.providerID === provider.id)
              .map((model) => ({ id: model.id, name: model.name }));
            return { id: provider.id, name: provider.name, configured, models: providerModels };
          })
          .sort((a, b) => (a.id === 'deepseek' ? -1 : b.id === 'deepseek' ? 1 : a.name.localeCompare(b.name)))
      );
    },

    /** Forwards a provider key to OpenCode's own auth store. The runner never keeps, logs or returns it. */
    async setProviderAuth(id: string, providerId: string, apiKey: string): Promise<void> {
      const client = await requireOpenCode(id).ensureClient();
      const provider = (await client.listProviders()).find((entry) => entry.id === providerId);
      if (!provider?.integrationID) throw notFound(`Unknown provider "${providerId}".`);
      await client.connectKey(provider.integrationID, apiKey);
    },

    /** Removes every credential OpenCode holds for a provider. */
    async removeProviderAuth(id: string, providerId: string): Promise<void> {
      const client = await requireOpenCode(id).ensureClient();
      const provider = (await client.listProviders()).find((entry) => entry.id === providerId);
      if (!provider?.integrationID) throw notFound(`Unknown provider "${providerId}".`);
      const credentials = await client.listCredentials();
      for (const credential of credentials) {
        if (credential.integrationID === provider.integrationID) {
          await client.deleteCredential(credential.id);
        }
      }
    },

    getDefaultModel(id: string): string | null {
      return store.getSetting(defaultModelKey(id)) ?? null;
    },

    setDefaultModel(id: string, model: string): void {
      if (!harnesses.get(id)) throw notFound(`Unknown harness "${id}".`);
      store.setSetting(defaultModelKey(id), model);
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

  function requireOpenCode(id: string): OpenCodeBackend {
    if (id !== 'opencode' || !opencode) {
      throw notFound('Provider management is only available for the opencode harness.');
    }
    return opencode;
  }
}

function describeSession(session: SessionView): string {
  return `${session.id} (${session.project}, ${session.status}, "${session.title.slice(0, 40)}")`;
}
