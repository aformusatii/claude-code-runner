import {
  type HarnessModel,
  type HarnessProvider,
  type HarnessView,
  type Health,
  PERMISSION_MODES,
  type PermissionMode,
  type Project,
  type SessionDefaultsView,
  type SessionEvent,
  type SessionView,
  type SetSessionDefaultsInput,
  type SourceKind,
} from '@app/shared';
import type { Config } from '../env.ts';
import { notFound, validationError } from '../lib/errors.ts';
import { matchModel, qualifiedModelId } from './harness/opencode/models.ts';
import type { OpenCodeBackend } from './harness/opencode/server.ts';
import type { ModelInfo } from './harness/opencode/types.ts';
import type { HarnessRegistry } from './harness/registry.ts';
import type { Harness } from './harness/types.ts';
import { listProjects, resolveProject } from './projects.ts';
import type { SessionManager } from './session.ts';
import type { Store } from './store.ts';

/**
 * The ONE service layer. Hono routes and MCP tools call these functions, so a
 * business rule, a validation message or a lookup exists exactly once.
 */
export type Service = ReturnType<typeof createService>;

/** What MCP and the service agree a harness offers right now. */
export type HarnessCatalogEntry = {
  id: string;
  label: string;
  available: boolean;
  reason: string | null;
  permissionModes: PermissionMode[];
  defaultModel: string | null;
  /** Every live model the harness accepts. */
  models: HarnessModel[];
  /** The subset MCP may use, canonical ids, default first. */
  offeredModels: string[];
};
export type HarnessCatalog = HarnessCatalogEntry[];

type LoadedHarness = HarnessCatalogEntry & { providerModels: ModelInfo[] };

/** Claude Code's model aliases; the SDK has no live model list endpoint. */
const CLAUDE_MODELS: HarnessModel[] = [
  { id: 'sonnet', name: 'Sonnet' },
  { id: 'opus', name: 'Opus' },
  { id: 'haiku', name: 'Haiku' },
];

const CATALOG_TTL_MS = 30_000;

const defaultModelKey = (harnessId: string) => `harness:${harnessId}:defaultModel`;
const mcpModelsKey = (harnessId: string) => `harness:${harnessId}:mcpModels`;
// Runner-wide start defaults. The model is deliberately NOT stored here: it is
// the selected harness's own `harness:<id>:defaultModel`, so Settings' per-
// harness default and the session default can never disagree.
const defaultHarnessKey = 'defaults:harness';
const defaultPermissionModeKey = 'defaults:permissionMode';
const defaultProjectKey = 'defaults:project';
const isClaudeModel = (value: string) =>
  CLAUDE_MODELS.some((model) => model.id === value) || value.startsWith('claude-');

/**
 * LLM MCP clients fill optional fields instead of omitting them and copy the
 * word "default" from the description. Treat "", ".", whitespace and "default"
 * (any case) as "not specified", so they use the configured default project and
 * then the workspace root. Consequence: a real folder named "default" cannot be
 * reached by that name; use another folder or an explicit relative path.
 */
function normalizeProjectInput(project: string | undefined): string | undefined {
  const value = project?.trim();
  if (!value || value === '.' || value.toLowerCase() === 'default') return undefined;
  return value;
}

/** Stored `harness:<id>:mcpModels`; null means "automatic". */
function parseMcpModels(value: string | undefined): string[] | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) return null;
    const ids = parsed
      .filter((id): id is string => typeof id === 'string')
      .map((id) => id.trim())
      .filter(Boolean);
    return ids.length > 0 ? ids : null;
  } catch {
    return null;
  }
}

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

  // The MCP handler asks for the catalog on every request. Keep it cheap for a
  // short while; a default-model or provider-auth write invalidates it.
  let catalogCache: { at: number; value: Promise<LoadedHarness[]> } | null = null;
  const invalidateCatalog = () => {
    catalogCache = null;
  };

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
      // Validate the harness and model BEFORE resolving the project or creating
      // anything: a bad request must not leave a session or start a harness.
      const harness = await defaultHarnessEntry(input.harness);
      const requestedModel = input.model?.trim();
      const model = requestedModel
        ? validateModel(harness, requestedModel)
        : (harness.defaultModel ?? undefined);
      if (sourceKind === 'mcp' && requestedModel && model && !harness.offeredModels.includes(model)) {
        const detail = offeredModelDetail(harness, model);
        throw validationError({ model: detail }, detail);
      }
      // The configured default applies as-is to every caller that omitted a
      // mode. The only start-time check is harness support: a stale default is
      // an operator error, not something to silently downgrade.
      const explicitMode = input.permissionMode;
      const permissionMode = explicitMode ?? configuredPermissionMode();
      if (!harness.permissionModes.includes(permissionMode)) {
        const detail = explicitMode
          ? `The "${harness.id}" harness does not support permissionMode "${permissionMode}". It supports: ${harness.permissionModes.join(', ')}.`
          : `The runner default permissionMode "${permissionMode}" is not supported by harness "${harness.id}". It supports: ${harness.permissionModes.join(', ')}. Set another default in Settings.`;
        throw validationError({ permissionMode: detail }, detail);
      }

      // An omitted project uses the stored default; nothing stored keeps the
      // historical "whole workspace" fallback. A bad stored folder gets a
      // sentence that says how to fix it, unlike a raw path error.
      const requestedProject = normalizeProjectInput(input.project);
      const defaultProject = store.getSetting(defaultProjectKey)?.trim();
      let resolved: { project: string; cwd: string };
      try {
        resolved = await resolveProject(
          config.workspaceRoot,
          requestedProject || defaultProject || undefined,
        );
      } catch (error) {
        if (requestedProject) throw error;
        const detail = defaultProject
          ? `The default project folder "${defaultProject}" could not be used. Set another in Settings or pass project.`
          : 'No default project folder is set and the workspace root could not be used. Set one in Settings or pass project.';
        throw validationError({ project: detail }, detail);
      }
      const session = await manager.create({
        prompt: input.prompt,
        project: resolved.project,
        cwd: resolved.cwd,
        source: { kind: sourceKind, ...(client ? { client } : {}) },
        harness: harness.id,
        permissionMode,
        ...(model ? { model } : {}),
        ...(input.maxTurns ? { maxTurns: input.maxTurns } : {}),
        ...(input.maxBudgetUsd ? { maxBudgetUsd: input.maxBudgetUsd } : {}),
      });
      return session.toView();
    },

    /** The effective start defaults: stored value → env fallback → harness capability. */
    async sessionDefaults(harnessId?: string): Promise<SessionDefaultsView> {
      const entry = await defaultHarnessEntry(harnessId);
      return {
        harness: entry.id,
        model: entry.defaultModel,
        project: store.getSetting(defaultProjectKey)?.trim() || null,
        permissionMode: configuredPermissionMode(),
      };
    },

    /** Replaces the start defaults, validated against the live harness catalog. */
    async setSessionDefaults(input: SetSessionDefaultsInput): Promise<SessionDefaultsView> {
      const harness = harnesses.get(input.harness);
      if (!harness) {
        const detail = `Unknown harness "${input.harness}". Use one of: ${usableHarnessIds(await catalogEntries())}.`;
        throw validationError({ harness: detail }, detail);
      }
      // Live, not the short-lived cache: a model or mode just added must work.
      const entry = await loadHarness(harness);
      if (!entry.available) {
        const detail = `Harness "${entry.id}" is unavailable: ${entry.reason ?? 'not set up'}.`;
        throw validationError({ harness: detail }, detail);
      }
      if (!entry.permissionModes.includes(input.permissionMode)) {
        const detail = `The "${entry.id}" harness does not support permissionMode "${input.permissionMode}". It supports: ${entry.permissionModes.join(', ')}.`;
        throw validationError({ permissionMode: detail }, detail);
      }
      if (input.permissionMode === 'bypassPermissions' && !config.allowBypassPermissions) {
        const detail = 'bypassPermissions is disabled on this runner (ALLOW_BYPASS_PERMISSIONS).';
        throw validationError({ permissionMode: detail }, detail);
      }
      const canonicalModel = input.model ? validateModel(entry, input.model) : null;
      // The same realpath/inside-root check as a session's project parameter.
      // `resolveProject` returns '.' for the root, which is the same as unset.
      const resolvedProject = input.project
        ? await resolveProject(config.workspaceRoot, input.project)
        : null;
      const canonicalProject =
        resolvedProject && resolvedProject.project !== '.' ? resolvedProject.project : null;

      store.setSetting(defaultHarnessKey, entry.id);
      store.setSetting(defaultPermissionModeKey, input.permissionMode);
      // The model lives in the harness's own default, never in a second key.
      if (canonicalModel) store.setSetting(defaultModelKey(entry.id), canonicalModel);
      else store.deleteSetting(defaultModelKey(entry.id));
      if (canonicalProject) store.setSetting(defaultProjectKey, canonicalProject);
      else store.deleteSetting(defaultProjectKey);
      invalidateCatalog();

      // Re-read via loadHarness so the returned model is the canonical id (or
      // the env fallback), exactly what a subsequent session would use.
      const fresh = await loadHarness(harness);
      return {
        harness: fresh.id,
        model: fresh.defaultModel,
        project: canonicalProject,
        permissionMode: input.permissionMode,
      };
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
            // Kept raw here: this endpoint must stay cheap and must not start
            // OpenCode just to canonicalise a legacy bare default. The catalog
            // (MCP) returns the canonical id.
            defaultModel: store.getSetting(defaultModelKey(harness.id)) ?? null,
          };
        }),
      );
    },

    async catalog(): Promise<HarnessCatalog> {
      const entries = await catalogEntries();
      return entries.map(({ providerModels: _providerModels, ...entry }) => ({
        ...entry,
        permissionModes: [...entry.permissionModes],
        models: entry.models.map((model) => ({ ...model })),
        offeredModels: [...entry.offeredModels],
      }));
    },

    async harnessModels(id: string): Promise<HarnessModel[]> {
      if (!harnesses.get(id)) throw notFound(`Unknown harness "${id}".`);
      return (await listHarnessModels(id)).models;
    },

    async harnessProviders(id: string): Promise<HarnessProvider[]> {
      if (id !== 'opencode' || !opencode) return [];
      const client = await opencode.ensureClient();
      const [providers, credentials, models] = await Promise.all([
        client.listKeyIntegrations(),
        client.listCredentials(),
        client.listModels(),
      ]);
      return providers
        .map((provider) => {
          const configured = credentials.some(
            (credential) => credential.integrationID === provider.id && credential.active !== false,
          );
          const providerModels = models
            .filter((model) => model.providerID === provider.id)
            .map((model) => ({ id: qualifiedModelId(model), name: model.name }));
          return { id: provider.id, name: provider.name, configured, models: providerModels };
        })
        .sort((a, b) => (a.id === 'deepseek' ? -1 : b.id === 'deepseek' ? 1 : a.name.localeCompare(b.name)));
    },

    /** Forwards a provider key to OpenCode's own auth store. The runner never keeps, logs or returns it. */
    async setProviderAuth(id: string, providerId: string, apiKey: string): Promise<void> {
      const client = await requireOpenCode(id).ensureClient();
      const provider = (await client.listKeyIntegrations()).find((entry) => entry.id === providerId);
      if (!provider) throw notFound(`Unknown provider "${providerId}".`);
      await client.connectKey(provider.id, apiKey);
      invalidateCatalog();
    },

    /** Removes every credential OpenCode holds for a provider. */
    async removeProviderAuth(id: string, providerId: string): Promise<void> {
      const client = await requireOpenCode(id).ensureClient();
      const provider = (await client.listKeyIntegrations()).find((entry) => entry.id === providerId);
      if (!provider) throw notFound(`Unknown provider "${providerId}".`);
      const credentials = await client.listCredentials();
      for (const credential of credentials) {
        if (credential.integrationID === provider.id) {
          await client.deleteCredential(credential.id);
        }
      }
      invalidateCatalog();
    },

    getDefaultModel(id: string): string | null {
      return store.getSetting(defaultModelKey(id)) ?? null;
    },

    getMcpModels(id: string): string[] | null {
      if (!harnesses.get(id)) throw notFound(`Unknown harness "${id}".`);
      return parseMcpModels(store.getSetting(mcpModelsKey(id)));
    },

    async setMcpModels(id: string, ids: string[] | null): Promise<void> {
      const harness = harnesses.get(id);
      if (!harness) {
        const detail = `Unknown harness "${id}". Use one of: ${usableHarnessIds(await catalogEntries())}.`;
        throw validationError({ harness: detail }, detail);
      }
      // Validate against the live list, not the short-lived catalog cache, so a
      // newly added model can be picked immediately.
      const entry = await loadHarness(harness);
      if (!entry.available) {
        const detail = `Harness "${id}" is unavailable: ${entry.reason ?? 'not set up'}.`;
        throw validationError({ harness: detail }, detail);
      }
      if (!ids || ids.length === 0) {
        store.deleteSetting(mcpModelsKey(id));
        invalidateCatalog();
        return;
      }
      const canonicalIds: string[] = [];
      for (const value of ids) {
        const canonical = validateModel(entry, value);
        if (!canonicalIds.includes(canonical)) canonicalIds.push(canonical);
      }
      store.setSetting(mcpModelsKey(id), JSON.stringify(canonicalIds));
      invalidateCatalog();
    },

    async setDefaultModel(id: string, model: string): Promise<void> {
      const harness = harnesses.get(id);
      if (!harness) {
        const detail = `Unknown harness "${id}". Use one of: ${usableHarnessIds(await catalogEntries())}.`;
        throw validationError({ harness: detail }, detail);
      }
      // A newly added model must be selectable immediately, so read the live
      // list instead of the short-lived catalog cache.
      const entry = await loadHarness(harness);
      if (!entry.available) {
        const detail = `Harness "${id}" is unavailable: ${entry.reason ?? 'not set up'}.`;
        throw validationError({ harness: detail }, detail);
      }
      const canonical = validateModel(entry, model);
      store.setSetting(defaultModelKey(id), canonical);
      invalidateCatalog();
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

  async function listHarnessModels(id: string): Promise<{
    models: HarnessModel[];
    providerModels: ModelInfo[];
    configuredProviders: Set<string>;
  }> {
    if (id === 'claude') {
      return {
        models: CLAUDE_MODELS.map((model) => ({ ...model })),
        providerModels: [],
        configuredProviders: new Set(),
      };
    }
    if (id === 'opencode' && opencode) {
      const client = await opencode.ensureClient();
      const [models, integrations, credentials] = await Promise.all([
        client.listModels(),
        client.listKeyIntegrations(),
        client.listCredentials(),
      ]);
      const configuredProviders = new Set(
        integrations
          .filter((integration) =>
            credentials.some(
              (credential) => credential.integrationID === integration.id && credential.active !== false,
            ),
          )
          .map((integration) => integration.id),
      );
      return {
        models: models.map((model) => ({ id: qualifiedModelId(model), name: model.name })),
        providerModels: models,
        configuredProviders,
      };
    }
    return { models: [], providerModels: [], configuredProviders: new Set() };
  }

  async function loadHarness(harness: Harness): Promise<LoadedHarness> {
    let available = true;
    let reason: string | null = null;
    try {
      const state = await harness.availability();
      available = state.available;
      reason = state.reason;
    } catch (error) {
      available = false;
      reason = errorText(error);
    }

    let models: HarnessModel[] = [];
    let providerModels: ModelInfo[] = [];
    let configuredProviders = new Set<string>();
    if (available) {
      try {
        const listed = await listHarnessModels(harness.id);
        models = listed.models;
        providerModels = listed.providerModels;
        configuredProviders = listed.configuredProviders;
      } catch (error) {
        // A harness whose catalog cannot be listed is reported as unavailable:
        // initialize must never fail because OpenCode is down.
        available = false;
        reason = `Could not list models: ${errorText(error)}`;
      }
    }

    // The stored per-harness default wins. DEFAULT_MODEL is claude-only: it is a
    // Claude alias unless the deployment explicitly set an OpenCode default, and
    // applying it to every harness sent a Claude alias to OpenCode.
    const stored = store.getSetting(defaultModelKey(harness.id));
    const fallback = harness.id === 'claude' ? config.model : undefined;
    const defaultModel =
      canonicalModel(harness.id, providerModels, stored) ??
      canonicalModel(harness.id, providerModels, fallback);
    const picked = parseMcpModels(store.getSetting(mcpModelsKey(harness.id)));
    const offeredModels = effectiveOfferedModels(
      harness.id,
      models,
      providerModels,
      configuredProviders,
      defaultModel,
      picked,
    );

    return {
      id: harness.id,
      label: harness.label,
      available,
      reason,
      permissionModes: [...harness.capabilities.permissionModes],
      defaultModel,
      models,
      offeredModels,
      providerModels,
    };
  }

  async function catalogEntries(): Promise<LoadedHarness[]> {
    const cached = catalogCache;
    if (cached && Date.now() - cached.at < CATALOG_TTL_MS) return cached.value;
    const value = Promise.all(harnesses.list().map(loadHarness));
    catalogCache = { at: Date.now(), value };
    value.catch(() => {
      if (catalogCache?.value === value) catalogCache = null;
    });
    return value;
  }

  /**
   * The harness a call without an explicit one uses. The stored default wins
   * while it is available; otherwise the registry/env default, then any
   * available harness, so a stale setting or a sick harness never makes every
   * front door fail. An explicit id stays strict through resolveHarness.
   */
  async function defaultHarnessEntry(harnessId?: string): Promise<LoadedHarness> {
    if (harnessId?.trim()) return resolveHarness(harnessId);
    const entries = await catalogEntries();
    const stored = store.getSetting(defaultHarnessKey)?.trim();
    for (const id of [stored, harnesses.defaultId()]) {
      const entry = id ? entries.find((candidate) => candidate.id === id && candidate.available) : undefined;
      if (entry) return entry;
    }
    const available = entries.find((candidate) => candidate.available);
    if (available) return available;
    const detail = `No harness is available right now. Enabled: ${entries.map((entry) => entry.id).join(', ') || 'none'}.`;
    throw validationError({ harness: detail }, detail);
  }

  /**
   * The operator's configured default permission mode (Settings, then
   * PERMISSION_MODE). It is applied as-is to every session whose caller omits a
   * mode, including over MCP: MCP_PERMISSION_MODES only limits an explicit
   * choice. Harness support is checked when a session starts; this never
   * silently downgrades a configured value.
   */
  function configuredPermissionMode(): PermissionMode {
    const stored = store.getSetting(defaultPermissionModeKey)?.trim();
    if (stored && (PERMISSION_MODES as readonly string[]).includes(stored)) {
      return stored as PermissionMode;
    }
    return config.permissionMode;
  }

  async function resolveHarness(id?: string): Promise<LoadedHarness> {
    const entries = await catalogEntries();
    const wanted = id?.trim() || harnesses.defaultId();
    const entry = entries.find((candidate) => candidate.id === wanted);
    if (!entry) {
      const detail = `Unknown harness "${wanted}". Use one of: ${usableHarnessIds(entries)}.`;
      throw validationError({ harness: detail }, detail);
    }
    if (!entry.available) {
      const usable = entries.filter((candidate) => candidate.available).map((candidate) => candidate.id);
      const detail = `Harness "${wanted}" is unavailable: ${entry.reason ?? 'not set up'}. ${
        usable.length > 0 ? `Use one of: ${usable.join(', ')}.` : 'No harness is available right now.'
      }`;
      throw validationError({ harness: detail }, detail);
    }
    return entry;
  }

  function canonicalModel(
    harnessId: string,
    providerModels: readonly ModelInfo[],
    selection: string | undefined,
  ): string | null {
    const value = selection?.trim();
    if (!value) return null;
    if (harnessId === 'claude') return isClaudeModel(value) ? value : null;
    if (harnessId === 'opencode') {
      const match = matchModel(providerModels, value);
      if (match.exact) return qualifiedModelId(match.exact);
      const [single] = match.bare;
      if (match.bare.length === 1 && single) return qualifiedModelId(single);
    }
    return null;
  }

  function effectiveOfferedModels(
    harnessId: string,
    models: HarnessModel[],
    providerModels: readonly ModelInfo[],
    configuredProviders: ReadonlySet<string>,
    defaultModel: string | null,
    picked: string[] | null,
  ): string[] {
    const liveIds = models.map((model) => model.id);
    let offered: string[];

    if (picked) {
      const wanted = new Set<string>();
      for (const id of picked) {
        const canonical = canonicalModel(harnessId, providerModels, id);
        if (canonical && liveIds.includes(canonical)) wanted.add(canonical);
      }
      offered = liveIds.filter((id) => wanted.has(id));
      // A full Claude id is valid even though the alias catalog does not list it.
      if (harnessId === 'claude') {
        for (const id of picked) {
          const canonical = canonicalModel(harnessId, providerModels, id);
          if (canonical && !offered.includes(canonical)) offered.push(canonical);
        }
      }
    } else if (harnessId === 'opencode') {
      // Automatic: only providers with a configured key; never the free provider.
      offered = providerModels
        .filter((model) => configuredProviders.has(model.providerID))
        .map(qualifiedModelId)
        .filter((id) => liveIds.includes(id));
    } else {
      offered = [...liveIds];
    }

    // The default is always offered, and first. It may be a full Claude id that
    // is not in the alias list.
    if (defaultModel) offered = [defaultModel, ...offered.filter((id) => id !== defaultModel)];
    if (offered.length > 0) return offered;

    const [first] = liveIds;
    if (first) return [first];
    return defaultModel ? [defaultModel] : [];
  }

  function offeredModelDetail(entry: LoadedHarness, value: string): string {
    const offered = entry.offeredModels.join(', ') || 'none';
    const fallback = entry.defaultModel
      ? `The default is ${entry.defaultModel}; omit model to use it.`
      : 'Omit model to use the harness default.';
    return `Model "${value}" is not offered over MCP for harness ${entry.id}. Use one of: ${offered}. ${fallback}`;
  }

  function validateModel(entry: LoadedHarness, selection: string): string {
    const value = selection.trim();
    const canonical = canonicalModel(entry.id, entry.providerModels, value);
    if (canonical) return canonical;
    const detail = unknownModelDetail(entry, value);
    throw validationError({ model: detail }, detail);
  }

  function unknownModelDetail(entry: LoadedHarness, value: string): string {
    const ids = entry.models.map((model) => model.id);
    const omit = entry.defaultModel
      ? `or omit model to use the default (${entry.defaultModel}).`
      : 'or omit model to use the harness default.';
    if (entry.id === 'claude') {
      return `Unknown model "${value}" for harness claude. Use one of: ${ids.join(', ')}, or a full Claude model id starting with "claude-"; ${omit}`;
    }
    const match = matchModel(entry.providerModels, value);
    if (match.bare.length > 1) {
      return `Model "${value}" matches more than one provider for harness ${entry.id}. Use one of: ${match.bare.map(qualifiedModelId).join(', ')}, ${omit}`;
    }
    return `Unknown model "${value}" for harness ${entry.id}. Use one of: ${ids.join(', ') || 'no models are available'}, ${omit}`;
  }

  function usableHarnessIds(entries: LoadedHarness[]): string {
    const usable = entries.filter((entry) => entry.available).map((entry) => entry.id);
    return usable.join(', ') || entries.map((entry) => entry.id).join(', ') || 'none';
  }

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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
