import { toast } from "@nocoo/basalt";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  type ClaimDeleteJobResponse,
  type CompleteDeleteJobResponse,
  type CreateDeleteJobResponse,
  type DeleteJobRecord,
  MAX_DELETE_JOB_BATCH_SIZE,
  type ReconcileChallengeResponse,
  type StagedPhoto,
  type StagingResponse,
} from "../models/curation.ts";
import { useBridgeSession } from "./BridgeSessionContext.tsx";
import { ApiError, apiFetch, isAbortError } from "./api-client.ts";

const JOB_RECOVERY_KEY_PREFIX = "picky:delete-job-recovery:v2:";
const BRIDGE_DELETE_TIMEOUT_MS = 60_000;
const BRIDGE_STATUS_TIMEOUT_MS = 10_000;

/**
 * P0-2: Only explicit pre-PhotoKit Swift Bridge error codes (paired with X-Picky-Bridge: 1 + valid
 * JSON) trigger `abort_claimed` (which Worker strictly gates on `phase = 'claimed'`). Post-consume
 * PhotoKit failures carry a signed `completionProof` and submit via `/complete`. Proxy 502/503/504,
 * EXECUTION_IN_PROGRESS, timeout, and network errors always preserve the running lock!
 */
const PRE_EXECUTION_BRIDGE_ERROR_CODES = new Set([
  "UNAUTHORIZED",
  "BAD_REQUEST",
  "DEVICE_MISMATCH",
  "GRANT_EXPIRED",
  "INVALID_GRANT",
  "FULL_PHOTOS_ACCESS_REQUIRED",
  "LIBRARY_IDENTITY_UNAVAILABLE",
  "LIBRARY_MISMATCH",
  "PROTECTION_CHANGED",
  "BRIDGE_UPGRADE_REQUIRED",
  "CLOUD_VERIFIER_UNAVAILABLE",
  "CLOUD_CONSUME_UNREACHABLE",
]);

export interface StoredJobReceipt {
  readonly status: "completed" | "failed";
  readonly deviceId?: string;
  readonly executionNonce?: string;
  readonly executedAtMs?: number;
  readonly completionProof?: string;
  readonly deletedIds?: readonly string[];
  readonly skippedIds?: readonly string[];
  readonly errorMessage?: string;
  readonly needsReconcile?: boolean;
  readonly terminalConflictMessage?: string;
}

export interface StoredJobRecovery {
  readonly jobId: number;
  readonly claimIdempotencyKey: string;
  readonly executionToken?: string;
  readonly receipt?: StoredJobReceipt;
  readonly updatedAt: number;
}

function makeRecoveryKey(jobId: number): string {
  return `${JOB_RECOVERY_KEY_PREFIX}${jobId}`;
}

function recoveryRank(entry: StoredJobRecovery | undefined): number {
  if (!entry) return 0;
  if (entry.receipt?.terminalConflictMessage) return 4;
  if (entry.receipt !== undefined) return 3;
  if (entry.executionToken) return 2;
  return 1;
}

function parseStoredRecovery(raw: string | null): StoredJobRecovery | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<StoredJobRecovery>;
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.jobId === "number" &&
      typeof parsed.claimIdempotencyKey === "string"
    ) {
      return parsed as StoredJobRecovery;
    }
    return null;
  } catch {
    return null;
  }
}

function readStoredRecovery(jobId: number): StoredJobRecovery | null {
  try {
    return parseStoredRecovery(window.localStorage.getItem(makeRecoveryKey(jobId)));
  } catch {
    return null;
  }
}

// P3-1: Isolate JSON.parse/validation failures per key so a single corrupted localStorage entry
// NEVER aborts scanning valid recovery receipts for other delete jobs!
function readAllStoredRecoveries(): Map<number, StoredJobRecovery> {
  const map = new Map<number, StoredJobRecovery>();
  let length: number;
  try {
    length = window.localStorage.length;
  } catch {
    return map;
  }
  for (let i = 0; i < length; i += 1) {
    try {
      const key = window.localStorage.key(i);
      if (!key || !key.startsWith(JOB_RECOVERY_KEY_PREFIX)) continue;
      const entry = parseStoredRecovery(window.localStorage.getItem(key));
      if (entry) {
        map.set(entry.jobId, entry);
      }
    } catch {
      // Skip malformed/unreadable single entry and continue scanning remaining jobs.
    }
  }
  return map;
}

function pickMonotonicRecovery(
  current: StoredJobRecovery | undefined,
  incoming: StoredJobRecovery,
): StoredJobRecovery {
  if (!current) return incoming;
  const curRank = recoveryRank(current);
  const incRank = recoveryRank(incoming);
  if (incRank < curRank) {
    return current;
  }
  if (incRank === curRank && current.updatedAt > incoming.updatedAt) {
    return current;
  }
  return incoming;
}

function persistRecoveryEntry(entry: StoredJobRecovery): boolean {
  try {
    window.localStorage.setItem(makeRecoveryKey(entry.jobId), JSON.stringify(entry));
    return true;
  } catch {
    return false;
  }
}

function deleteRecoveryEntry(jobId: number): void {
  try {
    window.localStorage.removeItem(makeRecoveryKey(jobId));
  } catch {
    // Ignore storage removal errors.
  }
}

type SubmitReceiptOutcome =
  | { readonly kind: "synced"; readonly response: CompleteDeleteJobResponse }
  | { readonly kind: "already_finalized" }
  | { readonly kind: "needs_reconcile"; readonly message: string }
  | { readonly kind: "retryable_error"; readonly message: string }
  | { readonly kind: "terminal_conflict"; readonly message: string };

export function useStagingQueue() {
  const { session, bridgeOnline, bridgeHealth, forceOfflinePreview, refreshBridgeStatus } =
    useBridgeSession();
  const [data, setData] = useState<StagingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false);
  const [loadMoreHistoryError, setLoadMoreHistoryError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // P2-5: Keep an in-memory map synced with per-job localStorage keys so storage failures
  // never lose receipts and multiple tabs never overwrite each other's array.
  const recoveryMapRef = useRef<Map<number, StoredJobRecovery>>(readAllStoredRecoveries());
  const [recoveryVersion, setRecoveryVersion] = useState(0);
  const [pendingReceipts, setPendingReceipts] = useState<readonly StoredJobRecovery[]>(() =>
    Array.from(recoveryMapRef.current.values()).filter((r) => r.receipt !== undefined),
  );

  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const syncPendingReceiptState = useCallback(() => {
    const merged = new Map(recoveryMapRef.current);
    for (const [id, entry] of readAllStoredRecoveries()) {
      merged.set(id, pickMonotonicRecovery(merged.get(id), entry));
    }
    recoveryMapRef.current = merged;
    setRecoveryVersion((v) => v + 1);
    setPendingReceipts(Array.from(merged.values()).filter((r) => r.receipt !== undefined));
  }, []);

  // P2-6: Read latest persisted state for this job before writing and NEVER allow a lower-phase
  // record (e.g. a stale tab's claim start) to overwrite an existing signed receipt!
  const saveRecovery = useCallback((entry: StoredJobRecovery): boolean => {
    const latestDisk = readStoredRecovery(entry.jobId) ?? undefined;
    const latestMem = recoveryMapRef.current.get(entry.jobId);
    const highestExisting = latestDisk ? pickMonotonicRecovery(latestMem, latestDisk) : latestMem;
    const winner = pickMonotonicRecovery(highestExisting, entry);
    recoveryMapRef.current.set(winner.jobId, winner);
    const persisted = winner === entry ? persistRecoveryEntry(winner) : true;
    setRecoveryVersion((v) => v + 1);
    setPendingReceipts(
      Array.from(recoveryMapRef.current.values()).filter((r) => r.receipt !== undefined),
    );
    return persisted;
  }, []);

  const clearRecovery = useCallback((jobId: number) => {
    recoveryMapRef.current.delete(jobId);
    deleteRecoveryEntry(jobId);
    setRecoveryVersion((v) => v + 1);
    setPendingReceipts(
      Array.from(recoveryMapRef.current.values()).filter((r) => r.receipt !== undefined),
    );
  }, []);

  const loadStaging = useCallback(async () => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    const seq = seqRef.current + 1;
    seqRef.current = seq;

    setLoading(true);
    setError(null);
    setLoadMoreHistoryError(null);
    try {
      const res = await apiFetch<StagingResponse>("/api/staging", { signal: controller.signal });
      if (!controller.signal.aborted && seqRef.current === seq) {
        setData(res);
        // P2-3: Promote any `needsReconcile` local receipt whose job is no longer active on the
        // server (e.g. another device already reconciled it) into dismissible terminal conflict!
        const activeJobIds = new Set(
          res.deleteJobs
            .filter((j) => j.status === "queued" || j.status === "running")
            .map((j) => j.id),
        );
        let promoted = false;
        for (const [id, entry] of recoveryMapRef.current.entries()) {
          if (entry.receipt?.needsReconcile && !activeJobIds.has(id)) {
            const finishedJob = res.deleteJobs.find((j) => j.id === id);
            const updated: StoredJobRecovery = {
              ...entry,
              receipt: {
                ...entry.receipt,
                needsReconcile: false,
                terminalConflictMessage: finishedJob
                  ? `该任务已在其他设备完成结算（当前状态：${finishedJob.status}）`
                  : "该任务已在云端结束，请核对历史记录后清除本地缓存",
              },
              updatedAt: Date.now(),
            };
            recoveryMapRef.current.set(id, updated);
            persistRecoveryEntry(updated);
            promoted = true;
          }
        }
        if (promoted) {
          setRecoveryVersion((v) => v + 1);
          setPendingReceipts(
            Array.from(recoveryMapRef.current.values()).filter((r) => r.receipt !== undefined),
          );
        }
      }
    } catch (err) {
      if (isAbortError(err) || controller.signal.aborted || seqRef.current !== seq) return;
      setError(err instanceof Error ? err.message : "加载待删队列失败");
    } finally {
      if (!controller.signal.aborted && seqRef.current === seq) {
        setLoading(false);
      }
    }
  }, []);

  // P1-3: Strict classification by error code so conflicts/auth/transient errors NEVER drop
  // receipts or falsely report sync success.
  const submitPersistedReceipt = useCallback(
    async (entry: StoredJobRecovery): Promise<SubmitReceiptOutcome> => {
      const receipt = entry.receipt;
      const executionToken = entry.executionToken;
      if (
        !receipt ||
        !executionToken ||
        !receipt.deviceId ||
        !receipt.executionNonce ||
        typeof receipt.executedAtMs !== "number" ||
        !receipt.completionProof
      ) {
        saveRecovery({
          ...entry,
          receipt: {
            ...(receipt ?? { status: "failed" }),
            needsReconcile: false,
            terminalConflictMessage:
              "缺少本机执行证明（execution_nonce / executed_at_ms / completion_proof），请核验终态或对账",
          },
          updatedAt: Date.now(),
        });
        return { kind: "terminal_conflict", message: "缺少本机执行证明，请使用对账功能" };
      }

      const persisted = saveRecovery(entry);
      if (!persisted) {
        toast.warning("浏览器本地存储不可用，删除回执已暂存在当前页面内存，请勿关闭页面并点击重试");
      }

      try {
        const body =
          receipt.status === "completed"
            ? {
                execution_token: executionToken,
                execution_nonce: receipt.executionNonce,
                device_id: receipt.deviceId,
                executed_at_ms: receipt.executedAtMs,
                completion_proof: receipt.completionProof,
                status: "completed",
                deleted_ids: receipt.deletedIds ?? [],
                skipped_ids: receipt.skippedIds ?? [],
              }
            : {
                execution_token: executionToken,
                execution_nonce: receipt.executionNonce,
                device_id: receipt.deviceId,
                executed_at_ms: receipt.executedAtMs,
                completion_proof: receipt.completionProof,
                status: "failed",
                error_message: receipt.errorMessage ?? "删除任务未能完成",
              };

        const res = await apiFetch<CompleteDeleteJobResponse>(
          `/api/delete-jobs/${entry.jobId}/complete`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          },
        );
        clearRecovery(entry.jobId);
        return { kind: "synced", response: res };
      } catch (err) {
        if (err instanceof ApiError) {
          if (err.status === 409 && err.code === "ALREADY_FINALIZED") {
            clearRecovery(entry.jobId);
            return { kind: "already_finalized" };
          }
          if (err.status === 409 && (err.code === "PROTECTED_PHOTO" || err.code === "CONFLICT")) {
            saveRecovery({
              ...entry,
              receipt: { ...receipt, needsReconcile: true },
              updatedAt: Date.now(),
            });
            return { kind: "needs_reconcile", message: err.message };
          }
          if (err.status === 401 || err.status === 403 || err.status >= 500 || err.status === 429) {
            return { kind: "retryable_error", message: err.message };
          }
          // P2-2: 404 or 409 INVALID_JOB_STATE / INVALID_EXECUTION_TOKEN: persist as terminal conflict
          // so user can inspect server state and explicitly dismiss rather than getting stuck forever.
          saveRecovery({
            ...entry,
            receipt: { ...receipt, terminalConflictMessage: err.message },
            updatedAt: Date.now(),
          });
          return { kind: "terminal_conflict", message: err.message };
        }
        return {
          kind: "retryable_error",
          message: err instanceof Error ? err.message : "网络连接失败",
        };
      }
    },
    [clearRecovery, saveRecovery],
  );

  const flushPendingReceipts = useCallback(
    async (silent = false) => {
      syncPendingReceiptState();
      const candidates = Array.from(recoveryMapRef.current.values()).filter(
        (r) =>
          r.receipt !== undefined &&
          !r.receipt.needsReconcile &&
          !r.receipt.terminalConflictMessage,
      );
      if (candidates.length === 0) return;

      let syncedCount = 0;
      let needsReconcileCount = 0;
      let terminalConflictCount = 0;
      let retryableCount = 0;

      for (const entry of candidates) {
        const outcome = await submitPersistedReceipt(entry);
        if (outcome.kind === "synced" || outcome.kind === "already_finalized") {
          syncedCount += 1;
        } else if (outcome.kind === "needs_reconcile") {
          needsReconcileCount += 1;
        } else if (outcome.kind === "terminal_conflict") {
          terminalConflictCount += 1;
        } else {
          retryableCount += 1;
        }
      }

      if (syncedCount > 0) {
        if (!silent) {
          toast.success(`已成功补传 ${syncedCount} 条本地暂存的删除回执`);
        }
        await loadStaging();
      }
      if (needsReconcileCount > 0 && !silent) {
        toast.danger(
          `有 ${needsReconcileCount} 条回执存在保护状态冲突，请在对应任务点击「查询本机结果 / 对账」完成对账`,
        );
      } else if (terminalConflictCount > 0 && !silent) {
        toast.warning(
          `有 ${terminalConflictCount} 条回执与云端终态不一致，请核对历史记录后确认清除`,
        );
      } else if (retryableCount > 0 && !silent) {
        toast.warning(`仍有 ${retryableCount} 条删除回执未能同步云端，已继续保留在本地等待重试`);
      }
    },
    [loadStaging, submitPersistedReceipt, syncPendingReceiptState],
  );

  useEffect(() => {
    void loadStaging();
    void flushPendingReceipts(true);
    return () => {
      controllerRef.current?.abort();
    };
  }, [flushPendingReceipts, loadStaging]);

  // P2-3: Load additional history delete jobs via history_offset
  const loadMoreHistory = useCallback(async () => {
    if (!data || loadingMoreHistory || !data.pagination?.hasMoreHistory) return;
    const currentHistoryCount = data.deleteJobs.filter(
      (j) => j.status !== "queued" && j.status !== "running",
    ).length;
    setLoadingMoreHistory(true);
    setLoadMoreHistoryError(null);
    try {
      const next = await apiFetch<StagingResponse>(
        `/api/staging?history_offset=${currentHistoryCount}`,
      );
      setData((prev) => {
        if (!prev) return next;
        const existingIds = new Set(prev.deleteJobs.map((j) => j.id));
        const appended = next.deleteJobs.filter((j) => !existingIds.has(j.id));
        return {
          ...prev,
          deleteJobs: [...prev.deleteJobs, ...appended],
          pagination: next.pagination ?? prev.pagination,
        };
      });
    } catch (err) {
      const message = err instanceof Error ? err.message : "请稍后重试";
      setLoadMoreHistoryError(message);
      toast.danger("加载更多删除历史失败", {
        description: message,
      });
    } finally {
      setLoadingMoreHistory(false);
    }
  }, [data, loadingMoreHistory]);

  const executablePhotos = useMemo(
    () =>
      (data?.stagedPhotos ?? []).filter(
        (p) =>
          !p.isProtected &&
          p.assetStatus === "active" &&
          p.deleteJobId === null &&
          typeof p.sourceLibraryId === "string" &&
          p.sourceLibraryId.length > 0,
      ),
    [data?.stagedPhotos],
  );

  // P2-1: Partition unassigned executable photos strictly by source Apple Photos library so
  // multi-library staging queues never submit mixed-library batches!
  const libraryBuckets = useMemo(() => {
    const map = new Map<string, StagedPhoto[]>();
    for (const photo of executablePhotos) {
      const lib = photo.sourceLibraryId;
      if (!lib) continue;
      const list = map.get(lib) ?? [];
      list.push(photo);
      map.set(lib, list);
    }
    return Array.from(map.entries()).map(([libraryId, photos]) => ({
      libraryId,
      photos,
    }));
  }, [executablePhotos]);

  const activeLibraryId = useMemo(() => {
    if (selectedLibraryId && libraryBuckets.some((b) => b.libraryId === selectedLibraryId)) {
      return selectedLibraryId;
    }
    if (
      bridgeHealth?.libraryId &&
      libraryBuckets.some((b) => b.libraryId === bridgeHealth.libraryId)
    ) {
      return bridgeHealth.libraryId;
    }
    return libraryBuckets[0]?.libraryId ?? null;
  }, [bridgeHealth?.libraryId, libraryBuckets, selectedLibraryId]);

  const activeLibraryPhotos = useMemo(
    () => libraryBuckets.find((b) => b.libraryId === activeLibraryId)?.photos ?? [],
    [activeLibraryId, libraryBuckets],
  );

  const nextBatchPhotoIds = useMemo(
    () => activeLibraryPhotos.slice(0, MAX_DELETE_JOB_BATCH_SIZE).map((p) => p.localId),
    [activeLibraryPhotos],
  );

  // P1-4: Pass expected_version when restoring single photo or batch restoring
  const restorePhoto = useCallback(
    async (photo: Pick<StagedPhoto, "localId" | "decisionVersion">) => {
      if (busyAction) return;
      setBusyAction(`restore:${photo.localId}`);
      try {
        await apiFetch("/api/triage/decisions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            decisions: [
              {
                photo_id: photo.localId,
                decision: "keep",
                expected_version: photo.decisionVersion ?? 1,
              },
            ],
          }),
        });
        toast.success("已移出待删队列并标记保留");
        await loadStaging();
      } catch (err) {
        toast.danger("恢复照片失败", {
          description: err instanceof Error ? err.message : "请刷新后重试",
        });
        await loadStaging();
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, loadStaging],
  );

  const restoreAllUnassigned = useCallback(async () => {
    if (busyAction || !data) return;
    const unassigned = data.stagedPhotos.filter(
      (p) => p.deleteJobId === null && p.decision !== "protected" && p.assetStatus === "active",
    );
    if (unassigned.length === 0) return;

    setBusyAction("restore-all");
    try {
      for (let i = 0; i < unassigned.length; i += 200) {
        const chunk = unassigned.slice(i, i + 200);
        await apiFetch("/api/triage/decisions", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            decisions: chunk.map((p) => ({
              photo_id: p.localId,
              decision: "keep",
              expected_version: p.decisionVersion ?? 1,
            })),
          }),
        });
      }
      toast.success(`已将 ${unassigned.length} 张照片全部恢复为保留`);
      await loadStaging();
    } catch (err) {
      toast.danger("批量恢复失败", {
        description: err instanceof Error ? err.message : "部分照片状态可能已变化，请刷新后重试",
      });
      await loadStaging();
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, data, loadStaging]);

  const queueForMacLater = useCallback(
    async (explicitPhotoIds?: readonly string[]) => {
      if (busyAction) return;
      const targetIds = explicitPhotoIds ?? nextBatchPhotoIds;
      if (targetIds.length === 0) return;

      setBusyAction("queue-cloud");
      try {
        const created = await apiFetch<CreateDeleteJobResponse>("/api/delete-jobs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ photo_ids: targetIds }),
        });
        toast.success(`已创建云端待删任务 #${created.job.id}（共 ${created.job.photoCount} 张）`, {
          description: "回到 Mac 本机并连接 Bridge 后，可一键执行并移入系统「最近删除」。",
        });
        await loadStaging();
      } catch (err) {
        toast.danger("创建云端待删任务失败", {
          description: err instanceof Error ? err.message : "请刷新后重试",
        });
        await loadStaging();
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, loadStaging, nextBatchPhotoIds],
  );

  const cancelQueuedJob = useCallback(
    async (jobId: number) => {
      if (busyAction) return;
      setBusyAction(`cancel:${jobId}`);
      try {
        await apiFetch(`/api/delete-jobs/${jobId}/cancel`, {
          method: "POST",
        });
        clearRecovery(jobId);
        toast.info(`已取消待删任务 #${jobId}，照片已退回待删暂存区`);
        await loadStaging();
      } catch (err) {
        toast.danger("取消任务失败", {
          description: err instanceof Error ? err.message : "任务可能已开始执行或已完成",
        });
        await loadStaging();
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, clearRecovery, loadStaging],
  );

  /**
   * Fail-closed local execution:
   * 1. Pre-persists per-job claimIdempotencyKey so dropped claim responses are safely resumable (P1-1).
   * 2. Claims atomically and obtains short-lived signed bridgeGrant bound to exact photoIds & protectedIds (P0-2).
   * 3. Calls Bridge with 60s timeout; only unlocks on confirmed X-Picky-Bridge definite no-delete errors (P1-2).
   * 4. Persists completed/failed receipt per-job and classifies Worker /complete responses strictly (P1-3, P2-5).
   */
  const canExecuteLocally = Boolean(
    bridgeOnline &&
    !forceOfflinePreview &&
    session?.bridge.bridgeUrl &&
    session?.bridge.sessionToken &&
    session?.bridge.deviceId &&
    bridgeHealth?.deviceId === session.bridge.deviceId &&
    (bridgeHealth?.deleteProtocolVersion ?? 0) >= 3 &&
    bridgeHealth?.canConsumeGrant === true &&
    bridgeHealth?.authorizationStatus === "authorized",
  );

  const canExecuteSelectedLibraryLocally = Boolean(
    canExecuteLocally &&
    activeLibraryId &&
    bridgeHealth?.libraryId &&
    activeLibraryId === bridgeHealth.libraryId,
  );

  const canExecuteJobLocally = useCallback(
    (job: Pick<DeleteJobRecord, "sourceLibraryId" | "executionLibraryId">) => {
      if (!canExecuteLocally || !bridgeHealth?.libraryId) return false;
      const targetLib = job.executionLibraryId ?? job.sourceLibraryId ?? null;
      if (!targetLib) return true;
      return targetLib === bridgeHealth.libraryId;
    },
    [bridgeHealth?.libraryId, canExecuteLocally],
  );

  const claimAndExecuteJob = useCallback(
    async (jobId: number) => {
      const bridgeUrl = session?.bridge.bridgeUrl;
      const token = session?.bridge.sessionToken;
      const targetDeviceId = session?.bridge.deviceId;
      if (!canExecuteLocally || !bridgeUrl || !token || !targetDeviceId) {
        toast.warning(
          "本机 Mac Bridge 未就绪（需在线、升级至 v0.4.0+ 且授予完整照片权限），任务已安全保存在云端队列。",
        );
        return;
      }

      // P2-6: Inspect latest cross-tab localStorage state BEFORE touching recovery; if another tab
      // already persisted a signed receipt for this job, flush that receipt instead of overwriting!
      syncPendingReceiptState();
      const latestRecovery = recoveryMapRef.current.get(jobId);
      if (latestRecovery?.receipt !== undefined) {
        toast.info(`检测到任务 #${jobId} 已有本地签名回执，正在同步回执而非重复认领`);
        await flushPendingReceipts(false);
        return;
      }

      const claimIdempotencyKey = latestRecovery?.claimIdempotencyKey ?? crypto.randomUUID();
      saveRecovery({
        jobId,
        claimIdempotencyKey,
        executionToken: latestRecovery?.executionToken,
        updatedAt: Date.now(),
      });

      let claimed: ClaimDeleteJobResponse;
      try {
        // P2-2: Explicitly bind claim to the connected Bridge deviceId so another device's
        // heartbeat can never cause a cross-device session/grant mismatch.
        claimed = await apiFetch<ClaimDeleteJobResponse>(`/api/delete-jobs/${jobId}/claim`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            claim_idempotency_key: claimIdempotencyKey,
            device_id: targetDeviceId,
          }),
        });
      } catch (err) {
        if (
          err instanceof ApiError &&
          err.code === "EMPTY_DELETE_SET" &&
          recoveryMapRef.current.get(jobId)?.receipt === undefined
        ) {
          clearRecovery(jobId);
        }
        toast.warning("未能认领删除任务，已中止执行", {
          description:
            err instanceof Error
              ? err.message
              : "任务可能已在其他设备取消、正在执行或照片保护状态已变化",
        });
        return;
      }

      saveRecovery({
        jobId,
        claimIdempotencyKey,
        executionToken: claimed.executionToken,
        updatedAt: Date.now(),
      });

      const tryAbortUnexecutedClaim = async (reasonMsg: string) => {
        try {
          await apiFetch<CompleteDeleteJobResponse>(`/api/delete-jobs/${jobId}/reconcile`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              mode: "abort_claimed",
              confirmed_deleted_ids: [],
              remaining_ids: [...claimed.photoIds],
              error_message: reasonMsg,
            }),
          });
          clearRecovery(jobId);
          toast.warning("本机删除未执行，照片已安全释放", { description: reasonMsg });
        } catch (abortErr) {
          if (abortErr instanceof ApiError && abortErr.code === "EXECUTION_STARTED") {
            toast.info("另一窗口或设备已进入本机 PhotoKit 执行阶段，已保留任务锁定", {
              description: "请待系统弹窗结束后点击「查询本机结果 / 对账」。",
            });
          } else {
            toast.danger("本机删除未执行，且自动释放认领失败，已保留任务锁定", {
              description:
                abortErr instanceof Error
                  ? abortErr.message
                  : "可在任务卡片点击「中止未执行认领」或「查询本机结果 / 对账」。",
            });
          }
        }
      };

      if (
        !claimed.bridgeGrant ||
        !claimed.bridgeGrant.deviceId ||
        claimed.bridgeGrant.deviceId !== targetDeviceId
      ) {
        await tryAbortUnexecutedClaim("云端未签发匹配当前 Mac Bridge 设备的 Protocol v3 删除授权");
        return;
      }

      const timeoutController = new AbortController();
      const timeoutHandle = setTimeout(() => timeoutController.abort(), BRIDGE_DELETE_TIMEOUT_MS);

      let bridgeRes: Response;
      try {
        bridgeRes = await fetch(`${bridgeUrl.replace(/\/+$/, "")}/delete-jobs/execute`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            grantVersion: claimed.bridgeGrant.grantVersion ?? 3,
            deviceId: claimed.bridgeGrant.deviceId,
            jobId: claimed.bridgeGrant.jobId,
            executionToken: claimed.bridgeGrant.executionToken,
            grantExp: claimed.bridgeGrant.exp,
            grantSig: claimed.bridgeGrant.sig,
            localIds: claimed.photoIds,
            protectedIds: claimed.protectedIds,
          }),
          signal: timeoutController.signal,
        });
      } catch (err) {
        const isTimeout = isAbortError(err);
        toast.danger(
          isTimeout
            ? "Mac Bridge 执行响应超时，已保留任务锁定"
            : "与 Mac Bridge 连接中断，已保留任务锁定",
          {
            description:
              "由于无法确认系统删除弹窗是否已完成，系统未自动解锁照片；可在任务卡片点击「查询本机结果 / 对账」或「中止未执行认领」。",
          },
        );
        void refreshBridgeStatus();
        return;
      } finally {
        clearTimeout(timeoutHandle);
      }

      if (!bridgeRes.ok) {
        const isBridgeOrigin = bridgeRes.headers.get("x-picky-bridge") === "1";
        const isJson = (bridgeRes.headers.get("content-type") ?? "").includes("application/json");
        const errJson =
          isBridgeOrigin && isJson
            ? ((await bridgeRes.json().catch(() => null)) as {
                error?: { code?: string; message?: string };
                deviceId?: string;
                executionNonce?: string;
                executedAtMs?: number;
                completionProof?: string;
              } | null)
            : null;
        const errCode = errJson?.error?.code;

        if (bridgeRes.status === 401) {
          void refreshBridgeStatus();
        }

        // Case A: Post-consume PhotoKit failure with signed Bridge completionProof -> submit `/complete` failed!
        if (
          isBridgeOrigin &&
          errCode === "DELETE_FAILED" &&
          typeof errJson?.deviceId === "string" &&
          typeof errJson?.executionNonce === "string" &&
          typeof errJson?.executedAtMs === "number" &&
          typeof errJson?.completionProof === "string"
        ) {
          const msg = errJson.error?.message ?? "用户在系统弹窗取消了删除或 PhotoKit 执行失败";
          const outcome = await submitPersistedReceipt({
            jobId,
            claimIdempotencyKey,
            executionToken: claimed.executionToken,
            receipt: {
              status: "failed",
              deviceId: errJson.deviceId,
              executionNonce: errJson.executionNonce,
              executedAtMs: errJson.executedAtMs,
              completionProof: errJson.completionProof,
              errorMessage: msg,
            },
            updatedAt: Date.now(),
          });
          if (outcome.kind === "synced" || outcome.kind === "already_finalized") {
            toast.warning("本机删除已取消，照片已安全释放", { description: msg });
          } else {
            toast.danger("本机删除未执行，但云端解锁回执未能同步", {
              description: `${outcome.message}；回执已保留在本地，请点击「重试同步回执」。`,
            });
          }
          return;
        }

        // Case B: Confirmed pre-execution Bridge refusal -> safely call `abort_claimed` (atomic CAS WHERE phase='claimed')!
        if (
          isBridgeOrigin &&
          errCode &&
          (PRE_EXECUTION_BRIDGE_ERROR_CODES.has(errCode) || errCode === "DELETE_FAILED")
        ) {
          const msg =
            bridgeRes.status === 401
              ? "Mac Bridge 会话已过期，请刷新探测后重试"
              : (errJson?.error?.message ?? "Mac Bridge 拒绝执行该删除任务");
          await tryAbortUnexecutedClaim(msg);
          return;
        }

        // Case C: Proxy/gateway 502/503/504, non-Bridge error, EXECUTION_IN_PROGRESS -> UNKNOWN outcome! Keep lock!
        toast.danger(`本机通道返回未确认状态（HTTP ${bridgeRes.status}），已保留任务锁定`, {
          description:
            "中间代理异常或删除仍在执行中，系统未自动解锁照片以防重复执行；请刷新后核验或对账。",
        });
        if (bridgeRes.status >= 500) {
          void refreshBridgeStatus();
        }
        return;
      }

      let bridgePayload: {
        deviceId?: unknown;
        executionNonce?: unknown;
        executedAtMs?: unknown;
        completionProof?: unknown;
        deletedIds?: unknown;
        skippedIds?: unknown;
      };
      try {
        bridgePayload = (await bridgeRes.json()) as typeof bridgePayload;
      } catch {
        toast.danger("Mac Bridge 返回了无法解析的回执，已保留任务锁定", {
          description: "请点击「查询本机结果 / 对账」按 Apple Photos 实际状态同步。",
        });
        return;
      }

      if (
        !Array.isArray(bridgePayload.deletedIds) ||
        !Array.isArray(bridgePayload.skippedIds) ||
        typeof bridgePayload.deviceId !== "string" ||
        typeof bridgePayload.executionNonce !== "string" ||
        typeof bridgePayload.executedAtMs !== "number" ||
        typeof bridgePayload.completionProof !== "string"
      ) {
        toast.danger("Mac Bridge 回执缺少签名证明或照片明细，已保留任务锁定", {
          description: "请点击「查询本机结果 / 对账」按 Apple Photos 实际状态同步。",
        });
        return;
      }

      const deletedIds = bridgePayload.deletedIds.filter((x): x is string => typeof x === "string");
      const skippedIds = bridgePayload.skippedIds.filter((x): x is string => typeof x === "string");

      const outcome = await submitPersistedReceipt({
        jobId,
        claimIdempotencyKey,
        executionToken: claimed.executionToken,
        receipt: {
          status: "completed",
          deviceId: bridgePayload.deviceId,
          executionNonce: bridgePayload.executionNonce,
          executedAtMs: bridgePayload.executedAtMs,
          completionProof: bridgePayload.completionProof,
          deletedIds,
          skippedIds,
        },
        updatedAt: Date.now(),
      });

      if (outcome.kind === "synced") {
        const receipt = outcome.response;
        const purgeNote = receipt.r2PurgeFailed
          ? "（部分云端 R2 缓存清理将自动后台重试）"
          : receipt.purgedR2Keys
            ? `，同步清理 ${receipt.purgedR2Keys} 个云端 R2 预览缓存`
            : "";
        toast.success(
          `已移入 Apple Photos「最近删除」：${receipt.deletedCount ?? deletedIds.length} 张${purgeNote}`,
          {
            description:
              (receipt.skippedCount ?? skippedIds.length) > 0
                ? `另有 ${receipt.skippedCount ?? skippedIds.length} 张在本地被跳过，已退回待删暂存区。`
                : "可在 macOS 照片 App 的「最近删除」相簿中 30 天内随时找回。",
          },
        );
      } else if (outcome.kind === "already_finalized") {
        toast.info(`任务 #${jobId} 回执此前已完成云端落账`);
      } else if (outcome.kind === "needs_reconcile") {
        toast.danger("Apple Photos 已执行删除，但云端检测到新增保护冲突", {
          description: `${outcome.message}；请在任务 #${jobId} 点击「查询本机结果 / 对账」完成对账。`,
        });
      } else {
        toast.danger("Apple Photos 已移入最近删除，但云端回执同步失败", {
          description: `${outcome.message}；回执已保留在本地，点击「重试同步回执」即可补写。`,
        });
      }
    },
    [
      canExecuteLocally,
      clearRecovery,
      flushPendingReceipts,
      refreshBridgeStatus,
      saveRecovery,
      session?.bridge.bridgeUrl,
      session?.bridge.deviceId,
      session?.bridge.sessionToken,
      submitPersistedReceipt,
      syncPendingReceiptState,
    ],
  );

  /**
   * P0-1, P1-1, P1-2: Strict executing-phase ground-truth reconciliation bound to executing
   * `device_id`, `execution_nonce`, and persistent Apple Photos `library_id`.
   */
  const reconcileRunningJob = useCallback(
    async (job: DeleteJobRecord) => {
      if (busyAction || job.status !== "running") return;
      if (job.phase !== "executing" || !job.executionNonce) {
        toast.warning("该任务尚未进入本机执行阶段，请使用「中止未执行认领」或刷新队列。");
        await loadStaging();
        return;
      }

      const bridgeUrl = session?.bridge.bridgeUrl;
      const token = session?.bridge.sessionToken;
      if (!canExecuteLocally || !bridgeUrl || !token) {
        toast.warning("请先在发起执行的 Mac 上启动 v0.4.0+ Bridge 并授予完整照片权限后再对账。");
        return;
      }
      if (
        job.executionDeviceId &&
        bridgeHealth?.deviceId &&
        bridgeHealth.deviceId !== job.executionDeviceId
      ) {
        toast.danger("当前连接的 Mac Bridge 不是发起该执行任务的设备，禁止跨机对账", {
          description: `请回到设备 ${job.executionDeviceId} 完成对账，以防误解锁正在运行的 PhotoKit 弹窗。`,
        });
        return;
      }

      setBusyAction(`reconcile:${job.id}`);
      try {
        const base = bridgeUrl.replace(/\/+$/, "");
        const rec = recoveryMapRef.current.get(job.id);

        // 1. Check Bridge execution ledger first if we know the executionToken
        if (rec?.executionToken) {
          const statusRes = await fetch(
            `${base}/delete-jobs/status/${encodeURIComponent(rec.executionToken)}`,
            {
              method: "GET",
              headers: { authorization: `Bearer ${token}` },
              signal: AbortSignal.timeout(BRIDGE_STATUS_TIMEOUT_MS),
            },
          ).catch(() => null);

          if (statusRes?.ok && statusRes.headers.get("x-picky-bridge") === "1") {
            const st = (await statusRes.json().catch(() => null)) as {
              status?: string;
              deviceId?: string;
              executionNonce?: string;
              executedAtMs?: number;
              completionProof?: string;
              deletedIds?: string[];
              skippedIds?: string[];
              errorMessage?: string;
            } | null;

            if (st?.status === "in_progress") {
              toast.info("Mac 上系统删除确认弹窗仍在进行中，请在弹窗操作完成后重试对账。");
              return;
            }
            if (
              st?.status === "failed" &&
              typeof st.deviceId === "string" &&
              typeof st.executionNonce === "string" &&
              typeof st.executedAtMs === "number" &&
              typeof st.completionProof === "string"
            ) {
              const out = await submitPersistedReceipt({
                ...rec,
                receipt: {
                  status: "failed",
                  deviceId: st.deviceId,
                  executionNonce: st.executionNonce,
                  executedAtMs: st.executedAtMs,
                  completionProof: st.completionProof,
                  errorMessage: st.errorMessage ?? "Mac Bridge 确认未执行删除",
                },
                updatedAt: Date.now(),
              });
              if (out.kind === "synced" || out.kind === "already_finalized") {
                toast.success(`任务 #${job.id} 已确认未删除，照片已解锁退回待删队列`);
                await loadStaging();
                return;
              }
            }
            if (
              st?.status === "completed" &&
              typeof st.deviceId === "string" &&
              typeof st.executionNonce === "string" &&
              typeof st.executedAtMs === "number" &&
              typeof st.completionProof === "string" &&
              Array.isArray(st.deletedIds) &&
              Array.isArray(st.skippedIds) &&
              !job.protectionInvalidated
            ) {
              const out = await submitPersistedReceipt({
                ...rec,
                receipt: {
                  status: "completed",
                  deviceId: st.deviceId,
                  executionNonce: st.executionNonce,
                  executedAtMs: st.executedAtMs,
                  completionProof: st.completionProof,
                  deletedIds: st.deletedIds,
                  skippedIds: st.skippedIds,
                },
                updatedAt: Date.now(),
              });
              if (out.kind === "synced" || out.kind === "already_finalized") {
                toast.success(`任务 #${job.id} 已从本机回执恢复并完成云端同步`);
                await loadStaging();
                return;
              }
            }
          }
        }

        // 2. P1-3: Request a server-issued single-use reconcile challenge that snapshots D1 photo
        // baselines BEFORE Mac Bridge inspects live Apple Photos and signs reconcile-proof-v3!
        const challenge = await apiFetch<ReconcileChallengeResponse>(
          `/api/delete-jobs/${job.id}/reconcile-challenge`,
          { method: "POST" },
        );

        const proofRes = await fetch(`${base}/delete-jobs/reconcile-proof`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${token}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({
            jobId: challenge.jobId,
            executionNonce: challenge.executionNonce,
            reconcileToken: challenge.reconcileToken,
            localIds: challenge.photoIds,
            sentinelIds: challenge.sentinelIds,
          }),
          signal: AbortSignal.timeout(BRIDGE_STATUS_TIMEOUT_MS),
        });
        if (!proofRes.ok || proofRes.headers.get("x-picky-bridge") !== "1") {
          const isJson = (proofRes.headers.get("content-type") ?? "").includes("application/json");
          const errJson =
            proofRes.headers.get("x-picky-bridge") === "1" && isJson
              ? ((await proofRes.json().catch(() => null)) as {
                  error?: { code?: string; message?: string };
                } | null)
              : null;
          const code = errJson?.error?.code;
          if (code === "EXECUTION_IN_PROGRESS") {
            toast.info("Mac 上系统删除确认弹窗仍在进行中，请完成操作后再对账。");
            return;
          }
          if (code === "FULL_PHOTOS_ACCESS_REQUIRED") {
            toast.danger("需要授予 Mac 完整照片图库访问权限后才能安全对账，已保留任务锁定");
            return;
          }
          if (code === "LIBRARY_MISMATCH" || code === "LIBRARY_IDENTITY_UNAVAILABLE") {
            toast.danger("当前 Mac 打开的 Apple Photos 图库与执行图库不一致，已拒绝自动对账");
            return;
          }
          toast.danger(
            errJson?.error?.message ?? "无法向 Mac Bridge 签发对账证明，请检查 Bridge 后重试",
          );
          return;
        }
        const proofJson = (await proofRes.json()) as {
          deviceId?: string;
          jobId?: number;
          executionNonce?: string;
          reconcileToken?: string;
          libraryId?: string;
          checkedAtMs?: number;
          confirmedDeletedIds?: string[];
          remainingIds?: string[];
          verifiedSentinelIds?: string[];
          exp?: number;
          sig?: string;
        };
        const confirmedDeletedIds = Array.isArray(proofJson.confirmedDeletedIds)
          ? proofJson.confirmedDeletedIds
          : [];
        const remainingIds = Array.isArray(proofJson.remainingIds) ? proofJson.remainingIds : [];
        const verifiedSentinelIds = Array.isArray(proofJson.verifiedSentinelIds)
          ? proofJson.verifiedSentinelIds
          : [];
        if (
          typeof proofJson.deviceId !== "string" ||
          typeof proofJson.jobId !== "number" ||
          typeof proofJson.executionNonce !== "string" ||
          typeof proofJson.reconcileToken !== "string" ||
          typeof proofJson.libraryId !== "string" ||
          typeof proofJson.checkedAtMs !== "number" ||
          typeof proofJson.exp !== "number" ||
          typeof proofJson.sig !== "string"
        ) {
          toast.danger("Mac Bridge 返回的对账证明格式无效，已保留任务锁定");
          return;
        }

        const reconciled = await apiFetch<CompleteDeleteJobResponse>(
          `/api/delete-jobs/${job.id}/reconcile`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              mode: "bridge_verified",
              confirmed_deleted_ids: confirmedDeletedIds,
              remaining_ids: remainingIds,
              reconcile_proof: {
                device_id: proofJson.deviceId,
                job_id: proofJson.jobId,
                execution_nonce: proofJson.executionNonce,
                reconcile_token: proofJson.reconcileToken,
                library_id: proofJson.libraryId,
                checked_at_ms: proofJson.checkedAtMs,
                verified_sentinel_ids: verifiedSentinelIds,
                exp: proofJson.exp,
                sig: proofJson.sig,
              },
            }),
          },
        );
        clearRecovery(job.id);
        if (reconciled.status === "completed") {
          toast.success(
            `任务 #${job.id} 对账完成：确认删除 ${reconciled.deletedCount ?? confirmedDeletedIds.length} 张，保留解锁 ${reconciled.skippedCount ?? remainingIds.length} 张`,
          );
        } else {
          toast.info(`任务 #${job.id} 经本机核验均未删除，已解锁全部照片`);
        }
        await loadStaging();
      } catch (err) {
        toast.danger("核验本机执行状态失败", {
          description: err instanceof Error ? err.message : "请稍后重试",
        });
      } finally {
        setBusyAction(null);
      }
    },
    [
      bridgeHealth?.deviceId,
      busyAction,
      canExecuteLocally,
      clearRecovery,
      loadStaging,
      session?.bridge.bridgeUrl,
      session?.bridge.sessionToken,
      submitPersistedReceipt,
    ],
  );

  // P2-1: Resume a claimed-but-unexecuted job using its persisted claimIdempotencyKey.
  const resumeClaimedJob = useCallback(
    async (job: DeleteJobRecord) => {
      if (busyAction || job.status !== "running" || job.phase !== "claimed") return;
      if (!recoveryMapRef.current.has(job.id)) return;
      setBusyAction(`resume:${job.id}`);
      try {
        await claimAndExecuteJob(job.id);
        await loadStaging();
      } catch (err) {
        toast.danger("继续本机执行失败", {
          description: err instanceof Error ? err.message : "请稍后重试",
        });
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, claimAndExecuteJob, loadStaging],
  );

  // P0-2 / P2-1: Safely abort a claimed job ONLY if Bridge has NOT yet consumed the grant.
  const abortClaimedJob = useCallback(
    async (job: DeleteJobRecord) => {
      if (busyAction || job.status !== "running" || job.phase !== "claimed") return;
      setBusyAction(`abort:${job.id}`);
      try {
        await apiFetch<CompleteDeleteJobResponse>(`/api/delete-jobs/${job.id}/reconcile`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            mode: "abort_claimed",
            confirmed_deleted_ids: [],
            remaining_ids: [...job.photoIds],
          }),
        });
        clearRecovery(job.id);
        toast.info(`已安全中止未执行的认领任务 #${job.id}，照片已解锁`);
        await loadStaging();
      } catch (err) {
        if (err instanceof ApiError && err.code === "EXECUTION_STARTED") {
          toast.warning(
            "该任务已进入 Mac 本机执行阶段，禁止直接中止，请点击「查询本机结果 / 对账」",
          );
        } else {
          toast.danger("中止认领任务失败", {
            description: err instanceof Error ? err.message : "请刷新后重试",
          });
        }
        await loadStaging();
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, clearRecovery, loadStaging],
  );

  // P2-2: Verify server terminal state and explicitly dismiss a terminal-conflict receipt.
  const dismissTerminalReceipt = useCallback(
    async (jobId: number) => {
      if (busyAction) return;
      setBusyAction(`dismiss-receipt:${jobId}`);
      try {
        const fresh = await apiFetch<StagingResponse>("/api/staging");
        setData(fresh);
        const serverJob = fresh.deleteJobs.find((j) => j.id === jobId);
        if (serverJob && (serverJob.status === "queued" || serverJob.status === "running")) {
          toast.warning(`任务 #${jobId} 在云端仍处于活动中（${serverJob.status}），请先执行对账`);
          return;
        }
        clearRecovery(jobId);
        toast.info(`已核验云端终态并清除任务 #${jobId} 的本地冲突回执`);
      } catch (err) {
        toast.danger("核验云端任务状态失败", {
          description: err instanceof Error ? err.message : "请稍后重试",
        });
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, clearRecovery],
  );

  const executeUnassignedNow = useCallback(
    async (explicitPhotoIds?: readonly string[]) => {
      if (busyAction) return;
      const targetIds = explicitPhotoIds ?? nextBatchPhotoIds;
      if (targetIds.length === 0) return;

      setBusyAction("execute-now");
      try {
        const created = await apiFetch<CreateDeleteJobResponse>("/api/delete-jobs", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ photo_ids: targetIds }),
        });
        await claimAndExecuteJob(created.job.id);
        await loadStaging();
      } catch (err) {
        toast.danger("发起本机删除失败", {
          description: err instanceof Error ? err.message : "请刷新后重试",
        });
        await loadStaging();
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, claimAndExecuteJob, loadStaging, nextBatchPhotoIds],
  );

  const executeQueuedJobNow = useCallback(
    async (job: DeleteJobRecord) => {
      if (busyAction || job.status !== "queued") return;
      setBusyAction(`execute:${job.id}`);
      try {
        await claimAndExecuteJob(job.id);
        await loadStaging();
      } catch (err) {
        toast.danger("执行排队任务失败", {
          description: err instanceof Error ? err.message : "请稍后重试",
        });
      } finally {
        setBusyAction(null);
      }
    },
    [busyAction, claimAndExecuteJob, loadStaging],
  );

  const retryPendingReceipts = useCallback(async () => {
    if (busyAction) return;
    setBusyAction("retry-receipts");
    try {
      await flushPendingReceipts(false);
    } finally {
      setBusyAction(null);
    }
  }, [busyAction, flushPendingReceipts]);

  // P3-1: Strictly separate retryable receipts from needsReconcile receipts so "重试同步回执"
  // is NEVER shown as a no-op when only needsReconcile entries remain!
  const retryableReceipts = useMemo(
    () =>
      pendingReceipts.filter(
        (r) => !r.receipt?.terminalConflictMessage && !r.receipt?.needsReconcile,
      ),
    [pendingReceipts],
  );
  const needsReconcileReceipts = useMemo(
    () =>
      pendingReceipts.filter((r) =>
        Boolean(r.receipt?.needsReconcile && !r.receipt?.terminalConflictMessage),
      ),
    [pendingReceipts],
  );
  const terminalConflictReceipts = useMemo(
    () => pendingReceipts.filter((r) => Boolean(r.receipt?.terminalConflictMessage)),
    [pendingReceipts],
  );
  const resumableJobIds = useMemo(() => {
    void recoveryVersion;
    const set = new Set<number>();
    for (const job of data?.deleteJobs ?? []) {
      if (
        job.status === "running" &&
        job.phase === "claimed" &&
        !job.protectionInvalidated &&
        recoveryMapRef.current.has(job.id)
      ) {
        set.add(job.id);
      }
    }
    return set;
  }, [data?.deleteJobs, recoveryVersion]);

  return {
    data,
    loading,
    loadingMoreHistory,
    loadMoreHistoryError,
    error,
    busyAction,
    executablePhotos,
    libraryBuckets,
    activeLibraryId,
    activeLibraryPhotos,
    setSelectedLibraryId,
    nextBatchPhotoIds,
    pendingReceiptsCount: retryableReceipts.length,
    needsReconcileReceipts,
    terminalConflictReceipts,
    resumableJobIds,
    canExecuteLocally,
    canExecuteSelectedLibraryLocally,
    canExecuteJobLocally,
    bridgeLibraryId: bridgeHealth?.libraryId ?? null,
    bridgeUpgradeRequired: Boolean(bridgeOnline && !forceOfflinePreview && !canExecuteLocally),
    restorePhoto,
    restoreAllUnassigned,
    queueForMacLater,
    cancelQueuedJob,
    executeUnassignedNow,
    executeQueuedJobNow,
    resumeClaimedJob,
    abortClaimedJob,
    reconcileRunningJob,
    retryPendingReceipts,
    dismissTerminalReceipt,
    loadMoreHistory,
    refresh: () => {
      void flushPendingReceipts(true);
      void loadStaging();
    },
  };
}
