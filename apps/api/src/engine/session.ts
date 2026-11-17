import { randomBytes } from 'node:crypto';
import type {
  CanUseTool,
  PermissionMode,
  PermissionResult,
  query,
  SDKMessage,
  SDKUserMessage,
} from '@anthropic-ai/claude-agent-sdk';
import type {
  Prompt,
  PromptAnswer,
  PromptOutcome,
  SessionEvent,
  SessionEventType,
  SessionOptions,
  SessionSource,
  SessionStatus,
  SessionView,
} from '@app/shared';
import type { Config } from '../env.ts';
import { promptNotFound, sessionNotFound, tooManyActive, validationError } from '../lib/errors.ts';
import type { Bus } from './bus.ts';
import { childEnv } from './child-env.ts';
import {
  AnswerError,
  answerOutcome,
  buildPrompt,
  clipOneLine,
  clipText,
  describeAnswer,
  describeTool,
  toPermissionResult,
} from './prompts.ts';
import type { Store } from './store.ts';

export type QueryFn = typeof query;

type SessionRecord = Omit<SessionView, 'prompts' | 'queuedMessages'>;

type PendingPrompt = {
  view: Prompt;
  input: Record<string, unknown>;
  finish: (result: PermissionResult, outcome: PromptOutcome, text?: string) => void;
};

export type SessionDeps = {
  config: Config;
  query: QueryFn;
  store: Store;
  bus: Bus;
};

/**
 * One Claude Code conversation in one folder.
 *
 * While a turn runs, a Claude Code process reads user messages from an async
 * generator (streaming input). The generator hands over ONE message, waits
 * for that turn's result, then hands over whatever was queued meanwhile, so
 * every message gets exactly one result. When nothing is queued it ends, the
 * process exits, and the next message starts a new process that resumes the
 * conversation by its Claude session id. Idle sessions cost nothing.
 */
export class Session {
  private readonly deps: SessionDeps;
  private view: SessionRecord;
  private readonly queue: string[] = [];
  private readonly pending = new Map<string, PendingPrompt>();
  private seq: number;
  private abort: AbortController | null = null;
  private live: ReturnType<QueryFn> | null = null;
  private turnDone: (() => void) | null = null;
  /** A message was handed to Claude and its result has not arrived yet. */
  private awaitingResult = false;
  /** Shutdown marks sessions idle instead of stopped, so a restart is resumable. */
  private stoppingForRestart = false;
  /** A deleted session must never be re-inserted by an in-flight turn. */
  private deleted = false;
  private lastTextTimer: NodeJS.Timeout | null = null;

  constructor(deps: SessionDeps, record: SessionRecord) {
    this.deps = deps;
    this.view = record;
    this.seq = deps.store.maxSeq(record.id);
  }

  get id(): string {
    return this.view.id;
  }

  /** A Claude Code process is alive (running or waiting). */
  get active(): boolean {
    return this.abort !== null;
  }

  toView(): SessionView {
    return {
      ...this.view,
      prompts: [...this.pending.values()].map((pending) => pending.view),
      queuedMessages: this.queue.length,
    };
  }

  /** Queues a message and starts Claude if it is not running. Returns true when it had to wait. */
  async send(text: string, interrupt = false): Promise<boolean> {
    this.queue.push(text);
    this.log('message', text);
    if (!this.active) {
      this.start();
      return false;
    }
    // Between a result and the process exiting the status already says idle; the message will run.
    if (this.view.status === 'idle') this.setStatus('running');
    if (interrupt && this.live) {
      this.denyAll('The user interrupted you with a new message.', 'interrupted');
      await this.live.interrupt().catch(() => undefined);
    }
    return true;
  }

  stop(): void {
    this.queue.length = 0;
    this.denyAll('The user stopped the session.', 'stopped');
    // An idle session that the user stops should say so in the list; an active
    // one reaches `stopped` in run() after the process ends.
    if (this.active) this.abort?.abort();
    else this.setStatus('stopped');
  }

  /** Graceful shutdown: keep the conversation resumable after the restart. */
  stopForRestart(): void {
    if (!this.active) return;
    this.stoppingForRestart = true;
    this.queue.length = 0;
    this.denyAll('The runner restarted.', 'stopped');
    this.view.status = 'idle';
    this.view.error = 'The runner restarted during this turn. Send a message to continue.';
    this.touch();
    this.abort?.abort();
  }

  markDeleted(): void {
    this.deleted = true;
    if (this.lastTextTimer) clearTimeout(this.lastTextTimer);
    this.lastTextTimer = null;
  }

  /** Answers one of this session's prompts. Throws a validation error on a bad body. */
  answer(promptId: string, answer: PromptAnswer): void {
    const pending = this.pending.get(promptId);
    if (!pending) throw promptNotFound(promptId);
    let result: PermissionResult;
    try {
      result = toPermissionResult(pending.view, pending.input, answer);
    } catch (error) {
      if (error instanceof AnswerError) throw validationError({ answer: error.message }, error.message);
      throw error;
    }
    const outcome = answerOutcome(pending.view, answer);
    pending.finish(result, outcome, describeAnswer(pending.view, answer, outcome));
  }

  hasPrompt(promptId: string): boolean {
    return this.pending.has(promptId);
  }

  /** Events after `after`; waits up to `waitMs` for new ones when there are none yet. */
  async eventsAfter(after: number, waitMs: number, signal?: AbortSignal): Promise<SessionEvent[]> {
    const newer = () => this.deps.store.listEvents(this.id, after);
    if (newer().length > 0 || waitMs <= 0) return newer();
    await new Promise<void>((resolve) => {
      let unsubscribe = () => {};
      const done = () => {
        clearTimeout(timer);
        unsubscribe();
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const timer = setTimeout(done, waitMs);
      unsubscribe = this.deps.bus.on('event', ({ sessionId }) => {
        if (sessionId === this.id) done();
      });
      signal?.addEventListener('abort', done, { once: true });
    });
    return newer();
  }

  // --- running Claude Code ---------------------------------------------------------

  private start(): void {
    const abort = new AbortController();
    this.abort = abort;
    this.awaitingResult = true;
    this.view.error = null;
    this.setStatus('running');
    void this.run(abort);
  }

  private async run(abort: AbortController): Promise<void> {
    const { config } = this.deps;
    let failure: string | null = null;
    try {
      const live = this.deps.query({
        prompt: this.input(abort.signal),
        options: {
          cwd: this.view.cwd,
          abortController: abort,
          ...(this.view.claudeSessionId ? { resume: this.view.claudeSessionId } : {}),
          canUseTool: this.canUseTool,
          permissionMode: this.view.options.permissionMode as PermissionMode,
          allowDangerouslySkipPermissions: this.view.options.permissionMode === 'bypassPermissions',
          ...(this.view.options.model ? { model: this.view.options.model } : {}),
          ...(this.view.options.maxTurns ? { maxTurns: this.view.options.maxTurns } : {}),
          ...(this.view.options.maxBudgetUsd ? { maxBudgetUsd: this.view.options.maxBudgetUsd } : {}),
          systemPrompt: { type: 'preset', preset: 'claude_code', append: config.systemPromptAppend },
          settingSources: ['user', 'project', 'local'],
          env: childEnv(),
          ...(config.claudePath ? { pathToClaudeCodeExecutable: config.claudePath } : {}),
        },
      });
      this.live = live;
      for await (const message of live) this.handle(message);
    } catch (error) {
      // The SDK also throws right after an error result (not logged in, max turns, budget).
      // That turn already ended with lastResult.ok=false; only a crash without a result is a failure.
      if (!abort.signal.aborted && this.awaitingResult) {
        failure = error instanceof Error ? error.message : String(error);
      }
    }

    this.live = null;
    this.abort = null;
    const done = this.turnDone;
    this.turnDone = null;
    done?.();
    this.denyAll('The session ended.', 'stopped');

    if (abort.signal.aborted) {
      if (!this.stoppingForRestart) this.setStatus('stopped');
    } else if (failure) {
      this.view.error = clipOneLine(failure, 1000);
      this.log('error', this.view.error);
      this.setStatus('failed');
      this.deps.bus.emit('failed', this.toView());
    } else if (this.queue.length > 0) {
      this.start(); // messages that arrived while the process was exiting
    } else {
      this.setStatus('idle');
    }
    this.stoppingForRestart = false;
  }

  /** Streaming input: one message per turn, see the class comment. */
  private async *input(signal: AbortSignal): AsyncGenerator<SDKUserMessage> {
    while (!signal.aborted && this.queue.length > 0) {
      const text = this.queue.splice(0).join('\n\n');
      const turn = new Promise<void>((resolve) => {
        this.turnDone = resolve;
      });
      this.awaitingResult = true;
      yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null };
      await turn;
    }
  }

  private handle(message: SDKMessage): void {
    if (message.type === 'system' && message.subtype === 'init') {
      this.view.claudeSessionId = message.session_id;
      this.touch();
    } else if (message.type === 'assistant' && message.parent_tool_use_id === null) {
      for (const block of message.message.content) {
        if (block.type === 'text' && block.text.trim()) {
          this.view.lastText = clipOneLine(block.text, 2000);
          this.log('assistant', block.text);
        } else if (block.type === 'tool_use') {
          this.log('tool', describeTool(block.name, (block.input ?? {}) as Record<string, unknown>), {
            tool: block.name,
          });
        }
      }
      this.touch({ lastTextOnly: true });
    } else if (message.type === 'result') {
      const ok = message.subtype === 'success' && !message.is_error;
      const text =
        message.subtype === 'success'
          ? message.result
          : message.errors?.join('; ') || message.subtype.replaceAll('_', ' ');
      this.view.lastResult = { ok, text: clipText(text), at: new Date().toISOString() };
      // Cumulative for the call, and includes earlier spend when the call resumed a session.
      if (message.total_cost_usd > this.view.costUsd) this.view.costUsd = message.total_cost_usd;
      this.log('result', text, { ok });
      const done = this.turnDone;
      this.turnDone = null;
      this.awaitingResult = false;
      if (this.queue.length === 0) this.setStatus('idle');
      this.deps.bus.emit('turn_done', this.toView());
      done?.();
    }
  }

  /** Every permission prompt and AskUserQuestion lands here and waits for POST /api/prompts/:id. */
  private readonly canUseTool: CanUseTool = (toolName, input, { signal, decisionReason }) =>
    new Promise<PermissionResult>((resolve) => {
      const view = buildPrompt(
        { id: newId('p'), sessionId: this.view.id, project: this.view.project },
        toolName,
        input,
        decisionReason,
      );
      const minutes = Math.round(this.deps.config.promptTimeoutMs / 60_000);
      const timer = setTimeout(() => {
        finish(
          {
            behavior: 'deny',
            message: `No answer from the user within ${minutes} minutes. Do not do this; finish the turn and say what you need.`,
          },
          'timeout',
          'No answer in time, declined',
        );
      }, this.deps.config.promptTimeoutMs);
      const onAbort = () => finish({ behavior: 'deny', message: 'Cancelled.' }, 'interrupted', 'Interrupted');
      const finish = (result: PermissionResult, outcome: PromptOutcome, text?: string) => {
        if (!this.pending.delete(view.id)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(result);
        this.log('answer', text ?? outcomeText(outcome));
        this.deps.bus.emit('prompt_closed', { sessionId: this.view.id, promptId: view.id, outcome });
        if (this.active && this.pending.size === 0) this.setStatus('running');
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(view.id, { view, input, finish });
      this.log('prompt', view.text);
      this.setStatus('waiting');
      this.deps.bus.emit('prompt', { session: this.toView(), prompt: view });
    });

  private denyAll(message: string, outcome: PromptOutcome): void {
    for (const pending of [...this.pending.values()]) {
      pending.finish({ behavior: 'deny', message }, outcome, outcomeText(outcome));
    }
  }

  // --- bookkeeping -------------------------------------------------------------------

  private setStatus(status: SessionStatus): void {
    this.view.status = status;
    this.touch();
  }

  private touch(options: { lastTextOnly?: boolean } = {}): void {
    if (this.deleted) return;
    this.view.updatedAt = new Date().toISOString();
    this.deps.store.saveSession(this.toView());
    if (options.lastTextOnly) {
      // Claude can emit text in bursts. Persist every change, but publish at
      // most one session update per 500 ms; the trailing timer keeps the last.
      if (this.lastTextTimer) return;
      this.lastTextTimer = setTimeout(() => {
        this.lastTextTimer = null;
        if (!this.deleted) this.deps.bus.emit('session', this.toView());
      }, 500);
      return;
    }
    if (this.lastTextTimer) {
      clearTimeout(this.lastTextTimer);
      this.lastTextTimer = null;
    }
    this.deps.bus.emit('session', this.toView());
  }

  private log(type: SessionEventType, text: string, extra: { tool?: string; ok?: boolean } = {}): void {
    if (this.deleted) return;
    const event: SessionEvent = {
      seq: ++this.seq,
      at: new Date().toISOString(),
      type,
      text: eventText(type, text),
      ...extra,
    };
    this.deps.store.appendEvent(this.view.id, event);
    this.deps.bus.emit('event', { sessionId: this.view.id, event });
  }
}

export type CreateSession = {
  prompt: string;
  project: string;
  cwd: string;
  source: SessionSource;
} & Partial<SessionOptions>;

/** All sessions, the active-session limit, prompt lookup and persistence. */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly config: Config;
  private readonly deps: SessionDeps;

  constructor(config: Config, queryFn: QueryFn, store: Store, bus: Bus) {
    this.config = config;
    this.deps = { config, query: queryFn, store, bus };
    this.load(store, bus);
  }

  async create(input: CreateSession): Promise<Session> {
    this.ensureCapacity();
    const permissionMode = input.permissionMode ?? this.config.permissionMode;
    if (permissionMode === 'bypassPermissions' && !this.config.allowBypassPermissions) {
      throw validationError(
        { permissionMode: 'Bypass mode is disabled on this runner.' },
        'bypassPermissions is disabled (ALLOW_BYPASS_PERMISSIONS)',
      );
    }
    const now = new Date().toISOString();
    const options: SessionOptions = {
      permissionMode,
      ...pick('model', input.model ?? this.config.model),
      ...pick('maxTurns', input.maxTurns ?? this.config.maxTurns),
      ...pick('maxBudgetUsd', input.maxBudgetUsd ?? this.config.maxBudgetUsd),
    };
    const session = new Session(this.deps, {
      id: newId('s'),
      project: input.project,
      cwd: input.cwd,
      title: clipOneLine(input.prompt, 80),
      status: 'idle',
      createdAt: now,
      updatedAt: now,
      options,
      source: input.source,
      claudeSessionId: null,
      lastText: null,
      lastResult: null,
      costUsd: 0,
      error: null,
    });
    this.sessions.set(session.id, session);
    this.deps.store.saveSession(session.toView());
    this.deps.bus.emit('session', session.toView());
    await session.send(input.prompt);
    return session;
  }

  get(id: string): Session {
    const session = this.sessions.get(id);
    if (!session) throw sessionNotFound(id);
    return session;
  }

  find(id: string): Session | undefined {
    return this.sessions.get(id);
  }

  list(): SessionView[] {
    return [...this.sessions.values()]
      .map((session) => session.toView())
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  async send(id: string, text: string, interrupt: boolean): Promise<{ session: Session; queued: boolean }> {
    const session = this.get(id);
    if (!session.active) this.ensureCapacity();
    const queued = await session.send(text, interrupt);
    return { session, queued };
  }

  prompts(): Prompt[] {
    return this.list()
      .flatMap((session) => session.prompts)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
  }

  answer(promptId: string, answer: PromptAnswer): Session {
    const session = [...this.sessions.values()].find((candidate) => candidate.hasPrompt(promptId));
    if (!session) throw promptNotFound(promptId);
    session.answer(promptId, answer);
    return session;
  }

  remove(id: string): void {
    const session = this.get(id);
    session.stop();
    session.markDeleted();
    this.sessions.delete(id);
    this.deps.store.deleteSession(id);
    this.deps.bus.emit('session_deleted', { sessionId: id });
  }

  get activeCount(): number {
    return [...this.sessions.values()].filter((session) => session.active).length;
  }

  stopAll(): void {
    for (const session of this.sessions.values()) {
      if (session.active) session.stopForRestart();
    }
  }

  private ensureCapacity(): void {
    if (this.activeCount >= this.config.maxActiveSessions) {
      throw tooManyActive(this.activeCount);
    }
  }

  private load(store: Store, bus: Bus): void {
    for (const view of store.listSessions()) {
      const { prompts: _prompts, queuedMessages: _queued, ...record } = view;
      if (record.status === 'running' || record.status === 'waiting') {
        record.status = 'idle';
        record.error = 'The runner restarted during this turn. Send a message to continue.';
        store.saveSession({ ...record, prompts: [], queuedMessages: 0 });
        bus.emit('session', { ...record, prompts: [], queuedMessages: 0 });
      }
      this.sessions.set(record.id, new Session(this.deps, record));
    }
  }
}

/** Short ids that an LLM can repeat back without mistakes: s_k3x9q2mw. */
export function newId(prefix: string): string {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  return `${prefix}_${[...randomBytes(8)].map((byte) => alphabet[byte % alphabet.length]).join('')}`;
}

function pick<K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> {
  return value === undefined ? {} : ({ [key]: value } as Record<K, V>);
}

function eventText(type: SessionEventType, text: string): string {
  // Markdown and turn results keep their line breaks; every other event is a
  // single readable line.
  return type === 'assistant' || type === 'result' ? clipText(text) : clipOneLine(text, 2000);
}

function outcomeText(outcome: PromptOutcome): string {
  switch (outcome) {
    case 'timeout':
      return 'No answer in time, declined';
    case 'stopped':
      return 'Stopped';
    case 'interrupted':
      return 'Interrupted';
    case 'declined':
      return 'You declined it';
    case 'answered':
      return 'You answered';
  }
}
