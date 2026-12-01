# syntax=docker/dockerfile:1

# ---------------------------------------------------------------------------
# Stage 1: install all dependencies and build the web app.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS build
WORKDIR /app

# Copy only the manifests first, so the `npm ci` layer is cached until a
# dependency actually changes.
COPY package.json package-lock.json ./
COPY packages/shared/package.json packages/shared/
COPY apps/api/package.json apps/api/
COPY apps/web/package.json apps/web/
# better-sqlite3 ships prebuilt binaries for linux-x64/arm64 (glibc), so no
# compiler toolchain is needed here (see "allowScripts" in package.json).
RUN npm ci --no-audit --no-fund

COPY . .
RUN npm run build \
 && npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 2: the runtime image. Production dependencies, the API source (Node
# runs the .ts files directly), migrations and the built web app.
# ---------------------------------------------------------------------------
FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530 AS runtime
ENV DEBIAN_FRONTEND=noninteractive

# Tools Claude Code reaches for while working on projects, plus an interactive
# shell for the owner. build-essential + python3 keep native project scripts
# working inside the container.
RUN apt-get update -y && \
    apt-get install -y --no-install-recommends \
        ca-certificates curl wget git gnupg openssh-client jq ripgrep less procps unzip zip \
        python3 python3-venv python3-pip build-essential && \
    rm -rf /var/lib/apt/lists/*

# Docker CLI + compose plugin (client only, talks to the mounted host socket)
# and GitHub CLI. The gh keyring is checked against GitHub's published key
# fingerprints. git uses gh for https://github.com credentials, so
# `gh auth login` (or GH_TOKEN) is enough for push.
RUN install -d -m 0755 /etc/apt/keyrings && \
    curl -fsSL https://download.docker.com/linux/debian/gpg -o /etc/apt/keyrings/docker.asc && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/debian bookworm stable" \
        > /etc/apt/sources.list.d/docker.list && \
    curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
        -o /etc/apt/keyrings/githubcli-archive-keyring.gpg && \
    chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg && \
    gpg --batch --show-keys --with-colons /etc/apt/keyrings/githubcli-archive-keyring.gpg | \
        awk -F: '/^pub:/ { want=1; next } want && /^fpr:/ { want=0; n++; \
            if ($10 != "2C6106201985B60E6C7AC87323F3D4EA75716059" && \
                $10 != "7F38BBB59D064DBCB3D84D725612B36462313325") bad=1 } \
            END { exit (bad || n == 0) }' && \
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
        > /etc/apt/sources.list.d/github-cli.list && \
    apt-get update -y && \
    apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin gh && \
    git config --system credential.https://github.com.helper "" && \
    git config --system --add credential.https://github.com.helper "!/usr/bin/gh auth git-credential" && \
    docker --version && docker compose version && gh --version && \
    rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    PORT=3000 \
    HOST=0.0.0.0 \
    HOME=/home/node \
    WORKSPACE_ROOT=/opt/workspace \
    DATA_DIR=/home/node/.claude-code-runner

WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/packages/shared/package.json ./packages/shared/
COPY --from=build /app/packages/shared/src ./packages/shared/src
COPY --from=build /app/apps/api/package.json ./apps/api/
COPY --from=build /app/apps/api/src ./apps/api/src
COPY --from=build /app/apps/api/drizzle ./apps/api/drizzle
COPY --from=build /app/apps/web/dist ./apps/web/dist
# The deploy tool ships inside the image, so a stage can run it without a
# checkout or a local Node. Only the runtime files; not the tests/tsconfig.
COPY --from=build /app/deploy/lib.ts /app/deploy/runner-deploy.ts /app/deploy/runner-deploy.sh ./deploy/

# The SDK ships the Claude Code binary for this platform as an optional
# dependency. Linking it as `claude` gives the owner `claude /login`,
# `claude setup-token` and a version that always matches the SDK.
RUN ln -s "$(ls -d /app/node_modules/@anthropic-ai/claude-agent-sdk-linux-*/claude | head -n1)" /usr/local/bin/claude && \
    claude --version && \
    mkdir -p /home/node/.claude-code-runner && \
    chown -R node:node /home/node/.claude-code-runner /app

# The OpenCode CLI, pinned so the runner's HTTP/SSE client matches exactly. Its
# own data/config live under DATA_DIR/opencode (the persistent home volume), set
# by the opencode harness's child env, so the owner's credentials persist and
# never leak into the image.
# The global installer writes into the runtime home while running as root.
RUN npm install -g @opencode/cli@2.3.0 --no-audit --no-fund --cache /tmp/opencode-npm-cache && \
    rm -rf /tmp/opencode-npm-cache && \
    chown -R node:node /home/node

USER node
RUN opencode --version

EXPOSE 3000

# --start-interval makes `docker compose up --wait` return in seconds instead
# of waiting a full interval after the first healthy probe.
HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --start-interval=2s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:' + process.env.PORT + '/api/health').then((r) => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"]

# server.ts applies pending migrations before it starts listening.
CMD ["node", "apps/api/src/server.ts"]
