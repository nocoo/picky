import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { DaysListResponse } from "../models/album.ts";
import { apiFetch, isAbortError } from "./api-client.ts";

export type MemoryApiEndpoint = "day" | "range" | "on-this-day" | "search";
export type AliasMode = "external" | "display";

type DateFieldKey = "dayKey" | "fromDate" | "toDate" | "monthDay";

/** Clamps `earliest` so the inclusive range `[from, latest]` never exceeds 90 calendar days. */
function clampRangeStartTo90Days(earliest: string, latest: string): string {
  const parts = latest.split("-").map(Number);
  const y = parts[0] ?? 2026;
  const m = parts[1] ?? 1;
  const d = parts[2] ?? 1;
  const minMs = Date.UTC(y, m - 1, d) - 89 * 86_400_000;
  const minDate = new Date(minMs);
  const minStr = `${minDate.getUTCFullYear()}-${String(minDate.getUTCMonth() + 1).padStart(2, "0")}-${String(minDate.getUTCDate()).padStart(2, "0")}`;
  return earliest < minStr ? minStr : earliest;
}

export function useMemoryApiExplorer() {
  const [endpoint, setEndpoint] = useState<MemoryApiEndpoint>("day");
  const [aliasMode, setAliasMode] = useState<AliasMode>("external");
  const [dayKey, setDayKeyState] = useState("2026-12-26");
  const [fromDate, setFromDateState] = useState("2026-12-01");
  const [toDate, setToDateState] = useState("2026-12-26");
  const [monthDay, setMonthDayState] = useState("12-26");
  const [searchQuery, setSearchQuery] = useState("餐厅");
  const [searchCategory, setSearchCategory] = useState("");
  const [searchCity, setSearchCity] = useState("");
  const [availableDays, setAvailableDays] = useState<readonly string[]>([]);

  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [responseJson, setResponseJson] = useState<string>("");
  const [responsePath, setResponsePath] = useState<string>("");
  const [statusMs, setStatusMs] = useState<number | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const dirtyFieldsRef = useRef<Set<DateFieldKey>>(new Set());

  const setDayKey = useCallback((val: string) => {
    dirtyFieldsRef.current.add("dayKey");
    setDayKeyState(val);
  }, []);
  const setFromDate = useCallback((val: string) => {
    dirtyFieldsRef.current.add("fromDate");
    setFromDateState(val);
  }, []);
  const setToDate = useCallback((val: string) => {
    dirtyFieldsRef.current.add("toDate");
    setToDateState(val);
  }, []);
  const setMonthDay = useCallback((val: string) => {
    dirtyFieldsRef.current.add("monthDay");
    setMonthDayState(val);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    apiFetch<DaysListResponse>("/api/days?limit=30", { signal: controller.signal })
      .then((res) => {
        if (controller.signal.aborted) return;
        const keys = res.days.map((d) => d.dayKey);
        setAvailableDays(keys);
        if (keys.length > 0) {
          const latest = keys[0] ?? "2026-12-26";
          const earliest = keys[keys.length - 1] ?? latest;
          const clampedFrom = clampRangeStartTo90Days(earliest, latest);
          if (!dirtyFieldsRef.current.has("dayKey")) setDayKeyState(latest);
          if (!dirtyFieldsRef.current.has("fromDate")) setFromDateState(clampedFrom);
          if (!dirtyFieldsRef.current.has("toDate")) setToDateState(latest);
          if (!dirtyFieldsRef.current.has("monthDay")) setMonthDayState(latest.slice(5));
        }
      })
      .catch(() => {
        // Keep sensible defaults if day list probe fails.
      });
    return () => controller.abort();
  }, []);

  const relativeEndpointPath = useMemo(() => {
    const params = new URLSearchParams({ alias_mode: aliasMode });
    switch (endpoint) {
      case "day":
        return `day/${encodeURIComponent(dayKey.trim())}?${params.toString()}`;
      case "range":
        params.set("from", fromDate.trim());
        params.set("to", toDate.trim());
        return `range?${params.toString()}`;
      case "on-this-day":
        params.set("md", monthDay.trim());
        return `on-this-day?${params.toString()}`;
      case "search":
        if (searchQuery.trim()) params.set("q", searchQuery.trim());
        if (searchCategory.trim()) params.set("category", searchCategory.trim());
        if (searchCity.trim()) params.set("city", searchCity.trim());
        return `search?${params.toString()}`;
    }
  }, [
    endpoint,
    aliasMode,
    dayKey,
    fromDate,
    toDate,
    monthDay,
    searchQuery,
    searchCategory,
    searchCity,
  ]);

  const curlCommand = useMemo(() => {
    const origin =
      typeof window !== "undefined" ? window.location.origin : "https://picky.hexly.ai";
    return `curl -sS -H "Authorization: Bearer $PICKY_MEMORY_API_KEY" \\\n  "${origin}/api/v1/memories/${relativeEndpointPath}"`;
  }, [relativeEndpointPath]);

  const executePreview = useCallback(
    async (targetPath = relativeEndpointPath) => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      const seq = seqRef.current + 1;
      seqRef.current = seq;

      setLoading(true);
      setError(null);
      setResponseJson("");
      setResponsePath("");
      setStatusMs(null);

      const t0 = performance.now();
      try {
        const data = await apiFetch<unknown>(`/api/memories-preview/${targetPath}`, {
          signal: controller.signal,
        });
        if (controller.signal.aborted || seqRef.current !== seq) return;
        setResponseJson(JSON.stringify(data, null, 2));
        setResponsePath(targetPath);
        setStatusMs(Math.round(performance.now() - t0));
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || seqRef.current !== seq) return;
        setError(err instanceof Error ? err.message : "预览调用失败");
        setResponseJson("");
        setResponsePath("");
        setStatusMs(null);
      } finally {
        if (!controller.signal.aborted && seqRef.current === seq) {
          setLoading(false);
        }
      }
    },
    [relativeEndpointPath],
  );

  useEffect(() => {
    void executePreview(relativeEndpointPath);
    return () => {
      controllerRef.current?.abort();
    };
  }, [executePreview, relativeEndpointPath]);

  return {
    endpoint,
    setEndpoint,
    aliasMode,
    setAliasMode,
    dayKey,
    setDayKey,
    fromDate,
    setFromDate,
    toDate,
    setToDate,
    monthDay,
    setMonthDay,
    searchQuery,
    setSearchQuery,
    searchCategory,
    setSearchCategory,
    searchCity,
    setSearchCity,
    availableDays,
    relativeEndpointPath,
    curlCommand,
    loading,
    error,
    responseJson: responsePath === relativeEndpointPath ? responseJson : "",
    statusMs: responsePath === relativeEndpointPath ? statusMs : null,
    executePreview: () => void executePreview(relativeEndpointPath),
  };
}
