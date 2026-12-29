import { useCallback, useEffect, useRef, useState } from "react";
import type {
  AlbumStats,
  DaySummary,
  DaysListResponse,
  OnThisDayResponse,
  SearchResponse,
  SyncPolicy,
} from "../models/album.ts";
import { apiFetch, isAbortError } from "./api-client.ts";

export type TimelinePolicyFilter = "all" | SyncPolicy;

const PAGE_SIZE = 60;

function getLocalMonthDay(): string {
  const now = new Date();
  const m = String(now.getMonth() + 1).padStart(2, "0");
  const d = String(now.getDate()).padStart(2, "0");
  return `${m}-${d}`;
}

export function useMemoriesTimeline() {
  const [days, setDays] = useState<readonly DaySummary[]>([]);
  const [loadedPolicy, setLoadedPolicy] = useState<TimelinePolicyFilter | null>(null);
  const [filteredTotalDays, setFilteredTotalDays] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [stats, setStats] = useState<AlbumStats | null>(null);
  const [onThisDay, setOnThisDay] = useState<OnThisDayResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [policyFilter, setPolicyFilter] = useState<TimelinePolicyFilter>("all");
  const [searchInput, setSearchInput] = useState("");
  const [searchLoading, setSearchLoading] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResult, setSearchResult] = useState<SearchResponse | null>(null);

  const timelineControllerRef = useRef<AbortController | null>(null);
  const timelineSeqRef = useRef(0);
  const failedModeRef = useRef<"reset" | "append" | null>(null);
  const daysLenRef = useRef(0);
  const loadedPolicyRef = useRef<TimelinePolicyFilter | null>(null);
  daysLenRef.current = days.length;
  loadedPolicyRef.current = loadedPolicy;

  const loadTimeline = useCallback(
    async (mode: "reset" | "append" = "reset") => {
      if (mode === "append" && loadedPolicyRef.current !== policyFilter) {
        return;
      }
      if (mode === "reset") {
        timelineControllerRef.current?.abort();
        // When switching policy filter, clear previous filter's items/pagination immediately so a
        // failed fetch can never let `loadMore` mix two different filters.
        if (loadedPolicyRef.current !== policyFilter) {
          setDays([]);
          setFilteredTotalDays(0);
          setHasMore(false);
          setLoadedPolicy(null);
          loadedPolicyRef.current = null;
          daysLenRef.current = 0;
        }
      }
      const controller = new AbortController();
      timelineControllerRef.current = controller;
      const seq = timelineSeqRef.current + 1;
      timelineSeqRef.current = seq;

      const offset = mode === "append" ? daysLenRef.current : 0;
      if (mode === "reset") {
        setLoading(true);
      } else {
        setLoadingMore(true);
      }
      setError(null);

      try {
        const params = new URLSearchParams({
          limit: String(PAGE_SIZE),
          offset: String(offset),
        });
        if (policyFilter !== "all") {
          params.set("sync_policy", policyFilter);
        }
        const localMd = getLocalMonthDay();

        if (mode === "reset") {
          const [daysRes, otdRes] = await Promise.all([
            apiFetch<DaysListResponse>(`/api/days?${params.toString()}`, {
              signal: controller.signal,
            }),
            apiFetch<OnThisDayResponse>(`/api/on-this-day?md=${encodeURIComponent(localMd)}`, {
              signal: controller.signal,
            }),
          ]);
          if (controller.signal.aborted || timelineSeqRef.current !== seq) return;
          failedModeRef.current = null;
          setDays(daysRes.days);
          setLoadedPolicy(policyFilter);
          loadedPolicyRef.current = policyFilter;
          setFilteredTotalDays(daysRes.filteredTotalDays ?? daysRes.days.length);
          setHasMore(daysRes.hasMore === true);
          setStats(daysRes.stats);
          setOnThisDay(otdRes);
        } else {
          const daysRes = await apiFetch<DaysListResponse>(`/api/days?${params.toString()}`, {
            signal: controller.signal,
          });
          if (controller.signal.aborted || timelineSeqRef.current !== seq) return;
          failedModeRef.current = null;
          setDays((prev) => {
            const seen = new Set(prev.map((d) => d.dayKey));
            const next = [...prev];
            for (const item of daysRes.days) {
              if (!seen.has(item.dayKey)) next.push(item);
            }
            return next;
          });
          setFilteredTotalDays(daysRes.filteredTotalDays ?? daysRes.days.length);
          setHasMore(daysRes.hasMore === true);
          setStats(daysRes.stats);
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || timelineSeqRef.current !== seq) {
          return;
        }
        failedModeRef.current = mode;
        setError(err instanceof Error ? err.message : "加载时光回忆失败");
      } finally {
        if (!controller.signal.aborted && timelineSeqRef.current === seq) {
          setLoading(false);
          setLoadingMore(false);
        }
      }
    },
    [policyFilter],
  );

  useEffect(() => {
    void loadTimeline("reset");
    return () => {
      timelineControllerRef.current?.abort();
    };
  }, [loadTimeline]);

  useEffect(() => {
    const trimmed = searchInput.trim();
    if (!trimmed) {
      setSearchResult(null);
      setSearchError(null);
      setSearchLoading(false);
      return;
    }

    const controller = new AbortController();
    const timer = setTimeout(() => {
      setSearchLoading(true);
      setSearchError(null);
      const params = new URLSearchParams({ q: trimmed });
      if (policyFilter !== "all") {
        params.set("sync_policy", policyFilter);
      }
      apiFetch<SearchResponse>(`/api/search?${params.toString()}`, {
        signal: controller.signal,
      })
        .then((res) => {
          if (!controller.signal.aborted) {
            setSearchResult(res);
          }
        })
        .catch((err: unknown) => {
          if (isAbortError(err) || controller.signal.aborted) return;
          setSearchError(err instanceof Error ? err.message : "全文搜索失败");
        })
        .finally(() => {
          if (!controller.signal.aborted) {
            setSearchLoading(false);
          }
        });
    }, 220);

    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [searchInput, policyFilter]);

  const canLoadMore =
    !loading && !loadingMore && !error && hasMore && loadedPolicy === policyFilter;

  const retryLoadMore = useCallback(() => {
    if (loading || loadingMore) return;
    const modeToRetry =
      failedModeRef.current ??
      (daysLenRef.current === 0 || loadedPolicyRef.current !== policyFilter ? "reset" : "append");
    if (modeToRetry === "append" && !hasMore) return;
    void loadTimeline(modeToRetry);
  }, [hasMore, loadTimeline, loading, loadingMore, policyFilter]);

  return {
    days,
    filteredTotalDays,
    hasMore: canLoadMore,
    stats,
    onThisDay,
    loading,
    loadingMore,
    error,
    policyFilter,
    setPolicyFilter,
    searchInput,
    setSearchInput,
    searchLoading,
    searchError,
    searchResult,
    refresh: () => void loadTimeline("reset"),
    loadMore: () => {
      if (canLoadMore) {
        void loadTimeline("append");
      }
    },
    retryLoadMore,
  };
}
