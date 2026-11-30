---
description: Build issue #N to a green PR (never merge or deploy)
argument-hint: <issue-number>
---

Read `AGENTS.md`, then `docs/agents/ship.md`, and follow it for issue
#$ARGUMENTS.

Build only when the issue is `state:planned` or Size Small; otherwise post the
plan, set `state:planned`, and stop. End at a green pull request: never merge,
never deploy, never push to `main`.
