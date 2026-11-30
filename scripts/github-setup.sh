#!/usr/bin/env bash
# Applies the repository settings that live outside git: labels, merge policy,
# immutable releases and the `main` ruleset. Idempotent; dry run by default.
#
#   scripts/github-setup.sh            # show what would change
#   scripts/github-setup.sh --apply    # apply
#
# Requires the gh CLI logged in as an admin of the repository. The repo comes
# from the current checkout, so this runs in any fork without edits.

set -euo pipefail

APPLY=0
for arg in "$@"; do
  case "$arg" in
    --apply) APPLY=1 ;;
    -h|--help) sed -n '2,12p' "$0"; exit 0 ;;
    *) echo "unknown argument: $arg" >&2; exit 2 ;;
  esac
done

R=$(gh repo view --json nameWithOwner --jq .nameWithOwner)
echo "repo: $R"
[ "$APPLY" = 1 ] || echo "dry run: nothing will change (pass --apply)"

run() {
  if [ "$APPLY" = 1 ]; then
    "$@"
  else
    printf '  +'; printf ' %q' "$@"; printf '\n'
  fi
}

label() {
  run gh label create "$1" --color "$2" --description "$3" --force
}

# --- labels -----------------------------------------------------------------
# Exactly one state:* label per issue. `issue-state.yml` swaps it; a Project
# board groups by these labels, so no custom field or PAT is needed.
label "state:inbox"    "ededed" "New request, not planned yet"
label "state:planned"  "c5def5" "Plan agreed, ready to build"
label "state:building" "1d76db" "An agent or a person is implementing it"
label "state:review"   "fbca04" "PR open, checks running"
label "state:merged"   "0e8a16" "On main, not deployed yet"
label "state:deployed" "5319e7" "Running on stage"
label "state:blocked"  "b60205" "Waiting on a decision or an external change"

# The type label comes from the Conventional PR title via pr-label.yml.
label "type:feature"  "a2eeef" "New behaviour (minor release)"
label "type:fix"      "d73a4a" "Bug fix (patch release)"
label "type:perf"     "f9d0c4" "Faster, same behaviour (patch release)"
label "type:refactor" "cfd3d7" "Same behaviour, different code"
label "type:docs"     "0075ca" "Documentation only"
label "type:chore"    "ededed" "Maintenance, tests, style"
label "type:infra"    "bfdadc" "Build, CI and delivery"
label "type:deps"     "bfd4f2" "Dependency update"
label "type:security" "ee0701" "Security fix"
label "type:request"  "e4e669" "Fresh request, not triaged"
label "type:bug"      "d73a4a" "Something is broken"

label "area:api"    "0052cc" "apps/api"
label "area:web"    "1d76db" "apps/web"
label "area:mcp"    "5319e7" "MCP server and tools"
label "area:engine" "006b75" "Session engine and harnesses"
label "area:deploy" "f9d0c4" "Image, compose and deploy"
label "area:ci"     "bfdadc" "GitHub Actions"

label "agent:plan"  "8250df" "Plan this issue (Slice 4)"
label "agent:build" "6f42c1" "Build this issue (Slice 4)"
label "priority:p0" "b60205" "Drop everything"
label "priority:p1" "d93f0b" "Next"
label "priority:p2" "fbca04" "When there is room"

# --- merge policy -----------------------------------------------------------
# Squash only, commit = PR title + body, branches deleted on merge. Auto-merge
# is enabled so the owner can queue a merge while checks run; nothing merges
# itself without that click.
run gh api -X PATCH "repos/$R" \
  -F allow_merge_commit=false \
  -F allow_rebase_merge=false \
  -F allow_squash_merge=true \
  -f squash_merge_commit_title=PR_TITLE \
  -f squash_merge_commit_message=PR_BODY \
  -F delete_branch_on_merge=true \
  -F allow_update_branch=true \
  -F allow_auto_merge=true

# Published tags and releases can no longer be moved.
run gh api -X PUT "repos/$R/immutable-releases"

# --- ruleset ----------------------------------------------------------------
# Four required checks: the CI `test` job plus the build-once `image`, `smoke`
# and `pr-title` jobs. `image` and `smoke` only exist once the pull request has
# run, so apply this after they have reported at least once (see
# specs/build-and-delivery.md Phase 1/2).
existing=$(gh api "repos/$R/rulesets" --jq '.[] | select(.name=="main") | .id' || true)
if [ -n "$existing" ]; then
  if [ "$APPLY" = 1 ]; then
    gh api -X PUT "repos/$R/rulesets/$existing" --input .github/ruleset-main.json >/dev/null
    echo "updated ruleset main ($existing)"
  else
    echo "  + update ruleset main ($existing) from .github/ruleset-main.json"
  fi
else
  if [ "$APPLY" = 1 ]; then
    gh api -X POST "repos/$R/rulesets" --input .github/ruleset-main.json >/dev/null
    echo "created ruleset main"
  else
    echo "  + create ruleset main from .github/ruleset-main.json"
  fi
fi

# --- supply chain -----------------------------------------------------------
# Run --apply only after the SHA-pinning PR is merged: sha_pinning_required
# rejects a workflow that still uses a tag. CodeQL default setup is advisory,
# not a required check.
run gh api -X PUT "repos/$R/vulnerability-alerts"
run gh api -X PUT "repos/$R/automated-security-fixes"
run gh api -X PUT "repos/$R/private-vulnerability-reporting"
run gh api -X PUT "repos/$R/actions/permissions" \
  -F enabled=true -f allowed_actions=all -F sha_pinning_required=true

if [ "$APPLY" = 1 ]; then
  printf '%s' '{"state":"configured","query_suite":"default","languages":["javascript-typescript","actions"]}' \
    | gh api -X PATCH "repos/$R/code-scanning/default-setup" --input - >/dev/null
  echo "configured CodeQL default setup (javascript-typescript, actions)"
else
  echo "  + configure CodeQL default setup (javascript-typescript, actions)"
fi

# --- project board ----------------------------------------------------------
# Projects v2 is user-owned and needs the `project` scope, which the CI token
# never has. One-time, from the owner's machine:
if gh auth status 2>&1 | grep -q "'project'"; then
  echo "project scope present: create the board with"
  echo "  gh project create --owner ${R%%/*} --title claude-code-runner"
else
  echo
  echo "Project board (optional, one-time):"
  echo "  gh auth refresh -s project"
  echo "  gh project create --owner ${R%%/*} --title claude-code-runner"
  echo "Then in the board: Workflows -> auto-add items; View -> Group by -> Labels."
fi

if [ "$APPLY" = 1 ]; then echo "done."; else echo "dry run: pass --apply to make the above changes."; fi
