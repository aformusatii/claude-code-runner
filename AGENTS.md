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
| `npm run typecheck` | `tsc --noEmit` for every workspace and `e2e/` |
| `npm run lint` | Biome lint + format check (`npm run format` fixes) |
| `npm test` | Vitest: shared, API (in-memory SQLite + fake Claude), pure web logic |
| `npm run test:e2e` | Playwright against a production build with a fake Claude, 3 viewports |
| `npm run db:migrate` | Apply SQL migrations to `./data/runner.db` |
| `npm run db:generate` | Generate a migration after editing `apps/api/src/db/schema.ts` |
| `npm run db:studio` | Drizzle Studio |
| `npm run icons` | Regenerate PWA icons from `apps/web/public/logo.svg` |
| `docker compose up -d --build` | Build and run the container (needs `.env`) |

**Before calling a change done:** `npm run typecheck && npm run lint && npm test`
must pass. Run `npm run test:e2e` when UI or API behaviour changes. After
Dockerfile changes: build the image and check `claude --version`,
`opencode --version`, `gh --version` and `docker ps` inside it as uid 1000.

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
- **Project paths never resolve outside `WORKSPACE_ROOT`** (realpath check).
- **Every front door goes through `engine/service.ts`.** Hono routes and MCP
  tools call the same functions; no business rule or validation exists twice.
- **The token is never accepted in a URL.** Bearer header only, including SSE
  (the web app uses `fetch`, not `EventSource`).
- **The service worker never touches `/api` or `/mcp`.** Shell only.
- **MCP can only explicitly request modes in `MCP_PERMISSION_MODES`.** The
  configured default permission mode (Settings, then `PERMISSION_MODE`) applies
  as-is to every session whose caller omits one — REST, web and both MCP start
  tools — even if it is `bypassPermissions` and not in the MCP list. The only
  start-time check is harness support (otherwise a clear error). Only
  `start_session_advanced` takes an explicit mode, and no MCP tool changes the
  defaults. An omitted `project` uses the stored default project folder (or
  `WORKSPACE_ROOT`).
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
