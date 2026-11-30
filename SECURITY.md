# Security policy

## Supported versions

The latest GitHub Release (the `latest` image tag) and `main` receive security
fixes. Older tags are not supported; upgrade to the latest release.

## Reporting a vulnerability

Use GitHub's private vulnerability reporting:

<https://github.com/aformusatii/claude-code-runner/security/advisories/new>

Do not open a public issue, and do not put credentials, hostnames or exploit
details in a public issue or PR. Include the affected version, a minimal
reproduction and the impact. We aim to acknowledge within 3 business days and
to ship the fix in a patch release.

## What is in scope

- The API, MCP endpoint, web app, session engine and container image.
- Token/auth handling, path confinement under `WORKSPACE_ROOT`, the MCP origin
  allowlist, and the removal of runner tokens from Claude's environment
  (`apps/api/src/engine/child-env.ts`).

## Trust model (read before deploying)

- `API_TOKEN` is the only application authentication. Anyone who holds it can
  run agent sessions, and a session can run commands.
- The container mounts the host Docker socket. **That is root-equivalent on the
  host.** Run it on a machine and network you trust.
- Put the web app behind an authenticating proxy (SSO); do not publish the API
  or `/mcp` directly. `/mcp` is not meant for the public address.
- `.env` and `home/` hold credentials and are gitignored and dockerignored.
  Never commit or paste them.
- A session can read every project under `WORKSPACE_ROOT`. Do not point it at
  untrusted projects or feed it untrusted instructions.
