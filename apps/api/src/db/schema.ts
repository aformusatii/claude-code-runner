import { PERMISSION_MODES, SESSION_EVENT_TYPES, SESSION_STATUSES, SOURCE_KINDS } from '@app/shared';
import { sql } from 'drizzle-orm';
import { check, index, integer, primaryKey, real, sqliteTable, text } from 'drizzle-orm/sqlite-core';

/**
 * A session is the durable half of a conversation: the harness's resume id,
 * the visible state, and who started it. Open prompts are deliberately not
 * here; each one is a live prompt promise and dies with the process.
 */
export const sessions = sqliteTable(
  'sessions',
  {
    id: text('id').primaryKey(),
    project: text('project').notNull(),
    cwd: text('cwd').notNull(),
    title: text('title').notNull(),
    status: text('status', { enum: SESSION_STATUSES }).notNull(),
    sourceKind: text('source_kind', { enum: SOURCE_KINDS }).notNull(),
    sourceClient: text('source_client'),
    permissionMode: text('permission_mode', { enum: PERMISSION_MODES }).notNull(),
    model: text('model'),
    maxTurns: integer('max_turns'),
    maxBudgetUsd: real('max_budget_usd'),
    // The harness that runs this session. A plain string (no CHECK) so adding a
    // harness later never needs a table rebuild; the service validates it.
    harness: text('harness').notNull().default('claude'),
    // The harness's own session id (resume key); renamed from claude_session_id.
    harnessSessionId: text('harness_session_id'),
    lastText: text('last_text'),
    lastResultOk: integer('last_result_ok', { mode: 'boolean' }),
    lastResultText: text('last_result_text'),
    lastResultAt: text('last_result_at'),
    costUsd: real('cost_usd').notNull().default(0),
    error: text('error'),
    // ISO-8601 strings sort correctly as text and need no conversion in JSON.
    createdAt: text('created_at').notNull(),
    updatedAt: text('updated_at').notNull(),
  },
  (table) => [
    // `text({ enum })` narrows TypeScript only; CHECKs make SQLite reject
    // invalid values too.
    check(
      'sessions_status_check',
      sql`${table.status} IN ('running', 'waiting', 'idle', 'stopped', 'failed')`,
    ),
    check('sessions_source_kind_check', sql`${table.sourceKind} IN ('web', 'api', 'mcp')`),
    check(
      'sessions_permission_mode_check',
      sql`${table.permissionMode} IN ('default', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions')`,
    ),
    check('sessions_cost_check', sql`${table.costUsd} >= 0`),
    index('sessions_updated_at_idx').on(table.updatedAt),
  ],
);

/**
 * Every visible entry of a session, persisted so history survives a restart.
 * The newest 2,000 per session are kept.
 */
export const sessionEvents = sqliteTable(
  'session_events',
  {
    sessionId: text('session_id')
      .notNull()
      .references(() => sessions.id, { onDelete: 'cascade' }),
    seq: integer('seq').notNull(),
    at: text('at').notNull(),
    type: text('type', { enum: SESSION_EVENT_TYPES }).notNull(),
    text: text('text').notNull(),
    /** Tool name for `tool` events; the app picks its label from this. */
    tool: text('tool'),
    /** For `result` events: whether the turn succeeded. */
    ok: integer('ok', { mode: 'boolean' }),
  },
  (table) => [
    primaryKey({ columns: [table.sessionId, table.seq] }),
    index('session_events_session_seq_idx').on(table.sessionId, table.seq),
  ],
);

export type SessionRow = typeof sessions.$inferSelect;
export type NewSessionRow = typeof sessions.$inferInsert;
export type SessionEventRow = typeof sessionEvents.$inferSelect;
export type NewSessionEventRow = typeof sessionEvents.$inferInsert;

/**
 * A small key/value store for runner-owned settings (e.g. the per-harness
 * default model). Deliberately separate from sessions; the harness credentials
 * themselves live in the harness's own store, never here.
 */
export const settings = sqliteTable('settings', {
  key: text('key').primaryKey(),
  value: text('value').notNull(),
});

export type SettingRow = typeof settings.$inferSelect;
export type NewSettingRow = typeof settings.$inferInsert;
