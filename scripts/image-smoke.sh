#!/usr/bin/env bash
# Starts a built image with the shipped compose file and checks the things that
# only break in the image: uid, installed tools, the Docker socket group,
# migrations, static files, auth and a graceful stop. CI runs it on every PR
# against the exact digest the image job pushed.
#
#   scripts/image-smoke.sh ghcr.io/owner/repo@sha256:...
#   scripts/image-smoke.sh claude-code-runner:dev
#
# It creates a unique compose project, so it never touches a running runner,
# and removes its containers and volumes on exit.
set -euo pipefail

image="${1:-}"
if [ -z "$image" ]; then
  echo "usage: $0 <image-ref>" >&2
  exit 2
fi

repo_root="$(cd "$(dirname "$0")/.." && pwd)"
cd "$repo_root"

project="runner-smoke-$$"
export RUNNER_IMAGE="$image"
export CONTAINER_NAME="runner-smoke-$$"
# The app runs on the host network, so pick a port the host is unlikely to use.
export APP_PORT="${SMOKE_PORT:-$((30000 + RANDOM % 2000))}"
export SMOKE_TOKEN="smoke-token-$$-0123456789"
export DOCKER_GID="$(stat -c %g /var/run/docker.sock)"
# Required by docker-compose.yml interpolation even though the smoke override
# replaces the bind mounts with named volumes.
export WORKSPACE_DIR="$(mktemp -d)"
export HOME_DIR="$WORKSPACE_DIR/home"
mkdir -p "$HOME_DIR"

compose() {
  docker compose -p "$project" \
    -f docker-compose.yml -f docker-compose.smoke.yml "$@"
}

cleanup() {
  compose down -v --remove-orphans >/dev/null 2>&1 || true
  rm -rf "$WORKSPACE_DIR"
}
trap cleanup EXIT

fail() {
  echo "smoke: $*" >&2
  compose ps >&2 || true
  compose logs --no-color >&2 || true
  exit 1
}

status() { # path [token]
  compose exec -T \
    -e SMOKE_PATH="$1" -e SMOKE_AUTH="${2:-}" \
    claude-code-runner node -e '
      const headers = process.env.SMOKE_AUTH
        ? { authorization: `Bearer ${process.env.SMOKE_AUTH}` }
        : {};
      fetch(`http://127.0.0.1:${process.env.PORT}${process.env.SMOKE_PATH}`, { headers })
        .then((r) => process.stdout.write(String(r.status)))
        .catch(() => process.exit(1));
    '
}

health_ok() {
  compose exec -T claude-code-runner node -e '
    fetch(`http://127.0.0.1:${process.env.PORT}/api/health`)
      .then((r) => r.json())
      .then((j) => { if (!j.ok || j.activeSessions !== 0) process.exit(1); })
      .catch(() => process.exit(1));
  '
}

echo "smoke: $image on port $APP_PORT (project $project)"
compose up -d --wait --wait-timeout 120 || fail "the image did not become healthy"

# Auth: the health check is open, everything else needs the bearer token.
[ "$(status /api/health)" = "200" ] || fail "GET /api/health is not 200"
[ "$(status /api/sessions)" = "401" ] || fail "GET /api/sessions without a token is not 401"
[ "$(status /api/sessions "$SMOKE_TOKEN")" = "200" ] || fail "GET /api/sessions with the token is not 200"
[ "$(status /mcp)" = "401" ] || fail "GET /mcp without a token is not 401"
health_ok || fail "health is not {ok:true, activeSessions:0}"

# The built SPA and service worker are in the image, not mounted.
compose exec -T claude-code-runner node -e '
  fetch(`http://127.0.0.1:${process.env.PORT}/`).then(async (r) => {
    const body = await r.text();
    if (r.status !== 200 || !body.includes("id=\"root\"")) process.exit(1);
  }).catch(() => process.exit(1));
' || fail "GET / is not the built SPA"
[ "$(status /sw.js)" = "200" ] || fail "GET /sw.js is not 200"

# Runtime facts that a Dockerfile change can silently break.
compose exec -T claude-code-runner sh -ec '
  [ "$(id -u)" = 1000 ]
  claude --version >/dev/null
  opencode --version >/dev/null
  gh --version >/dev/null
  git --version >/dev/null
  docker compose version >/dev/null
  docker version --format "{{.Server.Version}}" >/dev/null
  test -s /home/node/.claude-code-runner/runner.db
' || fail "uid, CLIs, docker socket or runner.db is wrong"

# Migrations run before the server listens, so a restart must come back healthy
# on the same volume.
echo "smoke: restarting"
compose restart claude-code-runner >/dev/null
for _ in $(seq 1 60); do
  [ "$(status /api/health 2>/dev/null || true)" = "200" ] && break
  sleep 1
done
health_ok || fail "not healthy after restart"

# A graceful SIGTERM finishes well inside stop_grace_period; a hung process
# would be killed at 20s and this check would fail.
echo "smoke: stopping"
started=$(date +%s)
compose stop -t 20 claude-code-runner >/dev/null || fail "docker compose stop failed"
elapsed=$(( $(date +%s) - started ))
[ "$elapsed" -lt 20 ] || fail "stop took ${elapsed}s (grace period 20s); SIGTERM is not graceful"

echo "smoke: ok (stopped in ${elapsed}s)"
