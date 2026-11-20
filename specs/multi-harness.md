# Multi-harness support for claude-code-runner — implementation spec

Status: **plan (not yet built)**. Written 2026-11-20 against the working tree in
`/opt/workspace/repositories/claude-code-runner`. All OpenCode facts below were
verified against the installed binary **`opencode v2.3.0`** (`/usr/local/bin/opencode`)
by starting `opencode serve` and reading its `/openapi.json` (HTTP Basic,
`username=opencode`).

---

## 1. Context, goals, non-goals

### Context
Today the runner drives exactly one agentic harness: Claude Code through the
`@anthropic-ai/claude-agent-sdk` `query()`. `engine/session.ts` couples the
runner's *conversation* concerns (message queue, one message per turn, prompt
bookkeeping + timeouts, status machine, persistence, bus events, restart) with
*Claude-specific* concepts (the SDK `query` shape, `canUseTool`/`PermissionResult`,
`AskUserQuestion`, "Claude wants to …" copy). The REST API, MCP server and web app
all speak that single-harness vocabulary.

### Goal
Make the **harness** pluggable so a client chooses it per session through the same
three front doors. Ship two harnesses now — `claude` (existing behaviour) and
`opencode` — and make `codex` and `pi` cheap to add later.

### Non-goals
- **Not** implementing `codex` or `pi` (mapping notes only, §9).
- **Not** changing the runner's vocabulary (`permissionMode`, prompt kinds, statuses,
  events) — a harness *translates* into it.
- **Not** editing the user's global OpenCode config or auth; the runner never
  persists, logs or returns an API key.
- **Not** removing `claude`; it remains the default and a first-class harness.

---

## 2. Architecture (text diagram)

```
REST / MCP / web
      │
      ▼
  Service (the ONE door; validates harness + permission mode per capabilities)
      │
      ▼
  SessionManager ──► Session  (harness-neutral)
                     │   · message queue (ONE user message per turn)
                     │   · prompt bookkeeping + timeouts (every prompt settles)
                     │   · status machine, persistence, bus events, restart handling
                     │
                     │  harness.query({ cwd, resumeId, options, abort, ask, input })
                     ▼
        ┌──────────── Harness interface (engine/harness/types.ts) ────────────┐
        │  claude/  — Agent SDK  →  normalized events/prompts                  │
        │  opencode/ — own typed HTTP+SSE client to `opencode serve` child     │
        │  (codex/)  — JSON-RPC app-server with approvals   (later)            │
        │  (pi/)     — RPC over stdin/stdout, no built-in prompts (later)      │
        └──────────────────────────────────────────────────────────────────────┘
        harness emits: init{harnessSessionId} | text | tool{name,summary}
                       | result{ok,text,costUsd?}
        harness raises: ask(permission|question) → neutral answer (allow/deny/answers/text)
```

A harness only **translates**: start/resume a conversation in `cwd`, send one
message, emit normalized events, raise prompt requests through the `ask` callback
and turn the returned neutral answer into its own reply, `interrupt`, `abort`.
Everything about *what a conversation is* stays in `Session`.

---

## 3. Harness interface (exact TS)

New folder `apps/api/src/engine/harness/`. Erasable TS throughout (no `enum`/`namespace`,
`import type`, `.ts` extensions).

### `engine/harness/types.ts`

```ts
import type { PermissionMode, Question, SessionOptions } from '@app/shared';

export type HarnessId = string;            // 'claude' | 'opencode' | (later 'codex' | 'pi')

/** What the harness can do; drives API/UI filtering and validation. */
export interface HarnessCapabilities {
  /** Runner permission modes this harness supports. Service rejects the rest. */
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
      tool: string;                          // 'Bash'/'Edit' (claude) or 'shell'/'edit' (opencode)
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
  | { type: 'init'; sessionId: string }              // harness session id (resume key)
  | { type: 'text'; text: string }                   // assistant text (one block or a flush)
  | { type: 'tool'; name: string; summary: string }  // a tool call
  | { type: 'usage'; costUsd: number }               // cumulative cost update (does NOT end the turn)
  | { type: 'result'; ok: boolean; text: string; costUsd?: number };

/** Streaming input: Session yields ONE message and waits for `result` before the next. */
export type HarnessInput = AsyncIterable<string>;

export interface HarnessQueryOptions {
  cwd: string;
  /** Harness session id from a previous `init`; null for a fresh conversation. */
  resumeId: string | null;
  options: SessionOptions;                 // permissionMode, model, maxTurns, maxBudgetUsd
  abort: AbortController;
  /** Prompt callback; resolves with the neutral answer (or a settled deny on timeout/stop/interrupt). */
  ask: (request: HarnessPromptRequest) => Promise<HarnessPromptAnswer>;
  input: HarnessInput;
}

export interface HarnessRun {
  /** Async iteration yields HarnessEvent; iteration ends when the turn ends. */
  [Symbol.asyncIterator](): AsyncIterator<HarnessEvent>;
  interrupt(): Promise<void>;
}

export interface Harness {
  readonly id: HarnessId;
  readonly label: string;                  // "Claude Code" / "OpenCode"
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
}

export type HarnessFactory = (config: import('../env.ts').Config) => Harness;
```

Notes on the contract:
- `query()` is deliberately shaped like the SDK's `query()` so `Session.run()`
  keeps its existing loop, `turnDone`, `awaitingResult` and error classification
  logic almost verbatim. "One process per turn" is **not** assumed: `opencode`
  keeps a single long-lived child and reuses a durable session id across turns;
  `claude` exits the process and resumes; the interface is indifferent.
- The `result.text` for a turn is whatever the harness chooses as "the answer":
  the SDK `result` for claude, the accumulated final assistant text for opencode.

### `engine/harness/registry.ts`

```ts
import type { Config } from '../env.ts';
import type { Harness, HarnessId } from './types.ts';

export type HarnessRegistry = {
  /** Ids in registration order; the default id first. */
  ids(): HarnessId[];
  get(id: string): Harness | undefined;
  list(): Harness[];
};

export function createHarnessRegistry(config: Config): HarnessRegistry;
```

The registry builds only the harnesses in `config.enabledHarnesses`. `claude`
is built from the SDK; `opencode` from the child-server client (§7). The default
harness id is `config.defaultHarness`.

---

## 4. Session / engine changes (harness-neutral)

`engine/session.ts` becomes harness-neutral. Concretely:

1. `SessionDeps` drops `query: QueryFn`, gains `harnesses: HarnessRegistry`.
2. `Session` stores `private readonly harness: Harness`, resolved in the
   constructor from `record.harness` (and chosen at `create` from
   `input.harness ?? config.defaultHarness`).
3. `SessionRecord` (view minus `prompts`/`queuedMessages`) gains `harness` and
   `harnessSessionId` (the persisted `harness_session_id`).
4. `run(abort)` calls `this.harness.query({ cwd, resumeId: this.view.harnessSessionId,
   options: this.view.options, abort, ask: this.ask, input: this.input(abort.signal) })`.
   The `for await (const event of run)` loop calls `this.handle(event)`.
5. `input()` now yields **strings** (one per turn), not `SDKUserMessage`; the claude
   harness wraps them. All the queue / `turnDone` / `awaitingResult` mechanics are
   unchanged.
6. `handle(event: HarnessEvent)`:
   - `init` → `view.harnessSessionId = event.sessionId; touch()`.
   - `text` → `view.lastText = clipOneLine(text); log('assistant', text)`.
   - `tool` → `log('tool', event.summary, { tool: event.name })`.
   - `usage` → `if (event.costUsd > view.costUsd) view.costUsd = event.costUsd; touch()` (no turn end).
   - `result` → `lastResult = {ok, text, at}`; `costUsd` max; `log('result', text, {ok})`;
     `turnDone`/`awaitingResult` reset; idle when queue empty; `turn_done` bus emit.
7. `ask(request): Promise<HarnessPromptAnswer>` replaces `canUseTool`. It builds the
   neutral prompt, records `PendingPrompt`, sets `waiting`, starts the timeout, and
   returns a promise resolved by `finish`. `finish` now resolves with the **neutral**
   `HarnessPromptAnswer` instead of an SDK `PermissionResult`. Timeout/stop/interrupt
   finish with `{ kind: 'deny', message: … }`. `denyAll`, `stop`, `stopForRestart`,
   `answer()` keep their shape; only the resolved value type changes.
8. `SessionManager.create` resolves the harness **before** capacity/validation:
   unknown harness → `validationError({ harness }, 'Unknown harness "x". Use one of: claude, opencode.')`;
   then validates `permissionMode ∈ harness.capabilities.permissionModes`, else
   `validationError({ permissionMode }, 'The "x" harness does not support permissionMode "bypassPermissions". It supports: default, acceptEdits, plan.')`.
   `load()` re-resolves the harness from the stored column; a session whose harness
   is no longer enabled still loads (idle), and errors only if it is continued.

`engine/prompts.ts` is neutralised:
- `buildPrompt(base, request: HarnessPromptRequest, label: string): Prompt` — the
  permission text becomes `` `${label} wants to ${describeTool(request.tool, request.input)}` ``;
  the question text is unchanged.
- `answerToPrompt(prompt, input, answer): HarnessPromptAnswer` (was `toPermissionResult`),
  plus `AnswerError`, `describeAnswer`, `describeTool`, `answerOutcome` (unchanged
  except for the label). All `PermissionResult`/`updatedInput` logic **moves** to the
  claude harness.
- `child-env.ts` is unchanged for claude; the opencode harness reuses it (§7.6).

`engine/service.ts` gains harness-aware methods (§8.3) and the session create path
threads `harness` through.

`runtime.ts` builds `createHarnessRegistry(config)` and passes it (instead of
`queryFn`) into `SessionManager`; the claude harness owns the SDK `query`. `e2e/server.ts`
and `apps/api/test/helpers.ts` build a registry seeded with fake harnesses instead of
passing a raw `queryFn`.

---

## 5. Claude harness (`engine/harness/claude/`)

`claude/index.ts` (or `claude.ts`) wraps the SDK:

```ts
export function createClaudeHarness(config: Config): Harness;
```

- `capabilities`: `permissionModes` = all six `PERMISSION_MODES` (subject to the
  existing `ALLOW_BYPASS_PERMISSIONS` gate, applied in the service layer as today);
  `questions: true`, `cost: true`, `maxTurns: true`, `maxBudgetUsd: true`,
  `modelListing: true` (returns the static aliases `sonnet`/`opus`/`haiku`; the SDK
  has no live model list), `needsSetup: false`.
- `availability()`: `{ available: true }` (the SDK binary is bundled; optionally
  spawn `claude --version` when `CLAUDE_PATH` is set, to surface a bad path).
- `query()` calls the SDK `query` with the same option translation that lives in
  `Session.run()` today, and yields normalized events:
  - `system/init` → `{ type:'init', sessionId }`
  - `assistant` text blocks → `{ type:'text', text }`; `tool_use` blocks →
    `{ type:'tool', name, summary: describeTool(name, input) }`
  - `result` → `{ type:'result', ok, text, costUsd: total_cost_usd }`
- `ask(request)`: returns `request.kind` translation straight to the SDK
  `canUseTool` shape (which the harness wires to the passed-in `ask` callback), and
  converts the returned neutral answer into an SDK `PermissionResult`:
  - permission allow → `{ behavior:'allow', updatedInput: input }`
  - permission deny → `{ behavior:'deny', message }`
  - question answers → `{ behavior:'allow', updatedInput: { ...input, answers } }`
  - question text → `{ behavior:'allow', updatedInput: { ...input, response } }`
  (this is exactly today's `toPermissionResult` body, relocated).

The existing `fakeQuery` in `apps/api/test/helpers.ts` (SDK-shaped) becomes the test
double for this translation layer.

---

## 6. Permission-mode → agent mapping (opencode)

The runner never edits the user's `opencode.json`. It injects **runner-generated
agents** through `OPENCODE_CONFIG_CONTENT` (an inline JSON config object), so the
runner owns the permission semantics and the user's config is untouched.

OpenCode permission model (verified): an agent is `Config.Agent { id, description,
mode, permissions: Permission.Ruleset }` (the config field is `description`, not
`name`); a rule is `{ action, resource, effect }` with
`effect ∈ allow|deny|ask`. Tool actions include `read`, `edit`, `shell` (commands),
`webfetch`, `websearch`, `question`, `subagent`, `external_directory`, `*`. The
default `build` agent is `primary` and its ruleset starts with `* allow` then
narrows (e.g. `read *.env ask`, `question allow`).

Runner permission modes map to these generated agents:

| runner mode | agent id | rules (in order) |
|---|---|---|
| `default` | `runner-default` | `edit ask`, `shell ask`, `question allow`, `read allow`, `* allow` (env `ask` like stock `build`) |
| `acceptEdits` | `runner-acceptEdits` | `edit allow`, `shell ask`, `question allow`, `read allow`, `* allow` |
| `plan` | `runner-plan` | `edit deny`, `shell deny`, `read allow`, `question allow`, `* deny` |
| `auto` | `runner-auto` | delegate to OpenCode's own judgement: stock `build` rules (`* allow` + `read *.env ask`) |
| `dontAsk` | `runner-dontAsk` | `read allow`, `* deny` (question `deny`) — read-only, never prompts |
| `bypassPermissions` | `runner-bypass` | `* allow` |

On `run()`, the harness selects the agent with `POST /api/session/{id}/agent`
(`{ agent: 'runner-…' }`) right after creating/resuming the session, before the
first prompt. **Rule precedence is last-match-wins** (confirmed: OpenCode docs say
"put the `*` wildcard first and specific rules after", and the shipped `build`/
`explore`/`plan` agents are ordered exactly that way — a catch-all first, then
narrower `ask`/`deny` rules that override it). Every generated agent therefore
orders its **catch-all rule FIRST** and the specific rules after, so the last
matching (most specific) rule wins. A unit test asserts the generated ordering,
and the opt-in smoke script re-checks precedence against the binary.

**Verified against v2.3.0 (isolated throwaway server):** the injected agents
are loaded. `GET /api/agent` scoped to the project location lists all six
`runner-*` agents, and `GET /api/agent/runner-default` shows the runner rules
appended after OpenCode's built-in defaults (`* allow`, `.env` reads ask), so
under last-match-wins the runner rules decide. Note that
`POST /api/session/{id}/agent` returns 204 for ANY id, including one that does
not exist, so a 204 there proves nothing. Tests must check the generated config,
not the switch response. (OpenCode has an `AgentNotFoundError` for unknown
agents at run time.)

The `ask` callback covers the `ask`-effect rules: OpenCode emits `permission.asked`
and the runner answers via `reply` (§7.5). `question` (OpenCode's question tool)
arrives as a **form**, mapped in §7.5.

---

## 7. OpenCode harness (`engine/harness/opencode/`)

### 7.1 Client decision (SDK vs own client)

**Decision: a minimal own typed client over `fetch`.** Justification:
1. The surface we need is tiny and fully specified by the shipped OpenAPI
   (session create/prompt/interrupt, permission reply, form reply, model/provider
   list, credential/connect-key, one SSE stream) — ~10 calls; an SDK buys little.
2. The official SDK pins its own server coupling and likely pulls heavier deps; a
   `fetch` client keeps the Docker image lean and adds **zero** new npm
   dependencies (the README dependency list stays unchanged for this feature).
3. Our SSE filtering/reconnect and child-process lifecycle are bespoke anyway; a
   thin typed client is far easier to test against the in-process fake server.

Any new npm dependency would otherwise need README listing — none is added.

### 7.2 Pinned version & binary

- **Pin `opencode` v2.3.0.** Every endpoint/event name below was verified against
  this version; the Docker install and README both state the pin.
- `OPENCODE_PATH` (optional env) names the binary; default resolves `opencode` on
  `PATH` (`/usr/local/bin/opencode` here).

### 7.3 Child process lifecycle (`opencode/server.ts`)

One `opencode serve` child supervised by the runner:

- **Lazy start** on first `availability()`/`query()`. Bound to `127.0.0.1` on a
  **random free port** (open a `net` server on port 0, read the assigned port,
  close it, pass it to `--port`; a tiny race is acceptable because we health-check).
- **Server password generated per start** (`crypto.randomBytes(32).toString('base64url')`)
  and passed via `OPENCODE_PASSWORD` (verified env var; `OPENCODE_SERVER_PASSWORD`
  is the fallback). Auth is **HTTP Basic, username `opencode`, password = the
  server password** (verified: a wrong username 401s; the right one 200s).
- **Health-check** `GET /api/info` (200 + `version`) until ready; on crash
  (`exit`, SSE close, or health failure) **restart** with backoff. Because the
  child's DB is on disk (below), sessions survive a restart.
- **Stop on runner shutdown** (`shutdown()` sends SIGTERM, then SIGKILL after a
  grace period).
- **Env** = `childEnv()` (so `API_TOKEN`/`WEBHOOK_TOKEN` never reach it) overlaid
  with `OPENCODE_PASSWORD`, `OPENCODE_DB=<DATA_DIR>/opencode/opencode.db`,
  `OPENCODE_CONFIG_DIR=<DATA_DIR>/opencode/config` and
  `OPENCODE_CONFIG_CONTENT=<runner agents JSON>`. **Verified against v2.3.0:**
  OpenCode keeps its credentials and sessions in the SQLite DB (`OPENCODE_DB`),
  so the runner's provider keys never land in the user's own OpenCode store.
  `HOME` and the `XDG_*` dirs are deliberately **not** overridden: OpenCode's
  shell tool inherits the env, and redirecting them would break the agent's own
  `gh` auth, git global config and npm cache. Consequences: OpenCode's logs and
  cache land in the normal XDG dirs, and the user's global
  `~/.config/opencode` config is loaded (parity with Claude's `user` source).
- **Do NOT set `OPENCODE_DISABLE_PROJECT_CONFIG`.** Project config stays enabled
  for parity with Claude's `settingSources: ['user','project','local']`: OpenCode
  reads each project's `opencode.json`/`AGENTS.md`, MCP servers and rules. A
  project's own permission rules can therefore **loosen** a runner mode exactly
  as Claude project settings can — documented as intended, not a bug.
- Credentials are stored by **OpenCode itself** (its auth store under the data
  dir); the runner never persists a key.

### 7.4 Verified HTTP surface (v2.3.0, from `/openapi.json`)

| Method + path | operationId | Purpose / key fields |
|---|---|---|
| `GET /api/info` | `server.info` | `{version, pid, hostname, urls, paths.tmp, capabilities}` (health check) |
| `POST /api/session` | `session.create` | body `{id?, parentID?, title?, agent?, model?: Model.Ref, location: {directory}}` → `{data: Session.Info}` |
| `GET /api/session` | `session.list` | `{data: Session.Info[], cursor}` |
| `GET /api/session/{id}` | `session.get` | `{data: Session.Info}` |
| `DELETE /api/session/{id}` | `session.delete` | cleanup on runner session delete |
| `POST /api/session/{id}/prompt` | `session.prompt` | body `{text, resume?}` → `{data: Session.Inbox.User}` (one message per turn = one call) |
| `POST /api/session/{id}/interrupt` | `session.interrupt` | query `resume?` |
| `GET /api/event` | `event.subscribe` | SSE; `event:` name + `data:` = JSON string |
| `POST /api/session/{id}/permission/{rid}/reply` | `session.permission.reply` | body `{decision: once\|always\|reject, message?}` → 204 |
| `GET /api/session/{id}/permission` | `session.permission.list` | `{data: Permission.Request[]}` |
| `POST /api/session/{id}/form/{fid}/reply` | `session.form.reply` | body `{answer: {key: value}}` → 204 |
| `GET /api/session/{id}/form` | `session.form.list` | `{data: Form.Info[]}` |
| `POST /api/session/{id}/agent` | `session.switchAgent` | `{agent}` → 204 |
| `POST /api/session/{id}/model` | `session.switchModel` | `{model: Model.Ref}` → 204 |
| `GET /api/model` | `model.list` | `{data: Model.Info[]}` (id = `provider/model`) |
| `GET /api/provider` | `provider.list` | `{data: Provider.Info[]}` (`deepseek`, `opencode` built-in) |
| `GET /api/credential` | `credential.list` | `{data: Credential.Entry[]}` (has `integrationID`, `active`) |
| `POST /api/credential` | `credential.create` | `{integrationID, value: {type:'key',key}, label?, activate?}` |
| `DELETE /api/credential/{id}` | `credential.delete` | **verified present** in v2.3.0 (used by the remove-auth flow) |
| `POST /api/integration/{iid}/connect/key` | `integration.connect.key` | `{key, answer?, label?}` → 204 |
| `GET /api/agent` | `agent.list` | `{data: Agent.Info[]}` |

Key schemas (verified): `Session.ID` = `^ses`, `Session.Message.ID` = `^msg_`,
`Permission.ID` = `^per`, `Form.ID` = `^frm`. `Permission.Request { id, sessionID,
action, resources[], save[], metadata, source, message }`. `Permission.Reply =
once|always|reject`. `Model.Info.id` = `provider/model`; `Model.Ref { id,
providerID, variant? }`. `ServerInfo.version` = `"2.3.0"`.

### 7.5 Event stream & translation

The harness holds **one** SSE connection to `/api/event` for the child's lifetime
and fans events out to active `run()` loops by `data.sessionID`. (Verified event
names, `event:` value → `data.sessionID` + `data`):

| OpenCode event | → runner action |
|---|---|
| `session.execution.started` / `session.step.started` | turn running (Session already set `running`) |
| `session.text.delta` / `session.text.ended` | accumulate assistant text → emit `{type:'text'}` (throttled) and keep last block for the result |
| `session.tool.called` | → `{type:'tool', name: data.id, summary: `${data.id} ${JSON.stringify(data.input)}`}` |
| `session.tool.success` / `session.tool.failed` | optional richer tool summary (no new runner event) |
| `session.execution.succeeded` | → `{type:'result', ok:true, text: <last assistant text>, costUsd}` |
| `session.execution.failed` | → `{type:'result', ok:false, text: data.error, costUsd}` |
| `session.execution.interrupted` (reason user\|shutdown\|superseded\|inactivity) | → exactly one `{type:'result', ok:false, text:'Interrupted'}` so `turnDone`/one-message-per-turn stay correct; runner-initiated stop/abort follows the existing abort path |
| `session.usage.updated` | → `{type:'usage', costUsd: data.cost}` — **never** a `result` (a result would end the turn); cost is tracked and attached to the turn's `result` |
| `permission.asked` | → build `HarnessPromptRequest{kind:'permission'}` → `ask()` |
| `form.created` | → build `HarnessPromptRequest{kind:'question'}` → `ask()` |
| `session.idle` / `session.status` | no-op (idle already implied by execution end) |
| `session.deleted` | (only if the server deletes it — not used by the runner) |

**Permission reply** (once/reject, never `always` — `always` writes rules into the
project): on `ask()` resolving `allow` → `POST …/permission/{rid}/reply {decision:'once'}`;
on `deny` → `{decision:'reject'}`. Because OpenCode's `reject` **rejects all pending
requests in that session**, the harness also resolves every other in-flight
permission `ask` for that session as `{kind:'deny'}` — the **reject cascade** — so
the runner's `Session.pending` map drains in step.

**Question → form mapping:** OpenCode's `question` tool emits `form.created` with a
`Form.Info { id, sessionID, title, fields: Form.Field[] }`. Map each field to a
runner `Question`:
- `StringField` with `options` → single-select question (header = `title` or field `title`).
- `MultiselectField` → `multiSelect: true`.
- `StringField` without options → free-text question (header-only, options empty).
- `BooleanField` → options `[true, false]`; `NumberField` → free text.
Reply = `POST …/form/{fid}/reply {answer: {[field.key]: value}}`, built from the
neutral `{kind:'answers'|'text'}` answer, field by field.

### 7.6 Failure modes

- **Child not installed / wrong version** → `availability()` returns
  `{available:false, reason:'opencode v2.3.0 not found (OPENCODE_PATH)'}`.
- **Not configured (no provider key)** → harness is `available` but its provider
  list shows `configured:false`; a session started without a configured provider
  surfaces the error as a `failed` turn with the harness's error text.
- **Child crash mid-turn** → SSE closes → in-flight `run()` throws → Session marks
  `failed`; the supervisor restarts the child; a queued message resumes (sessions
  are durable in `opencode.db`).
- **Model id** `provider/model` split on the first `/` to build `Model.Ref
  {id, providerID}`; invalid model → the session's first prompt returns an error
  → `failed` turn (verify exact error surface in the smoke script).

### 7.7 First-time configuration (OpenCode credentials)

Covered in §8.4 (REST) and §9 (web). The runner **forwards** keys to OpenCode via
`POST /api/integration/{iid}/connect/key`; it never reads them back — the
"configured" flag is derived from `GET /api/credential` (any active entry for
`integrationID === 'deepseek'`).

---

## 8. Shared schema + REST + MCP changes (exact shapes)

### 8.1 `packages/shared/src/harness.schema.ts` (new)

```ts
import { z } from 'zod';
import { permissionModeSchema } from './session.schema.ts';

export const harnessCapabilitiesSchema = z.object({
  permissionModes: z.array(permissionModeSchema),
  questions: z.boolean(),
  cost: z.boolean(),
  maxTurns: z.boolean(),
  maxBudgetUsd: z.boolean(),
  modelListing: z.boolean(),
  needsSetup: z.boolean(),
});
export type HarnessCapabilities = z.infer<typeof harnessCapabilitiesSchema>;

export const harnessViewSchema = z.object({
  id: z.string(),
  label: z.string(),
  available: z.boolean(),
  reason: z.string().nullable(),
  capabilities: harnessCapabilitiesSchema,
  defaultModel: z.string().nullable(),
});
export type HarnessView = z.infer<typeof harnessViewSchema>;

export const harnessModelSchema = z.object({ id: z.string(), name: z.string() });
export type HarnessModel = z.infer<typeof harnessModelSchema>;

export const harnessProviderSchema = z.object({
  id: z.string(),
  name: z.string(),
  configured: z.boolean(),
  models: z.array(harnessModelSchema),
});
export type HarnessProvider = z.infer<typeof harnessProviderSchema>;

export const setProviderAuthInputSchema = z.object({ apiKey: z.string().trim().min(1) });
export type SetProviderAuthInput = z.infer<typeof setProviderAuthInputSchema>;

export const harnessIdParamSchema = z.object({ id: z.string().min(1) });
export const harnessProviderParamSchema = z.object({
  id: z.string().min(1),
  providerId: z.string().min(1),
});
```

### 8.2 `packages/shared/src/session.schema.ts` (edits)

- `sessionOptionsSchema` and `sessionViewSchema` gain nothing structurally new
  (options stay `permissionMode/model/maxTurns/maxBudgetUsd`); `sessionViewSchema`
  gains:
  ```ts
  harness: z.string(),
  /** Resume key for the chosen harness; null until the first turn starts. */
  harnessSessionId: z.string().nullable(),
  /** Deprecated alias of harnessSessionId; set only for claude sessions, null otherwise. */
  claudeSessionId: z.string().nullable(),
  ```
- `createSessionInputSchema` gains `harness: optionalText` (a trimmed optional
  string; the **service** validates it against the registry — the shared schema
  must not hardcode the registry's ids).

### 8.3 REST (`features/harnesses/harnesses.routes.ts` new; `service.ts` + `app.ts`)

`createService` gains (all through the one service layer):

- `harnesses(): Promise<HarnessView[]>` — registry list + `availability()` +
  `defaultModel` (from settings; §8.6) + `capabilities`. **Must stay cheap:**
  `availability()` only checks the binary is present + its version (cached after
  the first check); it must **not** start the OpenCode server just to list
  harnesses. Only `harnessModels`/`harnessProviders` may start the child lazily.
- `harnessModels(id): HarnessModel[]` — opencode → `GET /api/model` (map `{id,name}`);
  claude → the static aliases `sonnet`/`opus`/`haiku` (`modelListing: true`).
- `harnessProviders(id): HarnessProvider[]` — opencode only; DeepSeek pre-listed
  and first; `configured` from `GET /api/credential`.
- `setProviderAuth(id, providerId, {apiKey})` — forward to `POST
  /api/integration/{providerId}/connect/key`; never log/return the key.
- `removeProviderAuth(id, providerId)` — `DELETE /api/credential/{credID}` for each
  credential of that integration.
- `setDefaultModel(id, model)` / `getDefaultModel(id)` — settings table (§8.6).

Routes (all bearer-authed, mounted in `app.ts`):

```
GET    /api/harnesses                                  → HarnessView[]
GET    /api/harnesses/:id/models                       → HarnessModel[]
GET    /api/harnesses/opencode/providers               → HarnessProvider[]
PUT    /api/harnesses/opencode/providers/:providerId/auth   {apiKey}   → 204
DELETE /api/harnesses/opencode/providers/:providerId/auth             → 204
PUT    /api/harnesses/:id/default-model                 {model}      → 204   (or runner settings shape)
```

`POST /api/sessions` and `GET /api` self-description and `GET /api/health` are
updated: `health.permissionModes` remains (the union of modes across the default
harness), and the session description adds `harness`.

### 8.4 Credential endpoints — write-only guarantee

`setProviderAuth` accepts `{apiKey}` and immediately forwards it; the runner
**never** persists, logs, echoes or returns the key. The settings UI shows only
"configured / not configured" (derived from OpenCode's credential list) and offers
replace/remove. `apiKey` is excluded from request logging and error bodies.

### 8.5 MCP (`mcp/server.ts`)

- New tool **`list_harnesses`** (read-only): returns id, label, available, reason,
  capabilities (permission modes), default model — one line each, readable aloud.
- `start_session` gains optional `harness` (an enum of `ENABLED_HARNESSES`, so an
  unknown harness is refused with a clear error). `model` is a **free string**
  described per harness (claude: `sonnet|opus|haiku`; opencode: `provider/model`),
  so a caller can name a model for either harness without a claude-only enum.
- Descriptions stop saying "Claude" where they mean "the agent"; use the harness
  label. `followUp`/`instructions`/`describePermissionModes` copy becomes
  harness-neutral ("the agent").
- **MCP never exposes credential management.** (Add to AGENTS.md invariants.)

### 8.6 Default-model setting (decision)

Store the per-harness default model in a **runner settings table** (new
`settings` key/value table), not in OpenCode's config. **Justification:** the
default model is a runner concept that must (a) survive OpenCode config changes,
(b) be visible uniformly to every harness and the UI, and (c) never write the
user's `opencode.json`. Key format: `harness:<id>:defaultModel` → `provider/model`.
The opencode harness passes it as `model` on `session.create` when the request
does not name one.

---

## 9. codex & pi mapping notes (later; not implemented)

**codex** (OpenAI Codex app-server, JSON-RPC with approvals): map its
`initialize`/`session` start to `query()`; each user message → a Codex
`input`/prompt; its approval (permission) callbacks become `ask({kind:'permission'})`;
tool/approval events become `tool`/`text`/`result` events. It runs as a managed
child like opencode, but over JSON-RPC. Its approval surface maps cleanly onto
`HarnessPromptRequest`/`answer` (approve/deny/note). `capabilities` = full modes,
cost if reported, model listing via its model endpoint.

**pi** (pi-coding-agent, RPC over stdin/stdout, **no built-in permission prompts**):
`query()` starts a pi process on stdin/stdout and speaks its RPC; each message is a
turn. Because pi has no permission prompting, `capabilities.permissionModes` would
be limited to modes that need no prompting (e.g. `bypassPermissions`-like), and
`capabilities.questions = false`. This exercises the "no one-process-per-turn" and
"harness declares its subset" properties of the interface — pi stays a long-lived
child, and the runner's `Session` still enforces one message per turn.

---

## 10. DB migration

Edit `apps/api/src/db/schema.ts`, then **`npm run db:generate`** (never hand-edit
migrations). Target schema change on `sessions`:

```ts
harness: text('harness').notNull().default('claude'),
// replaces claudeSessionId / claude_session_id
harnessSessionId: text('harness_session_id'),
```

- Add column `harness` TEXT NOT NULL DEFAULT 'claude' with **no CHECK** (adding
  `codex`/`pi` later must not force a table rebuild). Membership is validated in
  the service against the registry, so the column stays a plain string. A stored
  session whose harness is not registered loads fine (idle) and gets a clear
  `AppError` naming the supported harnesses only if it is continued.
- **Rename** `claude_session_id` → `harness_session_id` (`ALTER TABLE … RENAME
  COLUMN`), preserving existing values.
- `store.ts`: `viewToRow`/`rowToView` write/read `harness` and `harnessSessionId`,
  and the view derives `claudeSessionId = harness === 'claude' ? harnessSessionId : null`.
- New `settings` table (`key` TEXT PK, `value` TEXT NOT NULL) for the default model.

No other table changes. `importSessionsJson` writes `harness:'claude'` and copies
the old id into `harness_session_id`.

---

## 11. Configuration & credentials flow

1. New env vars (validated in `env.ts`), kept minimal:
   - `DEFAULT_HARNESS` (default `claude`) — id of the default harness.
   - `OPENCODE_PATH` (optional) — path to the opencode binary.
   - `ENABLED_HARNESSES` (optional, comma list; default `claude,opencode`) — which
     harnesses are registered.
2. `Config` gains `defaultHarness: string`, `opencodePath?: string`,
   `enabledHarnesses: string[]`. `loadConfig` validates `DEFAULT_HARNESS` and
   `ENABLED_HARNESSES` members are non-empty and that the default is enabled.
3. `.env.example` documents the three vars.
4. Credential flow (OpenCode): UI → `PUT …/providers/deepseek/auth {apiKey}` →
   runner forwards to OpenCode → OpenCode stores it → `GET …/providers` returns
   `configured:true`. Replace = PUT again; remove = DELETE. The runner never sees
   the key after forwarding.

---

## 12. Web UI

### Routes
- New `/settings` (`apps/web/src/routes/settings.tsx`): a "Harnesses" section.
- `/new` gains a harness picker; the list/header gain a harness badge.

### Components (new `features/harnesses/`)
- `HarnessBadge` — small pill with the harness label (used in `SessionRow` and the
  session header).
- `HarnessPicker` — radio group on `/new`; unavailable harnesses are disabled with
  the `reason` and a "Set up in settings" link.
- `ProviderAuthForm` — provider list (DeepSeek pre-listed and highlighted), a
  write-only key input + Save/Remove, showing only configured/not-configured.
- `ModelSelect` / `PermissionModeList` — filtered by the selected harness's
  capabilities (`permissionModes`, `modelListing`, `maxTurns`, `maxBudgetUsd`,
  `questions`).

### States & behaviour
- **New-session form**: pick harness → its permission modes (capabilities subset)
  and its model list replace the global defaults; `maxTurns`/`maxBudgetUsd` are
  hidden when the harness lacks them; an unavailable harness shows the reason and a
  link to `/settings`.
- **Settings**: each harness shows id/label, availability (with reason), version,
  capabilities; OpenCode additionally shows providers with the key form and a
  default-model select.
- **Session list/header**: harness badge next to the title/`SourceMark`; `Details`
  dialog shows the harness + `harnessSessionId`.
- **Mobile (3 e2e viewports)**: picker and forms stay single-column; badge is
  icon+short label; the settings key form is full-width.

Pure-logic (unit-testable) filtering lives in
`apps/web/src/features/harnesses/options.ts` (e.g. `permissionModesFor(harness)`,
`harnessOptionFields(harness)`) so the filtering is testable without React.

---

## 13. Docker / env

- Install the **pinned** `opencode` v2.3.0 in the runtime image (curl the tagged
  release binary to `/usr/local/bin/opencode`, `chmod +x`), and add `opencode
  --version` to the Dockerfile verification list in AGENTS.md.
- Set the runner's OpenCode data/config under the persistent home (via
  `DATA_DIR`/`OPENCODE_DB`/`OPENCODE_CONFIG_DIR` at runtime, not baked in), so
  auth persists in `./home`.
- `.env.example` + `env.ts`: add `DEFAULT_HARNESS`, `OPENCODE_PATH`,
  `ENABLED_HARNESSES` only.
- README: document the pin, the new env vars, the harness concept, and the
  `GET /api/harnesses` API.

---

## 14. Security considerations

- **Key never persisted/logged/returned by the runner.** Keys only flow runner →
  OpenCode; the "configured" flag comes from OpenCode's credential list.
- **MCP never exposes credential management** (new AGENTS.md invariant).
- **`API_TOKEN`/`WEBHOOK_TOKEN` never reach any harness child** (`child-env.ts`,
  already an invariant, extended to the opencode child env).
- **OpenCode server password** is generated per start, never logged, and the child
  is bound to `127.0.0.1` only.
- **Runner agents are injected, never written to the user's `opencode.json`**;
  `always` permission replies (which would write project rules) are never used —
  only `once`/`reject`.
- **Project paths still can't escape `WORKSPACE_ROOT`** (realpath check unchanged).
- The write-only provider form has no read-back, and request logging excludes the
  auth endpoint bodies.

---

## 15. Tests

### API unit (Vitest, in-memory SQLite)
- `apps/api/test/harness-helpers.ts` (new): a **fake harness** (`createFakeHarness`)
  emitting scripted neutral events and raising prompts through `ask`; a **fake
  OpenCode HTTP+SSE server** (in-process `http` server, no network/real binary)
  implementing the verified endpoints above for the harness tests.
- `apps/api/test/session.test.ts` (new): the core invariants against the fake
  harness — one message per turn, queueing, interrupt, prompts settle on
  answer/timeout/stop/interrupt, error result then throw = `idle` (not `failed`),
  restart → `idle`, `harness`/`harnessSessionId` persistence.
- `apps/api/test/claude-harness.test.ts` (new): `fakeQuery` (SDK-shaped, unchanged)
  drives the claude harness translation — SDK init/text/tool/result → neutral
  events, `AskUserQuestion`/`canUseTool` → neutral prompt request → `PermissionResult`.
- `apps/api/test/opencode-harness.test.ts` (new): against the fake OpenCode server —
  session create/resume, prompt → events → runner events, permission ask →
  prompt → once/reject (incl. **reject cascade**), question (form) mapping, abort,
  server crash → restart, child env has no runner tokens, `usage.updated` attaches
  cost without ending the turn, `execution.interrupted` ends the turn with exactly
  one `result`, and the generated agent rules order catch-all **first**.
- `apps/api/test/api.test.ts` (extend): `harness` field, default harness, unknown/
  unavailable harness errors, unsupported permission-mode error, `/api/harnesses`,
  provider auth endpoints (key never echoed/logged), `claudeSessionId` alias.
- `apps/api/test/mcp.test.ts` (extend): `list_harnesses`, `harness` param,
  no credential tools over MCP, harness-neutral wording.

### Web unit
- `apps/web/src/features/harnesses/options.test.ts` (new): form filtering by
  capabilities (permission modes, model list, budget/turns visibility, unavailable
  reason).

### e2e (Playwright, 3 viewports)
- `e2e/server.ts`: build the registry with fake harnesses (claude = `fakeQuery`,
  opencode = fake harness, plus a fake *disabled* harness to exercise the disabled
  reason + settings link); the fake stays unreachable from the production entry.
- `e2e/runner.spec.ts` + new `e2e/harness.spec.ts`: new-session picker, badge in
  list + header, settings key-form flow, all at mobile/tablet/desktop.

### Smoke (opt-in, not CI)
- `npm run smoke:opencode` (new script, `scripts/smoke-opencode.ts`): spins up the
  real local `opencode`, creates a session, sends one prompt, and checks the
  rule-match precedence + model-ref shape against the installed binary.

---

## 16. Docs updates

- **README.md**: harness concept (new diagram), `GET /api/harnesses`, new env vars
  (`DEFAULT_HARNESS`, `OPENCODE_PATH`, `ENABLED_HARNESSES`), the pinned OpenCode
  version, the settings page, and the `npm run smoke:opencode` script.
- **AGENTS.md invariants** (append):
  - "MCP never offers credential management (no tool reads or writes harness/API keys)."
  - "The runner never persists, logs or returns a provider key; keys flow only to OpenCode's own auth API."
  - Dockerfile check list gains `opencode --version`.

---

## 17. Implementation phases (each ends green on `npm run typecheck && npm run lint && npm test`)

- **Phase 1 — pure refactor, no API/DB change.** Introduce `engine/harness/`
  (`types.ts`, `registry.ts`, `claude/`), make `Session`/`prompts.ts`/`service.ts`
  harness-neutral, move `PermissionResult`/`updatedInput` into the claude harness.
  `runtime.ts` builds the registry. `fakeQuery` now runs through the claude
  harness. All existing tests pass unchanged; `harness` is still only `claude`.
- **Phase 2 — shared schema + DB.** Add `harness.schema.ts`, `session.schema.ts`
  fields, `db/schema.ts` columns + settings table, `npm run db:generate`,
  `store.ts` mapping, `claudeSessionId` alias. `SessionView` exposes `harness`/
  `harnessSessionId`/`claudeSessionId`. New/updated tests for the view/alias.
- **Phase 3 — registry selection + REST.** `harness` on `POST /api/sessions`,
  `GET /api/harnesses(/:id/models)`, service validation of unknown harness and
  unsupported permission mode. Tests.
- **Phase 4 — OpenCode harness.** `engine/harness/opencode/` (typed client,
  child supervisor, SSE fan-out, agent injection, permission/form mapping,
  reject cascade, restart). Tests against the fake OpenCode server + helpers.
- **Phase 5 — credentials + settings.** Provider auth endpoints, default-model
  setting, `GET /api/harnesses/opencode/providers`, key write-only guarantees. Tests.
- **Phase 6 — MCP.** `list_harnesses`, `harness` param, harness-neutral wording,
  "no credential tools" invariant. Tests.
- **Phase 7 — Web UI.** Settings route, harness picker, badge, provider key form,
  default-model select, capability filtering (pure-logic + component). Web tests.
- **Phase 8 — e2e + Docker + docs.** e2e fake harnesses + specs across 3 viewports,
  Dockerfile OpenCode install + `opencode --version` check, `.env.example`/README/
  AGENTS.md, `npm run smoke:opencode`.

---

## 18. Risks & open decisions

**Resolved (architect):** permission-rule precedence is last-match-wins (catch-all
first, specifics after — §6); default model in a runner `settings` table; `auto` →
OpenCode stock `build` judgement; claude `modelListing` = the static aliases
(`sonnet`/`opus`/`haiku`); MCP `model` is a free string per harness (§8.5).

**Verified against the installed v2.3.0 binary (smoke script + throwaway serve):**
- `Model.Ref` shape `{id, providerID}` is accepted by `POST /api/session`.
- Injected agents are accepted by `POST /api/session/{id}/agent` (not listed by
  `GET /api/agent`); the config agent field is `description`, not `name`.
- Credentials and sessions live in the SQLite DB (`OPENCODE_DB`); logs/cache stay in the normal XDG dirs (not overridden, see §7.3).

**Remaining risk:**
- **Restart edge**: a session whose stored harness is disabled loads `idle` and
  errors only if continued — explicit test in Phase 3.
