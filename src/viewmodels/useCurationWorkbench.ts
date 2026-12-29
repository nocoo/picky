import { toast } from "@nocoo/basalt";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  type CurationCluster,
  type CurationDraftSnapshot,
  type CurationQueueResponse,
  type CurationTab,
  type SubmitTriageDecisionsResponse,
  buildAiRecommendedKeepSelection,
  buildInitialKeepSelection,
  keepAllMembers,
  mergeKeepSelectionWithDraft,
  stageAllUnprotectedMembers,
  toggleMemberKeep,
} from "../models/curation.ts";
import { ApiError, apiFetch, isAbortError } from "./api-client.ts";

export interface CurationUndoEntry {
  readonly label: string;
  readonly clusterId?: string;
  readonly previousDecisions: readonly {
    readonly photo_id: string;
    readonly decision: "keep" | "stage_delete" | "pending";
    readonly base_version: number;
    readonly expected_version: number;
    readonly restore_decided_by: "ai" | "user";
  }[];
}

const EMPTY_CLUSTERS: readonly CurationCluster[] = [];

function normalizeUndoDecision(raw: string): "keep" | "stage_delete" | "pending" {
  if (raw === "keep" || raw === "stage_delete") return raw;
  return "pending";
}

function normalizeDecidedBy(raw: string | null | undefined): "ai" | "user" {
  return raw === "user" ? "user" : "ai";
}

/**
 * P1-3: Advances expected_version on the most recent preceding undo entry per photo_id ONLY when
 * causal continuity holds (`preceding.expected_version === popped.base_version`). If another device
 * wrote an intervening version between the two local operations, the older undo entry keeps its
 * original expected_version so the server CAS safely rejects with 409 VERSION_CONFLICT.
 */
export function advanceChainedUndoVersions(
  remainingStack: readonly CurationUndoEntry[],
  poppedEntry: CurationUndoEntry,
  updatedVersions: Readonly<Record<string, number>>,
): CurationUndoEntry[] {
  const poppedBaseByPhoto = new Map(
    poppedEntry.previousDecisions.map((d) => [d.photo_id, d.base_version]),
  );
  const inspectedPhotoIds = new Set<string>();
  const reversed: CurationUndoEntry[] = [];

  for (let i = remainingStack.length - 1; i >= 0; i -= 1) {
    const entry = remainingStack[i];
    if (!entry) continue;
    let mutated = false;
    const nextDecisions = entry.previousDecisions.map((d) => {
      if (inspectedPhotoIds.has(d.photo_id)) return d;
      const nextVer = updatedVersions[d.photo_id];
      const expectedPredecessor = poppedBaseByPhoto.get(d.photo_id);
      if (nextVer !== undefined && expectedPredecessor !== undefined) {
        inspectedPhotoIds.add(d.photo_id);
        if (d.expected_version === expectedPredecessor) {
          mutated = true;
          return { ...d, expected_version: nextVer };
        }
      }
      return d;
    });
    reversed.push(mutated ? { ...entry, previousDecisions: nextDecisions } : entry);
  }
  return reversed.reverse();
}

interface LoadQueueOptions {
  readonly preserveDraftClusterId?: string | null;
  readonly draft?: CurationDraftSnapshot;
}

export function useCurationWorkbench(dayFilter: string | null) {
  const [queue, setQueue] = useState<CurationQueueResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [topicLoadMoreErrors, setTopicLoadMoreErrors] = useState<
    Partial<Record<CurationTab, string>>
  >({});
  const [error, setError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<CurationTab>("clusters");
  const [activeClusterId, setActiveClusterId] = useState<string | null>(null);
  const [focusedIndex, setFocusedIndex] = useState(0);
  const [keepIds, setKeepIds] = useState<ReadonlySet<string>>(new Set());
  const [loupeEnabled, setLoupeEnabled] = useState(false);
  const [blinkActive, setBlinkActive] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [undoStack, setUndoStack] = useState<readonly CurationUndoEntry[]>([]);

  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const contextGenRef = useRef(0);
  const prevDayFilterRef = useRef<string | null>(dayFilter);
  const draftEditedIdsRef = useRef<Set<string>>(new Set());
  const draftBaseVersionsRef = useRef<Map<string, number>>(new Map());

  const syncClusterSelection = useCallback(
    (cluster: CurationCluster | undefined, opts?: LoadQueueOptions) => {
      if (!cluster) {
        setActiveClusterId(null);
        setFocusedIndex(0);
        setKeepIds(new Set());
        setLoupeEnabled(false);
        setBlinkActive(false);
        draftEditedIdsRef.current = new Set();
        draftBaseVersionsRef.current = new Map();
        return;
      }
      const nextBaseVersions = new Map(
        cluster.members.map((m) => [m.photoId, m.photo.decisionVersion ?? 1] as const),
      );
      const draft = opts?.preserveDraftClusterId === cluster.id ? opts.draft : undefined;
      setActiveClusterId(cluster.id);
      if (draft === undefined) {
        setFocusedIndex(0);
        setLoupeEnabled(false);
        setBlinkActive(false);
        setKeepIds(buildInitialKeepSelection(cluster));
        draftEditedIdsRef.current = new Set();
        draftBaseVersionsRef.current = nextBaseVersions;
        return;
      }
      const merged = mergeKeepSelectionWithDraft(cluster, draft);
      setKeepIds(merged.keepIds);
      draftEditedIdsRef.current = merged.remainingEditedIds;
      draftBaseVersionsRef.current = nextBaseVersions;
      if (merged.conflictedPhotoIds.length > 0) {
        toast.warning(
          `检测到其他设备更新了本组 ${merged.conflictedPhotoIds.length} 张照片的决策，已同步最新状态，请复核后再确认`,
        );
      } else if (merged.addedPhotoIds.length > 0) {
        toast.info(`本组新增了 ${merged.addedPhotoIds.length} 张照片，已按最新默认建议加载`);
      }
    },
    [],
  );

  const buildQueueUrl = useCallback(
    (extraParams?: Record<string, string | number>) => {
      const params = new URLSearchParams();
      if (dayFilter) params.set("day", dayFilter);
      if (extraParams) {
        for (const [k, v] of Object.entries(extraParams)) {
          params.set(k, String(v));
        }
      }
      const qs = params.toString();
      return qs ? `/api/curation/queue?${qs}` : "/api/curation/queue";
    },
    [dayFilter],
  );

  const loadQueue = useCallback(
    async (preferredClusterId?: string | null, opts?: LoadQueueOptions) => {
      controllerRef.current?.abort();
      const controller = new AbortController();
      controllerRef.current = controller;
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      const ctxGen = contextGenRef.current;

      setLoading(true);
      setError(null);
      setTopicLoadMoreErrors({});
      try {
        const data = await apiFetch<CurationQueueResponse>(buildQueueUrl(), {
          signal: controller.signal,
        });
        if (
          controller.signal.aborted ||
          seqRef.current !== seq ||
          contextGenRef.current !== ctxGen
        ) {
          return;
        }
        setQueue(data);
        const target =
          (preferredClusterId
            ? data.clusters.find((c) => c.id === preferredClusterId)
            : undefined) ?? data.clusters[0];
        syncClusterSelection(target, opts);
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          seqRef.current !== seq ||
          contextGenRef.current !== ctxGen
        ) {
          return;
        }
        setError(err instanceof Error ? err.message : "加载精选队列失败");
      } finally {
        if (
          !controller.signal.aborted &&
          seqRef.current === seq &&
          contextGenRef.current === ctxGen
        ) {
          setLoading(false);
        }
      }
    },
    [buildQueueUrl, syncClusterSelection],
  );

  useEffect(() => {
    if (prevDayFilterRef.current !== dayFilter) {
      prevDayFilterRef.current = dayFilter;
      contextGenRef.current += 1;
      // P3-1: Immediately clear stale day context so previous day's items cannot be acted upon
      // during load or after a failed fetch.
      setQueue(null);
      setActiveClusterId(null);
      setFocusedIndex(0);
      setKeepIds(new Set());
      setLoupeEnabled(false);
      setBlinkActive(false);
      setUndoStack([]);
      draftEditedIdsRef.current = new Set();
      draftBaseVersionsRef.current = new Map();
    }
    void loadQueue();
    return () => {
      controllerRef.current?.abort();
    };
  }, [dayFilter, loadQueue]);

  // P2-3: Offset pagination for clusters beyond the first 100
  const loadMoreClusters = useCallback(async () => {
    if (!queue || loadingMore || !queue.pagination?.hasMoreClusters) return;
    const ctxGen = contextGenRef.current;
    setLoadingMore(true);
    try {
      const next = await apiFetch<CurationQueueResponse>(
        buildQueueUrl({ cluster_offset: queue.clusters.length }),
      );
      if (contextGenRef.current !== ctxGen) return;
      setQueue((prev) => {
        if (!prev) return next;
        const existingIds = new Set(prev.clusters.map((c) => c.id));
        const appended = next.clusters.filter((c) => !existingIds.has(c.id));
        return {
          ...prev,
          clusters: [...prev.clusters, ...appended],
          pagination: {
            hasMoreClusters: next.pagination?.hasMoreClusters ?? false,
            hasMoreFood: prev.pagination?.hasMoreFood ?? false,
            hasMoreScreenshot: prev.pagination?.hasMoreScreenshot ?? false,
            hasMoreLowQuality: prev.pagination?.hasMoreLowQuality ?? false,
            hasMoreProtectedDocs: prev.pagination?.hasMoreProtectedDocs ?? false,
          },
        };
      });
    } catch (err) {
      toast.danger("加载更多连拍组失败", {
        description: err instanceof Error ? err.message : "请稍后重试",
      });
    } finally {
      setLoadingMore(false);
    }
  }, [buildQueueUrl, loadingMore, queue]);

  // P2-3: Offset pagination for topic buckets beyond the first 120
  const loadMoreTopic = useCallback(
    async (tab: Exclude<CurationTab, "clusters">) => {
      if (!queue || loadingMore) return;
      const currentList = queue.topics[tab];
      const hasMoreFlag =
        tab === "food"
          ? queue.pagination?.hasMoreFood
          : tab === "screenshot"
            ? queue.pagination?.hasMoreScreenshot
            : tab === "lowQuality"
              ? queue.pagination?.hasMoreLowQuality
              : queue.pagination?.hasMoreProtectedDocs;
      if (!hasMoreFlag) return;

      const ctxGen = contextGenRef.current;
      setLoadingMore(true);
      setTopicLoadMoreErrors((prev) =>
        prev[tab] === undefined ? prev : { ...prev, [tab]: undefined },
      );
      try {
        const next = await apiFetch<CurationQueueResponse>(
          buildQueueUrl({ topic_offset: currentList.length }),
        );
        if (contextGenRef.current !== ctxGen) return;
        setQueue((prev) => {
          if (!prev) return next;
          const prevList = prev.topics[tab];
          const existingIds = new Set(prevList.map((p) => p.localId));
          const appended = next.topics[tab].filter((p) => !existingIds.has(p.localId));
          return {
            ...prev,
            topics: {
              ...prev.topics,
              [tab]: [...prevList, ...appended],
            },
            pagination: {
              hasMoreClusters: prev.pagination?.hasMoreClusters ?? false,
              hasMoreFood:
                tab === "food"
                  ? (next.pagination?.hasMoreFood ?? false)
                  : (prev.pagination?.hasMoreFood ?? false),
              hasMoreScreenshot:
                tab === "screenshot"
                  ? (next.pagination?.hasMoreScreenshot ?? false)
                  : (prev.pagination?.hasMoreScreenshot ?? false),
              hasMoreLowQuality:
                tab === "lowQuality"
                  ? (next.pagination?.hasMoreLowQuality ?? false)
                  : (prev.pagination?.hasMoreLowQuality ?? false),
              hasMoreProtectedDocs:
                tab === "protectedDocs"
                  ? (next.pagination?.hasMoreProtectedDocs ?? false)
                  : (prev.pagination?.hasMoreProtectedDocs ?? false),
            },
          };
        });
      } catch (err) {
        const message = err instanceof Error ? err.message : "请稍后重试";
        if (contextGenRef.current === ctxGen) {
          setTopicLoadMoreErrors((prev) => ({ ...prev, [tab]: message }));
        }
        toast.danger("加载更多专题照片失败", {
          description: message,
        });
      } finally {
        setLoadingMore(false);
      }
    },
    [buildQueueUrl, loadingMore, queue],
  );

  const clusters = queue?.clusters ?? EMPTY_CLUSTERS;
  const activeClusterIndex = activeClusterId
    ? clusters.findIndex((c) => c.id === activeClusterId)
    : -1;
  const activeCluster =
    activeClusterIndex >= 0 ? clusters[activeClusterIndex] : (clusters[0] ?? null);

  const selectClusterByIndex = useCallback(
    (index: number) => {
      if (submitting) return;
      const target = clusters[index];
      if (target) {
        syncClusterSelection(target);
      }
    },
    [clusters, submitting, syncClusterSelection],
  );

  const toggleIndexKeep = useCallback(
    (idx: number) => {
      if (!activeCluster || submitting) return;
      const member = activeCluster.members[idx];
      if (!member) return;
      if (member.isProtected) {
        toast.info("该照片处于自动保护状态（收藏 / 已编辑 / 重要文档），不可移入待删。");
        return;
      }
      draftEditedIdsRef.current.add(member.photoId);
      setKeepIds((prev) => toggleMemberKeep(prev, member));
    },
    [activeCluster, submitting],
  );

  const markPhotoKeep = useCallback(
    (photoId: string) => {
      if (submitting) return;
      draftEditedIdsRef.current.add(photoId);
      setKeepIds((prev) => {
        const next = new Set(prev);
        next.add(photoId);
        return next;
      });
    },
    [submitting],
  );

  const markPhotoStageDelete = useCallback(
    (photoId: string, isProtected: boolean) => {
      if (submitting) return;
      if (isProtected) {
        toast.info("受保护照片不可移入待删队列。");
        return;
      }
      draftEditedIdsRef.current.add(photoId);
      setKeepIds((prev) => {
        const next = new Set(prev);
        next.delete(photoId);
        return next;
      });
    },
    [submitting],
  );

  const applyKeepAll = useCallback(() => {
    if (!activeCluster || submitting) return;
    for (const m of activeCluster.members) {
      if (!m.isProtected) draftEditedIdsRef.current.add(m.photoId);
    }
    setKeepIds(keepAllMembers(activeCluster));
  }, [activeCluster, submitting]);

  const applyStageAll = useCallback(() => {
    if (!activeCluster || submitting) return;
    for (const m of activeCluster.members) {
      if (!m.isProtected) draftEditedIdsRef.current.add(m.photoId);
    }
    setKeepIds(stageAllUnprotectedMembers(activeCluster));
  }, [activeCluster, submitting]);

  const resetToAiRecommended = useCallback(() => {
    if (!activeCluster || submitting) return;
    for (const m of activeCluster.members) {
      if (!m.isProtected) draftEditedIdsRef.current.add(m.photoId);
    }
    setKeepIds(buildAiRecommendedKeepSelection(activeCluster));
  }, [activeCluster, submitting]);

  const confirmCurrentCluster = useCallback(async () => {
    if (!activeCluster || submitting) return;
    const ctxGen = contextGenRef.current;
    const draftSnapshot: CurationDraftSnapshot = {
      keepIds: new Set(keepIds),
      editedIds: new Set(draftEditedIdsRef.current),
      baseVersions: new Map(draftBaseVersionsRef.current),
    };
    setSubmitting(true);
    try {
      // P0-2 + P1-4: Exclude protected members AND pass expected_version on every editable member
      // so stale pages cannot silently overwrite newer cross-device decisions.
      const editableMembers = activeCluster.members.filter((m) => !m.isProtected);
      const decisions = editableMembers.map((m) => ({
        photo_id: m.photoId,
        decision: (keepIds.has(m.photoId) ? "keep" : "stage_delete") as "keep" | "stage_delete",
        expected_version: m.photo.decisionVersion ?? 1,
      }));
      const protectedCount = activeCluster.members.length - editableMembers.length;
      const keepCount = protectedCount + decisions.filter((d) => d.decision === "keep").length;
      const stageCount = activeCluster.members.length - keepCount;

      const res = await apiFetch<SubmitTriageDecisionsResponse>("/api/triage/decisions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          cluster_id: activeCluster.id,
          cluster_status: "resolved",
          decisions,
        }),
      });

      if (contextGenRef.current !== ctxGen) return;

      const versions = res.versions ?? {};
      const previousDecisions = editableMembers.map((m) => ({
        photo_id: m.photoId,
        decision: normalizeUndoDecision(m.photo.decision),
        base_version: m.photo.decisionVersion ?? 1,
        expected_version: versions[m.photoId] ?? (m.photo.decisionVersion ?? 1) + 1,
        restore_decided_by: normalizeDecidedBy(m.photo.decidedBy),
      }));

      setUndoStack((prev) => [
        ...prev.slice(-19),
        {
          label: `${activeCluster.dayKey} 连拍组（保留 ${keepCount} · 待删 ${stageCount}）`,
          clusterId: activeCluster.id,
          previousDecisions,
        },
      ]);

      toast.success(`已完成本组审片：保留 ${keepCount} 张，暂存待删 ${stageCount} 张`);

      const nextClusterId =
        clusters[activeClusterIndex + 1]?.id ?? clusters[activeClusterIndex - 1]?.id ?? null;
      await loadQueue(nextClusterId);
    } catch (err) {
      if (contextGenRef.current !== ctxGen) return;
      if (err instanceof ApiError && err.status === 409) {
        toast.warning("检测到其他设备更新了本组照片状态，已刷新最新数据并保留未冲突的勾选草稿");
        await loadQueue(activeCluster.id, {
          preserveDraftClusterId: activeCluster.id,
          draft: draftSnapshot,
        });
      } else {
        toast.danger("提交审片决策失败", {
          description: err instanceof Error ? err.message : "请刷新后重试",
        });
      }
    } finally {
      setSubmitting(false);
    }
  }, [activeCluster, activeClusterIndex, clusters, keepIds, loadQueue, submitting]);

  const decideTopicPhoto = useCallback(
    async (
      photoId: string,
      previousDecision: string,
      previousDecidedBy: string | null,
      previousVersion: number,
      nextDecision: "keep" | "stage_delete" | "pending",
    ) => {
      if (submitting) return;
      const ctxGen = contextGenRef.current;
      setSubmitting(true);
      try {
        const res = await apiFetch<SubmitTriageDecisionsResponse>("/api/triage/decisions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            decisions: [
              {
                photo_id: photoId,
                decision: nextDecision,
                expected_version: previousVersion,
              },
            ],
          }),
        });
        if (contextGenRef.current !== ctxGen) return;

        const nextVersion = res.versions?.[photoId] ?? previousVersion + 1;
        setUndoStack((prev) => [
          ...prev.slice(-19),
          {
            label: nextDecision === "stage_delete" ? "单张加入待删" : "单张标记保留",
            previousDecisions: [
              {
                photo_id: photoId,
                decision: normalizeUndoDecision(previousDecision),
                base_version: previousVersion,
                expected_version: nextVersion,
                restore_decided_by: normalizeDecidedBy(previousDecidedBy),
              },
            ],
          },
        ]);
        toast.success(nextDecision === "stage_delete" ? "已暂存至待删队列" : "已标记保留");
        await loadQueue(activeClusterId);
      } catch (err) {
        if (contextGenRef.current !== ctxGen) return;
        if (err instanceof ApiError && err.status === 409) {
          toast.warning("该照片状态已在其他设备更新，已自动刷新最新状态");
          await loadQueue(activeClusterId);
        } else {
          toast.danger("更新照片决策失败", {
            description: err instanceof Error ? err.message : "请稍后重试",
          });
        }
      } finally {
        setSubmitting(false);
      }
    },
    [activeClusterId, loadQueue, submitting],
  );

  const toggleFavorite = useCallback(
    async (photoId: string, nextFavorite: boolean, expectedVersion: number) => {
      if (submitting) return;
      const ctxGen = contextGenRef.current;
      const nextKeepSnapshot = new Set(keepIds);
      if (nextFavorite) {
        nextKeepSnapshot.add(photoId);
      }
      const editedSnapshot = new Set(draftEditedIdsRef.current);
      const baseVersionsSnapshot = new Map(draftBaseVersionsRef.current);
      setSubmitting(true);
      try {
        await apiFetch(`/api/photos/${encodeURIComponent(photoId)}/favorite`, {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            is_favorite: nextFavorite,
            expected_version: expectedVersion,
          }),
        });
        if (contextGenRef.current !== ctxGen) return;

        if (nextFavorite) {
          setKeepIds(nextKeepSnapshot);
          toast.success("已收藏并自动保护，不可移入待删队列");
        } else {
          toast.info("已取消收藏保护");
        }
        await loadQueue(activeClusterId, {
          preserveDraftClusterId: activeClusterId,
          draft: {
            keepIds: nextKeepSnapshot,
            editedIds: editedSnapshot,
            baseVersions: baseVersionsSnapshot,
            selfUpdatedPhotoId: photoId,
          },
        });
      } catch (err) {
        if (contextGenRef.current !== ctxGen) return;
        if (err instanceof ApiError && err.status === 409) {
          toast.warning("该照片的收藏或保护状态已在其他设备更新，已自动刷新最新状态");
          await loadQueue(activeClusterId, {
            preserveDraftClusterId: activeClusterId,
            draft: {
              keepIds: nextKeepSnapshot,
              editedIds: editedSnapshot,
              baseVersions: baseVersionsSnapshot,
            },
          });
        } else {
          toast.danger("更新收藏状态失败", {
            description: err instanceof Error ? err.message : "请稍后重试",
          });
        }
      } finally {
        setSubmitting(false);
      }
    },
    [activeClusterId, keepIds, loadQueue, submitting],
  );

  const undoLastAction = useCallback(async () => {
    const last = undoStack[undoStack.length - 1];
    if (!last || submitting) return;
    const ctxGen = contextGenRef.current;
    setSubmitting(true);
    try {
      const res = await apiFetch<SubmitTriageDecisionsResponse>("/api/triage/decisions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...(last.clusterId ? { cluster_id: last.clusterId, cluster_status: "pending" } : {}),
          decisions: last.previousDecisions.map(
            ({ photo_id, decision, expected_version, restore_decided_by }) => ({
              photo_id,
              decision,
              expected_version,
              restore_decided_by,
            }),
          ),
        }),
      });
      if (contextGenRef.current !== ctxGen) return;

      const updatedVersions = res.versions ?? {};
      setUndoStack((prev) => advanceChainedUndoVersions(prev.slice(0, -1), last, updatedVersions));
      toast.info(`已撤销：${last.label}`);
      await loadQueue(last.clusterId ?? activeClusterId);
    } catch (err) {
      if (contextGenRef.current !== ctxGen) return;
      if (err instanceof ApiError && err.status === 409) {
        setUndoStack((prev) => prev.slice(0, -1));
        toast.warning("撤销已中止：部分照片已在其他设备更新或进入删除任务，已刷新最新状态");
        await loadQueue(activeClusterId);
      } else {
        toast.danger("撤销失败", {
          description:
            err instanceof Error ? err.message : "部分照片可能已进入待删任务，请先取消任务",
        });
      }
    } finally {
      setSubmitting(false);
    }
  }, [activeClusterId, loadQueue, submitting, undoStack]);

  return {
    queue,
    loading,
    loadingMore,
    topicLoadMoreErrors,
    error,
    activeTab,
    setActiveTab,
    clusters,
    activeCluster,
    activeClusterIndex: activeClusterIndex >= 0 ? activeClusterIndex : 0,
    selectClusterByIndex,
    focusedIndex,
    setFocusedIndex,
    keepIds,
    loupeEnabled,
    setLoupeEnabled,
    blinkActive,
    setBlinkActive,
    submitting,
    undoStack,
    toggleIndexKeep,
    markPhotoKeep,
    markPhotoStageDelete,
    applyKeepAll,
    applyStageAll,
    resetToAiRecommended,
    confirmCurrentCluster,
    decideTopicPhoto,
    toggleFavorite,
    undoLastAction,
    loadMoreClusters,
    loadMoreTopic,
    refresh: () => void loadQueue(activeClusterId),
  };
}
