import { afterEach, describe, expect, mock, spyOn, test } from "bun:test";
import { toast } from "@nocoo/basalt";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { useDayTheater } from "./useDayTheater.ts";
import { useMemoriesTimeline } from "./useMemoriesTimeline.ts";
import { useMemoryApiExplorer } from "./useMemoryApiExplorer.ts";
import { usePeopleDirectory } from "./usePeopleDirectory.ts";

describe("M4 ViewModel regression suite (R2-04, R2-07, R2-08, R2-10)", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  test("useMemoriesTimeline clears pagination on filter switch so a failed reset never lets loadMore mix filters (R2-04)", async () => {
    const requestedUrls: string[] = [];
    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      requestedUrls.push(url);
      if (url.includes("/api/on-this-day")) {
        return Response.json({ monthDay: "12-28", exactMatches: [], nearbyMatches: [] });
      }
      if (url.includes("sync_policy=none")) {
        return Response.json({ error: { code: "DB_DOWN", message: "503" } }, { status: 503 });
      }
      if (url.includes("/api/days")) {
        return Response.json({
          days: [
            {
              dayKey: "2026-12-27",
              monthDay: "12-27",
              photoCount: 1,
              pendingCurationCount: 0,
              syncPolicy: "hd_preview",
              placeSummary: null,
              cities: [],
              storyTitle: "Day A",
              storyBody: null,
              keyActivities: [],
              moodTags: [],
              storyModel: null,
              storyTier: "standard",
              storyGeneratedAt: null,
              triageStatus: "done",
              reviewedAt: null,
              highlights: [],
            },
          ],
          filteredTotalDays: 2,
          hasMore: true,
          stats: {
            totalDays: 2,
            totalPhotos: 2,
            pendingClusters: 0,
            stagedDeletes: 0,
            hdPreviewPhotos: 2,
            thumbOnlyPhotos: 0,
            localOnlyPhotos: 0,
          },
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useMemoriesTimeline());
    await waitFor(() => {
      expect(result.current.days.length).toBe(1);
      expect(result.current.hasMore).toBe(true);
    });

    // Switch filter -> 503 failure
    act(() => {
      result.current.setPolicyFilter("none");
    });

    await waitFor(() => {
      expect(result.current.error).toBe("503");
    });
    expect(result.current.days).toEqual([]);
    expect(result.current.hasMore).toBe(false);

    // Calling loadMore must be a complete no-op
    const countBefore = requestedUrls.length;
    act(() => {
      result.current.loadMore();
    });
    expect(requestedUrls.length).toBe(countBefore);
  });

  test("useDayTheater refreshes day detail even on 502 partial R2 purge commit so UI shows new D1 syncPolicy (R2-07)", async () => {
    let currentPolicy = "hd_preview";
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/sync-policy") && init?.method === "PATCH") {
        currentPolicy = "none";
        return Response.json(
          {
            dayKey: "2026-11-28",
            syncPolicy: "none",
            updatedPhotos: 2,
            purgedR2Keys: 0,
            remainingR2PurgeKeys: 2,
            r2PurgeFailed: true,
          },
          { status: 502 },
        );
      }
      if (url.endsWith("/api/days/2026-11-28")) {
        return Response.json({
          day: {
            dayKey: "2026-11-28",
            monthDay: "11-28",
            photoCount: 2,
            pendingCurationCount: 0,
            syncPolicy: currentPolicy,
            placeSummary: null,
            cities: [],
            storyTitle: "Day",
            storyBody: null,
            keyActivities: [],
            moodTags: [],
            storyModel: null,
            storyTier: "standard",
            storyGeneratedAt: null,
            triageStatus: "unstarted",
            reviewedAt: null,
            highlights: [],
          },
          scenes: [],
          unassignedPhotos: [],
          photos: [],
          burstClusters: [],
          navigation: { prevDayKey: null, nextDayKey: null },
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useDayTheater("2026-11-28"));
    await waitFor(() => {
      expect(result.current.detail?.day.syncPolicy).toBe("hd_preview");
    });

    await act(async () => {
      await result.current.updateSyncPolicy("none");
    });

    await waitFor(() => {
      expect(result.current.detail?.day.syncPolicy).toBe("none");
    });
  });

  test("usePeopleDirectory clears loading cleanly when PATCH cancels an in-flight GET refresh (R2-08)", async () => {
    let getCount = 0;
    globalThis.fetch = mock((input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.endsWith("/api/people") && (!init?.method || init.method === "GET")) {
        getCount += 1;
        if (getCount === 1) {
          return Promise.resolve(
            Response.json({
              people: [
                {
                  id: 1,
                  roleHint: "孩子",
                  displayName: null,
                  externalAlias: "孩子",
                  effectiveDisplayLabel: "孩子",
                  effectiveExternalLabel: "孩子",
                  relationship: "child",
                  photoCount: 2,
                  source: "role_placeholder",
                  createdAt: 1,
                  coverPhoto: null,
                  samplePhotos: [],
                },
              ],
            }),
          );
        }
        // Second GET (manual refresh) stays pending until aborted by PATCH
        return new Promise<Response>((_, reject) => {
          init?.signal?.addEventListener("abort", () => {
            reject(new DOMException("Aborted", "AbortError"));
          });
        });
      }
      if (url.endsWith("/api/people/1") && init?.method === "PATCH") {
        return Promise.resolve(
          Response.json({
            person: {
              id: 1,
              roleHint: "孩子",
              displayName: "小团子",
              externalAlias: "孩子",
              effectiveDisplayLabel: "小团子",
              effectiveExternalLabel: "孩子",
              relationship: "child",
              photoCount: 2,
              source: "role_placeholder",
              createdAt: 1,
            },
            ftsIndexed: 0,
            ftsRemaining: 2,
            ftsDeferred: true,
          }),
        );
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => usePeopleDirectory());
    await waitFor(() => {
      expect(result.current.loading).toBe(false);
      expect(result.current.people.length).toBe(1);
    });

    // Trigger manual refresh (leaves loading=true) then immediately PATCH
    act(() => {
      result.current.refresh();
    });
    expect(result.current.loading).toBe(true);

    const toastSpy = spyOn(toast, "success");
    try {
      await act(async () => {
        const ok = await result.current.updatePerson(1, { display_name: "小团子" });
        expect(ok).toBe(true);
      });

      expect(result.current.loading).toBe(false);
      expect(result.current.people[0]?.effectiveDisplayLabel).toBe("小团子");
      // Explicitly verify R2-09 background-sync toast messaging for ftsDeferred / ftsRemaining > 0
      expect(toastSpy).toHaveBeenCalledTimes(1);
      const options = toastSpy.mock.calls[0]?.[1] as { description?: string } | undefined;
      expect(options?.description).toContain("后台队列同步");
      expect(options?.description).toContain("待处理 2 条");
    } finally {
      toastSpy.mockRestore();
    }
  });

  test("useMemoryApiExplorer preserves user-edited dayKey during slow /api/days probe and clamps >90d range (R2-10)", async () => {
    const delayedDays: { resolve: ((res: Response) => void) | null } = { resolve: null };

    globalThis.fetch = mock((input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/days")) {
        return new Promise<Response>((resolve) => {
          delayedDays.resolve = resolve;
        });
      }
      if (url.includes("/api/memories-preview/")) {
        return Promise.resolve(Response.json({ apiVersion: "v1", ok: true }));
      }
      return Promise.resolve(Response.json({}, { status: 404 }));
    }) as unknown as typeof fetch;

    const { result } = renderHook(() => useMemoryApiExplorer());

    // User manually edits dayKey before /api/days resolves
    act(() => {
      result.current.setDayKey("2025-05-01");
    });

    // Now /api/days resolves spanning > 120 calendar days (2026-08-01 .. 2026-12-26)
    await act(async () => {
      delayedDays.resolve?.(
        Response.json({
          days: [{ dayKey: "2026-12-26" }, { dayKey: "2026-08-01" }],
          filteredTotalDays: 2,
          hasMore: false,
          stats: {
            totalDays: 2,
            totalPhotos: 2,
            pendingClusters: 0,
            stagedDeletes: 0,
            hdPreviewPhotos: 2,
            thumbOnlyPhotos: 0,
            localOnlyPhotos: 0,
          },
        }),
      );
    });

    // User-edited dayKey MUST remain intact; untouched fromDate is clamped to 90 inclusive days (2026-09-28..2026-12-26)
    expect(result.current.dayKey).toBe("2025-05-01");
    expect(result.current.toDate).toBe("2026-12-26");
    expect(result.current.fromDate).toBe("2026-09-28");
  });
});
