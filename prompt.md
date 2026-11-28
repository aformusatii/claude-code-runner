# claude-code-runner: rebuild on the standard stack, with live events, an MCP server and a web app

> Local brief for the implementing agent. It names homelab hosts, so it is
> **not committed** (this repository is public). Keep it out of git.

## Goal

The runner is an HTTP API that started as a custom backend for one client, the
voice assistant (Cortecho on an Echo Dot). It's a single `node:http` process
with hand-written routing. This work **rebuilds it on the owner's standard
stack**, a monorepo with a separate backend and frontend, and turns it into a
service with **three equal front doors**, all on the same session engine:

1. **REST API** under `/api`: scripts and the voice assistant's webhook flow.
2. **MCP server** at `/mcp`: any MCP client can drive the runner with tools.
   Cortecho adds it as a connector, and so can Claude Desktop or another agent.
3. **Web app** at `/`: a person drives the runner from a phone or a desktop
   browser. They start sessions, follow what Claude does, answer its questions
   and permission requests, and continue or stop conversations.

The fourth piece connects them: **one internal event bus** that feeds the
webhook, a live SSE stream for the web app, and (later) MCP task notifications.

A session started through any door is visible and usable through the others. If
the voice assistant starts a job, the person can approve its permission request
from the phone, and the voice assistant learns that the question is closed.

Read the current `AGENTS.md` and `README.md` first. The invariants in
`AGENTS.md` describe how Claude Code sessions must behave, and they carry over
to the new code unchanged.

## Skills to use

- **`new-nodejs-app`**: generates the project skeleton from the owner's
  `webapp` profile (`tpl-node-webapp`). Use its script; don't hand-build the
  stack. The template's `AGENTS.md` decides the architecture. Build on it and
  don't redesign it.
- **`node`**: Node.js practice for the backend. Use it in particular for type
  stripping, error handling, **graceful shutdown** (live Claude processes, open
  SSE streams), stream backpressure in SSE, and tests that don't hang on open
  handles.
- **`external-ingress`** and **`homelab`**: only in phase 5 (deployment).
- **Context7** before any library API you're not certain about. The template's
  libraries (TanStack, Zod 4, Vite, Vitest, TypeScript 7), the MCP SDK v2 and
  the Claude Agent SDK all changed recently. Don't code from memory.

## Background: why MCP for control, and a webhook for callbacks

This was settled in a design discussion. The implementation must not drift from
it.

- **MCP tools fit the control half.** List projects, start a session, check on
  it, answer a prompt, continue, stop. Every tool returns at once with a handle
  (`s_…`, `p_…`), and the model passes that handle back to later tools. The
  2026-07-28 MCP spec recommends exactly this pattern for stateful servers on a
  stateless core.
- **MCP does not fit the callback half yet.** A Claude Code session lasts hours,
  asks several questions and takes follow-ups. A voice turn lasts about 10 s.
  MCP Tasks (`io.modelcontextprotocol/tasks`, SEP-2663, spec 2026-07-28) covers
  "one tool call that runs long". The client polls `tasks/get`, sees
  `input_required` with inline questions, and answers with `tasks/update`. That
  still needs the client to keep watching, and the TypeScript SDK doesn't
  implement the extension yet (typescript-sdk#2189 is open). So the runner
  **pushes** instead: the existing webhook tells the voice assistant "Claude
  asks…" or "Claude finished", and the voice assistant announces it on the Echo.
- **Design for Tasks later.** Prompts must stay mappable 1:1 to MCP elicitation
  forms. A question with options is an enum elicitation, a permission is a
  yes/no one. When the SDK supports the extension, a `run_turn` tool can return
  a task, and `notifications/tasks` can replace the webhook for MCP clients.
  Nothing in this brief may block that.

## Decisions already made

1. **A complete refactor onto the standard stack is allowed and expected.**
   Nothing in the current `src/` layout has to survive. What must survive:
   - the behaviour of the session engine and the invariants in `AGENTS.md`
   - the REST contract: the same bodies, responses, status codes and error
     codes, apart from the `/api` prefix and the additive fields below
   - the webhook payloads
   - the Docker image's abilities (see phase 0)

   Port the logic and rewrite the structure.

2. **The stack is the `tpl-node-webapp` template**, as npm workspaces:
   - `packages/shared`: Zod schemas and types, the contract for request bodies,
     responses, SSE events and MCP tool inputs.
   - `apps/api`: Hono on Node 24 with type stripping, Drizzle and SQLite. It
     holds the session engine, the REST routes, SSE, the MCP endpoint and the
     webhook.
   - `apps/web`: Vite, React 19, TanStack Router and Query, Tailwind v4,
     shadcn/ui and the PWA.
   - Biome, Vitest, Playwright, a Dockerfile, and the CI workflows.

   In development, the API runs on `:3000` and Vite on `:5173`. In production
   it's **one process, one port, one origin**: the API also serves the built
   SPA (the template's `static.ts`). That's still a single container on host
   port 8064.

3. **The API moves under `/api`.** Every existing endpoint gets the prefix:
   `GET /api` (the self-description), `GET /api/health`, `/api/projects`,
   `/api/sessions…`, `/api/prompts…`. The root `/` serves the web app. No
   compatibility aliases for the old paths; the owner updates the voice
   assistant separately.

4. **One API for every client.** The web app and headless clients use the same
   endpoints. Backend changes are welcome when they help both. Nothing is added
   only for the web app. There are exactly two new endpoints:
   - `GET /api/stream`: real-time updates (SSE). The web app uses it, and any
     client may.
   - `/mcp`: the MCP server.

5. **The REST API, MCP tools, SSE and the webhook share one service layer.**
   Hono routes and MCP tool handlers call the same service functions. No
   business rule, validation or error message exists twice. Validation comes
   from the shared Zod schemas.

6. **SQLite replaces `sessions.json`, and the event log is persisted.** The
   template brings Drizzle and SQLite, so use them:
   - a `sessions` table, with everything `sessions.json` held plus `source`
   - a `session_events` table, so the history survives a restart
   - on first start, import an existing `DATA_DIR/sessions.json` once, then
     rename it to `sessions.json.imported`

   Open prompts stay in memory, because each one is a live `canUseTool`
   promise. After a restart they're gone, as today.

7. **The API token is entered in the app and stored encrypted** on that device
   (see "Storing the token"). It is never stored in plain text.

8. **Automatic refresh through SSE.** The web app shows changes live. A
   **Refresh** button stays as a manual fallback.

9. **Installable PWA.** The template ships it (`vite-plugin-pwa`, the update
   toast, `npm run icons`). Adjust it as described in phase 3.

10. **No raw JSON anywhere in the UI.** Show what the Claude web app would
    show, with details folded away behind expandable rows.

11. **Dependencies** beyond what the template ships. List them in the README,
    as the template's rules require:
    - `@anthropic-ai/claude-agent-sdk`, as today (pinned)
    - `@modelcontextprotocol/server` (SDK v2, the same major as Cortecho, which
      uses 2.4.x). Hono passes a web-standard `Request`, so the handler's
      `.fetch(request)` mounts directly. `@modelcontextprotocol/node` isn't
      needed.
    - Dev only: `@modelcontextprotocol/client` for the MCP tests
    - Web: `react-markdown` and `remark-gfm` for Claude's Markdown, rendered
      **without** raw HTML (no `rehype-raw`, never `dangerouslySetInnerHTML`).
      That's safe by construction, so DOMPurify isn't needed.
    - Anything else: ask the owner first.

12. **Work on a branch and keep what's local.** Create
    `refactor/standard-stack`, and never push without asking.
    - Keep these untouched: `.env`, `home/`, `prompt.md`, `requests.http` and
      the git history.
    - Add `prompt.md` to `.gitignore`.
    - Keep `.copier-answers.yml` from the generated project, so
      `copier update` works later.

## Phases

Do the work in this order. Each phase ends with
`npm run typecheck && npm run lint && npm test` green, plus `npm run test:e2e`
from phase 3 on. Stop and report at each phase boundary; commit only if the
owner asked for commits.

0. **Scaffold and port:** the new stack, the engine ported, REST parity under
   `/api`, Docker parity.
1. **Backend groundwork:** readable event text, the event bus, the additive
   fields, persistence, webhook `prompt_closed`, and SSE.
2. **MCP server:** `/mcp` and its tools.
3. **Web app and PWA.**
4. **Docs.**
5. **Deployment.**

---

## Phase 0: scaffold on the standard stack and port the engine

### 0.1 Generate the skeleton

1. Use the `new-nodejs-app` skill's script with `--profile webapp`:
   - slug `claude-code-runner`
   - title "Claude Code Runner", short name "Runner"
   - description "Run Claude Code sessions in your project folders, from a
     voice assistant, an MCP client or the browser."
   - `--dir` pointing at an **empty scratch folder**, because the script
     refuses a non-empty directory
2. On branch `refactor/standard-stack` in this repository, replace the tree with
   the generated one. Leave `.git` and the local files from decision 12 alone,
   and don't carry over the generated repository's `.git`.
3. Remove the template's **Users** example (routes, repository, schema,
   migration, pages, seed, e2e specs), and generate a fresh initial migration
   for the runner's tables.

### 0.2 Layout to aim for

Follow the template's conventions. A suggested split:

```
packages/shared/src/
  session.schema.ts        SessionView, SessionEvent, Source, create/message bodies
  prompt.schema.ts         Prompt (permission | question), answer body
  project.schema.ts, health.schema.ts
  stream.schema.ts         the SSE event union
apps/api/src/
  server.ts                env → db → migrate → import sessions.json → engine → serve → graceful shutdown
  app.ts                   createApp({ db, engine, env }): middleware, auth, routes, MCP, static
  env.ts                   every current variable (README "Configuration"), validated with Zod
  lib/auth.ts              bearer check (timing-safe), never on /api/health or the SPA
  engine/                  session.ts, session-manager.ts, prompts.ts, projects.ts,
                           child-env.ts, bus.ts, service.ts
  features/<name>/         thin Hono routes: projects, sessions, prompts, health, stream
  mcp/                     server.ts (buildServer), tools/*.ts, mcp.routes.ts
  webhook/webhook.ts       a bus subscriber
  db/schema.ts             sessions, session_events
apps/web/src/
  routes/                  __root, index (sessions), new, s.$sessionId
  features/connect/        token storage + Connect page
  features/sessions/       list, chat, prompt cards, composer, query hooks
  lib/                     api-client (adds the bearer token), stream (SSE over fetch)
e2e/                       Playwright specs + a fake-Claude server entry
```

### 0.3 Port, don't rewrite blindly

- **Port the tests first.** Move `test/api.test.ts`, `test/prompts.test.ts`
  and the fake `query()` from `test/helpers.ts` to Vitest, and make them pass
  against the new app (with the `/api` prefix). They pin the current
  behaviour, so the refactor can't change it by accident.
- **The engine gets its Claude call injected.** `createApp` and the engine take
  a `queryFn` (the Agent SDK's `query` in production, the fake in tests). The
  e2e suite starts the production build through its own entry
  (`e2e/server.ts`) with the fake. There's **no environment switch** that turns
  on the fake in the production entry.
- The errors keep the existing shape (`{error: {code, message}}`), which is the
  template's shape too. Throw `AppError` with the same codes and the same
  readable messages as today.
- Keep `childEnv`: `API_TOKEN` and `WEBHOOK_TOKEN` never reach Claude's
  environment.
- Keep the project path rules: the realpath check inside `WORKSPACE_ROOT`,
  case-insensitive top-level names, and refusing `..` and absolute paths.
- **Graceful shutdown** (`node` skill): on SIGTERM, stop accepting requests,
  close the SSE streams, end the running turns the way a runner restart does
  today (each comes back `idle` with a note), save the state, and exit.

### 0.4 Docker and CI parity

- Merge the template's Dockerfile with what the current image provides:
  - Node 24, git, gh, the Docker CLI with the compose plugin, Python 3 with
    venv and pip, build-essential, ripgrep, jq and curl
  - the `claude` binary bundled with the SDK
  - runs as uid 1000, with `group_add: DOCKER_GID`
  - a multi-stage build that compiles the web app
- Keep the current compose variables and volumes working, so the existing
  `.env` needs no changes: `APP_PORT` 8064, `WORKSPACE_DIR`, `HOME_DIR`,
  `DOCKER_GID`, `CONTAINER_NAME`, and the SQLite file under `DATA_DIR`.
- `HEALTHCHECK` on `/api/health`.
- After building the image, check `claude --version`, `gh --version` and
  `docker ps` inside it as uid 1000, as the current `AGENTS.md` asks.
- CI comes from the template (`ci.yml`, `docker-image.yml`). Publishing an
  image to `ghcr.io` starts only once the owner pushes.

### Phase 0 done when

- The ported tests pass, under `/api`.
- The old paths return 404.
- The image builds and passes the checks in 0.4.
- `requests.http` (updated paths) works against `npm run dev`.

---

## Phase 1: backend groundwork

Rule: every backend change must work for the web app, MCP and the voice
assistant alike. Make existing responses richer and keep them backward
compatible: only add fields, never rename or remove them.

### 1.1 Static serving and headers

- Use the template's `static.ts`. Unknown `/api/*` **and `/mcp*`** paths
  answer with a JSON 404 and never fall through to the SPA.
- Send a `Content-Security-Policy` on the HTML (Hono `secureHeaders`):
  `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'`.
  Tighten `style-src` if the built CSS allows it. The stored token is
  effectively root on the host, so markup smuggled into Claude's output must
  never run.

### 1.2 Readable event text

Today `clip()` collapses all whitespace and cuts at 2000 characters, so
Claude's Markdown arrives as one flat line. For event text:

- keep the line breaks
- raise the limit for `assistant` and `result` events to about 20,000
  characters

Leave `title` and prompt text on one line as they are. This changes the
content of an existing response, not the API, and headless clients benefit too.

### 1.3 Additive fields

- **`tool` on `tool` events:** the tool name (`Bash`, `Edit`, `WebSearch`…).
  The app picks the row label from the name instead of parsing text.
- **`source` on sessions:** who started the session. The value is
  `{ kind: 'web' | 'api' | 'mcp', client?: string }`, where `client` is the MCP
  client's name, such as "cortecho". `POST /api/sessions` accepts an optional
  `source` of `web` or `api` (default `api`). The MCP tools set
  `{kind: 'mcp', client}` themselves. The app shows it as "Started by voice
  assistant (cortecho)", "Started here" or "Started by API".
- **`GET /api/health` gains `permissionModes`:** the modes a new REST session
  may use. It includes `bypassPermissions` only when
  `ALLOW_BYPASS_PERMISSIONS=true`. The web app builds its picker from it.

### 1.4 Persistence

- **`sessions`:** written on every visible change.
- **`session_events`:** appended with the session's monotonically increasing
  `seq`. Keep the newest 2,000 per session and trim older ones in the same
  transaction.
- `GET /api/sessions/:id/events` (`after`, `wait`) keeps its contract, now read
  from the database.
- Import `sessions.json` once, as in decision 6.

### 1.5 One event bus

Add `engine/bus.ts`, a small typed in-process emitter. The engine publishes to
it instead of calling `deps.notify` directly:

| Bus event | Payload | When |
|---|---|---|
| `session` | `SessionView` | Any change visible in a session: status, prompts, `lastText`, `lastResult`, `queuedMessages`, cost. Also on create |
| `session_deleted` | `{sessionId}` | `DELETE` |
| `event` | `{sessionId, event}` | Every entry appended to a session's event log (the same object `GET …/events` returns, with its `seq`) |
| `prompt` | `{session, prompt}` | A prompt opened |
| `prompt_closed` | `{sessionId, promptId, outcome}` | A prompt settled. `outcome` is `answered`, `declined`, `timeout`, `stopped` or `interrupted` |
| `turn_done` / `failed` | `SessionView` | As today |

Subscribers are the webhook (1.6), SSE (1.7) and, later, MCP task
notifications. A subscriber that throws never affects the session (catch and
log). Throttle `session` events caused only by `lastText` changes to at most
one every 500 ms per session.

### 1.6 Webhook: add `prompt_closed`

The webhook keeps `prompt`, `turn_done` and `failed` exactly as they are, and
adds `prompt_closed` with `{event, session, promptId, outcome}`. Retries and
the "never block Claude" rule stay as they are.

**Why:** the voice assistant may have announced "Claude asks: may I restart
Grafana?" and be waiting for a spoken answer. If the person answered on the
phone, or the prompt timed out, the voice assistant must drop that pending
question and not ask it again.

### 1.7 SSE: `GET /api/stream`

- Bearer auth like every `/api` route. Use Hono's `streamSSE`, and check the
  current docs for how it detects an aborted connection.
- Headers: `Content-Type: text/event-stream`, `Cache-Control: no-cache`, and
  `X-Accel-Buffering: no`, because nginx would otherwise buffer the stream.
- On connect, send `event: hello` with `{sessions: SessionView[], prompts: Prompt[], health}`.
  The client then has the full state without a race between "load" and
  "listen".
- After that, forward the bus events as `event: <name>` with JSON `data:`,
  typed by `stream.schema.ts`. `event` entries are sent for every session;
  volume is small with one owner.
- Send a `: ping` comment every 20 s, so proxies and phones don't drop an idle
  stream.
- Cap concurrent streams (say 20; refuse more with 429), and unsubscribe on
  abort.
- No `Last-Event-ID` replay. A client that reconnects gets a new `hello`, then
  re-reads the events of the session it shows with `after=<last seq>`.
- **Browsers can't send an `Authorization` header with `EventSource`.** The web
  app reads the stream with `fetch()` and a small SSE line parser over
  `response.body`. Never accept the token in a query string, because it would
  end up in proxy logs.

### Phase 1 tests

- unknown `/api/*` and `/mcp*` paths give a JSON 404, and the SPA fallback
  serves `index.html` for `/s/abc`
- line breaks kept in `assistant` and `result` events
- the `tool` and `source` fields
- `permissionModes` in health, with and without `ALLOW_BYPASS_PERMISSIONS`
- persistence: sessions and events survive a restart of `createApp` on the same
  database; the `sessions.json` import runs once
- the webhook sends `prompt_closed` with the right `outcome` for answered,
  timeout and stop
- SSE: `hello`, then `session`, `event`, `prompt` and `prompt_closed` in order
  for a session that asks and is answered; 401 without a token; unsubscribe on
  abort (no listener leak)

---

## Phase 2: MCP server at `/mcp`

### Transport and protocol

- Streamable HTTP at `/mcp`, with the same bearer `API_TOKEN` as the REST API
  (401 without it).
- Stateless: `createMcpHandler(() => buildServer(), { legacy: 'stateless' })`
  mounted as a Hono route that calls `handler.fetch(c.req.raw)`. That serves
  both 2026-07-28 clients and 2025-era clients. Cortecho's test server
  (`/opt/workspace/repositories/EchoDotClientV1/apps/api/src/mcp/fake-mcp-server.ts`)
  uses exactly this form and is a working reference.
- **Origin guard** (Hono middleware): refuse any request that has an `Origin`
  header unless it is in `MCP_ALLOWED_ORIGINS` (default empty). A browser page
  on the LAN must never be able to call `/mcp`. Server-side MCP clients send no
  `Origin`. Don't apply a localhost-only Host guard: the container serves the
  LAN.
- The tools only; no resources, prompts, sampling or elicitation in this
  version.
- Server name `claude-code-runner`, version from `package.json`, and short
  `instructions`: what the runner is, and that tools return handles to pass
  back.
- Tool input schemas come from `packages/shared`, the same Zod schemas the REST
  routes use.

### Tools

The descriptions and outputs are read by a **small, fast model behind a voice
assistant**, and their text is often spoken aloud. Rules for every tool:

- `content`: one `text` item of 1–3 short plain sentences that can be read
  aloud. No Markdown, no JSON, no lists of more than 5 items. Include the ids
  the model needs (`session s_k3x9q2mw`), because some clients pass only the
  text to the model.
- `structuredContent` plus an `outputSchema`, for clients that use structured
  data.
- Errors: `isError: true` with the `AppError` message, which already says what
  to do next. Never throw raw exceptions out of a tool.
- Accept what speech-to-text produces. Project names match case-insensitively,
  as the REST API already does. A session can be named by id **or** by project
  name: `session: "homelab"` resolves to the most recently updated non-deleted
  session in that folder. An ambiguous or unknown name is an error that lists
  the candidates in one sentence.
- Annotate every tool honestly: `readOnlyHint`, `destructiveHint`,
  `idempotentHint`, `openWorldHint`. Cortecho decides from the annotations
  whether a tool needs a spoken "yes" first.

| Tool | Input | Does | Annotations |
|---|---|---|---|
| `list_projects` | `query?` (substring filter) | Folders Claude can work in. The text lists up to 10 names | readOnly |
| `start_session` | `task` (required), `project?`, `permissionMode?`, `model?` | Starts a session and returns at once. The text says "Started session s_… in homelab. You'll hear when Claude finishes or asks something." | destructive, openWorld |
| `list_sessions` | `status?`, `project?`, `limit?` (default 10) | Sessions waiting for an answer first, then the newest. One line each: project, short title, status in words, age | readOnly |
| `get_session` | `session` (id or project) | Status in words, open prompts (id, kind, the question in one sentence, the options), the first ~600 characters of `lastResult` or `lastText`, queued messages, cost, and the last 5 activity lines (for example "Ran: docker ps"). Answers "how is it going?" and "what is Claude waiting for?" | readOnly |
| `answer_prompt` | `promptId`, plus one of: `allow` (boolean) with an optional `message`; `answers` (string[], one per question, option label or free text); `text` (a free reply) | The same rules as `POST /api/prompts/:id`. The description explains which form fits each prompt kind | destructive (allowing a permission acts in the world) |
| `send_message` | `session`, `text`, `interrupt?` | Continues the conversation; says whether it was queued | destructive, openWorld |
| `stop_session` | `session` | Stops the current turn and declines its open prompts | idempotent, not readOnly |

Not available over MCP:

- **`delete_session`.** A voice command must not erase history. Deleting stays
  in REST and the web app.
- **`bypassPermissions`.** It can't be selected over MCP, whatever
  `ALLOW_BYPASS_PERMISSIONS` says.
- `MCP_PERMISSION_MODES` (default `default,plan,acceptEdits`) lists the modes
  `start_session` accepts. Anything else is an error that names the allowed
  modes. A session started without a mode inherits `PERMISSION_MODE` when MCP
  may use it, otherwise the most permissive mode in `MCP_PERMISSION_MODES`.

**Why so strict:** anyone in the room can talk to the voice assistant, and the
runner holds the Docker socket, which is root on the host. Voice can start
work, but every action that changes something still goes through Claude's
permission prompts.

### How the voice assistant will use it (for orientation; not built here)

Build nothing for this in the runner. It only explains why the contracts look
the way they do.

1. The person says "Computer, ask Claude to find out why Grafana is down in
   homelab". Cortecho's model calls `start_session` through its MCP connector
   (`http://192.168.100.3:8064/mcp`, header auth) and says "Started".
   Cortecho remembers session → Echo.
2. The runner's webhook sends `prompt` to Cortecho. The Echo announces "Claude
   asks: may I run docker restart grafana?" and listens without the wake word
   (`startConversation`). The pending prompt id is attached to that Echo's
   conversation.
3. "Yes" → Cortecho's model calls `answer_prompt`. The announced question
   counts as the confirmation, so Cortecho doesn't ask "are you sure?" again.
4. If the phone answered first, `prompt_closed` arrives and Cortecho drops the
   pending question.
5. `turn_done` → the Echo reads the first sentence of `lastResult`.

### Phase 2 tests

Use an in-process `@modelcontextprotocol/client` against the app, with the
fake `queryFn`:

- `tools/list`: the names, the annotations, and that no delete tool exists
- 401 without a token; 403 with a foreign `Origin`
- `list_projects` with a filter
- `start_session` → `get_session` shows *waiting* with the prompt →
  `answer_prompt` → *idle* with the result. `source` is `{kind: 'mcp', client}`
- a session named by project name; the ambiguous case is an error that lists
  the candidates
- `bypassPermissions` refused over MCP even when allowed for REST
- every tool error is `isError: true` with a readable message

---

## Phase 3: the web app

### Who uses it and how

One person (the owner of the runner), often on a phone, often away from the
desk. Typical moments:

- The voice assistant said "Claude needs your approval". They open the app, see
  which session is waiting, read what Claude wants to do, and approve, decline
  or pick one of the proposed options.
- They start a job ("check why Grafana is down in homelab"), lock the phone,
  and come back later to read the answer and send a follow-up.
- Several sessions run in different folders. They need to see at a glance
  which ones need them, which are working and which are done.

The app should feel like the Claude web app's chat, simplified and adapted to
many parallel sessions.

### Tech

Follow the template's web conventions:

- **Routes:** thin TanStack file routes: `/` (sessions), `/new`,
  `/s/$sessionId`. The server's SPA fallback makes reloads, the Android back
  button and the installed PWA land on the right screen.
- **Data:** TanStack Query for all server data, with namespaced keys
  (`['sessions']`, `['sessions', id]`, `['sessions', id, 'events']`,
  `['prompts']`, `['health']`, `['projects']`). The SSE stream **writes into
  the query cache** (`setQueryData`). There's no second store.
- **Validation:** the shared Zod schemas, for form validation and for parsing
  the SSE payloads.
- **Components:** shadcn/ui (`npx shadcn@latest add <name> -c apps/web`).
- **Markdown:** `react-markdown` + `remark-gfm` only.
- **API calls:** go through the template's `api-client`, extended to add the
  bearer token from memory and map the error cases below.

### Live updates

- Open one `/api/stream` after connecting. `hello` replaces the whole state;
  `session`, `session_deleted`, `event`, `prompt` and `prompt_closed` update
  the cache in place. Append `event`s only to sessions whose history is
  loaded, and skip any `seq` already shown (no duplicates).
- Reconnect with backoff (1 s, 2 s, 5 s, then every 10 s). Also reconnect at
  once when the page becomes visible (`visibilitychange`), because phones kill
  background connections. After reconnecting, fetch the open chat's events with
  `after=<last seq>`.
- Show a small connection dot in the header: live, reconnecting, offline.
  **Refresh** invalidates every query and restarts the stream.

### Screens

#### 1. Connect

Shown when no token is stored, or when the API answers 401.

- One field for the access token (masked, with a show/hide toggle) and a
  **Connect** button.
- Validate the token with `GET /api/projects` before saving it. A wrong token
  gives a clear message and isn't saved.
- A **Disconnect** action in the app menu deletes the stored token and its key.

##### Storing the token

Use the browser's built-in Web Crypto. No library and no PIN.

- On first connect:
  - generate an AES-GCM key with `extractable: false`
  - store the `CryptoKey` object in IndexedDB
  - store only the ciphertext and IV in `localStorage`
- At startup, decrypt with the stored key. The token lives in memory only and is
  never written back in plain text.
- If decryption fails (the key or the ciphertext is missing or corrupted, or
  site data was partly cleared), drop both and show Connect: "Please enter your
  access token again".
- This protects the token from being read out of storage files, backups or
  extensions that scan `localStorage`. It doesn't protect against someone using
  the unlocked device, or script running inside the page. That's why the CSP and
  the no-raw-HTML rule still matter.

#### 2. Sessions (home, `/`)

The list of all sessions. It answers "what needs me, and what is each one for?".

- **Header:** app name, connection dot, **Refresh**, **New session**, and a
  small runner status from `health` ("2 of 3 slots busy").
- **"Needs you" banner** when there are open prompts: "3 questions waiting".
  Tapping it opens the oldest waiting session.
- **Order:** sessions waiting for an answer first, then the rest newest first
  (by `updatedAt`).
- **Each row shows:**
  - the folder (`project`; "Whole workspace" when empty)
  - the title, which is the start of the initial prompt
  - a status pill in plain words: *Working* (animated), *Waiting for you*,
    *Done*, *Stopped*, *Failed*
  - a small source mark: a voice icon for MCP sessions, otherwise none
  - a one-line preview: `lastText` while working, otherwise `lastResult.text`
  - a relative time ("5 min ago") that keeps itself current
- **Folder filter:** a chip row built from the folders in the list, kept in the
  URL search params (the template's "URL is the state" rule). "All" is the
  default.
- **Empty state:** "No sessions yet", with a **New session** button.

#### 3. New session (`/new`)

- A large text area, "What should Claude do?". It's the only required field.
- **Folder picker** filled from `GET /api/projects`. It defaults to "Whole
  workspace", filters as you type, and accepts a typed nested path such as
  `homelab/docs`.
- **Permission mode**, built from `health.permissionModes`, with plain names
  and a one-line explanation each:
  - *Ask before acting* (`default`, preselected)
  - *Auto-approve file edits* (`acceptEdits`)
  - *Read-only, plan only* (`plan`)
  - *Auto* (`auto`)
  - *Don't ask, skip anything not pre-approved* (`dontAsk`)
  - *Bypass all permission checks* (`bypassPermissions`). Only when the server
    allows it, with a red warning: "Claude can run anything, including Docker,
    without asking".
- **"More options"**, collapsed by default: model, max turns, budget (USD).
  Validate with the shared schema: max turns is a whole number > 0, budget is a
  number > 0. Empty means the server default.
- **Start** sends `source: "web"`, creates the session and opens its chat.

#### 4. Session chat (`/s/$sessionId`)

The core screen: a Claude-style conversation for one session.

**Header:** back to the list, the title, the folder, the status pill, and a
menu with:

- **Stop:** asks for confirmation ("Open questions will be declined").
- **Delete:** asks for confirmation ("This can't be undone").
- **Details:** session id (copyable), started by (source), model, permission
  mode, created time, total cost.

**Conversation**, built from `GET /api/sessions/:id/events`, then live
`event`s:

| Event | Shown as |
|---|---|
| `message` | The user's bubble, right-aligned |
| `assistant` | Claude's text, rendered as Markdown: code blocks, lists, tables, links |
| `tool` | A compact, collapsed row like in Claude ("Ran a command", "Read `src/x.ts`", "Edited `README.md`", "Searched the web"), with the label chosen from `tool`. Tapping it expands the full command or path. Several tool calls in a row fold into one row, "Used 4 tools", which expands to the list |
| `prompt` | A small line: "Claude asked for permission: …" or "Claude asked: …" |
| `answer` | A small line in plain words: "You allowed it", "You answered: Blue", "You declined: …", "No answer in time, declined". Never raw JSON |
| `result` | The end of a turn. When it only repeats the last assistant text, show nothing extra. When it failed, show an error card with the reason ("Budget limit reached", "Not logged in") |
| `error` | An error card |

Show times on hover (desktop) or tap (phone), not on every line. While the
session is *Working*, show a typing indicator with the latest `lastText` under
the last item. Auto-scroll only when the user is already at the bottom;
otherwise show a "New activity ↓" chip.

**Open prompts** are pinned above the message box while the session is
*Waiting for you*. Build them from `session.prompts`. They are the most
important thing on the screen.

- **Permission:**
  - Show "Claude wants to run:" followed by the command, or "edit:" followed
    by the file, in full, readable, unfolded and in monospace. A person on a
    phone must see what they approve before they see the buttons.
  - Buttons: **Allow** and **Deny**. Deny opens an optional "Tell Claude why
    or what to do instead" field before sending.
- **Question (`AskUserQuestion`):** build it like the Claude app's question
  dialog.
  - One question at a time, with its `header` as a small label, "1 of 3"
    progress, and Back and Next.
  - Options are large tappable rows with the label and the description.
    Single-select works like radio buttons; `multiSelect` uses checkboxes.
  - Every question also has an **Other** row with a free-text field.
  - The last step shows **Submit**, which sends `{"answers": [...]}`: exactly
    one entry per question, in order, and a list of labels for multi-select.
  - A secondary **Skip / decline** action sends
    `{"allow": false, "message": …}`.
- With several open prompts, show them one after another, in order.
- When `prompt_closed` arrives for the prompt on screen (it was answered by
  voice, timed out or was stopped), remove it and show a short note: "Answered
  elsewhere", "Expired" or "Stopped".

**Message box** at the bottom, always available. Its behaviour depends on the
status:

- *Done / Stopped / Failed:* **Send** continues the conversation. On *Failed*,
  label the button "Retry with this message" and show `error` above it.
- *Working:* the hint reads "Claude is working. Your message will be sent when
  it finishes", and **Send** queues it. A second action, **Interrupt and
  send**, asks for confirmation and then sends `interrupt: true`.
- *Waiting for you:* the hint reads "Answer the question above first". Sending
  still works and is queued.
- If `queuedMessages > 0`, show "1 message queued".

**History limits.** Events are now persisted, newest 2,000 per session. When
the first event's `seq` is above 1, show "Older messages were trimmed" at the
top. Sessions imported from `sessions.json` have no events: show "Earlier
messages aren't available", then the last answer (`lastResult`) as a Claude
message.

### PWA (adjust the template's setup)

- The manifest: the name "Claude Code Runner", short name "Runner",
  `display: standalone`, theme and background colours, and `start_url: "/"`.
  Icons come from `apps/web/public/logo.svg` via `npm run icons`; draw a
  simple new logo.
- The service worker caches **only the app shell**. Extend
  `navigateFallbackDenylist` with `/^\/mcp/`, and add no runtime caching for
  `/api/*`. The SSE stream must always go straight to the network. Keep the
  template's update toast, so a redeploy shows up promptly.
- Load the manifest with credentials (`useCredentials: true` in
  `vite-plugin-pwa`, which gives `crossorigin="use-credentials"`). Behind the
  SSO proxy, a manifest request without cookies gets the login redirect, and
  installation silently fails.
- Note in the README: browsers allow service workers, installation and token
  encryption only over **HTTPS** (or `localhost`). On `http://<lan-ip>:8064` the
  app works but can't be installed or remember the token. Use an HTTPS reverse
  proxy. Keep the README generic: no homelab host names.

### Edge cases the app must handle

- **401:** go to Connect with "Your access token was rejected".
- **Non-JSON response** (for example an HTML login page from an SSO proxy whose
  sign-in expired, which can also arrive on the SSE request): "The runner's
  address answered with a login page. Reload the page to sign in again". Never
  show the raw HTML.
- **Network down or runner unreachable:** the connection dot goes to offline,
  and a toast says "Can't reach the runner". Keep whatever the user typed. The
  template's `OfflineBanner` can cover the browser-offline case.
- **Session deleted elsewhere** (404 or `session_deleted`): "This session no
  longer exists", then back to the list.
- **Prompt already answered elsewhere or timed out** (an error when answering):
  "This question was already answered or has expired", then refetch the
  session.
- **`429 TOO_MANY_ACTIVE`:** show the server's message (it says what to do) and
  keep the draft.
- **Validation errors (400):** show the server's message next to the form
  (`ApiError.fields`, as in the template).
- For any other error, show the API's `error.message`. It's written for the
  person reading it.
- **Double taps:** disable a button while its mutation is pending.
- **Drafts:** typed text is never lost on an error. Keep an unsent draft per
  session in `localStorage` (in try/catch; the app must work without storage).
- **Long content:**
  - code blocks and long commands scroll horizontally inside their box
  - long words and paths wrap
  - the page itself never scrolls sideways at phone width (360 px)
- **Safety:** no raw HTML from the API, ever: no `dangerouslySetInnerHTML`, no
  `rehype-raw`. Links in Markdown open in a new tab with
  `rel="noopener noreferrer"`, and the `javascript:` URLs that react-markdown
  drops by default stay dropped.
- **Light and dark mode** follow the system setting. Use large touch targets
  (44 px or more) and respect the safe-area insets of an installed PWA.

### Phase 3 tests

- **Vitest** for the pure web logic: the SSE line parser, the cache updates
  from stream events (no duplicate `seq`), building the `answers` array from
  the question dialog, and the token store (decrypt failure → Connect).
- **Playwright** (the template's 3 viewports, against the production build and
  the fake-Claude entry):
  - connect with a wrong token, then the right one
  - start a session
  - see it work live, without Refresh
  - answer a permission prompt
  - answer a 3-question `AskUserQuestion` with single-select, multi-select and
    "Other"
  - continue, interrupt and send, stop, delete
  - a session created through REST appears live
  - no horizontal scroll at 360 px

---

## Phase 4: docs

- `README.md`:
  - the three front doors and the new layout
  - the `/api` paths
  - `GET /api/stream` (events, the `fetch` note, `X-Accel-Buffering`)
  - the MCP section: endpoint, auth, the tool table, what isn't exposed and
    why, and a client config example for Claude Code
    (`claude mcp add --transport http runner http://<host>:8064/mcp --header "Authorization: Bearer …"`)
  - webhook `prompt_closed`
  - the web app and the HTTPS note
  - the dependencies
  - the new variables: `MCP_PERMISSION_MODES`, `MCP_ALLOWED_ORIGINS`
  - the development commands from the template
- `requests.http`: the new paths, `/api/stream`, and an MCP `tools/list`
  example. Edit the file in place; it stays local.
- `AGENTS.md`: start from the template's generated `AGENTS.md`, and add
  - the runner's section (what it is)
  - the engine invariants from the old `AGENTS.md`, word for word where they
    still apply
  - the new invariants:
    - every front door goes through the one service layer
    - the token is never accepted in a URL
    - the service worker never touches `/api` or `/mcp`
    - MCP never offers delete or bypass
    - the fake Claude is reachable only from tests and the e2e entry
  - the Docker check after Dockerfile changes
- `GET /api` self-description: mention `/mcp` and `/api/stream`.

## Phase 5: deployment

- Ask the owner before merging the branch, pushing or redeploying.
- Rebuild and restart the container (`docker compose up -d --build`). Check
  that `/api/health` is healthy, the app loads at `http://192.168.100.3:8064/`,
  `tools/list` over `/mcp` works from this code-server, and the existing
  sessions were imported.
- Then expose the web app like the other homelab apps. Use the
  `external-ingress` skill to publish **https://runner.htmlsketcher.com**
  behind the SSO login, proxying to `192.168.100.3:8064`. Check that the SSE
  stream stays open through nginx for over a minute (heartbeats arrive, and
  events arrive without delay). If nginx buffers the stream or times it out,
  report the setting that needs changing; don't edit nginx by hand.
- The voice assistant keeps calling the runner directly on the LAN
  (`http://192.168.100.3:8064/api/...` and `/mcp`). The SSO login would block
  it on the public address. **`/mcp` isn't meant for the public address.**
- On the public address, two logins apply: SSO first, then the runner's API
  token. That's intended. Behind SSO, the API token is the second lock that
  protects the Docker socket.
- Record port 8064 and the route in the homelab map (`homelab` skill), if
  they're not there yet.

## Not now (possible later)

- **MCP Tasks** (`io.modelcontextprotocol/tasks`) once the TypeScript SDK
  implements SEP-2663: a `run_turn` tool that returns a task, `input_required`
  carrying the open prompt as an elicitation, `tasks/update` as the answer, and
  `notifications/tasks` from the bus.
- MCP resources (a session's transcript as a resource) and MCP elicitation.
- Web push notifications when Claude asks something (needs VAPID keys and a
  push subscription store).
- Paging through very long histories ("Show earlier messages").
- Tool output, file diffs, and token or cost charts.
- Editing server settings, multiple users or roles, and search across sessions.

## Done when

- The repository is on the standard stack (`packages/shared`, `apps/api`,
  `apps/web`, generated from `tpl-node-webapp`, with `.copier-answers.yml`),
  and the template's Users example is gone.
- The ported tests prove that the REST behaviour is unchanged apart from the
  `/api` prefix and the additive fields.
- Every API action is reachable from the UI without seeing JSON: create, list,
  open, continue, interrupt, stop, delete, and answer both kinds of prompt.
- A session started with `curl` or over MCP appears in the open app **without**
  pressing Refresh, and its open prompt can be answered from a phone. The
  answer shows up in the MCP client's `get_session`, and the webhook sends
  `prompt_closed`.
- A multi-question `AskUserQuestion` with single-select, multi-select and
  "Other" answers sends a correct `answers` array, from the UI and through
  `answer_prompt`.
- An MCP client (the SDK test client, and Claude Code via `claude mcp add`)
  can list projects, start a session, check it, answer its prompt, continue
  and stop it. It can't delete it or bypass permissions.
- Session history survives a container restart.
- `/api/health` works as the Docker health check. The image passes the
  `claude`, `gh` and `docker ps` checks as uid 1000.
- `npm run typecheck && npm run lint && npm test && npm run test:e2e` pass. The
  app works at 360 px width and on desktop.
- https://runner.htmlsketcher.com opens after SSO, the app installs as a PWA,
  stays connected after closing and reopening with the token stored only
  encrypted, and updates live.
- The voice assistant's LAN calls under `/api` and `/mcp` work once its paths
  and connector are set up.
