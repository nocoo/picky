import { useCallback, useEffect, useRef, useState } from "react";
import type { DaySummary } from "../models/album.ts";
import { apiFetch, isAbortError } from "./api-client.ts";

export const DAY_ORGANIZED_EVENT = "picky:day-organized";

export function notifyDayOrganized(dayKey: string): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(DAY_ORGANIZED_EVENT, { detail: { dayKey } }));
}

interface DaysByKeysResponse {
  readonly days: Readonly<Record<string, DaySummary>>;
}

export type CloudDayLookupStatus = "loading" | "loaded" | "error";

const MAX_KEYS_PER_BATCH = 60;

/**
 * Dynamically hydrates cloud `DaySummary` story cards for any set of calendar `dayKeys`
 * currently visible in the local Apple Photos waterfall via `GET /api/days/by-keys`.
 * Tracks per-key request generations so stale out-of-order responses never overwrite fresh
 * refreshes, and exposes explicit loading/loaded/error status per day key.
 */
export function useCloudDaysByKeys(dayKeys: readonly string[]) {
  const [daysByKey, setDaysByKey] = useState<Readonly<Record<string, DaySummary>>>({});
  const [statusByKey, setStatusByKey] = useState<Readonly<Record<string, CloudDayLookupStatus>>>(
    {},
  );
  const fetchedKeysRef = useRef<Set<string>>(new Set());
  const inFlightKeysRef = useRef<Set<string>>(new Set());
  const keyGenRef = useRef<Map<string, number>>(new Map());
  const controllersRef = useRef<Set<AbortController>>(new Set());
  const mountedRef = useRef(true);

  const fetchBatch = useCallback(async (keysToFetch: readonly string[]) => {
    if (keysToFetch.length === 0) return;

    const assignedGen = new Map<string, number>();
    for (const k of keysToFetch) {
      const nextGen = (keyGenRef.current.get(k) ?? 0) + 1;
      keyGenRef.current.set(k, nextGen);
      assignedGen.set(k, nextGen);
      inFlightKeysRef.current.add(k);
    }

    if (mountedRef.current) {
      setStatusByKey((prev) => {
        const next = new Map<string, CloudDayLookupStatus>(Object.entries(prev));
        for (const k of keysToFetch) {
          if (!next.has(k) || next.get(k) === "error") {
            next.set(k, "loading");
          }
        }
        return Object.fromEntries(next);
      });
    }

    const controller = new AbortController();
    controllersRef.current.add(controller);

    try {
      for (let i = 0; i < keysToFetch.length; i += MAX_KEYS_PER_BATCH) {
        if (controller.signal.aborted) break;
        const slice = keysToFetch.slice(i, i + MAX_KEYS_PER_BATCH);
        const qs = new URLSearchParams({ keys: slice.join(",") });
        try {
          const res = await apiFetch<DaysByKeysResponse>(`/api/days/by-keys?${qs.toString()}`, {
            signal: controller.signal,
          });
          if (controller.signal.aborted || !mountedRef.current) return;

          const freshSlice = slice.filter((k) => keyGenRef.current.get(k) === assignedGen.get(k));
          if (freshSlice.length === 0) continue;

          for (const k of freshSlice) {
            fetchedKeysRef.current.add(k);
          }

          setDaysByKey((prev) => {
            let changed = false;
            const next = new Map<string, DaySummary>(Object.entries(prev));
            for (const k of freshSlice) {
              const incoming = res.days[k];
              if (incoming) {
                next.set(k, incoming);
                changed = true;
              } else if (next.has(k)) {
                next.delete(k);
                changed = true;
              }
            }
            return changed ? Object.fromEntries(next) : prev;
          });

          setStatusByKey((prev) => {
            const next = new Map<string, CloudDayLookupStatus>(Object.entries(prev));
            for (const k of freshSlice) {
              next.set(k, "loaded");
            }
            return Object.fromEntries(next);
          });
        } catch (err) {
          if (isAbortError(err)) return;
          if (!mountedRef.current) return;
          const freshSlice = slice.filter((k) => keyGenRef.current.get(k) === assignedGen.get(k));
          if (freshSlice.length > 0) {
            setStatusByKey((prev) => {
              const next = new Map<string, CloudDayLookupStatus>(Object.entries(prev));
              for (const k of freshSlice) {
                next.set(k, "error");
              }
              return Object.fromEntries(next);
            });
          }
        }
      }
    } finally {
      controllersRef.current.delete(controller);
      for (const k of keysToFetch) {
        if (keyGenRef.current.get(k) === assignedGen.get(k)) {
          inFlightKeysRef.current.delete(k);
        }
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    const controllers = controllersRef.current;
    return () => {
      mountedRef.current = false;
      for (const ctrl of controllers) {
        ctrl.abort();
      }
      controllers.clear();
    };
  }, []);

  const missingKeysSignature = dayKeys
    .filter(
      (k) =>
        !fetchedKeysRef.current.has(k) &&
        !inFlightKeysRef.current.has(k) &&
        statusByKey[k] !== "error",
    )
    .join(",");

  useEffect(() => {
    if (!missingKeysSignature) return;
    const keys = missingKeysSignature.split(",").filter(Boolean);
    void fetchBatch(keys);
  }, [fetchBatch, missingKeysSignature]);

  const refreshKeys = useCallback(
    (specificKeys?: readonly string[]) => {
      const target =
        specificKeys && specificKeys.length > 0
          ? Array.from(new Set(specificKeys))
          : Array.from(new Set([...dayKeys, ...fetchedKeysRef.current]));
      for (const k of target) {
        fetchedKeysRef.current.delete(k);
      }
      if (target.length > 0) {
        void fetchBatch(target);
      }
    },
    [dayKeys, fetchBatch],
  );

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOrganized = (evt: Event) => {
      const detail = (evt as CustomEvent<{ dayKey?: string }>).detail;
      if (detail?.dayKey) {
        refreshKeys([detail.dayKey]);
      } else {
        refreshKeys();
      }
    };
    window.addEventListener(DAY_ORGANIZED_EVENT, onOrganized);
    return () => window.removeEventListener(DAY_ORGANIZED_EVENT, onOrganized);
  }, [refreshKeys]);

  return { daysByKey, statusByKey, refreshKeys };
}
