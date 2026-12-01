#!/usr/bin/env bash
# Runs runner-deploy from the tested image, with the stage mounted at its HOST
# path. This file is COPIED into the stage as ./runner-deploy (never symlinked),
# so it keeps working when the checkout moves or changes branch.
#
#   ./runner-deploy status
#   ./runner-deploy pr 42
#   ./runner-deploy main
#
# The stage's .env is read here only for STAGE_DIR and DOCKER_GID; no secret is
# printed. GH_TOKEN is taken from the caller or the local gh login.
set -euo pipefail

stage_dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

env_value() {
  awk -F= -v key="$1" '$1 == key { sub(/^[^=]*=/, ""); print; exit }' "$stage_dir/.env"
}

STAGE_DIR="$(env_value STAGE_DIR)"
STAGE_DIR="${STAGE_DIR:-$stage_dir}"
DOCKER_GID="$(env_value DOCKER_GID)"
DOCKER_GID="${DOCKER_GID:-$(stat -c %g /var/run/docker.sock)}"

tool_image="${RUNNER_DEPLOY_TOOL_IMAGE:-ghcr.io/aformusatii/claude-code-runner:main}"
gh_token="${GH_TOKEN:-$(gh auth token 2>/dev/null || true)}"

# A local bootstrap tag cannot be pulled; a registry image should always be
# refreshed so :main means the digest GitHub just promoted.
pull="always"
case "$tool_image" in
  ghcr.io/*) ;;
  *) pull="missing" ;;
esac

args=(run --rm -i --pull "$pull" --user 1000:1000 --group-add "$DOCKER_GID" \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v "$STAGE_DIR:$STAGE_DIR")
if [ -t 0 ] && [ -t 1 ]; then args+=(-t); fi
if [ -n "$gh_token" ]; then args+=(-e "GH_TOKEN=$gh_token"); fi
args+=("$tool_image" node /app/deploy/runner-deploy.ts --dir "$STAGE_DIR" "$@")

exec docker "${args[@]}"
