import { toast } from "@nocoo/basalt";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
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
import {
  type StoredJobReceipt,
  type StoredJobRecovery,
  type SubmitReceiptOutcome,
  clearSharedRecovery,
  executeProtocolV3ClaimedJob,
  readAllSharedRecoveries,
  saveSharedRecovery,
  submitSharedProtocolV3Receipt,
  subscribeSharedRecoveryStore,
} from "./protocol-v3-delete.ts";

const BRIDGE_STATUS_TIMEOUT_MS = 10_000;

export type { StoredJobReceipt, StoredJobRecovery };

export function useStagingQueue() {
  const { session, bridgeOnline, bridgeHealth, forceOfflinePreview, refreshBridgeStatus } =
    useBridgeSession();
  const [data, setData] = useState<StagingResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingMoreHistory, setLoadingMoreHistory] = useState(false);
  const [loadMoreHistoryError, setLoadMoreHistoryError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busyAction, setBusyAction] = useState<string | null>(null);

  // Backed by the shared Protocol v3 recovery store (localStorage + shared SPA in-memory fallback)
  // so receipts created on `/organize` or `/staging` are always visible and recoverable.
  const recoveryMapRef = useRef<Map<number, StoredJobRecovery>>(readAllSharedRecoveries());
  const [recoveryVersion, setRecoveryVersion] = useState(0);
  const [pendingReceipts, setPendingReceipts] = useState<readonly StoredJobRecovery[]>(() =>
    Array.from(recoveryMapRef.current.values()).filter((r) => r.receipt !== undefined),
  );

  const [selectedLibraryId, setSelectedLibraryId] = useState<string | null>(null);
  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);

  const syncPendingReceiptState = useCallback(() => {
    const merged = readAllSharedRecoveries();
    recoveryMapRef.current = merged;
    setRecoveryVersion((v) => v + 1);
    setPendingReceipts(Array.from(merged.values()).filter((r) => r.receipt !== undefined));
  }, []);

  useEffect(() => {
    return subscribeSharedRecoveryStore(syncPendingReceiptState);
  }, [syncPendingReceiptState]);

  const clearRecovery = useCallback((jobId: number) => {
    clearSharedRecovery(jobId);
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
            saveSharedRecovery(updated);
          }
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

  const submitPersistedReceipt = useCallback(
    async (entry: StoredJobRecovery): Promise<SubmitReceiptOutcome> => {
      const outcome = await submitSharedProtocolV3Receipt(entry);
      if (!outcome.persisted && outcome.kind !== "synced" && outcome.kind !== "already_finalized") {
        toast.warning("浏览器本地存储不可用，删除回执已暂存在当前页面内存，请勿关闭页面并点击重试");
      }
      return outcome;
    },
    [],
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

      const result = await executeProtocolV3ClaimedJob(jobId, {
        bridgeUrl,
        sessionToken: token,
        deviceId: targetDeviceId,
        refreshBridgeStatus,
      });

      if (result.kind === "existing_receipt_pending") {
        toast.info(`检测到任务 #${jobId} 已有本地签名回执，正在同步回执而非重复认领`);
        await flushPendingReceipts(false);
        return;
      }

      if (result.kind === "empty_delete_set") {
        toast.info("任务内照片均已受保护或不再待删，云端已自动取消该任务", {
          description: result.message,
        });
        return;
      }

      if (result.kind === "claim_failed") {
        toast.warning("未能认领删除任务，已中止执行", { description: result.message });
        return;
      }

      if (result.kind === "aborted_unexecuted") {
        if (result.abortStatus === "aborted") {
          toast.warning("本机删除未执行，照片已安全释放", { description: result.message });
        } else if (result.abortStatus === "execution_started") {
          toast.info("另一窗口或设备已进入本机 PhotoKit 执行阶段，已保留任务锁定", {
            description: "请待系统弹窗结束后点击「查询本机结果 / 对账」。",
          });
        } else {
          toast.danger("本机删除未执行，且自动释放认领失败，已保留任务锁定", {
            description:
              result.abortErrorMessage ??
              "可在任务卡片点击「中止未执行认领」或「查询本机结果 / 对账」。",
          });
        }
        return;
      }

      if (result.kind === "lock_preserved") {
        if (result.reason === "timeout" || result.reason === "network") {
          toast.danger(
            result.reason === "timeout"
              ? "Mac Bridge 执行响应超时，已保留任务锁定"
              : "与 Mac Bridge 连接中断，已保留任务锁定",
            {
              description:
                "由于无法确认系统删除弹窗是否已完成，系统未自动解锁照片；可在任务卡片点击「查询本机结果 / 对账」或「中止未执行认领」。",
            },
          );
        } else if (result.reason === "unknown_http") {
          toast.danger(`本机通道返回未确认状态（HTTP ${result.httpStatus ?? 0}），已保留任务锁定`, {
            description:
              "中间代理异常或删除仍在执行中，系统未自动解锁照片以防重复执行；请刷新后核验或对账。",
          });
        } else {
          toast.danger(result.message, {
            description: "请点击「查询本机结果 / 对账」按 Apple Photos 实际状态同步。",
          });
        }
        return;
      }

      if (result.kind === "cancelled_on_bridge") {
        const outcome = result.receiptOutcome;
        if (outcome.kind === "synced" || outcome.kind === "already_finalized") {
          toast.warning("本机删除已取消，照片已安全释放", { description: result.message });
        } else {
          const storageNote = outcome.persisted
            ? "回执已保留在本地，请点击「重试同步回执」。"
            : "浏览器本地存储不可用，回执已暂存在当前页面内存，请勿关闭页面并点击「重试同步回执」。";
          toast.danger("本机删除未执行，但云端解锁回执未能同步", {
            description: `${outcome.message}；${storageNote}`,
          });
        }
        return;
      }

      const outcome = result.receiptOutcome;
      if (!outcome.persisted && outcome.kind !== "synced" && outcome.kind !== "already_finalized") {
        toast.warning("浏览器本地存储不可用，删除回执已暂存在当前页面内存，请勿关闭页面并点击重试");
      }
      if (outcome.kind === "synced") {
        const receipt = outcome.response;
        const purgeNote = receipt.r2PurgeFailed
          ? "（部分云端 R2 缓存清理将自动后台重试）"
          : receipt.purgedR2Keys
            ? `，同步清理 ${receipt.purgedR2Keys} 个云端 R2 预览缓存`
            : "";
        toast.success(
          `已移入 Apple Photos「最近删除」：${receipt.deletedCount ?? result.deletedIds.length} 张${purgeNote}`,
          {
            description:
              (receipt.skippedCount ?? result.skippedIds.length) > 0
                ? `另有 ${receipt.skippedCount ?? result.skippedIds.length} 张在本地被跳过，已退回待删暂存区。`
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
        const storageNote = outcome.persisted
          ? "回执已保留在本地，点击「重试同步回执」即可补写。"
          : "浏览器本地存储不可用，回执已暂存在当前页面内存，请勿关闭页面并点击「重试同步回执」。";
        toast.danger("Apple Photos 已移入最近删除，但云端回执同步失败", {
          description: `${outcome.message}；${storageNote}`,
        });
      }
    },
    [
      canExecuteLocally,
      flushPendingReceipts,
      refreshBridgeStatus,
      session?.bridge.bridgeUrl,
      session?.bridge.deviceId,
      session?.bridge.sessionToken,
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
