import { randomBytes } from 'node:crypto';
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
import type { HarnessRegistry } from './harness/registry.ts';
import type {
  Harness,
  HarnessEvent,
  HarnessPromptAnswer,
  HarnessPromptRequest,
  HarnessRun,
} from './harness/types.ts';
import {
  AnswerError,
  answerOutcome,
  answerToPrompt,
  buildPrompt,
  clipOneLine,
  clipText,
  describeAnswer,
} from './prompts.ts';
import type { Store } from './store.ts';

/** The persisted+computed half of a SessionView; `claudeSessionId` is derived, not stored here. */
type SessionRecord = Omit<SessionView, 'prompts' | 'queuedMessages' | 'claudeSessionId'>;

type PendingPrompt = {
  view: Prompt;
  finish: (answer: HarnessPromptAnswer, outcome: PromptOutcome, text?: string) => void;
};

export type SessionDeps = {
  config: Config;
  harnesses: HarnessRegistry;
  store: Store;
  bus: Bus;
};

/**
 * One agent conversation in one folder, driven by a pluggable harness.
 *
 * While a turn runs, the harness reads user messages from an async generator
 * (streaming input). The generator hands over ONE message, waits for that
 * turn's result, then hands over whatever was queued meanwhile, so every
 * message gets exactly one result. When nothing is queued it ends; a harness
 * that keeps one long-lived process (opencode) or that exits and resumes
 * (claude) is an implementation detail of the harness, not the runner.
 */
export class Session {
  private readonly deps: SessionDeps;
  private readonly harness: Harness;
  private view: SessionRecord;
  private readonly queue: string[] = [];
  private readonly pending = new Map<string, PendingPrompt>();
  private seq: number;
  private abort: AbortController | null = null;
  private live: HarnessRun | null = null;
  private turnDone: (() => void) | null = null;
  /** A message was handed to the agent and its result has not arrived yet. */
  private awaitingResult = false;
  /** Shutdown marks sessions idle instead of stopped, so a restart is resumable. */
  private stoppingForRestart = false;
  /** A deleted session must never be re-inserted by an in-flight turn. */
  private deleted = false;
  private lastTextTimer: NodeJS.Timeout | null = null;

  constructor(deps: SessionDeps, record: SessionRecord, harness: Harness) {
    this.deps = deps;
    this.view = record;
    this.harness = harness;
    this.seq = deps.store.maxSeq(record.id);
  }

  get id(): string {
    return this.view.id;
  }

  /** An agent process is alive (running or waiting). */
  get active(): boolean {
    return this.abort !== null;
  }

  toView(): SessionView {
    return recordToView(
      this.view,
      [...this.pending.values()].map((pending) => pending.view),
      this.queue.length,
    );
  }

  /** Queues a message and starts the agent if it is not running. Returns true when it had to wait. */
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
    let result: HarnessPromptAnswer;
    try {
      result = answerToPrompt(pending.view, answer);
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

  // --- running the harness -----------------------------------------------------------

  private start(): void {
    const abort = new AbortController();
    this.abort = abort;
    this.awaitingResult = true;
    this.view.error = null;
    this.setStatus('running');
    void this.run(abort);
  }

  private async run(abort: AbortController): Promise<void> {
    let failure: string | null = null;
    try {
      const run = this.harness.query({
        cwd: this.view.cwd,
        resumeId: this.view.harnessSessionId,
        options: this.view.options,
        abort,
        ask: this.ask,
        denyPrompts: (message) => this.denyAll(message, 'declined'),
        input: this.input(abort.signal),
      });
      this.live = run;
      for await (const event of run) this.handle(event);
    } catch (error) {
      // A harness also throws right after an error result (not logged in, max turns,
      // budget). That turn already ended with lastResult.ok=false; only a crash
      // without a result is a failure.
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
  private async *input(signal: AbortSignal): AsyncGenerator<string> {
    while (!signal.aborted && this.queue.length > 0) {
      const text = this.queue.splice(0).join('\n\n');
      const turn = new Promise<void>((resolve) => {
        this.turnDone = resolve;
      });
      this.awaitingResult = true;
      yield text;
      await turn;
    }
  }

  private handle(event: HarnessEvent): void {
    if (event.type === 'init') {
      this.view.harnessSessionId = event.sessionId;
      this.touch();
    } else if (event.type === 'text') {
      this.view.lastText = clipOneLine(event.text, 2000);
      this.log('assistant', event.text);
      this.touch({ lastTextOnly: true });
    } else if (event.type === 'tool') {
      this.log('tool', event.summary, { tool: event.name });
    } else if (event.type === 'usage') {
      // A cost tick; never ends the turn. The result event also carries cost.
      if (event.costUsd > this.view.costUsd) this.view.costUsd = event.costUsd;
      this.touch({ lastTextOnly: true });
    } else if (event.type === 'result') {
      const ok = event.ok;
      this.view.lastResult = { ok, text: clipText(event.text), at: new Date().toISOString() };
      if (event.costUsd !== undefined && event.costUsd > this.view.costUsd) {
        this.view.costUsd = event.costUsd;
      }
      this.log('result', event.text, { ok });
      const done = this.turnDone;
      this.turnDone = null;
      this.awaitingResult = false;
      if (this.queue.length === 0) this.setStatus('idle');
      this.deps.bus.emit('turn_done', this.toView());
      done?.();
    }
  }

  /** Every permission prompt and question lands here and waits for POST /api/prompts/:id. */
  private readonly ask = (request: HarnessPromptRequest): Promise<HarnessPromptAnswer> =>
    new Promise((resolve) => {
      const view = buildPrompt(
        { id: newId('p'), sessionId: this.view.id, project: this.view.project },
        request,
        this.harness.label,
      );
      const minutes = Math.round(this.deps.config.promptTimeoutMs / 60_000);
      const finish = (answer: HarnessPromptAnswer, outcome: PromptOutcome, text?: string) => {
        if (!this.pending.delete(view.id)) return;
        clearTimeout(timer);
        resolve(answer);
        this.log('answer', text ?? outcomeText(outcome));
        this.deps.bus.emit('prompt_closed', { sessionId: this.view.id, promptId: view.id, outcome });
        if (this.active && this.pending.size === 0) this.setStatus('running');
      };
      const timer = setTimeout(() => {
        finish(
          {
            kind: 'deny',
            message: `No answer from the user within ${minutes} minutes. Do not do this; finish the turn and say what you need.`,
          },
          'timeout',
          'No answer in time, declined',
        );
      }, this.deps.config.promptTimeoutMs);
      this.pending.set(view.id, { view, finish });
      this.log('prompt', view.text);
      this.setStatus('waiting');
      this.deps.bus.emit('prompt', { session: this.toView(), prompt: view });
    });

  private denyAll(message: string, outcome: PromptOutcome): void {
    for (const pending of [...this.pending.values()]) {
      pending.finish({ kind: 'deny', message }, outcome, outcomeText(outcome));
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
      // The agent can emit text in bursts. Persist every change, but publish at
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
  harness?: string;
} & Partial<SessionOptions>;

/** All sessions, the active-session limit, prompt lookup and persistence. */
export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  private readonly config: Config;
  private readonly deps: SessionDeps;

  constructor(config: Config, harnesses: HarnessRegistry, store: Store, bus: Bus) {
    this.config = config;
    this.deps = { config, harnesses, store, bus };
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
    const harness = this.resolveHarness(input.harness);
    if (!harness.capabilities.permissionModes.includes(permissionMode)) {
      const detail = `The "${harness.id}" harness does not support permissionMode "${permissionMode}". It supports: ${harness.capabilities.permissionModes.join(', ')}.`;
      throw validationError({ permissionMode: detail }, detail);
    }
    const now = new Date().toISOString();
    const options: SessionOptions = {
      permissionMode,
      // The service resolves the effective default (stored per-harness value,
      // then DEFAULT_MODEL for claude only) before it gets here.
      ...pick('model', input.model),
      ...pick('maxTurns', input.maxTurns ?? this.config.maxTurns),
      ...pick('maxBudgetUsd', input.maxBudgetUsd ?? this.config.maxBudgetUsd),
    };
    const session = new Session(
      this.deps,
      {
        id: newId('s'),
        project: input.project,
        cwd: input.cwd,
        title: clipOneLine(input.prompt, 80),
        status: 'idle',
        createdAt: now,
        updatedAt: now,
        options,
        source: input.source,
        harness: harness.id,
        harnessSessionId: null,
        lastText: null,
        lastResult: null,
        costUsd: 0,
        error: null,
      },
      harness,
    );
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

  private resolveHarness(harnessId?: string): Harness {
    const id = harnessId ?? this.config.defaultHarness;
    const harness = this.deps.harnesses.get(id);
    if (!harness) {
      const detail = `Unknown harness "${id}". Use one of: ${this.deps.harnesses.ids().join(', ')}.`;
      throw validationError({ harness: detail }, detail);
    }
    return harness;
  }

  private ensureCapacity(): void {
    if (this.activeCount >= this.config.maxActiveSessions) {
      throw tooManyActive(this.activeCount);
    }
  }

  private load(store: Store, bus: Bus): void {
    for (const view of store.listSessions()) {
      const { prompts: _prompts, queuedMessages: _queued, claudeSessionId: _claude, ...record } = view;
      // A session whose harness is no longer registered still loads (idle) and only
      // errors with a clear message when someone tries to continue it.
      const harness =
        this.deps.harnesses.get(record.harness) ?? this.deps.harnesses.get(this.deps.harnesses.defaultId());
      if (!harness) continue; // no harness at all registered; nothing to resume with
      const session = new Session(this.deps, record, harness);
      if (record.status === 'running' || record.status === 'waiting') {
        record.status = 'idle';
        record.error = 'The runner restarted during this turn. Send a message to continue.';
        const reset = recordToView(record, [], 0);
        store.saveSession(reset);
        bus.emit('session', reset);
      }
      this.sessions.set(record.id, session);
    }
  }
}

function recordToView(record: SessionRecord, prompts: Prompt[], queuedMessages: number): SessionView {
  return {
    ...record,
    // Deprecated alias: the harness id for claude sessions, null otherwise.
    claudeSessionId: record.harness === 'claude' ? record.harnessSessionId : null,
    prompts,
    queuedMessages,
  };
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
