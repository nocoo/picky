# Retrospective

## 2026-12-29: Calendar Month Compositor Blanking & Double-Fetch Flicker

- **What happened**: Switching the calendar from December (5 rows, mostly `in_progress`) to November (6 rows, mostly `unstarted`) or older months caused violent flicker and blank white compositor bands on macOS Chrome, repeating the same compositor failure pattern previously fixed in `MasonryPhotoCard`.
- **Root causes**:
  1. `CalendarView` re-introduced `backdrop-blur-[2px]` on two overlay badges per cell plus `transition-transform group-hover:scale-[1.04]` / `hover:scale-105` on cover images, spawning 40–60 simultaneous GPU compositor layers inside the scrolling `ContentIsland`.
  2. `useCalendarOverview` fired a throwaway cloud-only `/api/calendar` fetch while `sessionLoading` was still true, then aborted and wiped entries back to skeletons when Bridge finished probing; month switches also rendered one stale empty frame before `loading` flipped true.
  3. Background `reportBridgeMediaFailure()` health re-probes toggled `bridgeProbing` and replaced `bridgeHealth` object references on every `409 IN_CLOUD` asset, re-rendering all `PhotoFrame` consumers and risking false offline drops under an 800ms timeout.
- **Guardrails added**:
  - Never use `backdrop-blur` or `transform: scale(...)` inside dense multi-card photo grids (`CalendarView`, `MasonryPhotoCard`); assert absence in unit tests.
  - Gate cold-load Bridge-aware queries on `sessionLoading`, derive `effectiveLoading` synchronously from scope mismatch, and keep background `/health` re-probes silent with structural equality and a 2500ms timeout.
