import { z } from 'zod';

// Plain string unions (not TS enums) so Node's type stripping can run the
// backend directly from source.
export const SESSION_STATUSES = ['running', 'waiting', 'idle', 'stopped', 'failed'] as const;
export const sessionStatusSchema = z.enum(SESSION_STATUSES);
export type SessionStatus = z.infer<typeof sessionStatusSchema>;

export const PERMISSION_MODES = [
  'default',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypassPermissions',
] as const;
export const permissionModeSchema = z.enum(PERMISSION_MODES);
export type PermissionMode = z.infer<typeof permissionModeSchema>;

export const SESSION_EVENT_TYPES = [
  'message',
  'assistant',
  'tool',
  'prompt',
  'answer',
  'result',
  'error',
] as const;
export const sessionEventTypeSchema = z.enum(SESSION_EVENT_TYPES);
export type SessionEventType = z.infer<typeof sessionEventTypeSchema>;

/** One entry in a session's history. `tool` and `ok` are additive. */
export const sessionEventSchema = z.object({
  seq: z.number().int().nonnegative(),
  at: z.string(),
  type: sessionEventTypeSchema,
  text: z.string(),
  tool: z.string().optional(),
  /** For `result` events: whether Claude's turn succeeded. */
  ok: z.boolean().optional(),
});
export type SessionEvent = z.infer<typeof sessionEventSchema>;

export const SOURCE_KINDS = ['web', 'api', 'mcp'] as const;
export const sourceKindSchema = z.enum(SOURCE_KINDS);
export type SourceKind = z.infer<typeof sourceKindSchema>;

/** Who started the session. `client` is the MCP client's name (e.g. cortecho). */
export const sessionSourceSchema = z.object({
  kind: sourceKindSchema,
  client: z.string().optional(),
});
export type SessionSource = z.infer<typeof sessionSourceSchema>;

export const turnResultSchema = z.object({
  ok: z.boolean(),
  text: z.string(),
  at: z.string(),
});
export type TurnResult = z.infer<typeof turnResultSchema>;

export const sessionOptionsSchema = z.object({
  permissionMode: permissionModeSchema,
  model: z.string().optional(),
  maxTurns: z.number().int().positive().optional(),
  maxBudgetUsd: z.number().positive().optional(),
});
export type SessionOptions = z.infer<typeof sessionOptionsSchema>;

import { promptSchema } from './prompt.schema.ts';

/** What every front door returns for a session. */
export const sessionViewSchema = z.object({
  id: z.string(),
  project: z.string(),
  cwd: z.string(),
  title: z.string(),
  status: sessionStatusSchema,
  createdAt: z.string(),
  updatedAt: z.string(),
  options: sessionOptionsSchema,
  source: sessionSourceSchema,
  /** The harness that runs this session (e.g. "claude" or "opencode"). */
  harness: z.string(),
  /** The harness's own session id (resume key); null until the first turn starts. */
  harnessSessionId: z.string().nullable(),
  /** Deprecated alias of harnessSessionId; the harness id for claude, null otherwise. */
  claudeSessionId: z.string().nullable(),
  /** Questions and permission requests waiting for an answer. */
  prompts: z.array(promptSchema),
  /** Messages sent while the agent was busy; they run after the current turn. */
  queuedMessages: z.number().int().nonnegative(),
  /** The agent's latest text, useful as progress while it works. */
  lastText: z.string().nullable(),
  /** The answer of the last finished turn. */
  lastResult: turnResultSchema.nullable(),
  costUsd: z.number(),
  error: z.string().nullable(),
});
export type SessionView = z.infer<typeof sessionViewSchema>;

const optionalText = z.preprocess(
  (value) => (value === null ? undefined : value),
  z.string().trim().optional(),
);

/**
 * Body of POST /api/sessions. `source` is the web app's opt-in; scripts leave
 * it out and are recorded as `api`.
 */
export const createSessionInputSchema = z.object({
  prompt: z.string().trim().min(1, '"prompt" is required (a non-empty string)'),
  project: optionalText,
  harness: optionalText,
  permissionMode: permissionModeSchema.optional(),
  model: optionalText,
  maxTurns: z.number().int().positive().optional(),
  maxBudgetUsd: z.number().positive().optional(),
  source: z.enum(['web', 'api']).optional(),
});
export type CreateSessionInput = z.infer<typeof createSessionInputSchema>;

export const sendMessageInputSchema = z.object({
  text: z.string().trim().min(1, '"text" is required (a non-empty string)'),
  interrupt: z.boolean().optional(),
});
export type SendMessageInput = z.infer<typeof sendMessageInputSchema>;

export const sessionIdParamSchema = z.object({
  id: z.string().min(1),
});

export const sessionsQuerySchema = z.object({
  status: sessionStatusSchema.optional(),
});

export const eventsQuerySchema = z.object({
  after: z.coerce.number().int().nonnegative().catch(0).default(0),
  wait: z.coerce.number().min(0).max(60).catch(0).default(0),
});
