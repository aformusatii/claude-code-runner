# AGENTS.md

Guidance for AI coding agents (and humans) working in this repository.

Claude Code Runner runs Claude Code sessions in project folders. One session
engine has three front doors: the REST API under `/api`, the MCP server at
`/mcp`, and the web app at `/`. A voice assistant, an MCP client and a phone
all see and control the same sessions.

It was generated from the `tpl-node-webapp` template. The Users example was
removed; the runner's own features are the pattern now.

## Commands

Run everything from the repository root.

| Command | What it does |
|---|---|
| `npm install` | Install all workspaces |
| `npm run dev` | API on :3000 (`node --watch`) + Vite on :5173 (proxies `/api`) |
| `npm run build` | Build the web app into `apps/web/dist` (the API needs no build) |
| `npm start` | Production server: API + built SPA on one port (:3000) |
| `npm run typecheck` | `tsc --noEmit` for every workspace, `e2e/` and `scripts/` |
| `npm run lint` | Biome lint + format check (`npm run format` fixes) |
| `npm test` | Vitest: shared, API (in-memory SQLite + fake Claude), pure web logic |
| `npm run test:e2e` | Playwright against a production build with a fake Claude, 3 viewports |
| `npm run db:migrate` | Apply SQL migrations to `./data/runner.db` |
| `npm run db:generate` | Generate a migration after editing `apps/api/src/db/schema.ts` |
| `npm run db:studio` | Drizzle Studio |
| `npm run icons` | Regenerate PWA icons from `apps/web/public/logo.svg` |
| `docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build` | Build and run the container from this checkout (needs `.env`) |
| `scripts/image-smoke.sh <image-ref>` | Start a built image with the shipped compose and check uid, tools, socket, migrations, auth and stop (CI runs it on every PR) |

**Before calling a change done:** `npm run typecheck && npm run lint && npm test`
must pass. Run `npm run test:e2e` when UI or API behaviour changes. After
Dockerfile or compose changes: run `scripts/image-smoke.sh <image-ref>`; it
replaces the old manual "check the tools as uid 1000" step.

## Requests and delivery

- Start from an issue (`.github/ISSUE_TEMPLATE`), one per change. The PR body
  links it with `Closes #N`; the squash commit is the PR title + body.
- The owner starts work with `/plan N` and `/ship N`; `docs/agents/ship.md` is
  the procedure. Both stop at a green PR; merging and deploying stay separate.
- Owner-facing walkthrough (steps, checks, deploy, troubleshooting):
  `docs/WORKFLOW.md`.
- `main` is protected by the `main` ruleset: every change goes through a pull
  request, small fixes included. PR titles are Conventional Commits
  (`feat:`, `fix:`, `docs:` …); the prefix drives the type label, the version
  bump and the release notes.
- Exactly one `state:*` label is set at a time (`inbox`, `planned`, `building`,
  `review`, `merged`, `deployed`, `blocked`). `issue-state.yml` owns the
  PR-driven transitions; set `state:planned` and `state:building` yourself.
- Required checks: `test` (CI), `image`, `smoke` and `pr-title`. A PR also
  needs its branch up to date with `main`; both settings are what make the
  merge tree equal the tested tree.
- The image is built once per PR (`:pr-N`, `:sha-<head>`, `:tree-<tree>`) and
  promoted on merge; nothing is rebuilt after merge.
- Deploys are explicit and owner-requested via `runner-deploy`; never
  `docker compose up` against the stage. Agents never deploy on their own
  initiative.
- The stage launcher is a **copy** in the stage folder, updated deliberately
  from `deploy/runner-deploy.sh`. The stage compose is a copy too; a compose
  change reaches it only when someone copies it.
- One PR at a time on stage. A failed deploy restores the previous image and
  `runner.db` automatically; `rollback --restore-db` is for a migration that is
  not expand-only.
- Migrations are expand-then-contract: a PR only adds (tables, nullable or
  defaulted columns), so the previous image still runs. A contract PR says so
  in its description.

## Dependencies and supply chain

- Every `uses:` is a full commit SHA with a `# vX.Y.Z` comment. Never commit a
  tag ref; `sha_pinning_required` rejects one.
- Dependabot runs weekly: runtime npm/docker updates are `fix(deps)` (a patch
  release), dev deps `chore(deps)`, actions `ci(deps)`. Majors stay individual.
- `@opencode/cli` is a Dockerfile pin, not an npm dependency. Bump it by hand
  and run `scripts/image-smoke.sh` afterwards.
- Report vulnerabilities through `SECURITY.md` (private advisory), never a
  public issue.

## Folder structure

```
packages/shared/src/      Zod schemas + types used by API, MCP and web
apps/api/src/
  server.ts               entry: env → db → migrate → import → serve → shutdown
  runtime.ts              wire bus → store → engine → service → webhook/SSE/MCP/app
  app.ts                  createApp({ config, service, hub, mcp }) — no listen
  env.ts                  validated env vars, fail fast
  static.ts               production: serve apps/web/dist + SPA fallback
  lib/                    AppError, auth, zod validator
  engine/                 session, session-manager, prompts, projects, store,
                          bus, service, child-env
  features/<name>/        thin Hono routes: health, projects, sessions, prompts, stream
  mcp/                    server factory + tools, mounted at /mcp
  webhook/                a bus subscriber
  db/                     client, schema, migrate
apps/api/drizzle/         generated SQL migrations — committed, never edited
apps/api/test/            Vitest helpers (fake query) + API/MCP/SSE tests
apps/web/src/
  routes/                 thin TanStack Router file routes
  features/connect/       token store + Connect screen
  features/sessions/      queries, mutations, list, chat, prompts, composer
  features/stream/        SSE parser, stream hook, cache updates
  components/             AppShell, Markdown, StatusPill, Modal, shadcn/ui
e2e/                      Playwright specs + the fake-Claude production entry
.github/workflows/        ci.yml + docker-image.yml
```

## Invariants (do not break these)

- **One user message per turn.** The generator hands Claude one message, waits
  for that turn's `result`, then hands over what was queued. Do not push
  messages into a running turn: results could no longer be matched.
- **Every `canUseTool` promise settles:** answer, timeout, abort, stop or
  interrupt. A prompt that never settles blocks the session forever.
- **An error result followed by an SDK throw is the end of a turn**
  (`idle`, `lastResult.ok=false`), not `failed`.
- **`API_TOKEN` and `WEBHOOK_TOKEN` never reach Claude's environment**
  (`engine/child-env.ts`).
- **The runner's OpenCode server identity never reaches the agent's shell.**
  `OPENCODE_DB`, `OPENCODE_PASSWORD` and the injected config stay on `opencode serve`;
  every turn sets the session's shell environment (`opencodeShellEnv`) because
  OpenCode forgets it on restart. Otherwise an agent's `opencode …` starts a
  second server on the runner's database that resumes old sessions on its own.
- **Project paths never resolve outside `WORKSPACE_ROOT`** (realpath check).
- **Every front door goes through `engine/service.ts`.** Hono routes and MCP
  tools call the same functions; no business rule or validation exists twice.
- **The token is never accepted in a URL.** Bearer header only, including SSE
  (the web app uses `fetch`, not `EventSource`).
- **The service worker never touches `/api` or `/mcp`.** Shell only.
- **MCP never offers delete.** There is one permission default: the stored
  default (Settings, then `PERMISSION_MODE`) applies as-is to every session whose
  caller omits a mode — REST, web and both MCP start tools. Only
  `start_session_advanced` takes an explicit mode, validated against the
  harness, and no MCP tool changes the defaults. An omitted `project` uses the
  stored default project folder (or `WORKSPACE_ROOT`).
- **MCP never offers credential management.** No MCP tool reads or writes a
  provider/API key; keys are set only through the REST API and forwarded
  straight to the harness's own auth store.
- **The fake Claude is reachable only from tests and `e2e/server.ts`.** There
  is no environment switch in the production entry.

## Conventions

- **Shared schemas are the contract.** Request bodies, query strings, form
  validation and stream payloads use `packages/shared`.
- **Errors** always have `{ error: { code, message, fields? } }`. Throw
  `AppError`; messages should tell a person (or an agent) what to do next.
- **TypeScript must be erasable** (Node runs `.ts` directly): no `enum`, no
  `namespace`, no constructor parameter properties; `import type`; `.ts`
  extensions in relative imports.
- **ESM everywhere**, Node 24.
- **Comments explain WHY**, at the decisions a reader could trip on.
- **No raw HTML/Markdown HTML in the UI.** `react-markdown` + `remark-gfm`
  only; no `rehype-raw`, no `dangerouslySetInnerHTML`.
- **URL is the state** for list filters (the folder chip lives in search
  params).
- **Ask before adding a dependency**, and list it in the README.

## Template updates

`.copier-answers.yml` records the template version. **Never edit it by hand.**
To pull in template improvements: `copier update --defaults` on a clean tree,
resolve conflict markers, then run the quality gates. Workspace names
(`app`, `@app/*`) are the same in every generated app on purpose.
