# Changelog

All notable changes to Picky are documented in this file.

## v0.6.0

- Unified single version source in root `package.json` synced across Web UI, Worker `/api/live`, `PickyBridge` (`BridgeRouter.swift`), and `PickyBridge.app` bundle signing, with automatic patch bump on `main` pushes.
- Added bilingual `README.md` / `docs/README.en.md` and repository `AGENTS.md` following `system1` conventions.
- Added full-screen swipeable darkroom triage lightbox (`ImmersiveLightbox`) with trackpad gesture lock, zoom/pan, pure mode, and keyboard shortcuts across Organize, Photos, and Day Theater.
- Upgraded Photo Calendar to adaptive viewport height with 1–4 diverse photo collages per day, deterministic stylized empty-day placeholders, and aligned loading skeletons across all 9 routes.
- Upgraded Bridge GPS & weather enrichment to city/district caching backed by a local WAL SQLite database.
