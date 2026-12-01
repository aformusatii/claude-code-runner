# Claude Code Runner

[![CI](https://github.com/aformusatii/claude-code-runner/actions/workflows/ci.yml/badge.svg?branch=main)](https://github.com/aformusatii/claude-code-runner/actions/workflows/ci.yml)
[![Docker image](https://github.com/aformusatii/claude-code-runner/actions/workflows/docker-image.yml/badge.svg?branch=main)](https://github.com/aformusatii/claude-code-runner/actions/workflows/docker-image.yml)
![Node.js 24](https://img.shields.io/badge/node-24-339933?logo=nodedotjs&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?logo=typescript&logoColor=white)
![PWA](https://img.shields.io/badge/PWA-installable-5A0FC8?logo=pwa&logoColor=white)

Run [Claude Code](https://code.claude.com) sessions in your project folders, in a Docker container, from a voice assistant, an MCP client or the browser.

**How to change this repo:** [`docs/WORKFLOW.md`](docs/WORKFLOW.md) — request → plan → PR → checks → release → deploy, step by step.

One session engine, three front doors:

| Door | For |
|---|---|
| **REST API** under `/api` | scripts and the voice assistant's webhook flow |
| **MCP server** at `/mcp` | any MCP client: Claude Code, Cortecho, another agent |
| **Web app** at `/` | a person on a phone or desktop: start, follow, answer, continue, stop |

A session started through any door is visible and usable through the others. Start a job by voice, approve its permission request on your phone, and the voice assistant learns that the question is closed.

```
voice / MCP ─┐
REST ────────┼──► one service layer ──► session engine ──► Claude Code
web app ─────┘             │                 │
                           │                 └── one event bus
                           │                       ├── webhook (prompt, turn_done, failed, prompt_closed)
                           │                       └── SSE /api/stream (the web app)
                           └── SQLite: sessions + session_events
```

The project is an npm workspaces monorepo generated from `tpl-node-webapp`:

| Workspace | Role |
|---|---|
| `packages/shared` | Zod schemas and types used by the API, the MCP tools and the web app |
| `apps/api` | Hono on Node 24 (type stripping), Drizzle + SQLite, the session engine, REST, SSE, MCP and the webhook |
| `apps/web` | Vite, React 19, TanStack Router/Query, Tailwind v4, shadcn/ui, PWA |

In production the API serves the built SPA too: **one process, one port, one origin**. The container maps host port `8064`.

---

## Quick start (Docker)

```bash
git clone https://github.com/aformusatii/claude-code-runner.git
cd claude-code-runner
mkdir -p home
cp .env.example .env
# edit .env: API_TOKEN, WORKSPACE_DIR, DOCKER_GID, and a Claude login.
# Pin a release in RUNNER_IMAGE (e.g. ...:0.1.0); latest follows the last release.
docker compose pull
docker compose up -d
curl -s localhost:8064/api/health
```

To build from source instead, keep the image out of it:
`docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build`.
That uses `DEV_PORT` (8065), the `claude-code-runner:dev` tag and the
`claude-code-runner-dev` container, so it can never replace a pulled image.

Open `http://<host>:8064/` and enter `API_TOKEN`. The token is validated before it is stored; it is encrypted on the device (see [The web app](#the-web-app)).

`API_TOKEN` is required (16+ characters, `openssl rand -hex 24`). The server refuses to start without it.

### Log in to Claude (choose one)

| Option | How |
|---|---|
| Subscription token (recommended) | `claude setup-token` on any machine with Claude Code, then `CLAUDE_CODE_OAUTH_TOKEN` in `.env` |
| API key | `ANTHROPIC_API_KEY` in `.env` |
| Interactive login | `docker compose exec -it claude-code-runner claude`, then `/login` (stored in `./home/.claude*`) |

Optional: `GH_TOKEN` (or `gh auth login` in the container) lets Claude push and open PRs; `GIT_AUTHOR_*` / `GIT_COMMITTER_*` set the commit identity.

### What is in the image

Node 24, git, the GitHub CLI, the Docker CLI with the compose plugin (it talks to the mounted host socket), Python 3 with venv/pip, build-essential, ripgrep, jq and curl. The `claude` CLI is the binary bundled with the Agent SDK, so its version always matches. The container runs as uid 1000 and gets Docker access through `group_add: DOCKER_GID`.

### Images, releases and provenance

Every pull request builds the image once and smoke-tests that exact digest.
Merging re-tags the same digest; nothing is rebuilt after the checks passed.

| Tag | Meaning |
|---|---|
| `X.Y.Z`, `X.Y` | a release |
| `latest` | the last release |
| `main` | the last merge to `main` |
| `pr-N`, `sha-*`, `tree-*` | temporary PR images, pruned 3 days after the PR closes |

Pin a release (or a digest) in production, and verify where it was built:

```bash
docker pull ghcr.io/aformusatii/claude-code-runner:0.1.0
gh attestation verify oci://ghcr.io/aformusatii/claude-code-runner:0.1.0 \
  -R aformusatii/claude-code-runner
```

### Deploying the stage

The live runner runs from a stage folder, not this checkout. The stage holds a
copy of `deploy/runner-deploy.sh` as `./runner-deploy` (a copy, never a
symlink):

```bash
./runner-deploy status
./runner-deploy pr 42
./runner-deploy main
./runner-deploy version 0.1.0
./runner-deploy rollback [--restore-db]
```

A deploy resolves the tag to a digest, verifies the build attestation, waits
for idle sessions (or `--force`), backs up `runner.db`, pins `RUNNER_IMAGE`,
restarts, and rolls back to the previous image and database if the new image is
unhealthy. It never builds or tests an image, never deploys a fork, and never
prints `.env` or `runner.env`. Use `--no-follow` when calling it from an agent.

---

## Development

Requires Node.js 24.

```bash
npm install
npm run dev          # API on :3000, Vite on :5173 (proxies /api)
npm run db:migrate   # apply migrations to DATA_DIR/runner.db
npm run build        # build the web app
npm start            # production server: API + built SPA on :3000
```

For a local run, put at least `API_TOKEN=dev-token-1234567890` in `.env` (or export it). `WORKSPACE_ROOT` defaults to `/opt/workspace`; point it at a folder of projects.

| Command | What it does |
|---|---|
| `npm run typecheck` | `tsc --noEmit` for every workspace and `e2e/` |
| `npm run lint` | Biome lint + format check (`npm run format` fixes) |
| `npm test` | Vitest: shared, API (in-memory SQLite + fake Claude) and pure web logic |
| `npm run test:e2e` | Playwright against a production build with a fake Claude, 3 viewports |
| `npm run db:generate` | Generate a migration after editing `apps/api/src/db/schema.ts` |
| `npm run icons` | Regenerate PWA icons from `apps/web/public/logo.svg` |
| `npm run smoke:opencode` | Opt-in check against the real local `opencode` (isolated temp dir); not in CI |
| `scripts/image-smoke.sh <image-ref>` | Start a built image with the shipped compose and check uid, tools, socket, migrations, auth and stop; CI runs it on every PR |

The **fake Claude** lives in `apps/api/test/helpers.ts` and is reachable only from the tests and `e2e/server.ts`; the production entry has no switch for it.

---

## The API

Everything is under `/api`. `GET /api` and `GET /api/health` are open; every other `/api` route and `/mcp` need `Authorization: Bearer <API_TOKEN>`. Bodies are JSON. Errors look like:

```json
{ "error": { "code": "SESSION_NOT_FOUND", "message": "No session s_abc. It may have been deleted." } }
```

| Method and path | Body / query | What it does |
|---|---|---|
| `GET /api` | | self-description, so an agent can learn the API |
| `GET /api/health` | | `{ok, activeSessions, maxActiveSessions, permissionModes}` |
| `GET /api/projects` | | folders under `WORKSPACE_ROOT`: `[{name, path, git}]` |
| `GET /api/session-defaults` | | the effective harness, model, project folder and permission mode for new sessions |
| `PUT /api/session-defaults` | `{harness, model: string\|null, project: string\|null, permissionMode}` | replace the defaults; `null` clears the model or the project folder |
| `POST /api/sessions` | `{prompt, project?, permissionMode?, model?, maxTurns?, maxBudgetUsd?, source?}` | start a session (201). `source` is `web` or `api` (default) |
| `GET /api/sessions` | `?status=` | all sessions, newest first |
| `GET /api/sessions/:id` | | one session |
| `GET /api/sessions/:id/events` | `?after=<seq>&wait=<s ≤ 60>` | what Claude did; long-poll |
| `POST /api/sessions/:id/messages` | `{text, interrupt?}` | continue; `{queued: true}` when Claude is busy |
| `POST /api/sessions/:id/stop` | | stop the turn and decline open prompts |
| `DELETE /api/sessions/:id` | | stop and forget the session |
| `GET /api/prompts` | | every open prompt, oldest first |
| `POST /api/prompts/:id` | see below | answer a prompt |
| `GET /api/stream` | | Server-Sent Events (below) |

`project` is a folder name under `WORKSPACE_ROOT`, or a relative path such as `homelab/docs`. Top-level names match case-insensitively, because speech-to-text rarely gets the case right. Absolute paths, `..`, and symlinks outside the root are refused.

### A session

```jsonc
{
  "id": "s_k3x9q2mw",
  "project": "EchoDotClientV1",
  "cwd": "/opt/workspace/EchoDotClientV1",
  "title": "why is grafana not loading",
  "status": "waiting",              // running | waiting | idle | stopped | failed
  "source": { "kind": "mcp", "client": "cortecho" },
  "prompts": [ /* open prompts */ ],
  "queuedMessages": 0,
  "lastText": "Grafana returns 502; checking its container…",
  "lastResult": { "ok": true, "text": "…", "at": "…" },
  "costUsd": 0.0123,
  "claudeSessionId": "2d6e7f38-…",
  "options": { "permissionMode": "default", "model": "…", "maxTurns": 30 },
  "error": null,
  "createdAt": "…", "updatedAt": "…"
}
```

| Status | Meaning | What to do |
|---|---|---|
| `running` | Claude is working | wait, poll or watch `/api/stream` |
| `waiting` | Claude asked something | answer each entry in `prompts` |
| `idle` | the turn is done | read `lastResult`; send a message to continue |
| `stopped` | someone stopped it | send a message to continue |
| `failed` | Claude Code crashed or could not start | send a message to retry; read `error` |

`source.kind` is `web`, `api` or `mcp`; the MCP client's name is in `source.client`.

### Prompts

```jsonc
// permission
{ "id": "p_vez2gw8z", "kind": "permission", "tool": "Bash",
  "text": "Claude wants to run: docker restart grafana (Restart Grafana)",
  "input": { "command": "docker restart grafana", "description": "Restart Grafana" },
  "answerWith": "{\"allow\": true} or {\"allow\": false, \"message\": \"…\"}" }

// question (AskUserQuestion)
{ "id": "p_sunzdduz", "kind": "question",
  "questions": [{ "question": "Which color?", "header": "Color", "multiSelect": false,
                  "options": [{ "label": "Red", "description": "" }] }],
  "answerWith": "{\"answers\": [\"…\"]} or {\"text\": \"…\"} or {\"allow\": false, \"message\": \"…\"}" }
```

Answer with `POST /api/prompts/:id`:

| Kind | Body |
|---|---|
| permission | `{"allow": true}` or `{"allow": false, "message": "only clear the cache"}` |
| question | `{"answers": ["Blue"]}` — one entry per question, an option label or free text; a list of strings for multi-select. Or `{"text": "whatever you think is best"}`. Or `{"allow": false, "message": "…"}` |

Unanswered prompts are declined after `PROMPT_TIMEOUT_MINUTES`. Stopping or interrupting a session declines its open prompts.

### Live events: `GET /api/stream`

Server-Sent Events, bearer auth, same origin. `Content-Type: text/event-stream`, `Cache-Control: no-cache`, `X-Accel-Buffering: no` (nginx must not buffer it).

On connect the server sends `event: hello` with `{sessions, prompts, health}`, so a client never races "load" and "listen". Then it forwards `session`, `session_deleted`, `event`, `prompt`, `prompt_closed`, `turn_done` and `failed`. A `: ping` comment every 20 s keeps proxies and phones from dropping an idle stream. Up to 20 streams; more get `429 TOO_MANY_STREAMS`.

Browsers cannot send an `Authorization` header with `EventSource`, so the web app reads the stream with `fetch()` and a small SSE parser. **The token is never accepted in a query string.** There is no `Last-Event-ID` replay: a reconnect gets a new `hello`, and the client re-reads the open session with `after=<last seq>`.

---

## MCP server

Streamable HTTP at **`/mcp`**, with the same bearer token. Stateless: each request creates a fresh server instance from the same tool definitions. Old (2025-era) clients are served by the SDK's stateless fallback.

To use it from Claude Code:

```bash
claude mcp add --transport http runner http://<host>:8064/mcp \
  --header "Authorization: Bearer <API_TOKEN>"
```

Origin guard: a request with an `Origin` header is refused unless it is in `MCP_ALLOWED_ORIGINS` (default empty). Server-side MCP clients send no `Origin`. A page on the LAN must not be able to drive the runner with ambient cookies.

| Tool | Input | Does |
|---|---|---|
| `list_projects` | `query?` | folders Claude can work in (text lists up to 10) |
| `start_session` | `task`, `project?` | **preferred.** Starts a session with the runner's default project, harness, model and permission mode; returns its handle at once |
| `start_session_advanced` | `task`, `project?`, `harness?`, `permissionMode?`, `model?` | only when the user explicitly named one of those; omitted values use the runner defaults |
| `list_sessions` | `status?`, `project?`, `limit?` | waiting first, then newest; one line each |
| `get_session` | `session` (id or project) | status, open prompts, latest answer, cost, last activity |
| `answer_prompt` | `promptId` + `allow`/`answers`/`text` | same rules as REST |
| `send_message` | `session`, `text`, `interrupt?` | continues the conversation; says whether it was queued |
| `stop_session` | `session` | stops the turn and declines open prompts |

Every tool returns one to three short plain sentences that can be read aloud, including the ids to pass back, plus `structuredContent` and an `outputSchema`. Errors are `isError: true` with a readable message.

**Always use `start_session`.** It takes only the task and folder, so a model cannot pick the wrong harness, model or permission mode. Use `start_session_advanced` only when the user explicitly asked for a specific harness, model or permission mode; never choose those on your own initiative. Pass `project` only when the user names a folder; omitting it — or sending `default`, `.` or an empty value — uses the runner's default project folder (then `WORKSPACE_ROOT`). Both tools resolve omitted settings from the runner's [default session settings](#the-api).

**Not exposed over MCP:** `delete_session` (a voice command must not erase history), and any tool that changes the start defaults. `start_session_advanced` accepts any permission mode; the service validates it against the selected harness.

There is exactly **one** permission default: the stored default from Settings, falling back to `PERMISSION_MODE`. It applies as-is to every session that omits a mode — REST, web, `start_session` and `start_session_advanced`. The only start-time check is that the selected harness supports it; a stale/unsupported default fails with a clear error instead of being silently changed.

**The `dontAsk` trap:** in the Claude Agent SDK, `dontAsk` means "never prompt, and deny every tool that is not pre-approved". A `dontAsk` session can read and plan but effectively cannot edit files or run commands, so it is not for building things. For a task that must change something, use `acceptEdits` (commands still ask) or the opt-in `bypassPermissions`.

A session can be named by id or by project folder. A project name resolves to its most recently updated session; an unknown or ambiguous name lists the candidates in one sentence.

---

## Webhook

With `WEBHOOK_URL` set, the runner POSTs JSON (with `Authorization: Bearer <WEBHOOK_TOKEN>` when set):

| event | Payload | When |
|---|---|---|
| `prompt` | `{event, session, prompt}` | Claude asked something |
| `turn_done` | `{event, session}` | a turn finished; `session.lastResult` has the answer |
| `failed` | `{event, session}` | Claude Code crashed |
| `prompt_closed` | `{event, session, promptId, outcome}` | a prompt settled; `outcome` is `answered`, `declined`, `timeout`, `stopped` or `interrupted` |

**Why `prompt_closed`:** a voice assistant may have announced "Claude asks: may I restart Grafana?" and be waiting for a spoken answer. If the person answered on the phone, or the prompt timed out, the voice assistant must drop that pending question and not ask again.

Delivery is retried (1 s, 5 s, 20 s) and never blocks Claude. Everything is also available by polling.

---

## Harnesses

A session runs on an **agent harness**: `claude` (the Agent SDK) or `opencode` (a
supervised `opencode serve` child). The runner's conversation machinery — one
message per turn, prompts and timeouts, status, persistence, restart — is shared;
each harness only translates its own events and permission prompts into that
vocabulary.

| Harness | Model id | Permission modes |
|---|---|---|
| `claude` | `sonnet`, `opus`, `haiku` | all six |
| `opencode` | `provider/model` (e.g. `deepseek/deepseek-flash`) | all six, mapped to runner-generated OpenCode agents |

The harness is chosen per session (`harness` on `POST /api/sessions`, the
new-session form's picker, or MCP `start_session_advanced`), and listed by
`GET /api/harnesses`. When a request omits the harness, model, project folder or
permission mode, the runner's **default session settings** apply: the stored
default harness, that harness's default model (the same value as the per-harness
"Default model" selector), the stored default project folder and the stored
default permission mode. Until anything is saved, the env defaults
(`DEFAULT_HARNESS`, `DEFAULT_MODEL`, `PERMISSION_MODE`) apply, and a session with
no project works in `WORKSPACE_ROOT`. The defaults are readable and writable at
`GET`/`PUT /api/session-defaults` and in **Settings → Default session settings**;
the web form preselects them. The permission modes you can pick are filtered by
what the harness supports, and `GET /api/harnesses/:id/models` lists its models.
An MCP client learns the exact offered model ids and defaults from the server
`initialize` instructions, so no separate discovery call is needed. The owner can
choose which models are offered over MCP per harness in Settings.

`PUT /api/session-defaults` validates the harness exists and is available, the
permission mode is one the harness supports, the project resolves inside
`WORKSPACE_ROOT` (the same realpath check as a session's `project`), and the model
is a live model for that harness; `model: null` clears it back to the harness/env
default, and `project: null` clears the default folder back to the workspace root.
The default permission mode is stored once for the runner, so changing the harness
requires a mode that harness supports.

### First-time OpenCode setup

OpenCode needs a provider key (e.g. DeepSeek). In the web app, open **Settings →
Harnesses → OpenCode** and paste a key; the runner forwards it straight to
OpenCode's own auth store and never stores, logs or returns it. The key lives
under the runner's data dir (`DATA_DIR/opencode`), isolated from your global
`~/.config/opencode` and `~/.local/share/opencode`. Until a provider is
configured, the new-session form points you at Settings.

---

## The web app

Phone-first, installable, live. `/` lists sessions; `/new` starts one; `/s/<id>` is the conversation. The list answers "what needs me?" — waiting sessions first, a "Needs you" banner, folder chips, plain status words. The chat shows Claude's Markdown, collapsible tool rows, and pinned permission/question cards above the composer.

The token:

- is entered on the Connect screen and validated with `GET /api/projects`;
- is encrypted with a **non-extractable AES-GCM key stored in IndexedDB**; only ciphertext + IV go to `localStorage`;
- lives in memory after startup and is never written back in plain text.

A `401` sends you back to Connect. A non-JSON answer (for example an SSO login page) says so instead of rendering HTML. Drafts survive errors; a queued message says it is queued; "Interrupt and send" asks first.

**HTTPS matters.** Browsers allow service workers, installation and Web Crypto only on HTTPS or localhost. On `http://<lan-ip>:8064` the app works, but it cannot install or remember the token (the Connect screen says so and keeps it for the tab). Put an HTTPS reverse proxy in front for a real phone install.

---

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `API_TOKEN` | required | Bearer token for `/api` and `/mcp` (16+ characters). Never passed to Claude |
| `PORT` / `HOST` | `3000` / `0.0.0.0` | listen address (compose maps `APP_PORT` to `PORT`) |
| `WORKSPACE_ROOT` | `/opt/workspace` | sessions run here or in a folder below it |
| `DATA_DIR` | `~/.claude-code-runner` | home for `runner.db` when `DATABASE_PATH` is unset |
| `DATABASE_PATH` | `DATA_DIR/runner.db` | SQLite file (created; migrations run at startup) |
| `MAX_ACTIVE_SESSIONS` | `3` | sessions with a live Claude process; more gets `429 TOO_MANY_ACTIVE` |
| `PROMPT_TIMEOUT_MINUTES` | `120` | unanswered prompts are declined after this |
| `PERMISSION_MODE` | `default` | fallback permission mode for every session until a default is saved: `default`, `acceptEdits`, `plan`, `auto`, `dontAsk`, `bypassPermissions` |
| `DEFAULT_MODEL`, `MAX_TURNS`, `MAX_BUDGET_USD` | unset | fallback per-session defaults (the saved harness default model wins for `DEFAULT_MODEL`) |
| `SYSTEM_PROMPT_APPEND` | voice-friendly text | appended to Claude Code's system prompt |
| `WEBHOOK_URL`, `WEBHOOK_TOKEN` | unset | see [Webhook](#webhook) |
| `MCP_ALLOWED_ORIGINS` | empty | comma-separated browser origins allowed to call `/mcp` |
| `ENABLED_HARNESSES` | `claude,opencode` | which agent harnesses are offered (`claude`, `opencode`) |
| `DEFAULT_HARNESS` | `claude` | fallback harness when a caller omits one and no default is saved |
| `OPENCODE_PATH` | `opencode` on `PATH` | path to the OpenCode CLI (pinned `@opencode/cli@2.3.0` in the image) |
| `CLAUDE_PATH` | bundled binary | use another `claude` executable |
| `CLAUDE_CODE_OAUTH_TOKEN` / `ANTHROPIC_API_KEY` | unset | Claude login |
| `GH_TOKEN`, `GIT_AUTHOR_*`, `GIT_COMMITTER_*` | unset | GitHub access and commit identity for Claude |

Compose-only: `APP_PORT` (8064), `DOCKER_GID` (`stat -c %g /var/run/docker.sock`), `WORKSPACE_DIR`, `HOME_DIR`, `CONTAINER_NAME`.

Claude Code reads its own settings, `CLAUDE.md`, skills and MCP servers from the home volume (`./home/.claude/`) and from each project, as on a workstation.

---

## Behaviour worth knowing

- **One message, one result.** While a turn runs, new messages wait. Together they become the next turn in the same process. `interrupt: true` stops the current turn first.
- **Restarts.** Sessions and events are in SQLite. A turn that was running when the runner stopped comes back `idle` with a note; send a message to continue. Open prompts live only in memory, because each one is a live `canUseTool` promise.
- **History** keeps the newest 2,000 events per session; older ones are trimmed.
- **Idle sessions cost nothing:** the Claude Code process exits after each turn and the next message resumes the conversation.
- **Cost** is Claude Code's estimate (`total_cost_usd`), cumulative for the session.
- **Docker from inside.** The socket belongs to the host, so paths in `docker run -v` or compose files are host paths. Mount the workspace at the same path your other tools use.

---

## Security

- Whoever holds `API_TOKEN` can make Claude do anything Claude can do. **The Docker socket is root on the host.** Keep the port on your LAN or behind an authenticating proxy, never publish it without one.
- The API token and webhook token are removed from Claude's environment (`childEnv`).
- The web app has a strict CSP; Claude's Markdown is rendered without raw HTML (`react-markdown` + `remark-gfm`, no `rehype-raw`, no `dangerouslySetInnerHTML`).
- MCP has an origin allowlist and never offers deletion. There is one configured default permission mode; it applies to every session that does not explicitly pass another mode.
- Project paths never escape `WORKSPACE_ROOT` (realpath check).
- Behind SSO on a public address, two logins apply: SSO first, then the runner's token. `/mcp` is not meant for the public address.
- `.env` and `home/` hold credentials. Both are gitignored and dockerignored.
- Report vulnerabilities privately via [`SECURITY.md`](SECURITY.md); do not open a public issue.

---

## Dependencies beyond the template

- `@anthropic-ai/claude-agent-sdk` (pinned) — drives Claude Code.
- `@opencode/cli` (pinned `2.3.0`, Docker image only) — the OpenCode CLI the
  runner's typed HTTP/SSE client talks to. It is installed in the image, not as
  an npm dependency of the app, because the runner speaks to it over HTTP.
- `@modelcontextprotocol/server` 2.4.x — the MCP endpoint.
- `@modelcontextprotocol/client` 2.4.x (dev only) — MCP tests.
- `react-markdown` + `remark-gfm` — safe Markdown in the web app.

---

## Template updates

`.copier-answers.yml` records the template version this app came from; never edit it by hand. To pull in template improvements, run `copier update --defaults` on a clean tree, resolve conflicts and run the quality gates.

## License

MIT
