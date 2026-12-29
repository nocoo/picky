import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useSearchParams } from "react-router";
import {
  type CalendarDayEntry,
  type CalendarViewMode,
  type CloudCalendarResponse,
  MAX_CALENDAR_YEAR,
  MIN_CALENDAR_YEAR,
  formatMonthKey,
  getTodayParts,
  mergeCalendarDayEntries,
  parseMonthKey,
  parseYearNumber,
  stepMonth,
  summarizeCalendarEntries,
} from "../models/calendar.ts";
import type { BridgeDayCalendarItem } from "../models/organize.ts";
import { useBridgeSession } from "./BridgeSessionContext.tsx";
import { apiFetch, isAbortError } from "./api-client.ts";
import { DAY_ORGANIZED_EVENT } from "./useCloudDaysByKeys.ts";

const EMPTY_ENTRIES: Readonly<Record<string, CalendarDayEntry>> = {};

interface LoadedCalendarSnapshot {
  readonly scopeKey: string;
  readonly entries: Readonly<Record<string, CalendarDayEntry>>;
}

export function useCalendarOverview() {
  const [searchParams, setSearchParams] = useSearchParams();
  const {
    sessionLoading,
    bridgeOnline,
    bridgeHealth,
    forceOfflinePreview,
    fetchBridgeCalendarScope,
  } = useBridgeSession();
  const awaitingInitialBridge = sessionLoading && !forceOfflinePreview;
  const canUseBridge = bridgeOnline && !forceOfflinePreview;
  const bridgeScopeKey = canUseBridge ? (bridgeHealth?.libraryId ?? "bridge") : "cloud";

  const [today, setToday] = useState(() => getTodayParts());

  const parsedMonth = parseMonthKey(searchParams.get("month"));
  const parsedYear = parseYearNumber(searchParams.get("year"));
  const mode: CalendarViewMode = searchParams.get("view") === "year" ? "year" : "month";
  const year = parsedMonth?.year ?? parsedYear ?? today.year;
  const month = parsedMonth?.month ?? today.month;

  const requestScopeKey =
    mode === "month" ? `month:${formatMonthKey(year, month)}` : `year:${year}`;
  const currentDataScopeKey = `${bridgeScopeKey}|${requestScopeKey}`;

  const [snapshot, setSnapshot] = useState<LoadedCalendarSnapshot | null>(null);
  const [availableYearsState, setAvailableYearsState] = useState<{
    readonly bridgeScopeKey: string;
    readonly years: readonly number[];
  }>({ bridgeScopeKey, years: [today.year] });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reloadNonce, setReloadNonce] = useState(0);

  const reqSeqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);

  useEffect(() => {
    const syncToday = () => {
      const fresh = getTodayParts();
      setToday((prev) => (prev.dayKey === fresh.dayKey ? prev : fresh));
    };
    window.addEventListener("focus", syncToday);
    document.addEventListener("visibilitychange", syncToday);
    return () => {
      window.removeEventListener("focus", syncToday);
      document.removeEventListener("visibilitychange", syncToday);
    };
  }, []);

  const canGoPrev =
    mode === "year"
      ? year > MIN_CALENDAR_YEAR
      : year > MIN_CALENDAR_YEAR || (year === MIN_CALENDAR_YEAR && month > 1);
  const canGoNext =
    mode === "year"
      ? year < MAX_CALENDAR_YEAR
      : year < MAX_CALENDAR_YEAR || (year === MAX_CALENDAR_YEAR && month < 12);

  const updateParams = useCallback(
    (nextMode: CalendarViewMode, nextYear: number, nextMonth: number) => {
      const clampedYear = Math.min(MAX_CALENDAR_YEAR, Math.max(MIN_CALENDAR_YEAR, nextYear));
      const clampedMonth = Math.min(12, Math.max(1, nextMonth));
      const next = new URLSearchParams();
      if (nextMode === "year") {
        next.set("view", "year");
        next.set("year", String(clampedYear));
      } else {
        next.set("month", formatMonthKey(clampedYear, clampedMonth));
      }
      setSearchParams(next, { replace: false });
    },
    [setSearchParams],
  );

  const setMode = useCallback(
    (nextMode: CalendarViewMode) => {
      updateParams(nextMode, year, month);
    },
    [month, updateParams, year],
  );

  const setYear = useCallback(
    (nextYear: number) => {
      updateParams(mode, nextYear, month);
    },
    [mode, month, updateParams],
  );

  const setMonth = useCallback(
    (nextMonth: number) => {
      updateParams("month", year, nextMonth);
    },
    [updateParams, year],
  );

  const openMonth = useCallback(
    (targetYear: number, targetMonth: number) => {
      updateParams("month", targetYear, targetMonth);
    },
    [updateParams],
  );

  const goPrev = useCallback(() => {
    if (!canGoPrev) return;
    if (mode === "year") {
      updateParams("year", year - 1, month);
    } else {
      const prev = stepMonth(year, month, -1);
      if (prev.year < MIN_CALENDAR_YEAR) return;
      updateParams("month", prev.year, prev.month);
    }
  }, [canGoPrev, mode, month, updateParams, year]);

  const goNext = useCallback(() => {
    if (!canGoNext) return;
    if (mode === "year") {
      updateParams("year", year + 1, month);
    } else {
      const next = stepMonth(year, month, 1);
      if (next.year > MAX_CALENDAR_YEAR) return;
      updateParams("month", next.year, next.month);
    }
  }, [canGoNext, mode, month, updateParams, year]);

  const goToday = useCallback(() => {
    const fresh = getTodayParts();
    setToday((prev) => (prev.dayKey === fresh.dayKey ? prev : fresh));
    updateParams(mode, fresh.year, fresh.month);
  }, [mode, updateParams]);

  const refresh = useCallback(() => {
    const fresh = getTodayParts();
    setToday((prev) => (prev.dayKey === fresh.dayKey ? prev : fresh));
    setReloadNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    const onOrganized = () => {
      setReloadNonce((n) => n + 1);
    };
    window.addEventListener(DAY_ORGANIZED_EVENT, onOrganized);
    return () => window.removeEventListener(DAY_ORGANIZED_EVENT, onOrganized);
  }, []);

  useEffect(() => {
    // Wait for initial /api/session + /health probe before querying so cold page loads don't
    // fire a throwaway cloud-only request and immediately abort/re-flash skeletons once Bridge connects.
    if (awaitingInitialBridge) {
      setLoading(true);
      return;
    }

    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = reqSeqRef.current + 1;
    reqSeqRef.current = seq;
    const scopeForRequest = currentDataScopeKey;

    setLoading(true);
    setError(null);

    const monthKey = formatMonthKey(year, month);
    const cloudUrl =
      mode === "month"
        ? `/api/calendar?month=${encodeURIComponent(monthKey)}`
        : `/api/calendar?year=${year}`;
    const bridgeScope = mode === "month" ? { month: monthKey } : { year };

    void (async () => {
      try {
        const cloudPromise = apiFetch<CloudCalendarResponse>(cloudUrl, {
          signal: controller.signal,
        })
          .then((res) => ({ ok: true as const, data: res }))
          .catch((err: unknown) => {
            if (isAbortError(err)) throw err;
            return {
              ok: false as const,
              message: err instanceof Error ? err.message : "云端日历加载失败",
            };
          });

        const bridgePromise = canUseBridge
          ? fetchBridgeCalendarScope(bridgeScope, controller.signal)
              .then((res) => ({ ok: true as const, data: res }))
              .catch((err: unknown) => {
                if (isAbortError(err)) throw err;
                return {
                  ok: false as const,
                  message: err instanceof Error ? err.message : "本机日历加载失败",
                };
              })
          : Promise.resolve(null);

        const [cloudRes, bridgeRes] = await Promise.all([cloudPromise, bridgePromise]);
        if (controller.signal.aborted || reqSeqRef.current !== seq) return;

        const bridgeItems: readonly BridgeDayCalendarItem[] =
          bridgeRes?.ok === true ? bridgeRes.data.items : [];
        const cloudDays = cloudRes.ok ? cloudRes.data.days : [];

        if (!cloudRes.ok && (!bridgeRes || !bridgeRes.ok)) {
          setSnapshot({ scopeKey: scopeForRequest, entries: EMPTY_ENTRIES });
          setError(bridgeRes && !bridgeRes.ok ? bridgeRes.message : cloudRes.message);
          return;
        }

        const merged = mergeCalendarDayEntries(
          bridgeItems,
          cloudDays,
          canUseBridge && bridgeRes?.ok === true,
        );
        setSnapshot({ scopeKey: scopeForRequest, entries: merged });

        const yearSet = new Set<number>([today.year, year]);
        if (cloudRes.ok) {
          for (const y of cloudRes.data.availableYears) yearSet.add(y);
        }
        if (bridgeRes?.ok && Array.isArray(bridgeRes.data.availableYears)) {
          for (const y of bridgeRes.data.availableYears) yearSet.add(y);
        }
        setAvailableYearsState({
          bridgeScopeKey,
          years: Array.from(yearSet).sort((a, b) => b - a),
        });

        if (!cloudRes.ok) {
          setError(`云端状态暂不可用：${cloudRes.message}`);
        } else if (bridgeRes && !bridgeRes.ok) {
          setError(`本机预览暂不可用：${bridgeRes.message}`);
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || reqSeqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : "加载日历失败");
      } finally {
        if (reqSeqRef.current === seq && !controller.signal.aborted) {
          setLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
    };
  }, [
    awaitingInitialBridge,
    bridgeScopeKey,
    canUseBridge,
    currentDataScopeKey,
    fetchBridgeCalendarScope,
    mode,
    month,
    reloadNonce,
    today.year,
    year,
  ]);

  const scopeMatches = snapshot?.scopeKey === currentDataScopeKey;
  const entries = scopeMatches ? snapshot.entries : EMPTY_ENTRIES;
  const effectiveLoading = awaitingInitialBridge || loading || !scopeMatches;
  const availableYears = useMemo(() => {
    const base =
      availableYearsState.bridgeScopeKey === bridgeScopeKey
        ? availableYearsState.years
        : [today.year];
    const set = new Set<number>([...base, today.year, year]);
    return Array.from(set).sort((a, b) => b - a);
  }, [availableYearsState, bridgeScopeKey, today.year, year]);

  const stats = useMemo(() => summarizeCalendarEntries(entries), [entries]);

  return {
    mode,
    year,
    month,
    todayKey: today.dayKey,
    entries,
    availableYears,
    stats,
    loading: effectiveLoading,
    error,
    canUseBridge,
    canGoPrev,
    canGoNext,
    setMode,
    setYear,
    setMonth,
    openMonth,
    goPrev,
    goNext,
    goToday,
    refresh,
  };
}
