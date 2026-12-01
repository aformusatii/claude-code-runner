# Contributing

Every change follows one path: **issue → plan → PR → checks → merge → release
→ deploy**. There is no second path for small fixes: the `main` ruleset
requires a pull request and a green `test` check.

The owner-facing, step-by-step version is [`docs/WORKFLOW.md`](docs/WORKFLOW.md).

## 1. Open a request

Use **Change request** (`.github/ISSUE_TEMPLATE/change-request.yml`). It asks
for the outcome, acceptance criteria, non-goals and size. The issue is the unit
of tracking; do not start from a conversation only.

| Size | What happens next |
|---|---|
| Small | Branch and PR directly |
| Feature | A plan comment first, then the PR |
| Large | A spec in `specs/` first, reviewed like code |

## 2. Plan

For Feature and Large, write the plan as an issue comment: files touched,
approach, migration impact, test plan, and what is out of scope. Then set
`state:planned`.

## 3. Build

Create a branch named `<type>/<issue>-<slug>` and a PR titled as a Conventional
Commit (`feat:`, `fix:`, `docs:` …). The body must contain `Closes #N`; that is
what links the issue and drives its state.

The `pr-label` workflow applies the matching `type:*` label from the title. The
`issue-state` workflow moves the linked issue to `state:review` when the PR
opens, `state:merged` on merge, and back to `state:planned` if the PR is closed
unmerged.

Run the gates in `AGENTS.md` before opening the PR. GitHub is the verdict.

## 4. Merge and release

Squash only. The squash commit is the PR title + body, so the title is the
permanent record. The image built and smoke-tested on the PR is promoted on
merge — never rebuilt. A `feat`/`fix`/`perf`/breaking merge also publishes a
release. The first run on a repository with no tags creates `v0.0.0` as the
baseline, so the history before the pipeline does not become a release.

## 5. Deploy

Explicit and on request only, via `./runner-deploy` in the stage folder. A
merge to `main` does not deploy by itself.

```bash
./runner-deploy status
./runner-deploy pr 42
./runner-deploy main
./runner-deploy version 0.1.0
./runner-deploy rollback [--restore-db]
```

It waits for idle sessions, backs up `runner.db`, pins the digest, and rolls
back automatically if the new image is unhealthy.

## Labels

Exactly one `state:*` label is set at a time, so `gh issue list` is a queue and
a Project board can group by labels:

| Label | Meaning |
|---|---|
| `state:inbox` | New request, not planned |
| `state:planned` | Plan agreed, ready to build |
| `state:building` | Someone (or an agent) is implementing it |
| `state:review` | PR open, checks running |
| `state:merged` | On `main`, not deployed |
| `state:deployed` | Running on stage |
| `state:blocked` | Waiting on a decision or an external change |

`type:*` labels are set from the PR title. `area:*` and `priority:*` are set by
hand when they help.

## Agents

An agent working here follows `AGENTS.md` and `docs/agents/ship.md`. The owner
starts work with `/plan <issue>` and `/ship <issue>` (Claude Code and OpenCode
both read the project commands). `/plan` posts a plan and stops; `/ship` builds
to a green PR and stops. Neither merges nor deploys. Label-driven dispatch from
GitHub is a later slice.

## Repository settings

Labels, merge policy, immutable releases and the ruleset are applied from
`.github/ruleset-main.json` by:

```bash
scripts/github-setup.sh          # dry run
scripts/github-setup.sh --apply
```
