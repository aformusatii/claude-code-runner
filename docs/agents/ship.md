# Plan and ship an issue

This is the one playbook behind `/plan <issue>` and `/ship <issue>` in Claude
Code and OpenCode. The command files are thin wrappers; edit this file, not
them.

## Contract

- The issue is the unit of work. Never start from a conversation.
- **Never merge, enable auto-merge, deploy, or push to `main`.** The command
  ends at a green pull request.
- Never print, commit or copy `.env`, `runner.env`, `home/` or any credential.
  Never put tokens, IPs or stage hostnames in an issue, a PR or a commit.
- If a decision is needed (scope, trade-off, migration, breaking change), stop
  and ask in the session. Do not decide it inside a PR.
- Do not stash, discard, amend or force-push over someone else's work.

## 0. Preflight (both modes)

```bash
gh auth status
git status --porcelain     # must be empty; stop and report if not
git fetch origin
gh issue view N --json number,title,body,labels,state,author
```

Stop if the issue is closed, `state:blocked` or `state:deployed`. Read the
**Size** section of the issue body: Small, Feature or Large.

## 1. Plan mode

Use this for `/plan`, and for `/ship` when the issue is Feature/Large and not
yet `state:planned`.

1. Read `AGENTS.md`, the issue and the code it touches.
2. Post the plan as an issue comment:
   - what changes and which files/areas
   - approach and alternatives rejected
   - migration and rollback impact
   - test plan (unit, e2e, image smoke)
   - explicit non-goals
3. Swap the single `state:*` label to `state:planned`:

   ```bash
   for l in $(gh issue view N --json labels \
       --jq '.labels[].name | select(startswith("state:"))'); do
     gh issue edit N --remove-label "$l"
   done
   gh issue edit N --add-label state:planned
   ```

4. Stop. Do not create a branch or write code.

For a **Large** issue with no spec in `specs/`, propose the spec path in the
plan and stop; the spec is reviewed before any code.

## 2. Build mode

Only when the issue is `state:planned`, or Size Small (invoking `/ship` is the
owner's approval). Re-read the acceptance criteria; if they are not testable,
stop and ask.

1. Set the state:

   ```bash
   for l in $(gh issue view N --json labels \
       --jq '.labels[].name | select(startswith("state:"))'); do
     gh issue edit N --remove-label "$l"
   done
   gh issue edit N --add-label state:building
   ```

2. Branch from the tested base, never from a local stale `main`:

   ```bash
   git checkout -b <type>/<N>-<slug> origin/main
   ```

   `<type>` is `feat`, `fix`, `docs`, `chore` or `ci`; `<slug>` is 3–5 words.

3. Implement the smallest change that satisfies the acceptance criteria.
   Follow `AGENTS.md`: shared schemas are the contract, errors are `AppError`,
   TypeScript stays erasable, comments explain why.

4. Run the gates from the repository root:

   ```bash
   npm run typecheck
   npm run lint
   npm test
   npm run test:e2e          # UI or API behaviour changed
   ```

   Dockerfile or compose changes also need the image smoke:

   ```bash
   docker compose -f docker-compose.yml -f docker-compose.dev.yml build
   scripts/image-smoke.sh claude-code-runner:dev
   ```

   If a gate cannot run locally, say so in the PR body; do not skip it silently
   and do not claim it passed.

5. Commit with a Conventional message (`feat(api): ...`, `fix: ...`) and open
   the PR:

   ```bash
   git add -A
   git commit -m "<type>: <summary>"
   git push -u origin HEAD
   gh pr create --base main --head "$(git branch --show-current)" \
     --title "<same Conventional title>" --body-file <file>
   ```

   The body must contain `Closes #N` and follow
   `.github/pull_request_template.md`: risk/rollback, deploy notes, definition
   of done. Mention the migration shape (expand-only or not).

6. The `issue-state` workflow sets `state:review` when the PR opens. Watch the
   four required checks:

   ```bash
   gh pr checks --watch
   ```

   If one is red, read the failing job (`gh run view <id> --log-failed`), fix,
   commit and push. If a check is flaky, re-run it once and say so.

7. When all four are green, report:
   - the PR URL
   - the image digest from the `image` job
   - the next step: merge is the owner's decision; deploy is a separate,
     explicit `runner-deploy` (Phase 3)

   Stop. Do not merge.

## Refusals

Say no and stop when asked to:

- merge, auto-merge, or deploy from this command
- push to `main` or change the ruleset to get a PR through
- skip or fake a gate, or open a PR with `Closes #N` without a real issue
- include secrets, credentials or stage hostnames anywhere
