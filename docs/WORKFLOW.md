# Working in this repository

> **One request = one issue = one branch = one PR = one image = one release =
> one explicit deploy.** `main` only accepts a squash-merged PR whose four
> required checks passed on an up-to-date branch.

This is the owner-facing checklist and map. The mechanics an agent must follow
are in [`docs/agents/ship.md`](agents/ship.md); `AGENTS.md` holds the hard
rules. Machine-specific facts (the stage path, the current digest, backups) live
in `AGENTS.local.md`, which is gitignored.

---

## 1. What this repository is

`claude-code-runner` starts agent sessions in project folders and exposes them
through three front doors that share one engine:

- a REST API under `/api`,
- an MCP server at `/mcp`,
- the web app at `/`.

The same repo is also the thing that ships itself: the runner can implement a
change, open the PR, run the checks, publish a release and deploy it. That loop
is the subject of this guide.

---

## 2. The rule

| Step | Artifact | Owner |
|---|---|---|
| Ask for a change | GitHub issue (Change request form) | you |
| Plan | plan comment on the issue | you + agent |
| Build | branch + PR with `Closes #N` | agent |
| Test | `test`, `image`, `smoke`, `pr-title` | GitHub |
| Merge | one squash commit on `main` | you |
| Release | `vX.Y.Z` + SBOM + attestation | GitHub |
| Deploy | `runner-deploy` to the stage | you |

### The state labels

Exactly **one** `state:*` label is set at a time. It is the machine-readable
state, the Project board column, and the audit trail.

| Label | Meaning | Moved by |
|---|---|---|
| `state:inbox` | New request, not planned | issue form / `issue-state.yml` |
| `state:planned` | Plan agreed, ready to build | you or `/plan` |
| `state:building` | Branch + implementation in progress | `/ship` |
| `state:review` | PR open, checks running | `issue-state.yml` |
| `state:merged` | On `main`, not deployed | `issue-state.yml` |
| `state:deployed` | Running on the stage | you, after a healthy deploy |
| `state:blocked` | Waiting on a decision or an external change | you |

### Conventional PR titles

The PR title becomes the squash commit and drives the version bump and release
notes. Use `feat:`, `fix:`, `perf:`, `docs:`, `ci:`, `chore:`, `refactor:`,
`test:`, `build:`; `!` after the type (or `BREAKING CHANGE:` in the body) marks
a breaking change.

---

## 3. What was built in this session

| Area | What exists | PR |
|---|---|---|
| Intake + tracking | Issue forms, PR template, `state:*`/`type:*` labels, `issue-state` + `pr-label` workflows, release-note groups, Project board | #7 |
| Guardrails | `main` ruleset: PR required, four checks, up-to-date branch, squash only, no bypass; immutable releases; delete branch on merge | #7, #9 |
| Build once | One `image` job per PR (`:pr-N`, `:sha-<head>`, `:tree-<tree>`), provenance/SBOM/attestation; `smoke` starts that exact digest as uid 1000 | #9 |
| Release | `:tree` → `:main` without rebuilding; `feat`/`fix`/`perf`/breaking → `:X.Y.Z`/`:X.Y`/`:latest`, git tag, Release with SBOM; cleanup job | #9 |
| Supply chain | Weekly grouped Dependabot, every action SHA-pinned, `sha_pinning_required`, alerts + security fixes, private reporting, CodeQL, `SECURITY.md` | #13 |
| Agent loop | `/plan <issue>` and `/ship <issue>` in Claude Code and OpenCode, backed by one playbook | #11 |
| Stage | The live runner moved out of this checkout into a stage folder; secrets split into `runner.env`; checkout is dev-only with its own token | — |
| Deploy | `runner-deploy`: resolve + attest, wait idle, back up `runner.db`, pin the digest, restart, verify, automatic rollback, 5 backups | #25 |
| Dependencies | Grouped runtime update plus fast-uri, body-parser, seroval, cross-spawn, dev deps; attest action v4 | #16, #18, #20–#23, #26, #15 |

Releases **v0.1.0 → v0.1.5**. At the time of writing the stage is pinned to
**v0.1.5**; `./runner-deploy status` is the source of truth.

---

## 4. A new feature, step by step

### 4.1 Choose the size

| Size | When | Path |
|---|---|---|
| **Small** | fix/docs/chore, one session | `/ship N` directly |
| **Feature** | new behaviour | `/plan N`, review, `/ship N` |
| **Large** | schema/API/architecture, more than a few files | a spec in `specs/` first, then `/ship N` |

When in doubt, pick one size larger; a plan comment is cheap, a bad merge is not.

### 4.2 Open the request

GitHub → **Issues** → **New issue** → **Change request**.

Fill in:

- **Outcome** — what should be true when done (behaviour, not implementation).
- **Why now** — the problem and who feels it.
- **Acceptance criteria** — testable checkboxes; the PR must cover them.
- **Non-goals** — what this explicitly does not change.
- **Size** — Small / Feature / Large.
- **Area** — API, Web, MCP, Engine, Build and delivery, Documentation.
- **Risk and rollback** — migrations, config, data.
- **Extra context** — links, screenshots. Never paste tokens, IPs or stage
  hostnames.

The issue gets `state:inbox` and `type:request` automatically. One issue = one
change; do not bundle unrelated work.

### 4.3 Plan

Start a session in the project `claude-code-runner` (web, voice, MCP or CLI) and
say:

```text
Plan issue 42 in claude-code-runner.
```

or, inside the repo, use the project command:

```text
/plan 42
```

The agent reads `AGENTS.md` and `docs/agents/ship.md`, posts a plan comment
(what changes, approach, migration/rollback, test plan, non-goals), sets
`state:planned`, and **stops**. It does not create a branch.

Review the plan. If it is wrong, comment and re-run `/plan 42`. For **Large**
work, the plan names a spec under `specs/`; review and merge that spec before
code.

### 4.4 Build

```text
Ship issue 42.
```

or:

```text
/ship 42
```

The agent:

1. Sets `state:building`.
2. Branches from `origin/main` as `<type>/<issue>-<slug>`.
3. Implements the smallest change that satisfies the acceptance criteria.
4. Runs the gates: `typecheck`, `lint`, `test`, plus `test:e2e` for UI/API and
   `scripts/image-smoke.sh` for Dockerfile/compose changes.
5. Commits, pushes, opens a PR titled as a Conventional Commit, with
   `Closes #42`, the PR template's risk/deploy notes, and the definition of
   done.
6. The `issue-state` workflow sets `state:review`.
7. Watches the four checks, fixes red ones on the same branch, and **stops at
   green**.

It never merges, never deploys, never pushes to `main`, and never fakes a gate.
If it asks a question, answer in the session — not in the PR.

### 4.5 Review the PR

Read the template and the diff, not only the green checks:

- **What and why** + `Closes #42` — the issue is linked.
- **Type** — matches the title and the release intent.
- **Risk and rollback** — migrations, config, data.
- **Deploy notes** — migration shape (expand-only or not), env/compose changes.
- **Definition of done** — the gates actually run.

### 4.6 Merge

All four checks must be green and the branch up to date. Use **Squash and
merge** (the only method offered). “Update branch” if it is behind; auto-merge
is enabled so you can queue it while checks run.

On merge:

- the PR title + body become the squash commit;
- the tested `:tree-<hash>` image is promoted to `:main` — **no rebuild**;
- a `feat`/`fix`/`perf`/breaking merge publishes `:X.Y.Z`/`:X.Y`/`:latest`, a
  git tag and a Release with the SBOM;
- `docs`/`ci`/`chore` only move `:main`, no release;
- the issue becomes `state:merged`.

### 4.7 Deploy

From the stage folder (its path is in `AGENTS.local.md`):

```bash
./runner-deploy status          # what is running, health, last deploy
./runner-deploy main            # deploy the last :main
./runner-deploy version 0.1.6   # or a release
```

A deploy waits for idle sessions, backs up `runner.db`, pins the target digest,
restarts, verifies health, and rolls back automatically if the new image is
unhealthy. When it is healthy, set the issue to deployed:

```bash
gh issue edit 42 --remove-label state:merged --add-label state:deployed
```

The deploy tool does not know which issue asked for it, so this last label move
is yours (or the agent's, if you ask it).

### 4.8 Worked example

```text
Issue #42  "feat: export a session as JSON"
  Size: Feature. Acceptance: GET /api/sessions/:id/export -> 200 JSON.

/plan 42
  -> plan comment, state:planned

/ship 42
  -> branch feat/42-session-export
  -> PR #43 "feat(api): export a session as JSON", Closes #42
  -> test, image, smoke, pr-title green; state:review

you: squash merge
  -> v0.1.6 published; state:merged

cd <stage>
./runner-deploy version 0.1.6
./runner-deploy status
gh issue edit 42 --remove-label state:merged --add-label state:deployed
```

---

## 5. How to ask the runner

The runner is one engine with several front doors. Any of these works; use the
project name `claude-code-runner` when the client asks for a folder.

| Where | Example |
|---|---|
| Web app | Open the runner, new session, project `claude-code-runner`, then `/plan 42` or `/ship 42` |
| Voice | “Ask the runner to plan issue 42 in claude-code-runner.” / “Ship issue 42.” / “Deploy main.” / “What is the deploy status?” |
| MCP | Any MCP client: `start_session` with project `claude-code-runner`; the prompt is the same sentence |
| code-server CLI | `cd <checkout> && claude` or `opencode`; then `/plan 42` / `/ship 42` |

Useful prompts:

- “Plan issue 42 in claude-code-runner and stop for my approval.”
- “Ship issue 42; stop at a green PR and give me the URL.”
- “What is in `state:review`?”
- “Deploy the latest release to the runner and tell me the digest.”
- “Run `runner-deploy status` and explain anything unhealthy.”
- “Roll back the runner to the previous image.”

Rules for the agent are in `AGENTS.md`: it stops at a green PR and never
deploys on its own initiative. A deploy is a separate, explicit sentence.

If the agent asks for permission, answer it in the web/voice client. Avoid
`bypassPermissions` unless you really mean “run anything”.

---

## 6. The pipeline checks

| Check | What it proves |
|---|---|
| `test` | Typecheck, lint, unit tests, Playwright on a production build |
| `image` | The PR image was built once from the PR head, attested, and its digest printed |
| `smoke` | That exact digest starts with the shipped compose as uid 1000: health, auth, SPA, tools, socket, migrations, restart, graceful stop |
| `pr-title` | Conventional title (drives the type label and the version) |

`main` also requires the branch to be **up to date**, and only a **squash**
merge is allowed. There is no bypass, including for admins.

### Image tags and releases

| Tag | Meaning |
|---|---|
| `pr-N`, `sha-<head>`, `tree-<tree>` | Temporary PR images, smoke-tested; pruned after 3 days unless protected |
| `main` | The last merge's tested digest (promoted, never rebuilt) |
| `X.Y.Z`, `X.Y` | A release |
| `latest` | The last release |

Version rules (`scripts/next-version.ts`): `feat` → minor, `fix`/`perf` → patch,
`!`/`BREAKING CHANGE` → major (minor while `0.x`). Other types publish nothing.
The git tag is the source of truth. The first release run on a repo with no tags
creates `v0.0.0` as the baseline; the first real release was `v0.1.0`.

---

## 7. Local development and the stage

| | Dev checkout | Stage (live) | Public |
|---|---|---|---|
| Location | this folder | `AGENTS.local.md` | ghcr + GitHub Releases |
| Runs | source / dev image | pinned release or digest | the same digest |
| Data | throwaway, empty `home/` | real `runner.db` + credentials | n/a |
| Secrets | dev `.env`, separate token | `runner.env`, never printed | none |
| Changed by | you / agents | `runner-deploy` on request | release workflow |

### Local

```bash
npm install
npm run dev          # API :3000 + Vite :5173
npm run typecheck && npm run lint && npm test
npm run test:e2e     # Playwright, production build
```

Build and run the container from source with its own tag, name and port (8065),
so it can never replace the stage:

```bash
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build
```

Image-level check:

```bash
scripts/image-smoke.sh <image-ref>
```

The checkout has no production credentials and no production `runner.db`.

### Stage

- The stage folder is a separate copy of the compose file and its own `.env`
  (compose variables) + `runner.env` (application settings and secrets).
- **Never print `.env` or `runner.env`.**
- The stage compose is a copy. A compose change in the repo reaches it only
  when someone copies it deliberately; `runner-deploy` never edits it.
- A `runner.env` change needs a recreate, not a deploy:
  `docker compose -p claude-code-runner up -d --force-recreate` from the stage.
- Migrations are **expand-then-contract**: a PR only adds (tables, nullable or
  defaulted columns), so the previous image still runs. A contract PR says so in
  its description.

---

## 8. Deploying and rolling back

| Command | Does |
|---|---|
| `./runner-deploy pr <N>` | Deploy the image built for PR #N |
| `./runner-deploy main` | Deploy the last `:main` |
| `./runner-deploy version <X.Y.Z>` | Deploy a release |
| `./runner-deploy rollback [--restore-db]` | Deploy `PREVIOUS_IMAGE`; optionally restore the newest DB backup |
| `./runner-deploy status` | Running ref/digest, labels, health, previous, last deploy, newest backup, lock |

Options: `--dry-run`, `--yes` (continue past a DB-ahead warning),
`--force` (skip the idle wait), `--idle-timeout <min>` (default 15),
`--follow`/`--no-follow` (default on a TTY; use `--no-follow` from an agent).

What a deploy does:

1. Refuses if another `runner-deploy-apply` is running.
2. Resolves the tag to a digest, verifies the build attestation, refuses forks,
   warns on red checks or a mismatched revision label.
3. Warns if `runner.db` has migrations the image does not know.
4. Picks the target image (or the running image) as the helper.
5. Starts the helper detached, then waits for `activeSessions == 0`.
6. Stops, backs up `runner.db{,-wal,-shm}`, rewrites `RUNNER_IMAGE`/
   `PREVIOUS_IMAGE` atomically, starts with `up --wait`.
7. On failure, restores the previous image + DB and reports. Keeps 5 backups;
   writes `last-deploy.json` and `backups/<stamp>/deploy.log`.

`rollback` targets the image that ran before the last deploy. To go further
back, deploy a `version` explicitly. `--restore-db` is for a migration that is
not expand-only; it loses data written since the backup, and the tool says so.

Never `docker compose up` against the stage and never build there.

---

## 9. Tracking

- **Issue** — the request, acceptance criteria, plan comment, labels.
- **PR** — `Closes #N`, checks, risk/deploy notes, review thread.
- **Release** — `vX.Y.Z`, digest, SBOM, attestation verification command.
- **Deploy** — `last-deploy.json`, `deploy.log`, backup directory.
- **Project board** — `claude-code-runner` on the owner's GitHub account,
  view **Requests by state**. The `state:*` label is the source of truth.

Two Project settings are UI-only (GitHub does not expose them in its API):

1. **Workflows → Auto-add to project** — repository
   `aformusatii/claude-code-runner`, filter `is:issue`.
2. In the board view: **Group by → Labels**.

Queues:

```bash
gh issue list --label state:review
gh issue list --label state:planned
gh issue list --label state:blocked
```

---

## 10. Troubleshooting

| Symptom | What to do |
|---|---|
| A required check is red | Open the job, read the log (`gh run view <id> --log-failed`); ask the agent to fix on the same branch. Never disable the check. |
| Playwright failed | Download the `playwright-traces` artifact and open it with `npx playwright show-trace <file>.zip`. A test that only passes on retry fails on purpose (`failOnFlakyTests`). |
| `smoke` failed | Run `scripts/image-smoke.sh <image-ref>` locally; it checks uid 1000, tools, the Docker socket, migrations, restart and graceful stop. |
| PR is behind | “Update branch” or let the agent rebase; the four checks rerun. |
| Dependabot PR | Runtime deps are `fix(deps)` (patch release), dev `chore(deps)`, actions `ci(deps)`. Grouped PRs may supersede individual ones; close the empty ones. Majors are individual and need a look. |
| Deploy failed | It rolls back automatically. Read `last-deploy.json` and `backups/<stamp>/deploy.log`; `./runner-deploy status`; then retry or `rollback --restore-db`. |
| DB is ahead of the image | Prefer a forward-only fix. `--yes` continues; `--restore-db` restores the pre-deploy DB (data loss). |
| `gh` is not logged in inside the runner | Set `GH_TOKEN` in the stage `runner.env` and recreate the container. |
| Backups/disk | The newest 5 deploy backups are kept; the pre-move home/env archives are in `backups/` and are not pruned. |
| Node upgrade PR | Stay on **24 LTS**; a major Node jump is a deliberate migration, not a bot merge. |

---

## 11. Remaining manual items

- **Project board** — the two UI steps in §9 (auto-add, group by labels).
- **ghcr cleanup** — the dry run is clean; set the repository variable
  `GHCR_CLEANUP_ENABLED=true` when you want old PR images deleted.
- **`GH_TOKEN`** — it was seeded from the code-server login; rotate it in the
  stage `runner.env` if you want a different identity.
- **External checks** — open the SSO URL and ask the voice assistant/MCP client
  once. The API, web app and MCP handshake are verified locally.
- **Node** — #14 (Node 25) was closed as non-LTS and failing; a Node upgrade
  stays a deliberate migration.
- **`@opencode/cli`** — a Dockerfile pin, not an npm dependency; Dependabot does
  not update it. Bump it by hand and run the image smoke.

---

## 12. Quick reference

```bash
# local
npm run typecheck && npm run lint && npm test
npm run test:e2e
scripts/image-smoke.sh <image-ref>
docker compose -f docker-compose.yml -f docker-compose.dev.yml up -d --build

# agent (in a session in this repo)
/plan 42
/ship 42

# stage (path in AGENTS.local.md)
cd <stage>
./runner-deploy status
./runner-deploy pr 42
./runner-deploy main
./runner-deploy version 0.1.5
./runner-deploy rollback [--restore-db]

# tracking
gh issue list --label state:review
gh issue edit 42 --remove-label state:merged --add-label state:deployed
```

---

## 13. Security

- `API_TOKEN` is full control over the runner; the container also has the host
  Docker socket, which is root-equivalent. Keep it on a trusted network behind
  SSO.
- `.env` and `runner.env` hold credentials; never print, commit or paste them.
- Runner sessions can read every project under `WORKSPACE_ROOT` and reach the
  Docker socket. Do not point the runner at untrusted projects or prompts.
- Report vulnerabilities through [`SECURITY.md`](../SECURITY.md), never a public
  issue.
- The stage folder is a copy of the compose file on purpose. Do not “fix” a
  deploy by editing files in the checkout.
