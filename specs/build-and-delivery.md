# Build and delivery modernization

Status: **plan, not yet built.** Written 2026-11-29 against `main` at `6b32c41`.
Owner decisions in §9 are proposed defaults: confirm or change them before
starting. Implement in a separate session, phase by phase (§6).

This plan reuses the delivery model already running for cortecho (repository
`aformusatii/cortecho`, `specs/test-and-delivery.md`, PRs #6 and #7). It keeps the
parts that proved their worth there, drops the parts that cost the most code,
and adds the one thing that is specific to this app: **the runner can be asked
to deploy itself.**

---

## 1. Goal

A change reaches the owner's runner only as an image that GitHub built once,
tested, and attested. Each step has one job:

1. **This checkout is for development only.** It holds code, local tests and an
   optional dev container. The live runner, its credentials and its database
   live in a separate stage folder.
2. **A pull request is the only way into `main`.** It merges only when `ci`,
   `image`, `smoke` and `pr-title` are green on an up-to-date branch.
3. **The image is built once, from the PR.** Merging re-tags that same digest
   `:main`. A `feat`/`fix`/`perf`/breaking merge also tags it `:X.Y.Z`/`:X.Y`/
   `:latest` and publishes a GitHub Release. Nothing is rebuilt after testing.
4. **A deploy is an explicit act.** On the owner's request, `runner-deploy`
   pins a PR, `main` or release digest in the stage folder. It backs up the
   database first, waits until no session is active, restarts, and rolls
   back by itself if the new image is unhealthy. **The deploy keeps running
   even when the runner it restarts is the process that asked for it.**
5. **Dependencies and the toolchain stay current without effort.** Dependabot
   opens grouped weekly PRs. Those PRs go through the same pipeline, and
   runtime updates produce releases.

## 2. What is wrong today (evidence)

| # | Finding | Why it matters |
|---|---|---|
| F1 | The live container is built from this working tree (`docker compose up -d --build` in the checkout; compose project dir = the checkout) | Uncommitted or unreviewed code ships; what runs is not reproducible from git |
| F2 | The runner's home (Claude/OpenCode/gh credentials + `runner.db`, ~98 MB) is bind-mounted from `./home` inside the checkout | Production credentials and data sit in a dev folder that agents work in; a `git clean -fdx` or a wrong `rm` is an outage |
| F3 | The live image is the local tag `claude-code-runner:latest`; rollbacks are hand-made tags (`rollback-c7469415a43c`, `merge-validation-final`) | Any local `docker compose build` overwrites the production tag; rollback depends on memory |
| F4 | `docker-image.yml` builds on the PR, then **builds again** on push to `main` (`:latest`, `:sha-*`) | The image that ships is not the image that was tested |
| F5 | The image is never started in CI. Dockerfile regressions surface at deploy time (PR #2 needed 3 Docker runs to fix the OpenCode install permissions) | AGENTS.md's manual "check `claude`/`opencode`/`gh`/`docker` as uid 1000" step is easy to skip |
| F6 | `main` has no ruleset or branch protection; merge commit, rebase and squash are all allowed; squash title is `COMMIT_OR_PR_TITLE` | Red or untested code can land; history is mixed (`Merge pull request #2 …`, `Refactor/standard stack`) |
| F7 | No tags, no releases; `:latest` means "last push to main"; the release path is "push a `v*` tag by hand" (never used) | No versioned artifact to pin or roll back to |
| F8 | Dependabot alerts and security updates off; no `dependabot.yml`; actions pinned by moving major tags; base image `node:24-bookworm-slim` unpinned | Silent drift in both directions: no patches arrive, and unreviewed upstream changes can |
| F9 | `docker-compose.yml` mixes `build: .` and `image:`; `docker-compose.override.example.yml` names service `app` (the service is `claude-code-runner`), a template leftover | The shipped compose file is not what self-hosters or stage should run; the example is broken |
| F10 | e2e: `retries: 1` in CI without `failOnFlakyTests` | A test that only passes on retry stays green and hidden |
| F11 | No ghcr retention; `delete_branch_on_merge` off | Package versions and branches pile up |

Fine as is (keep): secret scanning + push protection on; default workflow token
read-only; Actions cannot approve PRs; the ghcr package is public (anonymous pull
works); CI is fast (~1.5 min) with an npm cache and a concurrency group.

## 3. Principles

- **Build once, promote.** Workflows after the PR only re-tag digests. `release.yml` contains no `docker build`.
- **Test the artifact, not only the source.** e2e covers the app built from source. `smoke` starts the **pushed image**, using the shipped compose file, as uid 1000.
- **Local is for speed, GitHub decides.** An agent saying "tests pass" is feedback; the required checks are the verdict.
- **Explicit deploys.** Stage changes only when the owner asks. Agents never deploy on their own initiative.
- **The deployer must not depend on the deployee.** The disruptive half of a deploy runs in its own short-lived container.
- **Simple over clever.** Where cortecho needed a lot of code (evidence matching, per-commit API lookups), use a cheaper guarantee the platform already gives (ruleset + squash + tree hash).
- **Same file names, job names and tag scheme as cortecho.** That lets the pipeline move into `tpl-node-webapp` later (§10).

## 4. Target picture

```
DEV  (this checkout)              agents: typecheck, lint, unit, e2e; optional dev container
  │  branch → PR                  (port 8065, container claude-code-runner-dev, throwaway data)
  ▼
GITHUB  pull request              ci        typecheck, lint, unit, e2e (failOnFlakyTests)
                                  image     build ONCE → push :pr-N :sha-<head> :tree-<tree>
                                            provenance mode=max + SBOM + attestation
                                  smoke     start THAT digest with the shipped compose file,
                                            uid 1000: health, auth, SPA, migrations, tools, stop
                                  pr-title  Conventional Commit (drives the version)
  │  owner: "deploy PR 12 to the runner"
  ▼
STAGE  /home/aform/apps/claude-code-runner
                                  runner-deploy pr 12 → verify attestation → helper container:
                                  wait idle → stop → backup runner.db → pin digest → up --wait
                                  (unhealthy → previous image + backup, automatically)
  │  owner merges (all four checks green, branch up to date, squash only)
  ▼
GITHUB  main                      release.yml: :tree-<tree> → :main (same digest)
                                  feat/fix/perf/!  → :X.Y.Z :X.Y :latest, tag vX.Y.Z, Release
  │  owner: "deploy main" (usually the same digest: no restart)
  ▼
STAGE  back on main
```

### Environments

| | Dev | CI (GitHub) | Stage (owner's production) | Public |
|---|---|---|---|---|
| Where | This checkout | GitHub-hosted runners | `/home/aform/apps/claude-code-runner` on docker1 (code-server: `/opt/workspace/apps/claude-code-runner`) | ghcr + GitHub Releases |
| Runs | Source; optional dev image | Source (ci) and the PR digest (smoke) | One image pinned by digest | The same digest, re-tagged |
| Claude | Fake (tests) or a dev login | Fake (e2e); none in smoke | Real login | n/a |
| Data | Throwaway | Fresh named volumes | Real; `runner.db` backed up before each deploy | n/a |
| Changed by | Agents | Workflows | `runner-deploy`, on the owner's request | `release.yml` |

### Image tags

| Tag | Set by | Moves | Retention |
|---|---|---|---|
| `:pr-N`, `:sha-<head sha>`, `:tree-<git tree>` | `image` job, each PR push | yes | 3 days (open PRs kept), unless the digest also carries a protected tag |
| `:main` | `release.yml` promote | each merge | protected |
| `:X.Y.Z` / `:X.Y` | `release.yml` | never / each patch | protected |
| `:latest` | `release.yml` | each **release** (not each merge) | protected |
| untagged | n/a | n/a | 3 days |

Stage pins `image@sha256:…`. An image deleted from ghcr keeps running from
docker1's local copy, and `runner-deploy` never removes the running or the
previous image.

## 5. Reuse from cortecho vs. simplify

| Cortecho piece | Here | Why |
|---|---|---|
| `image` job: build once per PR, `:pr-N`/`:sha-*`/`:tree-*`, provenance + SBOM + `attest-build-provenance`, fork PRs build-only | **Copy** | Proven; the core of build-once |
| Tree-hash promotion to `:main` (fail loudly, never rebuild) | **Copy** | Merge queue is not available for user-owned repos; with squash + "up to date" the merge tree equals the PR head tree |
| `pr-title` (amannn/action-semantic-pull-request) | **Copy** | The PR title becomes the commit on `main` and the version bump |
| `ghcr-cleanup.yml` + `scripts/ghcr-cleanup.mjs` (dry run until a repo variable is set) | **Copy**, adjust names | Already handles attestation and child manifests |
| `integration` lab (Docker network, simulators, screenshots) | **Replace** with `smoke` (~1 min, one shell script) | The runner has no device to simulate; the risk is the image and its runtime (uid, socket group, tools, migrations) |
| Release evidence: download the PR artifact by tree, match `digest.txt`, verify verdict, attach 5 files | **Drop** | The most fragile code in cortecho's `release.yml`. The ruleset already proves that the required checks passed on this exact tree. Release notes link the checks instead |
| `anchore/sbom-action` SBOM | **Drop**; extract the BuildKit SBOM attestation that is already in the image | One less third-party action |
| `next-version.mjs` with one `gh api` call per commit | **Simplify**: read `git log` only | Squash commit = PR title + PR body (repo setting), so git already holds everything the bump needs |
| `release.yml` short-circuits when HEAD is already tagged | **Improve**: every step is idempotent (re-tag, tag-if-missing, release-if-missing) | A re-run then completes a half-done release instead of skipping it |
| CI on push to `main` | **Drop** (keep `workflow_dispatch`) | Redundant under "strict up to date + squash": `main`'s tree is the tested tree |
| `cortecho-deploy` (~1,600 lines, run from a symlink into the checkout) | **Rewrite smaller.** The tool ships **inside the image** and runs from `:main`; copy cortecho's `lib.ts` helpers (atomic `.env` rewrite, backup copy, digest parsing) | Runs the same from code-server, from a runner session or over SSH; no "keep `main` checked out or the symlink follows the branch" trap; detached apply (the self-deploy problem) |

## 6. Phases

Order: 0 → 1 → 2 → 3 → 4 → 5. One branch and PR per phase, with Conventional
PR titles from the first one. Each phase ends with **Done when**.

### Phase 0: Move the live runner into the stage folder (owner present, seconds of downtime)

Only the location changes in this phase: same image, same configuration.

**Run this phase from code-server, never from a runner session.** Stopping the
runner kills every process inside it, including an agent running this phase.

1. Create `/opt/workspace/apps/claude-code-runner/` (host `/home/aform/apps/claude-code-runner`), owned by uid 1000:
   - `docker-compose.yml`: `name: claude-code-runner`, service/container `claude-code-runner`, `image: ${RUNNER_IMAGE:?}`, `env_file: ./runner.env`, `user: "1000:1000"`, `group_add: ["${DOCKER_GID}"]`, `ports: ["${APP_PORT}:3000"]`, volumes `${STAGE_DIR}/home:/home/node`, `${WORKSPACE_DIR}:/opt/workspace`, the docker socket, `extra_hosts` host-gateway, `restart: unless-stopped`, `stop_grace_period: 20s`. Phase 1 makes the repo's compose file match this shape, so later the stage copies it.
   - **Bind mounts use absolute host paths** (`STAGE_DIR`). Compose runs in code-server, but the daemon is docker1's, so `./home` would resolve to a path that doesn't exist on the host.
   - `.env`: **compose variables only** (`STAGE_DIR`, `APP_PORT=8064`, `DOCKER_GID`, `WORKSPACE_DIR`, `RUNNER_IMAGE`, `PREVIOUS_IMAGE`). `runner-deploy` edits only `RUNNER_IMAGE`/`PREVIOUS_IMAGE` here.
   - `runner.env`: the application settings and secrets from the checkout's `.env` (`API_TOKEN`, permission modes, Claude/GH tokens, git identity, webhook). Splitting them keeps compose variables out of the container and keeps the deploy tool away from secrets. **Never print `.env` or `runner.env`.**
   - `backups/`.
2. Pin the image that runs today under a tag no build can overwrite: `docker tag claude-code-runner:latest claude-code-runner:stage-bootstrap` (check that its ID is the running container's `.Image`). Set `RUNNER_IMAGE=claude-code-runner:stage-bootstrap`.
3. Check `GET /api/health` → `activeSessions: 0` (ask the owner to finish sessions otherwise).
4. `docker compose stop` in the checkout. Copy `home/` → stage `home/` with `cp -a` (keep uid 1000 and the dotfiles). `docker compose down` in the checkout. Then `docker compose up -d --wait` in the stage.
5. Check:
   - healthy, and the web UI and an MCP client list the old sessions
   - a new session completes a turn (the Claude login persisted)
   - `opencode` and `gh auth status` work inside the container
   - the owner checks the public SSO route
6. After the owner OKs it: move the checkout's `home/` to `backups/home-pre-move.tar` in the stage folder (it holds credentials; do not leave a second copy in the dev folder). Reduce the checkout's `.env` to **dev values with a different `API_TOKEN`**.
7. Record the stage facts in `AGENTS.local.md` (new, gitignored): folder, commands, first image. Update the `runner-deployment` memory and the homelab map. Machine-specific values go there, not into tracked files: this repo is public.

**Done when** the live container's mounts point into the stage folder, the
runner works through it, the checkout holds no credentials or production data,
and a build in the checkout cannot replace the live image.

### Phase 1: The PR pipeline (one PR, `ci: build the image once per PR, smoke-test it, release on merge`)

**Workflows** (top-level `permissions: {}`, grant per job; a `timeout-minutes` on every job; one concurrency group per PR or ref):

- `ci.yml`: `pull_request` + `workflow_dispatch` (drop `push: main`). Job id and name `ci`; steps unchanged. Add `failOnFlakyTests: !!process.env.CI` and the `github` reporter in CI to `e2e/playwright.config.ts`. Keep the trace upload on failure.
- `docker-image.yml`: `pull_request` only. Jobs:
  - `image`: copy cortecho's job. Checkout the **PR head** (`ref: pull_request.head.sha`). Tags `pr-N`, `sha-<head>`, `tree-$(git rev-parse HEAD^{tree})`. Labels: `org.opencontainers.image.revision=<head sha>` (metadata-action would write the temporary merge sha), `io.github.aformusatii.pr`, `io.github.aformusatii.tree`. `provenance: mode=max`, `sbom: true`, then `actions/attest-build-provenance` with `push-to-registry`. Fork PRs: build and `load`, no push. Print the digest.
  - `smoke` (needs `image`): pull `image@digest`, check that it resolves to that digest (as cortecho's `integration` does), then run `scripts/image-smoke.sh <ref>`. Forks: rebuild locally from the GHA cache, as cortecho does.
- `pr-title.yml`: copy (`types: [opened, reopened, edited, synchronize]`). It is a separate workflow so that editing a title does not rebuild the image.
- `release.yml`: `push: main` + `workflow_dispatch`; concurrency `release`, never cancelled.
  - `promote`: tree hash of `HEAD` → `docker buildx imagetools inspect :tree-<tree>` → `imagetools create -t :main image@digest` → check that `:main` resolves to the same digest. No tree image → fail with the next steps in the message (fork PR: re-open from a branch; otherwise re-run the PR's `image` job). Never build.
  - `release` (needs `promote`): `fetch-depth: 0`; `version=$(node scripts/next-version.ts)`. Empty → step summary "`:main` moved, no release", stop. Otherwise, in this order, **every step idempotent**:
    1. `gh attestation verify oci://image@digest -R <repo>`
    2. extract the SBOM: `docker buildx imagetools inspect image@digest --format '{{ json .SBOM.SPDX }}' > sbom.spdx.json`
    3. write the notes: digest, `docker pull image:X.Y.Z`, "pin `image@digest`", the PR link (from the `(#N)` suffix of the squash subject), a link to the PR's checks, the `gh attestation verify` command, plus `--generate-notes`
    4. `imagetools create -t :X.Y.Z -t :X.Y -t :latest image@digest`
    5. create tag `vX.Y.Z` on `GITHUB_SHA` if missing (it must point at `GITHUB_SHA` if present, else fail)
    6. `gh release create vX.Y.Z --verify-tag … sbom.spdx.json` if missing

    Assets are attached at creation, which immutable releases require.
- `ghcr-cleanup.yml`: copy cortecho's workflow and `scripts/ghcr-cleanup.mjs`. Daily + `workflow_dispatch`, **dry run unless the repository variable `GHCR_CLEANUP_ENABLED=true`**. It deletes versions that only carry `pr-*`/`sha-*`/`tree-*` tags, or no tag, older than 3 days. It never deletes protected tags, their child manifests or attestations, or images of open PRs.

**Scripts:**

- `scripts/next-version.ts` + Vitest tests. Input: the latest `v*` tag and `git log <tag>..HEAD --format=%H%x00%s%x00%b%x1e`. Rules: `feat` → minor; `fix`/`perf` → patch; `!` after the type or `BREAKING CHANGE:` in the body → major, but minor while the version is `0.x`. Other types and non-conventional subjects (old merge commits) count as nothing. The bump is the maximum over all commits since the tag, so a pending run that GitHub dropped still contributes. No tag yet and something releasable → `0.1.0`. Prints the version or nothing.
- `scripts/image-smoke.sh <image-ref>`. It runs the same in CI and in code-server: named volumes, no host ports, a unique compose project, `down -v` on exit, and `docker compose logs` on failure. It runs `docker compose -f docker-compose.yml -f docker-compose.smoke.yml up -d --wait --wait-timeout 120`. The override replaces `env_file`, `ports` and the home/workspace binds through `!override`/`!reset` (Compose ≥ 2.24). It sets `DOCKER_GID=$(stat -c %g /var/run/docker.sock)`. Named volumes start owned by the image's `node` user, which avoids the GitHub runner's uid 1001. Checks, all through `docker compose exec` (no ports):
  1. `/api/health` → `ok: true`, `activeSessions: 0`
  2. `/api/sessions` and `/mcp` without the token → 401; `/api/sessions` with it → 200
  3. `/` → 200 HTML with the app root; `/sw.js` → 200
  4. `id -u` = 1000; `claude --version`, `opencode --version`, `gh --version`, `git --version`, `docker compose version`; `docker version` reaches the **server** (proves `group_add` + socket)
  5. `runner.db` exists in the home volume (migrations ran); after `docker compose restart` the container is healthy again
  6. `docker compose stop` finishes before `stop_grace_period` (graceful SIGTERM)

**Dockerfile and compose:**

- Pin both `FROM node:24-bookworm-slim@sha256:…`; Dependabot updates the digest (Phase 4).
- `HEALTHCHECK --start-interval=2s` (Engine ≥ 25; docker1 runs 28), so `up --wait` returns within seconds instead of up to 30 s.
- `.dockerignore`: add `.github`, `specs`, `docs`, `e2e`, `scripts`, `*.md`, `docker-compose*.yml`. Docs-only changes then stop invalidating the `COPY . .` build layer. Keep `README.md` only if something reads it at runtime (nothing does today).
- `docker-compose.yml` becomes image-only and matches the stage shape:
  - `image: ${RUNNER_IMAGE:-ghcr.io/aformusatii/claude-code-runner:latest}`
  - `env_file: ${RUNNER_ENV_FILE:-.env}`
  - home from `${HOME_DIR:-./home}`, the rest unchanged
- New `docker-compose.dev.yml`: `build: .`, `image: claude-code-runner:dev`, `container_name: claude-code-runner-dev`, port `${APP_PORT:-8065}`. A local build can then never collide with stage (container name, port or tag).
- Fix `docker-compose.override.example.yml`: service `claude-code-runner`.
- README quick start: `docker compose pull && docker compose up -d` with `RUNNER_IMAGE=ghcr.io/…:X.Y.Z` pinned; "build from source" uses `-f docker-compose.dev.yml`.

**Remove:** the push-to-main build, the `v*` tag trigger and the `type=sha` main tags from `docker-image.yml`, and the "push a tag by hand" release path.

**Done when:**

- a PR push produces an attested image, and `smoke` tests that exact digest (the digest is printed in both jobs)
- a smoke run against a deliberately broken image fails (e.g. `USER root` removed → wrong uid, or a missing `opencode`)
- after merging, `:main` equals the PR's digest; this PR is `ci:`, so no release is created
- the cleanup dry run lists only unprotected versions older than 3 days

### Phase 2: Repository settings and ruleset (owner OK first)

These settings are outward-facing. **Show the owner the commands and the ruleset JSON below, and apply them only after an explicit OK.** Apply them after Phase 1 has merged, so the four checks have reported at least once under their final names.

```bash
R=aformusatii/claude-code-runner
gh api -X PATCH repos/$R \
  -F allow_merge_commit=false -F allow_rebase_merge=false -F allow_squash_merge=true \
  -f squash_merge_commit_title=PR_TITLE -f squash_merge_commit_message=PR_BODY \
  -F delete_branch_on_merge=true -F allow_update_branch=true -F allow_auto_merge=true
gh api -X PUT repos/$R/immutable-releases
gh api -X POST repos/$R/rulesets --input ruleset-main.json
```

`ruleset-main.json` (same shape as cortecho's ruleset `main`):

```json
{
  "name": "main",
  "target": "branch",
  "enforcement": "active",
  "conditions": { "ref_name": { "include": ["~DEFAULT_BRANCH"], "exclude": [] } },
  "bypass_actors": [],
  "rules": [
    { "type": "deletion" },
    { "type": "non_fast_forward" },
    { "type": "pull_request", "parameters": {
        "required_approving_review_count": 0,
        "dismiss_stale_reviews_on_push": false,
        "require_code_owner_review": false,
        "require_last_push_approval": false,
        "required_review_thread_resolution": false,
        "allowed_merge_methods": ["squash"] } },
    { "type": "required_status_checks", "parameters": {
        "strict_required_status_checks_policy": true,
        "do_not_enforce_on_create": false,
        "required_status_checks": [
          { "context": "ci", "integration_id": 15368 },
          { "context": "image", "integration_id": 15368 },
          { "context": "smoke", "integration_id": 15368 },
          { "context": "pr-title", "integration_id": 15368 } ] } }
  ]
}
```

(`15368` = the GitHub Actions app, as in cortecho's ruleset; verify it.)

Consequence to tell the owner: **direct pushes to `main` stop working, small
fixes included.** This replaces the global "small fixes can go directly" habit
for this repo, and is required, not optional: a commit without a tested
`:tree-*` image cannot be promoted.

No path filters on required workflows: a docs-only PR must report all four
checks, or it can never merge.

**Done when** a PR with a red or missing check cannot be merged, a docs-only PR
can, and only squash is offered.

### Phase 3: `runner-deploy` (PR `feat: runner-deploy …` → first release v0.1.0)

**Where the code lives:** `deploy/runner-deploy.ts` + `deploy/lib.ts` + tests.
The Dockerfile copies `deploy/` to `/app/deploy` in the runtime image. Stage
gets `deploy/runner-deploy.sh` **copied** (not symlinked) as
`<stage>/runner-deploy`. This ~20-line launcher:

- reads `STAGE_DIR` and `DOCKER_GID` from the stage `.env` (by key, never printing it)
- runs the CLI from the tested tool image: `docker run --rm --pull always -i[t] --user 1000:1000 --group-add $DOCKER_GID -v /var/run/docker.sock:/var/run/docker.sock -v $STAGE_DIR:$STAGE_DIR -e GH_TOKEN="${GH_TOKEN:-$(gh auth token)}" ${RUNNER_DEPLOY_TOOL_IMAGE:-ghcr.io/aformusatii/claude-code-runner:main} node /app/deploy/runner-deploy.ts --dir $STAGE_DIR "$@"`
- uses `RUNNER_DEPLOY_TOOL_IMAGE` for bootstrap only: before this PR merges, `:main` has no tool, so point it at the PR image

The stage folder is mounted at its **host** path, so compose paths mean the same thing for the CLI, the helper and the daemon. No Node, buildx or checkout is needed on the caller.

**Commands:**

| Command | Does |
|---|---|
| `runner-deploy pr <N>` | Deploy the PR's current image (`:pr-N` → digest) |
| `runner-deploy main` | Deploy `:main`: the normal way back after a merge or an abandoned PR |
| `runner-deploy version <X.Y.Z>` | Deploy a release |
| `runner-deploy rollback [--restore-db]` | Deploy `PREVIOUS_IMAGE`; with `--restore-db`, also restore the newest DB backup (taking a `pre-rollback` backup first) |
| `runner-deploy status` | Running ref and digest, labels (revision, PR, tree), health (`activeSessions`), `PREVIOUS_IMAGE`, last deploy result, newest backup, whether a deploy is in progress |

Options: `--dry-run`, `--yes`, `--force` (don't wait for idle sessions), `--idle-timeout <min>` (default 15), `--follow` (default on a TTY).

**Step A, in the CLI container. Nothing changes yet:**

1. Refuse if a container `runner-deploy-apply` exists (a deploy is already in progress). The fixed name is the lock.
2. Resolve the tag to the index digest with `docker pull` + `RepoDigests` (code-server's Docker CLI has no buildx). Then run `gh attestation verify oci://…@digest -R aformusatii/claude-code-runner`, which refuses images not built by this pipeline. For `pr`: refuse forks and other head owners, warn when the required checks are not green, and warn when the image's revision label is not the PR head.
3. If the same digest is already running **and healthy**, say so and stop.
4. Migration check: compare the target image's `apps/api/drizzle/meta/_journal.json` with `__drizzle_migrations` in `runner.db`. Read the DB with the built-in `node:sqlite` in read-only mode; no new dependency. If the DB has migrations the image doesn't know, warn, name `--restore-db`, and require `--yes`.
5. Pick the helper image: the target, if it contains `/app/deploy/runner-deploy.ts`; otherwise the running image (rollback to a pre-tool image); otherwise refuse and print the manual steps.
6. Start the helper **detached**: `docker run -d --rm --name runner-deploy-apply` (same user, socket and stage mount) `<helper> node /app/deploy/runner-deploy.ts apply --target <ref@digest> --stamp <UTC stamp> [--force] [--restore-db]`. The `apply` arguments are a contract between tool versions, so keep them few and stable.
   - With `--follow`, tail the log until the result is written.
   - Without it (e.g. called from a runner session), print "Deploy scheduled: the runner restarts when no session is active (max 15 min). Check with `runner-deploy status`." and exit 0.

**Step B, `apply` in the helper. All output goes to `backups/<stamp>/deploy.log`; the result goes to `last-deploy.json`:**

1. **Wait until idle:** poll `docker exec claude-code-runner node -e "fetch('http://127.0.0.1:3000/api/health')…"` every 5 s until `activeSessions == 0`. A runner session that asked for the deploy ends its turn after step A6, so this does not deadlock. On timeout, abort with nothing changed (result `aborted: sessions still active`). `--force` skips the wait.
2. `docker compose stop`. The 20 s grace keeps live turns resumable.
3. Copy `home/.claude-code-runner/runner.db{,-wal,-shm}` to `backups/<stamp>-<old short digest or tag>/`: copy as `.partial`, size-check, then rename. Stopping first makes the copy consistent.
4. Rewrite `.env` atomically: `PREVIOUS_IMAGE=<old>`, `RUNNER_IMAGE=<new>`. Refuse duplicate keys before stopping anything; leave every other line as it is.
5. `docker compose up -d --wait --wait-timeout 120`.
6. Unhealthy → restore the old image and the backup, then `up --wait` again, and exit non-zero with the reason. If the restore fails, never start; write `stage needs a human; backup <dir>, previous image <ref>` to the log and the result. On SIGTERM/SIGINT between stop and a healthy `up`, run the same recovery once.
7. Keep the newest 5 backup directories. Never `docker rmi` or prune: the running and previous images stay for rollback.

**What it never does:** build or test an image, deploy a fork, print `.env`/`runner.env`, touch `home/` beyond the DB files, or change the compose file.

**Database migrations (also in AGENTS.md):**

- Forward-only, generated, and never edited once committed (already a rule).
- **Expand, then contract.** A PR only adds (new tables, nullable or defaulted columns), so the previous image still runs on the migrated DB and `runner-deploy main` after an abandoned PR needs no restore. Removals and renames come in a later PR.
- A PR that cannot be expand-only says so in its description; going back from it is `rollback --restore-db`, which loses data written since the backup. The tool says so before acting.
- One PR at a time on stage; after a merge or an abandoned PR, `runner-deploy main`.

**Size budget:** clearly smaller than cortecho's tool. Prefer fewer features to more code.

**Tests:**

- Unit tests (`npm test`): argument parsing, `.env` rewrite, digest and label parsing, helper image choice, the idle-wait loop with a fake clock.
- An integration test against a throwaway stage folder with fake `docker`/`gh` on `PATH` (cortecho's `deploy/test/fake-docker` approach), gated by `DEPLOY_INTEGRATION=1`.
- Add `deploy/` to Vitest projects and `npm run typecheck`.

**First real use (owner OK, run from code-server):**

1. `RUNNER_DEPLOY_TOOL_IMAGE=<this PR's image> ./runner-deploy pr <N>`
2. After merge (`feat:` → v0.1.0): `./runner-deploy main`
3. Then from a runner session (voice or MCP): `runner-deploy status`, and once, with the owner watching, a real `runner-deploy main`, to prove the detached path survives its caller.

**Done when:**

- `pr`, `main`, `version`, `rollback` and `status` work against the real stage
- a deliberately unhealthy image is rolled back automatically
- a deploy started from inside a runner session completes after that session's container is stopped
- the migration warning fires on a test DB with an extra migration

### Phase 4: Supply chain and dependency automation

- `.github/dependabot.yml`, weekly, one PR per ecosystem group:
  - `npm`: group production deps with `commit-message.prefix: "fix(deps)"` (they ship in the image, so they release); dev deps `chore(deps)`. Skip `@anthropic-ai/claude-agent-sdk` and `@opencode/cli` majors only if the owner wants to update those by hand (§9 D10).
  - `docker` (Dockerfile base digest): `fix(deps)`.
  - `github-actions`: `ci(deps)`.

  These PRs run the full pipeline. They are also the weekly drift check for the Dockerfile's apt repositories and keys, so no extra scheduled workflow is needed.
- **Verify on the first Dependabot PR** that `image` can push to ghcr and attest. Dependabot's token is read-only by default; the workflow's explicit `permissions:` block (`packages: write`, `attestations: write`, `id-token: write`) should lift that, but check the current GitHub docs. Without a pushed tree image, the merge cannot be promoted.
- Pin every action to a full commit SHA with a `# vX.Y.Z` comment (Dependabot keeps them updated). Then `gh api -X PUT repos/$R/actions/permissions -F enabled=true -f allowed_actions=all -F sha_pinning_required=true` (owner OK).
- Owner OK, then:
  - Dependabot alerts: `PUT …/vulnerability-alerts`
  - security updates: `PUT …/automated-security-fixes`
  - private vulnerability reporting: `PUT …/private-vulnerability-reporting`
  - CodeQL default setup for JavaScript/TypeScript and Actions: `PATCH …/code-scanning/default-setup -f state=configured`. Advisory, **not** a required check.
- `SECURITY.md` (how to report; supported version = latest release).
- Optional, owner OK: update the stale repo description and add topics.

**Done when** the first Dependabot PRs pass all checks and a `fix(deps)` merge publishes a patch release whose digest equals the PR image.

### Phase 5: Documentation and agent rules

- `AGENTS.md`:
  - dev vs stage
  - deploys only on the owner's request and only via `runner-deploy`; never `docker compose up --build` against stage
  - build-once (no workflow builds after the PR)
  - expand-then-contract migrations; one PR at a time on stage
  - Conventional PR titles; all changes go through a PR
  - "done" locally (typecheck, lint, unit, e2e for UI/API, `scripts/image-smoke.sh` after Dockerfile/compose changes) vs. in GitHub (the four required checks)
  - update the Commands table and replace the manual "check the tools as uid 1000" line with the smoke script
- `README.md`: quick start with a pinned release image, what each tag means, how to verify provenance, and upgrade/rollback for self-hosters.
- `AGENTS.local.md` (gitignored), the `runner-deployment` memory and the homelab map: the stage folder, `runner-deploy`, backups, and the LAN URL vs SSO URL.

**Done when** a fresh agent session can, from the docs alone, make a change, open a PR, and deploy it to stage on request.

## 7. Risks and gotchas

- **Squash only + strict "up to date"** make the merge tree equal the PR head tree. If either setting is loosened, promotion fails loudly; it never ships something untested.
- Tags and releases created with `GITHUB_TOKEN` trigger no workflows. This is intended (no loops).
- **Deleting ghcr versions is permanent.** Review a dry run with the owner before setting `GHCR_CLEANUP_ENABLED=true`. The first real run also removes the old `sha-*` builds from `main`. The old `:latest` (a main build) stays until the first release moves it.
- The code-server `gh` token has no `read:packages` scope. Listing ghcr versions locally needs the owner to run `gh auth refresh -s read:packages`; the workflows use `GITHUB_TOKEN` and are unaffected.
- `WORKSPACE_DIR=/home/aform` means runner sessions can read every stage folder, including credentials. The mounted Docker socket already gives root-equivalent access to the host, so narrowing the mount alone would not be a security boundary. This is out of scope here; noted so nobody believes the stage folder is protected from runner sessions.
- The stage compose file is a copy. A compose change in the repo (new volume, new env) reaches stage only when someone copies it, which is deliberate. Call it out in the PR description when it happens.

## 8. Rejected alternatives

| Alternative | Why not |
|---|---|
| Self-hosted GitHub runner on docker1 deploying automatically | Public repo: fork PRs could run code next to the homelab. Also contradicts explicit deploys |
| Watchtower or similar auto-update | Implicit deploys, no backup or idle wait, no rollback |
| GitHub merge queue | Not available for repositories owned by a user account |
| release-please / semantic-release | Release PRs or bot commits on `main` contradict "release on merge" and the no-bypass ruleset |
| Rebuild on `main` after merge (simpler workflows) | Ships an untested image; two builds of the same tree are not guaranteed identical (apt, base image) |
| Keep e2e against source only and skip `smoke` | F5: image-level regressions (uid, socket group, installer permissions) are exactly what broke PR #2 |
| Generalize `cortecho-deploy` now | Touches a working production pipeline in another repo; do it once both tools exist (§10) |

## 9. Owner decisions (proposed defaults: confirm or change)

| # | Decision | Proposed | Same as cortecho |
|---|---|---|---|
| D1 | Merge method | Squash only; commit = PR title + body | yes |
| D2 | Meaning of `:latest` | Latest release | yes |
| D3 | Which merges release | `feat`/`fix`/`perf`/breaking; others only move `:main` | yes |
| D4 | Versioning | SemVer from the PR title, small script, git tag is the source of truth; first release `0.1.0`; workspace `package.json` versions stay untouched (nothing reads them) | yes |
| D5 | Stage folder | `/home/aform/apps/claude-code-runner` | yes (pattern) |
| D6 | Deploys | Explicit, on request; detached helper; wait for idle up to 15 min unless `--force` | new |
| D7 | Backups | `runner.db` before every deploy, newest 5, in the stage folder; `home/` (credentials) not per deploy | yes (pattern) |
| D8 | ghcr retention | PR/sha/tree/untagged: 3 days; open PRs and protected tags kept | yes |
| D9 | Ruleset bypass | None. Direct pushes to `main` end, small fixes included | yes |
| D10 | Dependabot | Weekly, grouped; runtime `fix(deps)` (releases), dev `chore(deps)`, actions `ci(deps)`; SDK/OpenCode included | new |
| D11 | Action pinning | Full SHA + enforce `sha_pinning_required` | new |
| D12 | CodeQL | Default setup, advisory (not required) | new |
| D13 | Release evidence | Notes with digest, PR, checks link, verify command; SBOM asset. No evidence page | simpler |
| D14 | Auto-merge option | Enabled (the owner may click "auto-merge" while checks run; nothing merges itself) | new |
| D15 | Architectures | `linux/amd64` only | yes |

## 10. Later (not part of this plan)

- **Move the pipeline into `tpl-node-webapp`** (template v1.1.0). The template still ships today's pre-cortecho `ci.yml` + `docker-image.yml`. Once this plan has run for a few weeks, port the workflows, `next-version.ts`, `image-smoke.sh`, `ghcr-cleanup.mjs` and a generic stage-deploy tool. Then `copier update` both apps, and cortecho drops its own copies. That is why file names, job names and labels here are deliberately repo-neutral.
- Off-host backups of `home/` (credentials) and `runner.db`, plus a restore drill.
- A deploy notification through the existing webhook.
- `arm64` images if a non-amd64 host appears.

## 11. Execution notes for the implementing session

- Read `AGENTS.md` first. Each phase ends with `npm run typecheck && npm run lint && npm test` passing; add `npm run test:e2e` when UI or API behaviour changes, and `scripts/image-smoke.sh` once it exists and the Dockerfile or compose files change.
- **Run Phase 0 and every real deploy from code-server, not from a runner session**, until Phase 3's detached path is proven (Phase 3 "first real use", step 3).
- **Ask the owner before:**
  - the Phase 0 move
  - any deploy to stage
  - applying repository settings, the ruleset, `sha_pinning_required`, immutable releases, CodeQL or Dependabot settings
  - the first real ghcr cleanup
- Bootstrap order matters:
  - the ruleset names checks that must already exist (Phase 2 after Phase 1)
  - `:main` has no deploy tool until Phase 3 merges (use `RUNNER_DEPLOY_TOOL_IMAGE`)
  - pin actions to SHAs before enforcing SHA pinning
- Copy from cortecho (`/opt/workspace/repositories/EchoDotClientV1`), then adapt:
  - `.github/workflows/{docker-image,pr-title,release,ghcr-cleanup}.yml`
  - `scripts/ghcr-cleanup.mjs` and `scripts/next-version.mjs` (as the starting point for the simpler TS version)
  - `deploy/lib.ts` and `deploy/test/fake-*`

  Read them; do not re-derive them.
- Check current docs (Context7 or the vendors' docs) before relying on these: `docker/build-push-action` attestations, `actions/attest-build-provenance`, `imagetools inspect --format` for the SBOM, Compose `!override`/`!reset`, Playwright `failOnFlakyTests`, Dependabot token permissions, and the ruleset/immutable-release APIs.
- This repo is public: no IPs, hostnames behind SSO, tokens or digests of the live stage in tracked files. Those go to `AGENTS.local.md` and memory.
