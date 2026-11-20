import type { PermissionMode, Question, SessionOptions } from '@app/shared';
import type { Config } from '../../env.ts';

/** Harness id, e.g. 'claude' or 'opencode'. A plain string so codex/pi need no schema change. */
export type HarnessId = string;

/** What a harness can do; drives API/UI filtering and validation. */
export interface HarnessCapabilities {
  /** Runner permission modes this harness supports. The service rejects the rest. */
  permissionModes: readonly PermissionMode[];
  /** Whether the harness can ask the user questions (AskUserQuestion-like). */
  questions: boolean;
  /** Whether it reports cost. */
  cost: boolean;
  /** Whether it honours maxTurns. */
  maxTurns: boolean;
  /** Whether it honours maxBudgetUsd. */
  maxBudgetUsd: boolean;
  /** Whether GET /api/harnesses/:id/models can list models. */
  modelListing: boolean;
  /** Whether first-time setup (a key/account) may be needed. */
  needsSetup: boolean;
}

export interface HarnessAvailability {
  available: boolean;
  /** Human reason when unavailable (not installed / not configured). */
  reason: string | null;
}

/** One permission or question the agent raises. Neutral; harness-agnostic. */
export type HarnessPromptRequest =
  | {
      kind: 'permission';
      tool: string; // 'Bash'/'Edit' (claude) or 'shell'/'edit' (opencode)
      input: Record<string, unknown>;
      reason?: string;
    }
  | { kind: 'question'; questions: Question[] };

/** The neutral answer Session produces; a harness translates it into its own reply. */
export type HarnessPromptAnswer =
  | { kind: 'allow' }
  | { kind: 'deny'; message?: string }
  | { kind: 'answers'; answers: (string | string[])[] }
  | { kind: 'text'; text: string };

/** Normalized events a harness emits, in order. */
export type HarnessEvent =
  | { type: 'init'; sessionId: string } // harness session id (resume key)
  | { type: 'text'; text: string } // assistant text (one block or a flush)
  | { type: 'tool'; name: string; summary: string } // a tool call
  | { type: 'usage'; costUsd: number } // cumulative cost update (does NOT end the turn)
  | { type: 'result'; ok: boolean; text: string; costUsd?: number };

/** Streaming input: Session yields ONE message and waits for `result` before the next. */
export type HarnessInput = AsyncIterable<string>;

export interface HarnessQueryOptions {
  cwd: string;
  /** Harness session id from a previous `init`; null for a fresh conversation. */
  resumeId: string | null;
  options: SessionOptions; // permissionMode, model, maxTurns, maxBudgetUsd
  abort: AbortController;
  /** Prompt callback; resolves with the neutral answer (or a settled deny on timeout/stop/interrupt). */
  ask: (request: HarnessPromptRequest) => Promise<HarnessPromptAnswer>;
  /**
   * Deny all of this session's open prompts now. A harness whose reject reply
   * rejects every pending request at once (OpenCode) calls this after replying,
   * so the runner's prompt state mirrors the harness's.
   */
  denyPrompts: (message: string) => void;
  input: HarnessInput;
}

export interface HarnessRun {
  /** Async iteration yields HarnessEvent; iteration ends when the turn ends. */
  [Symbol.asyncIterator](): AsyncIterator<HarnessEvent>;
  interrupt(): Promise<void>;
}

export interface Harness {
  readonly id: HarnessId;
  readonly label: string; // "Claude" / "OpenCode"
  readonly capabilities: HarnessCapabilities;
  /** Installed? configured? Checks binary presence + version, cached after first call. */
  availability(): Promise<HarnessAvailability>;
  /**
   * Start/resume a conversation in `cwd` and drive one turn. The contract is the
   * SDK query() contract: an error `result` followed by a throw is a *completed*
   * (failed) turn, not a harness crash. A throw with no preceding `result` is a
   * crash → Session marks the session `failed`.
   */
  query(options: HarnessQueryOptions): HarnessRun;
  /** Optional cleanup, e.g. stop a supervised child process on runner shutdown. */
  shutdown?(): void;
}

export type HarnessFactory = (config: Config) => Harness;
