<p align="center"><img src="../logo.png" width="128" alt="Picky logo" /></p>
<h1 align="center">Picky</h1>

<p align="center">Personal hybrid-cloud smart photo album, daily memory journal, and burst-triage workbench built on Apple Photos.</p>

<p align="center">
  <a href="../README.md">简体中文</a>
</p>

## What it does

Picky is a personal hybrid-cloud photo album and life-memory companion that keeps your local Apple Photos library (including iCloud Photos) as the single source of truth for original assets. Instead of duplicating hundreds of gigabytes of originals, it pairs a thin local macOS Swift bridge (`PickyBridge.app`) with a Cloudflare backend (Workers, D1, lightweight R2 previews, and Cloudflare Access) and a web workbench to turn everyday snapshots into searchable daily stories while triaging bursts and bad shots.

It is built for single-user or household self-use. At home on macOS, the browser streams 512px/1024px previews and originals directly from `PickyBridge`; away from home or offline, it falls back seamlessly to cloud R2 previews. Deletions are always confirmed locally and sent via PhotoKit to Apple Photos Recently Deleted (30-day recovery window).

## Features

- **Adaptive Photo Calendar**: Month and year views that fit viewport height cleanly, 1–4 diverse photo collages per day (burst deduplication and favorite priority), deterministic stylized placeholders for quiet days, and one-click jumps to the matching day in the waterfall.
- **Full-Library Photo Waterfall**: Day-grouped sections with dashed daily story strips, full aspect-ratio masonry cards, infinite scroll across the entire local library, and a full-screen swipeable triage lightbox with keyboard shortcuts.
- **Single-Screen AI Organize Workbench**: Combines Apple Vision feature distances, tiered multimodal models, and SQLite-cached GPS place names, sunrise/sunset, lunar/solar-term calendar, and daily weather to toggle keep/delete in place, group bursts, edit daily stories, and commit atomically to the cloud.
- **Daily Stories, Day Theater & People Directory**: Scene chapters, activity/mood tags, CJK FTS5 search, and On This Day memories; separates private display nicknames from desensitized external aliases so private names never leak through external APIs.
- **Burst Curation Darkroom & Safe Delete Queue**: Keyboard-driven culling with Blink Diff comparison, cross-device staged deletion with short-lived signed grants, automatic protection for favorites/edited/document assets, and one-shot PhotoKit deletion to Recently Deleted.
- **Day-Memory API**: Read-only `/api/v1/memories/*` endpoints plus an in-app inspector serving desensitized daily timelines and stories for downstream personal-data fusion.

## Usage

For daily local use, access the services through local Caddy HTTPS domains rather than raw `localhost:<port>` addresses:

- Web workbench: `https://picky.dev.hexly.ai`
- Local macOS bridge: `https://picky-bridge.dev.hexly.ai`

First-time setup requires building and signing `PickyBridge.app` on macOS with a Personal Team Apple ID and granting Apple Photos read/write permission. To browse cloud-synced previews and stories without the local Mac bridge, toggle simulated offline mode in the bottom-left footer or let the app fall back automatically when the bridge is unreachable.

## Development

Requires macOS 15+ (Apple Silicon `arm64` for the Swift bridge), Swift 6 toolchain, and Bun (exact version pinned in `packageManager` inside [package.json](../package.json)).

```bash
git clone https://github.com/nocoo/picky.git
cd picky
bun install --frozen-lockfile
bash scripts/setup-hooks.sh
```

Prepare a git-ignored `.env` at the repo root containing `PICKY_BRIDGE_KEY`, `PICKY_MEMORY_API_KEY`, `PICKY_BRIDGE_SECRET_ENC_KEY`, and optionally `PICKY_CF_ACCESS_AUD`:

```bash
# 1. Build, Apple-sign (never ad-hoc '-'), and launch local PickyBridge.app
./bridge/Scripts/sign-bundle.sh
set -a && source .env && set +a
open -n -g \
  --env PICKY_CLOUD_URL="https://picky.dev.hexly.ai" \
  --env PICKY_BRIDGE_KEY="${PICKY_BRIDGE_KEY}" \
  --env PICKY_BRIDGE_PUBLIC_URL="https://picky-bridge.dev.hexly.ai" \
  --env PICKY_BRIDGE_PORT="7073" \
  ./bridge/build/PickyBridge.app

# 2. Start local Web + Worker dev server (remote D1/R2, served via Caddy at picky.dev.hexly.ai)
bun run dev
```

Common development and versioning commands:

```bash
bun run check             # Format check + lint + frontend/worker/tests TypeScript checks
bun run build             # Build Cloudflare Workers production bundle
bun run version:check     # Verify package.json and BridgeRouter.swift versions match
bun run version:bump      # Bump version manually (patch / minor / major / X.Y.Z / --dry-run)
bun run push              # Auto-bump patch version (if not yet bumped) and push to origin
```

Repository layout:

| Directory | Contents |
| --- | --- |
| `src/` | React 19 + `@nocoo/basalt` frontend views, components, models, and viewmodels |
| `worker/` | Cloudflare Worker API routes, D1 migrations, and Worker integration tests |
| `bridge/` | macOS SwiftPM package (`PickyBridge` server, PhotoKit adapter, AI organizer, SQLite cache) |
| `scripts/` | Version sync, push helper, Git hook installer, and local dataset sync scripts |
| `docs/` | Numbered research, architecture, and cross-surface protocol documents |

## Tests

All automated test suites run strictly isolated from production D1/R2 and the real Apple Photos library:

| Layer | Command | Notes |
| --- | --- | --- |
| Static checks | `bun run check` | `bun fmt --check`, `bun lint --max-warnings=0`, and three `bun check` tsconfigs |
| Frontend unit | `bun run test:unit` | JSDOM tests under `src/` for views, viewmodels, calendar, and lightbox |
| Worker integration | `bun run test:worker` | Isolated Miniflare D1/R2 tests for routes, CAS, FTS5, and delete jobs |
| API E2E | `bun run test:api` | Isolated `cf dev --mode test` (port `17072`) end-to-end HTTP lifecycle |
| macOS Swift bridge | `bun run test:bridge` | `PICKY_TEST_MODE=1 swift test`, zero real PhotoKit or external network access |
| Versioning & hooks | `bun test tests/versioning.test.ts` | Verifies single-source version sync and `pre-push` auto-bump flow |

## Stack

| Layer | Technology & Role |
| --- | --- |
| Runtime & tooling | TypeScript, Bun (native fmt / lint / check / test), `cf` CLI |
| Frontend | React 19, React Router 8, Tailwind CSS v4, `@nocoo/basalt`, Vite 8 |
| Cloud backend | Cloudflare Workers, D1 (SQLite + FTS5), R2 private previews, Cloudflare Access |
| Local bridge | Swift 6 (SwiftPM, `arm64`), PhotoKit, Vision, Network.framework, SQLite |
| AI pipeline | Apple Vision feature prints, Gemini Decision 2 structured triage, local Magpie narrative models |

## Documentation

- [Documentation Index](README.md)
- [Overview, Competitive Analysis & Hybrid Architecture](01-overview-and-architecture.md)
- [Apple Photos & PhotoKit Research](02-photokit-and-apple-photos-research.md)
- [Hybrid AI Classification & Daily Storytelling](03-hybrid-ai-classification-and-storytelling.md)
- [Web Album, Life Timeline & Triage Workflow](04-web-album-and-triage-workflow.md)
- [Cloud D1/R2 Data Model & Day-Memory API](05-cloud-d1-r2-and-memory-api.md)
- [Phased Roadmap & Phase 1 Scope](06-roadmap-and-open-questions.md)
- [System Engineering Architecture & Cross-Surface Auth](07-system-architecture-and-auth.md)
- [Changelog](../CHANGELOG.md)
- [Repository Agent Handbook (AGENTS.md)](../AGENTS.md)
- [Retrospective](../Retrospective.md)

## License

[MIT](../LICENSE)
