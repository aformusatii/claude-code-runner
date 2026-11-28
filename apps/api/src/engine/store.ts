import fs from 'node:fs';
import path from 'node:path';
import type { PermissionMode, SessionEvent, SessionSource, SessionView, TurnResult } from '@app/shared';
import { and, asc, desc, eq, gt, lte, max } from 'drizzle-orm';
import type { Db } from '../db/client.ts';
import { type SessionRow, sessionEvents, sessions, settings } from '../db/schema.ts';

const MAX_EVENTS_PER_SESSION = 2_000;

/**
 * The only place that talks to the runner's database. It knows nothing about
 * HTTP or MCP: the engine decides what a change means, the service decides
 * what a client sees.
 */
export type Store = ReturnType<typeof createStore>;

export function createStore(db: Db) {
  return {
    saveSession(view: SessionView): void {
      const row = viewToRow(view);
      db.insert(sessions).values(row).onConflictDoUpdate({ target: sessions.id, set: row }).run();
    },

    getSession(id: string): SessionView | undefined {
      const row = db.select().from(sessions).where(eq(sessions.id, id)).get();
      return row ? rowToView(row) : undefined;
    },

    listSessions(): SessionView[] {
      return db
        .select()
        .from(sessions)
        .orderBy(desc(sessions.updatedAt), desc(sessions.id))
        .all()
        .map(rowToView);
    },

    deleteSession(id: string): void {
      // Events cascade (foreign_keys = ON in db/client.ts).
      db.delete(sessions).where(eq(sessions.id, id)).run();
    },

    maxSeq(sessionId: string): number {
      return (
        db
          .select({ value: max(sessionEvents.seq) })
          .from(sessionEvents)
          .where(eq(sessionEvents.sessionId, sessionId))
          .get()?.value ?? 0
      );
    },

    appendEvent(sessionId: string, event: SessionEvent): void {
      // Append and trim in one transaction, so a reader never sees an event
      // that is about to be pruned with the old ones.
      db.transaction((tx) => {
        tx.insert(sessionEvents)
          .values({
            sessionId,
            seq: event.seq,
            at: event.at,
            type: event.type,
            text: event.text,
            tool: event.tool ?? null,
            ok: event.ok ?? null,
          })
          .run();
        const cutoff = event.seq - MAX_EVENTS_PER_SESSION;
        if (cutoff > 0) {
          tx.delete(sessionEvents)
            .where(and(eq(sessionEvents.sessionId, sessionId), lte(sessionEvents.seq, cutoff)))
            .run();
        }
      });
    },

    listEvents(sessionId: string, after: number): SessionEvent[] {
      return db
        .select()
        .from(sessionEvents)
        .where(and(eq(sessionEvents.sessionId, sessionId), gt(sessionEvents.seq, after)))
        .orderBy(asc(sessionEvents.seq))
        .all()
        .map((row) => ({
          seq: row.seq,
          at: row.at,
          type: row.type,
          text: row.text,
          ...(row.tool ? { tool: row.tool } : {}),
          ...(row.ok === null ? {} : { ok: row.ok }),
        }));
    },

    // Runner-owned key/value settings (e.g. a per-harness default model). Harness
    // credentials live in the harness's own store, never here.
    getSetting(key: string): string | undefined {
      return db.select().from(settings).where(eq(settings.key, key)).get()?.value;
    },

    setSetting(key: string, value: string): void {
      db.insert(settings)
        .values({ key, value })
        .onConflictDoUpdate({ target: settings.key, set: { value } })
        .run();
    },

    deleteSetting(key: string): void {
      db.delete(settings).where(eq(settings.key, key)).run();
    },
  };
}

function rowToView(row: SessionRow): SessionView {
  const lastResult: TurnResult | null =
    row.lastResultAt === null
      ? null
      : {
          ok: row.lastResultOk ?? false,
          text: row.lastResultText ?? '',
          at: row.lastResultAt,
        };
  return {
    id: row.id,
    project: row.project,
    cwd: row.cwd,
    title: row.title,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    options: {
      permissionMode: row.permissionMode,
      ...(row.model ? { model: row.model } : {}),
      ...(row.maxTurns ? { maxTurns: row.maxTurns } : {}),
      ...(row.maxBudgetUsd ? { maxBudgetUsd: row.maxBudgetUsd } : {}),
    },
    source: {
      kind: row.sourceKind,
      ...(row.sourceClient ? { client: row.sourceClient } : {}),
    },
    harness: row.harness,
    harnessSessionId: row.harnessSessionId,
    // Deprecated alias: only meaningful for claude sessions, null otherwise.
    claudeSessionId: row.harness === 'claude' ? row.harnessSessionId : null,
    prompts: [],
    queuedMessages: 0,
    lastText: row.lastText,
    lastResult,
    costUsd: row.costUsd,
    error: row.error,
  };
}

function viewToRow(view: SessionView): SessionRow {
  return {
    id: view.id,
    project: view.project,
    cwd: view.cwd,
    title: view.title,
    status: view.status,
    sourceKind: view.source.kind,
    sourceClient: view.source.client ?? null,
    permissionMode: view.options.permissionMode,
    model: view.options.model ?? null,
    maxTurns: view.options.maxTurns ?? null,
    maxBudgetUsd: view.options.maxBudgetUsd ?? null,
    harness: view.harness,
    harnessSessionId: view.harnessSessionId,
    lastText: view.lastText,
    lastResultOk: view.lastResult?.ok ?? null,
    lastResultText: view.lastResult?.text ?? null,
    lastResultAt: view.lastResult?.at ?? null,
    costUsd: view.costUsd,
    error: view.error,
    createdAt: view.createdAt,
    updatedAt: view.updatedAt,
  };
}

/**
 * One-time import of the old sessions.json. On success the file is renamed,
 * which is the marker that it has been imported. A parse failure leaves it in
 * place: losing the owner's history is worse than trying again next start.
 */
export function importSessionsJson(db: Db, dataDir: string): number {
  const file = path.join(dataDir, 'sessions.json');
  if (!fs.existsSync(file)) return 0;

  let records: unknown;
  try {
    records = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    console.warn(`sessions.json is unreadable; leaving it in place: ${error}`);
    return 0;
  }
  if (!Array.isArray(records)) {
    console.warn('sessions.json is not an array; leaving it in place');
    return 0;
  }

  let imported = 0;
  try {
    db.transaction((tx) => {
      for (const record of records as Record<string, unknown>[]) {
        if (typeof record?.id !== 'string') continue;
        const options = (record.options ?? {}) as Record<string, unknown>;
        const lastResult = record.lastResult as Record<string, unknown> | null | undefined;
        const status =
          record.status === 'running' || record.status === 'waiting'
            ? 'idle'
            : String(record.status ?? 'idle');
        const now = new Date().toISOString();
        const view: SessionView = {
          id: record.id,
          project: String(record.project ?? '.'),
          cwd: String(record.cwd ?? ''),
          title: String(record.title ?? ''),
          status: status as SessionView['status'],
          createdAt: String(record.createdAt ?? now),
          updatedAt: String(record.updatedAt ?? now),
          options: {
            permissionMode: (options.permissionMode as PermissionMode) ?? 'default',
            ...(typeof options.model === 'string' ? { model: options.model } : {}),
            ...(typeof options.maxTurns === 'number' ? { maxTurns: options.maxTurns } : {}),
            ...(typeof options.maxBudgetUsd === 'number' ? { maxBudgetUsd: options.maxBudgetUsd } : {}),
          },
          source: { kind: 'api' } satisfies SessionSource,
          harness: 'claude',
          harnessSessionId: typeof record.claudeSessionId === 'string' ? record.claudeSessionId : null,
          claudeSessionId: typeof record.claudeSessionId === 'string' ? record.claudeSessionId : null,
          prompts: [],
          queuedMessages: 0,
          lastText: typeof record.lastText === 'string' ? record.lastText : null,
          lastResult:
            lastResult && typeof lastResult === 'object'
              ? {
                  ok: lastResult.ok !== false,
                  text: String(lastResult.text ?? ''),
                  at: String(lastResult.at ?? now),
                }
              : null,
          costUsd: typeof record.costUsd === 'number' ? record.costUsd : 0,
          error:
            record.status === 'running' || record.status === 'waiting'
              ? 'The runner restarted during this turn. Send a message to continue.'
              : typeof record.error === 'string'
                ? record.error
                : null,
        };
        tx.insert(sessions).values(viewToRow(view)).onConflictDoNothing({ target: sessions.id }).run();
        imported += 1;
      }
    });
  } catch (error) {
    console.warn(`sessions.json import failed; leaving it in place: ${error}`);
    return 0;
  }

  try {
    fs.renameSync(file, `${file}.imported`);
  } catch (error) {
    console.warn(`could not rename sessions.json after import: ${error}`);
  }
  if (imported > 0) console.log(`Imported ${imported} session(s) from sessions.json`);
  return imported;
}
