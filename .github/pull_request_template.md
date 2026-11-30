## What and why

<!-- One paragraph. What changes, and what problem it solves. -->

Closes #

## Type

<!-- The PR title must be a Conventional Commit; the prefix drives the label,
     the version bump and the release notes. Tick the same type here. -->

- [ ] `feat` — new behaviour (minor release)
- [ ] `fix` — bug fix (patch release)
- [ ] `perf` — faster, same behaviour (patch release)
- [ ] `docs`, `chore`, `ci`, `refactor`, `test` — no release
- [ ] Breaking change (`!` or `BREAKING CHANGE:`; major release)

## Risk and rollback

<!-- What can break? How do we get back? Mention migrations, config and data. -->

## Deploy notes

- [ ] No migration
- [ ] Expand-only migration (the previous image still runs on the migrated DB)
- [ ] Migration is not expand-only — describe the rollback (`rollback --restore-db`)
- [ ] Config / `.env` change (name the variables, never the values)
- [ ] Compose change (the stage copy must be updated separately)
- [ ] Needs a restart or a longer idle window

## Definition of done

- [ ] `npm run typecheck`
- [ ] `npm run lint`
- [ ] `npm test`
- [ ] `npm run test:e2e` (UI or API behaviour changed)
- [ ] `scripts/image-smoke.sh` (Dockerfile or compose changed; once it exists)
- [ ] No secrets, tokens, IPs or stage hostnames in the diff
- [ ] The issue's acceptance criteria are covered
