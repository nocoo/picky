import { toast } from "@nocoo/basalt";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DayDetailResponse, DaysListResponse, SyncPolicy } from "../models/album.ts";
import { formatSyncPolicyLabel } from "../models/album.ts";
import { ApiError, apiFetch, isAbortError } from "./api-client.ts";

interface PartialPurgeFailurePayload {
  readonly syncPolicy?: SyncPolicy;
  readonly r2PurgeFailed?: boolean;
  readonly remainingR2PurgeKeys?: number;
}

function isPartialPurgeFailure(details: unknown): details is PartialPurgeFailurePayload {
  return (
    typeof details === "object" &&
    details !== null &&
    (details as PartialPurgeFailurePayload).r2PurgeFailed === true
  );
}

export function useDayTheater(routeDayKey: string | undefined) {
  const [resolvedDayKey, setResolvedDayKey] = useState<string | null>(routeDayKey ?? null);
  const [detail, setDetail] = useState<DayDetailResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [updatingPolicy, setUpdatingPolicy] = useState(false);
  const [selectedPhotoId, setSelectedPhotoId] = useState<string | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const activeTargetRef = useRef<string | null>(routeDayKey ?? null);

  const fetchDay = useCallback(async (explicitKey: string | undefined, clearExisting: boolean) => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = seqRef.current + 1;
    seqRef.current = seq;

    setLoading(true);
    setError(null);
    if (clearExisting) {
      setDetail(null);
      setSelectedPhotoId(null);
    }

    try {
      let targetKey = explicitKey;
      if (!targetKey) {
        const list = await apiFetch<DaysListResponse>("/api/days?limit=1", {
          signal: controller.signal,
        });
        if (controller.signal.aborted || seqRef.current !== seq) return;
        targetKey = list.days[0]?.dayKey;
        if (!targetKey) {
          activeTargetRef.current = null;
          setResolvedDayKey(null);
          setDetail(null);
          setLoading(false);
          return;
        }
      }
      activeTargetRef.current = targetKey;
      setResolvedDayKey(targetKey);

      const dayData = await apiFetch<DayDetailResponse>(
        `/api/days/${encodeURIComponent(targetKey)}`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted || seqRef.current !== seq) return;
      setDetail(dayData);
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || seqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : "加载单日剧场失败");
    } finally {
      if (!controller.signal.aborted && seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    void fetchDay(routeDayKey, true);
    return () => {
      controllerRef.current?.abort();
    };
  }, [routeDayKey, fetchDay]);

  const reload = useCallback(async () => {
    await fetchDay(resolvedDayKey ?? routeDayKey, false);
  }, [fetchDay, resolvedDayKey, routeDayKey]);

  const updateSyncPolicy = useCallback(
    async (nextPolicy: SyncPolicy) => {
      const displayedDayKey = detail?.day.dayKey;
      if (
        !displayedDayKey ||
        displayedDayKey !== activeTargetRef.current ||
        loading ||
        updatingPolicy
      ) {
        return;
      }

      const mutationSeq = seqRef.current;
      setUpdatingPolicy(true);
      let shouldRefreshDisplayedDay = false;

      try {
        const res = await apiFetch<{
          dayKey: string;
          syncPolicy: SyncPolicy;
          purgedR2Keys: number;
        }>(`/api/days/${encodeURIComponent(displayedDayKey)}/sync-policy`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ sync_policy: nextPolicy }),
        });

        toast.success(`云端策略已切换为「${formatSyncPolicyLabel(res.syncPolicy)}」`, {
          description:
            res.purgedR2Keys > 0
              ? `已同步清理 ${res.purgedR2Keys} 个云端降级缓存对象。`
              : "策略已写入云端数据库，本机下次同步将按该档位执行。",
        });
        shouldRefreshDisplayedDay = true;
      } catch (err) {
        if (err instanceof ApiError && err.status === 502 && isPartialPurgeFailure(err.details)) {
          const savedLabel = formatSyncPolicyLabel(err.details.syncPolicy ?? nextPolicy);
          const rem = err.details.remainingR2PurgeKeys ?? 0;
          toast.warning(`云端策略已保存为「${savedLabel}」，但 R2 清理暂未完成`, {
            description:
              rem > 0
                ? `仍有 ${rem} 个云端缓存对象留在清理队列中，将在后续同步自动重试。`
                : "策略已在数据库生效，稍后将自动完成云端对象清理。",
          });
          shouldRefreshDisplayedDay = true;
        } else {
          toast.danger("更新云端策略失败", {
            description: err instanceof Error ? err.message : "请稍后重试",
          });
        }
      } finally {
        setUpdatingPolicy(false);
      }

      // Refresh day detail for BOTH full success AND 502 partial-commit so the UI never displays
      // a stale pre-downgrade syncPolicy or stale R2 keys after D1 already committed.
      if (
        shouldRefreshDisplayedDay &&
        activeTargetRef.current === displayedDayKey &&
        seqRef.current === mutationSeq
      ) {
        await fetchDay(displayedDayKey, false);
      }
    },
    [detail?.day.dayKey, loading, updatingPolicy, fetchDay],
  );

  return {
    resolvedDayKey,
    detail,
    loading,
    error,
    updatingPolicy,
    selectedPhotoId,
    setSelectedPhotoId,
    updateSyncPolicy,
    reload,
  };
}
