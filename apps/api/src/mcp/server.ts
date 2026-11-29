import { AsyncLocalStorage } from 'node:async_hooks';
import {
  listProjectsInputSchema,
  type PermissionMode,
  type Prompt,
  SESSION_STATUSES,
  type SessionEvent,
  type SessionView,
  sessionEventSchema,
  sessionViewSchema,
} from '@app/shared';
import {
  type CallToolResult,
  CLIENT_INFO_META_KEY,
  createMcpHandler,
  type McpHttpHandler,
  McpServer,
  type ServerContext,
} from '@modelcontextprotocol/server';
import { z } from 'zod';
import type { HarnessCatalog, Service } from '../engine/service.ts';
import type { Config } from '../env.ts';
import { AppError, validationError } from '../lib/errors.ts';
import { instructions } from './instructions.ts';

const VERSION = '1.0.0';

/**
 * What the caller should expect after starting or messaging a session. Only a
 * configured webhook tells anyone that the agent finished or asked something;
 * without one, promising "you will hear" made a voice model poll get_session
 * in the same turn until it produced garbage (2026-11-20).
 */
function followUp(config: Config): { notified: boolean; after: string } {
  return config.webhookUrl
    ? { notified: true, after: "You'll hear when the agent finishes or asks something." }
    : {
        notified: false,
        after:
          'It works for minutes and nobody is notified when it ends: do not check on it now and do not promise to report back. Tell the user they can ask for its status later; then call get_session with this id.',
      };
}

/** The start_session harness parameter: a strict enum, described briefly. */
function describeHarnessParameter(config: Config, catalog: HarnessCatalog): string {
  const listed =
    catalog
      .map((entry) =>
        entry.available
          ? `${entry.id} (available)`
          : `${entry.id} (unavailable: ${entry.reason ?? 'not set up'})`,
      )
      .join(', ') || config.enabledHarnesses.join(', ');
  return `Which harness runs the session: ${listed}. Omit to use the runner's default.`;
}

/** The start_session model parameter: only the models offered over MCP. */
function describeModelParameter(catalog: HarnessCatalog): string {
  if (catalog.length === 0) return 'The model id. Omit for the runner default.';
  const parts = catalog.map((entry) => {
    if (!entry.available) return `${entry.id}: unavailable`;
    const models = entry.offeredModels
      .map((id) => (id === entry.defaultModel ? `${id} (default)` : id))
      .join(', ');
    return `${entry.id}: ${models || 'default only'}`;
  });
  return `The model id. ${parts.join('. ')}. Omit for the default.`;
}

type ToolOutput = { text: string; structured: Record<string, unknown> };

/** Short, accurate copy for each mode, so the model sees what it is choosing. */
const MODE_DESCRIPTIONS: Record<PermissionMode, string> = {
  default: 'The agent asks the user before edits and commands (questions come back by voice).',
  acceptEdits: 'File edits are auto-approved, commands still ask.',
  plan: 'Read-only planning, changes nothing.',
  auto: 'The agent uses its judgement about when to ask.',
  dontAsk:
    'Never asks, but DENIES every tool that is not pre-approved, so it effectively cannot change anything. Not for building things.',
  bypassPermissions:
    'Runs every tool without asking and without questions. Use only when the user explicitly says not to ask / to give full permissions / to just do it.',
};

/** One readable sentence listing the modes this deployment allows over MCP. */
function describePermissionModes(allowed: readonly PermissionMode[]): string {
  const modes = allowed.map((mode) => `${mode}: ${MODE_DESCRIPTIONS[mode]}`).join(' ');
  return `Which permission mode to run in. Omitted never escalates. ${modes}`;
}

/**
 * The mode used when `start_session` omits `permissionMode`. It must never
 * escalate: prefer PERMISSION_MODE only when it is a non-bypass mode the MCP
 * list allows, then `default` when listed, then the first listed non-bypass
 * mode. Bypass is chosen only when it is the sole listed mode.
 */
function fallbackPermissionMode(
  permissionMode: PermissionMode,
  allowed: readonly PermissionMode[],
): PermissionMode {
  if (permissionMode !== 'bypassPermissions' && allowed.includes(permissionMode)) {
    return permissionMode;
  }
  if (allowed.includes('default')) return 'default';
  return allowed.find((mode) => mode !== 'bypassPermissions') ?? 'bypassPermissions';
}

/**
 * The stateless handler serves each request with a fresh server instance, so
 * there is no connection to hang client info on. The modern protocol repeats
 * the client info in every request's `_meta`; a 2025 client only sends it in
 * `initialize`. We read it from the request body here and carry it through the
 * request's async context, so `start_session` can record who started a job.
 */
const clientContext = new AsyncLocalStorage<{ name?: string; catalog: HarnessCatalog }>();
/**
 * A 2025 client sends `clientInfo` only in `initialize`, and stateless serving
 * has no connection to remember it on. Keep the last one as a fallback: the
 * runner has one owner, and a modern client repeats its info per request.
 */
let lastInitializeClientName: string | undefined;

/** One MCP server instance per HTTP request (the handler is stateless). */
export function createRunnerMcpHandler(service: Service, config: Config): McpHttpHandler {
  const handler = createMcpHandler(
    () => {
      const catalog = clientContext.getStore()?.catalog ?? [];
      return buildServer(service, config, catalog);
    },
    {
      legacy: 'stateless',
      keepAliveMs: 15_000,
    },
  );
  return {
    ...handler,
    async fetch(request, options) {
      const client = await readClientName(request);
      // The catalog is cached in the service, so this does not hit OpenCode on
      // every request. A failure here must not make initialize fail.
      const catalog = await service.catalog().catch((error) => {
        console.error('MCP catalog failed:', error);
        return [] as HarnessCatalog;
      });
      return clientContext.run({ ...client, catalog }, () => handler.fetch(request, options));
    },
  };
}

async function readClientName(request: Request): Promise<{ name?: string }> {
  if (request.method !== 'POST') return {};
  try {
    const body = (await request.clone().json()) as unknown;
    const messages = Array.isArray(body) ? body : [body];
    for (const message of messages) {
      const params = (message as { params?: Record<string, unknown> })?.params;
      const meta = params?._meta as Record<string, unknown> | undefined;
      const fromMeta = meta?.[CLIENT_INFO_META_KEY] as { name?: unknown } | undefined;
      if (typeof fromMeta?.name === 'string') return { name: fromMeta.name };
      const fromInitialize = params?.clientInfo as { name?: unknown } | undefined;
      if (typeof fromInitialize?.name === 'string') {
        lastInitializeClientName = fromInitialize.name;
        return { name: fromInitialize.name };
      }
    }
  } catch {
    // Not JSON, or no client info: the handler will answer the request itself.
  }
  return { name: lastInitializeClientName };
}

export function buildServer(service: Service, config: Config, catalog: HarnessCatalog) {
  const server = new McpServer(
    { name: 'claude-code-runner', version: VERSION },
    { instructions: instructions(config, catalog) },
  );

  const allowed = config.mcpPermissionModes;
  // A strict enum so the model sees exactly which modes it may choose, with a
  // readable error for an unknown string from an older client. When no mode is
  // allowed the schema stays a plain string and the handler rejects everything.
  const permissionModeSchema =
    allowed.length > 0
      ? z
          .enum(allowed as [PermissionMode, ...PermissionMode[]], {
            error: `Not allowed over MCP. Use one of: ${allowed.join(', ')}.`,
          })
          .describe(describePermissionModes(allowed))
          .optional()
      : z.string().optional();

  const harnessIds = catalog.length > 0 ? catalog.map((entry) => entry.id) : [...config.enabledHarnesses];
  const usableHarnesses = catalog.filter((entry) => entry.available).map((entry) => entry.id);
  const harnessSchema =
    harnessIds.length > 0
      ? z
          .enum(harnessIds as [string, ...string[]], {
            error: `Not a usable harness. Use one of: ${usableHarnesses.length > 0 ? usableHarnesses.join(', ') : harnessIds.join(', ')}.`,
          })
          .describe(describeHarnessParameter(config, catalog))
          .optional()
      : z.string().optional();

  server.registerTool(
    'list_projects',
    {
      title: 'List projects',
      description:
        'List the folders the agent can work in. Use the name as the project on start_session. Filter with query.',
      inputSchema: listProjectsInputSchema,
      outputSchema: z.object({
        projects: z.array(z.object({ name: z.string(), path: z.string(), git: z.boolean() })),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query }) =>
      runTool(async () => {
        const projects = await service.listProjects(query);
        const names = projects.slice(0, 10).map((project) => project.name);
        const text =
          projects.length === 0
            ? 'No folders match that name.'
            : `I can work in ${projects.length} folder${projects.length === 1 ? '' : 's'}: ${names.join(', ')}.${projects.length > 10 ? ' And more; use a query to narrow it.' : ''}`;
        return { text, structured: { projects } };
      }),
  );

  server.registerTool(
    'list_harnesses',
    {
      title: 'List agent harnesses',
      description:
        'List the agent harnesses a session can run on, whether each is available, and the permission modes each supports.',
      inputSchema: z.object({}),
      outputSchema: z.object({
        harnesses: z.array(
          z.object({
            id: z.string(),
            label: z.string(),
            available: z.boolean(),
            reason: z.string().nullable(),
            permissionModes: z.array(z.string()),
            defaultModel: z.string().nullable(),
            offeredModels: z.array(z.string()),
          }),
        ),
      }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async () =>
      runTool(async () => {
        const shown = catalog
          .map((harness) => {
            if (!harness.available) {
              return `${harness.label} (${harness.id}): unavailable: ${harness.reason ?? 'not set up'}; do not use.`;
            }
            const models = harness.offeredModels.join(', ') || 'none';
            const fallback = harness.defaultModel ?? 'the harness default';
            return `${harness.label} (${harness.id}): available; default ${fallback}; models ${models}; modes ${harness.permissionModes.join(', ')}.`;
          })
          .join(' ');
        const data = catalog.map(({ models: _models, ...harness }) => harness);
        return { text: shown || 'No harnesses.', structured: { harnesses: data } };
      }),
  );

  server.registerTool(
    'start_session',
    {
      title: 'Start a session',
      description: `Start a session with a task in a folder. This is the preferred tool: it applies the runner's default harness, model and permission mode, so do not choose those yourself. Returns at once with a session handle; ${followUp(config).notified ? 'you will hear when the agent finishes or asks something.' : 'nobody is notified when it ends, so do not check on it in the same turn.'} Destructive: the agent can change files and run commands (it still asks for permission unless the mode says otherwise).`,
      inputSchema: z.object({
        task: z.string().trim().min(1, 'Say what the agent should do.'),
        project: z
          .string()
          .trim()
          .describe(
            'Folder name from list_projects, only when the user names a folder. Otherwise leave it out ("default", "." or "" also mean the configured default folder).',
          )
          .optional(),
      }),
      outputSchema: z.object({ session: sessionViewSchema }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ task, project }, ctx) =>
      runTool(async () => {
        if (allowed.length === 0) {
          throw validationError({ permissionMode: 'MCP permission modes are empty.' });
        }
        const defaults = await service.sessionDefaults();
        // Never escalate: a stored bypass default is mapped through the same
        // non-bypass fallback as an omitted permissionMode always was.
        const mode = fallbackPermissionMode(defaults.permissionMode, allowed);
        const session = await service.createSession(
          { prompt: task, project, permissionMode: mode },
          'mcp',
          clientName(ctx),
        );
        return {
          text: `Started session ${session.id} in ${session.project === '.' ? 'the whole workspace' : session.project}. ${followUp(config).after}`,
          structured: { session },
        };
      }),
  );

  server.registerTool(
    'start_session_advanced',
    {
      title: 'Start a session with explicit settings',
      description: `Start a session only when the user explicitly asked for a specific harness, model or permission mode. Never pick those on your own initiative; use start_session instead. Omitted values use the runner's defaults. Returns at once with a session handle; ${followUp(config).notified ? 'you will hear when the agent finishes or asks something.' : 'nobody is notified when it ends, so do not check on it in the same turn.'}`,
      inputSchema: z.object({
        task: z.string().trim().min(1, 'Say what the agent should do.'),
        project: z
          .string()
          .trim()
          .describe(
            'Folder name from list_projects, only when the user names a folder. Otherwise leave it out ("default", "." or "" also mean the configured default folder).',
          )
          .optional(),
        harness: harnessSchema,
        permissionMode: permissionModeSchema,
        // A free string described from the live catalog, so a caller can name a
        // model for either harness without a made-up example that may not exist.
        model: z.string().trim().describe(describeModelParameter(catalog)).optional(),
      }),
      outputSchema: z.object({ session: sessionViewSchema }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ task, project, harness, permissionMode, model }, ctx) =>
      runTool(async () => {
        if (allowed.length === 0) {
          throw validationError({ permissionMode: 'MCP permission modes are empty.' });
        }
        // Resolving the defaults for the selected harness keeps a stored mode
        // of another harness from leaking in.
        const defaults = await service.sessionDefaults(harness);
        const mode =
          (permissionMode as PermissionMode | undefined) ??
          fallbackPermissionMode(defaults.permissionMode, allowed);
        const session = await service.createSession(
          {
            prompt: task,
            project,
            harness: defaults.harness,
            permissionMode: mode,
            ...(model ? { model } : {}),
          },
          'mcp',
          clientName(ctx),
        );
        return {
          text: `Started session ${session.id} in ${session.project === '.' ? 'the whole workspace' : session.project}. ${followUp(config).after}`,
          structured: { session },
        };
      }),
  );

  server.registerTool(
    'list_sessions',
    {
      title: 'List sessions',
      description: 'List recent sessions, waiting for an answer first, then the newest. One line each.',
      inputSchema: z.object({
        status: z.enum(SESSION_STATUSES).optional(),
        project: z.string().trim().optional(),
        limit: z.number().int().min(1).max(50).optional(),
      }),
      outputSchema: z.object({ sessions: z.array(sessionViewSchema) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ status, project, limit }) =>
      runTool(async () => {
        const sessions = service
          .listSessions({ status, project, limit: limit ?? 10 })
          .sort((a, b) => waitingFirst(a) - waitingFirst(b) || b.updatedAt.localeCompare(a.updatedAt));
        const shown = sessions.slice(0, 5).map(describeSession);
        const text =
          sessions.length === 0
            ? 'No sessions match.'
            : `${shown.join('. ')}.${sessions.length > 5 ? ` And ${sessions.length - 5} more; narrow with status or project.` : ''}`;
        return { text, structured: { sessions } };
      }),
  );

  server.registerTool(
    'get_session',
    {
      title: 'Get one session',
      description:
        'How a session is going: status, open questions with their prompt ids, the latest answer, queued messages, cost and the last few activity lines. Use the session id or its project name.',
      inputSchema: z.object({ session: z.string().trim().min(1, 'Name a session by id or project.') }),
      outputSchema: z.object({ session: sessionViewSchema, lastEvents: z.array(sessionEventSchema) }),
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ session: name }) =>
      runTool(async () => {
        const session = await service.resolveSession(name);
        const { events } = await service.events(session.id, 0, 0);
        const lastEvents = events.slice(-5);
        const prompts = session.prompts.map(describePrompt).join(' ');
        const latest = session.lastResult?.text ?? session.lastText ?? 'No answer yet.';
        const activity = lastEvents.map(activityLine).filter(Boolean).join(' ');
        const text = [
          `${session.id} in ${session.project === '.' ? 'the whole workspace' : session.project}: ${session.title}.`,
          `Status: ${statusWords(session.status)}.`,
          prompts || 'No open questions.',
          `Latest: ${truncate(latest, 600)}`,
          session.queuedMessages > 0 ? `${session.queuedMessages} message(s) queued.` : '',
          `Cost: $${session.costUsd.toFixed(4)}.`,
          activity ? `Recent: ${activity}` : '',
        ]
          .filter(Boolean)
          .join(' ');
        return { text, structured: { session, lastEvents } };
      }),
  );

  server.registerTool(
    'answer_prompt',
    {
      title: 'Answer a prompt',
      description:
        'Answer a question or permission request. For a permission, send allow true or false with an optional message. For a question, send answers (one per question, option label or free text; a list for multi-select) or text for a free reply. The prompt id is in get_session.',
      inputSchema: z.object({
        promptId: z.string().trim().min(1, 'Use the prompt id from get_session.'),
        allow: z.boolean().optional(),
        message: z.string().optional(),
        answers: z.array(z.union([z.string(), z.array(z.string())])).optional(),
        text: z.string().optional(),
      }),
      outputSchema: z.object({ session: sessionViewSchema }),
      annotations: { destructiveHint: true, openWorldHint: false },
    },
    async ({ promptId, allow, message, answers, text }) =>
      runTool(async () => {
        const session = service.answerPrompt(promptId, {
          ...(allow === undefined ? {} : { allow }),
          ...(message === undefined ? {} : { message }),
          ...(answers === undefined ? {} : { answers }),
          ...(text === undefined ? {} : { text }),
        });
        return {
          text:
            allow === false
              ? `Declined. The agent will not do that.`
              : `Answered. ${session.status === 'waiting' ? 'The agent is waiting for another answer.' : 'The agent is continuing.'}`,
          structured: { session },
        };
      }),
  );

  server.registerTool(
    'send_message',
    {
      title: 'Send a message',
      description:
        'Continue a session with a follow-up. If the agent is working the message is queued; interrupt true stops the current turn first.',
      inputSchema: z.object({
        session: z.string().trim().min(1, 'Name a session by id or project.'),
        text: z.string().trim().min(1, 'Say what to send.'),
        interrupt: z.boolean().optional(),
      }),
      outputSchema: z.object({ queued: z.boolean(), session: sessionViewSchema }),
      annotations: { destructiveHint: true, openWorldHint: true },
    },
    async ({ session: name, text, interrupt }) =>
      runTool(async () => {
        const session = await service.resolveSession(name);
        const result = await service.sendMessage(session.id, text, interrupt === true);
        return {
          text: result.queued
            ? `Queued for ${session.id}. The agent is working and will get it when the turn finishes.`
            : `Sent to ${session.id}. ${followUp(config).after}`,
          structured: { queued: result.queued, session: result.session },
        };
      }),
  );

  server.registerTool(
    'stop_session',
    {
      title: 'Stop a session',
      description:
        'Stop the current turn and decline its open questions. A later message resumes the conversation.',
      inputSchema: z.object({ session: z.string().trim().min(1, 'Name a session by id or project.') }),
      outputSchema: z.object({ session: sessionViewSchema }),
      annotations: { idempotentHint: true, openWorldHint: false },
    },
    async ({ session: name }) =>
      runTool(async () => {
        const session = await service.resolveSession(name);
        const stopped = service.stopSession(session.id);
        return {
          text: `Stopped ${stopped.id}. Open questions were declined; send a message when you want to continue.`,
          structured: { session: stopped },
        };
      }),
  );

  return server;
}

/** Errors are data for the model: isError plus a sentence it can act on. */
async function runTool(fn: () => Promise<ToolOutput> | ToolOutput): Promise<CallToolResult> {
  try {
    const { text, structured } = await fn();
    return { content: [{ type: 'text', text }], structuredContent: structured };
  } catch (error) {
    if (error instanceof AppError) {
      return { content: [{ type: 'text', text: error.message }], isError: true };
    }
    console.error('MCP tool failed:', error);
    return {
      content: [{ type: 'text', text: 'The runner hit an unexpected error. Check its log and try again.' }],
      isError: true,
    };
  }
}

function clientName(_ctx: ServerContext): string | undefined {
  return clientContext.getStore()?.name;
}

function waitingFirst(session: SessionView): number {
  return session.status === 'waiting' ? 0 : 1;
}

function describeSession(session: SessionView): string {
  return `${session.project === '.' ? 'workspace' : session.project}: ${truncate(session.title, 50)} — ${statusWords(session.status)}, ${timeAgo(session.updatedAt)} (${session.id})`;
}

function describePrompt(prompt: Prompt): string {
  if (prompt.kind === 'question') {
    const options = prompt.questions?.[0]?.options.map((option) => option.label).join(' or ') ?? '';
    return `Waiting for ${prompt.id}: "${truncate(prompt.questions?.[0]?.question ?? prompt.text, 120)}"${options ? ` Options: ${options}.` : ''}`;
  }
  return `Waiting for ${prompt.id}: ${truncate(prompt.text, 140)}`;
}

function activityLine(event: SessionEvent): string {
  switch (event.type) {
    case 'tool':
      return `Ran: ${truncate(event.text, 100)}`;
    case 'assistant':
      return `Said: ${truncate(event.text, 100)}`;
    case 'prompt':
      return `Asked: ${truncate(event.text, 100)}`;
    case 'answer':
      return `You: ${truncate(event.text, 100)}`;
    case 'result':
      return `Finished: ${truncate(event.text, 100)}`;
    case 'error':
      return `Error: ${truncate(event.text, 100)}`;
    case 'message':
      return `Message: ${truncate(event.text, 100)}`;
  }
}

function statusWords(status: SessionView['status']): string {
  switch (status) {
    case 'running':
      return 'working';
    case 'waiting':
      return 'waiting for you';
    case 'idle':
      return 'done';
    case 'stopped':
      return 'stopped';
    case 'failed':
      return 'failed';
  }
}

function timeAgo(iso: string): string {
  const seconds = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 1000));
  if (seconds < 60) return 'just now';
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.round(hours / 24)} d ago`;
}

function truncate(text: string, max: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}
