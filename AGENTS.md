# Picky

Hybrid-cloud photo album and burst-triage workbench: React + `@nocoo/basalt` SPA, Cloudflare Workers + D1/R2, and macOS Swift `PickyBridge.app`.
Docs: [README](README.md) · [Docs](docs/README.md) · [Arch](docs/07-system-architecture-and-auth.md) · [Changelog](CHANGELOG.md) · [Retrospective](Retrospective.md)

## Commands & Pitfalls

- Hooks: `bash scripts/setup-hooks.sh` enables `.githooks/*` (also wired via `prepare`).
- Dev: `set -a && source .env && set +a && bun run dev` serves `https://picky.dev.hexly.ai` (`7072`) against remote D1/R2.
- Bridge: `./bridge/Scripts/sign-bundle.sh` builds `arm64` release and Apple-signs `PickyBridge.app` (`7073`); never ad-hoc `-` sign.
- Tests: `bun run check`, `bun run test:unit`, `bun run test:worker`, `bun run test:api`, `bun run test:bridge`, `bun test tests/versioning.test.ts`.
- Versioning: `bun run version:check`, `bun run version:bump [patch|minor|major|X.Y.Z]`, `bun run push` (auto-bumps patch if needed).

## Invariants

- Root `package.json` owns `X.Y.Z`; `BridgeRouter.swift`, `sign-bundle.sh`, UI (`vX.Y.Z`), and `/api/live` stay synced.
- `.githooks/pre-push` auto-bumps patch on `main` whenever local version `<=` remote.
- Deletions move photos via PhotoKit to Recently Deleted; favorites, edited assets, and docs remain protected.
- External `/api/v1/memories/*` never leaks `display_name`; preserve raw `{{p:id}}` placeholders.
- Forbid `backdrop-blur` and `transform: scale(...)` in dense grids (`CalendarView`, `MasonryPhotoCard`); see [Retrospective](Retrospective.md).
- Keep tests isolated from prod D1/R2 and real PhotoKit; `PICKY_TEST_MODE=1` disables external calls.

## Quality Exceptions

Follows `system1-quality` locally; GitHub Actions CI is deferred until post-MVP sign-off. `L2 Runtime` is covered by `test:worker` and `test:api`.

## Skills

- UI: `system1-design-basalt`; docs: `system1-github-readme-md`, `system1-github-agents-md`.
- Releases & `/api/live`: `system1-github-versioning`, `system1-live`.

## Resources & Isolation

| Lane | Endpoint | Boundary |
| --- | --- | --- |
| Dev | `https://picky.dev.hexly.ai` (`7072`) | Remote D1/R2; never run tests here |
| Bridge | `https://picky-bridge.dev.hexly.ai` (`7073`) | Signed `PickyBridge.app`; `PICKY_TEST_MODE=1` in tests |
| Test | `127.0.0.1:17072` (`cf dev --mode test`) | Synthetic local D1/R2 (`picky-test`) |
| Prod | `https://picky.hexly.ai` | Access-protected; read-only unless authorized |
