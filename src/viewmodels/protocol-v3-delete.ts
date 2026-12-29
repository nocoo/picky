import {
  type ClaimDeleteJobResponse,
  type CompleteDeleteJobResponse,
  type CreateDeleteJobResponse,
  MAX_DELETE_JOB_BATCH_SIZE,
} from "../models/curation.ts";
import { ApiError, apiFetch, isAbortError } from "./api-client.ts";

export const JOB_RECOVERY_KEY_PREFIX = "picky:delete-job-recovery:v2:";
const BRIDGE_DELETE_TIMEOUT_MS = 60_000;

export const PRE_EXECUTION_BRIDGE_ERROR_CODES = new Set([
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

// Module-level fallback store holding ONLY entries that failed `localStorage.setItem` (quota /
// private mode). Shared across `/organize` and `/staging` within the SPA tab so signed receipts
// are NEVER dropped when navigating from the organize shortcut to StagingView!
const unpersistedRecoveryMap = new Map<number, StoredJobRecovery>();
const recoveryListeners = new Set<() => void>();

function notifyRecoveryListeners(): void {
  for (const listener of recoveryListeners) {
    listener();
  }
}

export function subscribeSharedRecoveryStore(listener: () => void): () => void {
  recoveryListeners.add(listener);
  return () => {
    recoveryListeners.delete(listener);
  };
}

export function resetSharedUnpersistedRecoveries(): void {
  unpersistedRecoveryMap.clear();
  notifyRecoveryListeners();
}

function makeRecoveryKey(jobId: number): string {
  return `${JOB_RECOVERY_KEY_PREFIX}${jobId}`;
}

export function recoveryRank(entry: StoredJobRecovery | undefined): number {
  if (!entry) return 0;
  if (entry.receipt?.terminalConflictMessage) return 4;
  if (entry.receipt !== undefined) return 3;
  if (entry.executionToken) return 2;
  return 1;
}

export function pickMonotonicRecovery(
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

export type StoredRecoveryInspection =
  | { readonly status: "present"; readonly entry: StoredJobRecovery }
  | { readonly status: "absent" }
  | { readonly status: "unavailable" };

/**
 * Distinguishes a genuinely absent recovery key (cleared after external completion) from a
 * storage read exception or corrupted JSON payload (`unavailable`) so callers fail closed!
 */
export function inspectStoredRecovery(jobId: number): StoredRecoveryInspection {
  const mem = unpersistedRecoveryMap.get(jobId);
  let raw: string | null;
  try {
    raw = window.localStorage.getItem(makeRecoveryKey(jobId));
  } catch {
    return mem ? { status: "present", entry: mem } : { status: "unavailable" };
  }
  if (raw === null) {
    return mem ? { status: "present", entry: mem } : { status: "absent" };
  }
  const disk = parseStoredRecovery(raw);
  if (!disk) {
    return mem ? { status: "present", entry: mem } : { status: "unavailable" };
  }
  return { status: "present", entry: mem ? pickMonotonicRecovery(mem, disk) : disk };
}

export function readStoredRecovery(jobId: number): StoredJobRecovery | null {
  const res = inspectStoredRecovery(jobId);
  return res.status === "present" ? res.entry : null;
}

// Isolate JSON.parse/validation failures per key so one corrupted entry never aborts scanning.
export function readAllSharedRecoveries(): Map<number, StoredJobRecovery> {
  const map = new Map<number, StoredJobRecovery>();
  try {
    const length = window.localStorage.length;
    for (let i = 0; i < length; i += 1) {
      try {
        const key = window.localStorage.key(i);
        if (!key || !key.startsWith(JOB_RECOVERY_KEY_PREFIX)) continue;
        const entry = parseStoredRecovery(window.localStorage.getItem(key));
        if (entry) {
          map.set(entry.jobId, entry);
        }
      } catch {
        // Skip corrupted single entry and continue scanning remaining jobs.
      }
    }
  } catch {
    // localStorage unreadable; fall back to in-memory unpersisted entries below.
  }
  for (const [id, memEntry] of unpersistedRecoveryMap.entries()) {
    map.set(id, pickMonotonicRecovery(map.get(id), memEntry));
  }
  return map;
}

export function saveSharedRecovery(entry: StoredJobRecovery): {
  readonly persisted: boolean;
  readonly winner: StoredJobRecovery;
} {
  const existing = readStoredRecovery(entry.jobId) ?? undefined;
  const winner = pickMonotonicRecovery(existing, entry);
  let persisted = true;
  if (winner === entry || unpersistedRecoveryMap.has(winner.jobId)) {
    try {
      window.localStorage.setItem(makeRecoveryKey(winner.jobId), JSON.stringify(winner));
      unpersistedRecoveryMap.delete(winner.jobId);
      persisted = true;
    } catch {
      unpersistedRecoveryMap.set(winner.jobId, winner);
      persisted = false;
    }
  }
  notifyRecoveryListeners();
  return { persisted, winner };
}

export function clearSharedRecovery(jobId: number): void {
  unpersistedRecoveryMap.delete(jobId);
  try {
    window.localStorage.removeItem(makeRecoveryKey(jobId));
  } catch {
    // Ignore storage removal errors.
  }
  notifyRecoveryListeners();
}

export type SubmitReceiptOutcome =
  | {
      readonly kind: "synced";
      readonly response: CompleteDeleteJobResponse;
      readonly persisted: boolean;
    }
  | { readonly kind: "already_finalized"; readonly persisted: boolean }
  | { readonly kind: "needs_reconcile"; readonly message: string; readonly persisted: boolean }
  | { readonly kind: "retryable_error"; readonly message: string; readonly persisted: boolean }
  | { readonly kind: "terminal_conflict"; readonly message: string; readonly persisted: boolean };

/**
 * Single authoritative Protocol v3 receipt submission shared by StagingView and OrganizeDayView.
 * Guarantees monotonic recovery storage, in-memory fallback when localStorage is unavailable,
 * and strict HTTP/error-code classification.
 */
export async function submitSharedProtocolV3Receipt(
  entry: StoredJobRecovery,
): Promise<SubmitReceiptOutcome> {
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
    const saved = saveSharedRecovery({
      ...entry,
      receipt: {
        ...(receipt ?? { status: "failed" }),
        needsReconcile: false,
        terminalConflictMessage:
          "缺少本机执行证明（execution_nonce / executed_at_ms / completion_proof），请核验终态或对账",
      },
      updatedAt: Date.now(),
    });
    return {
      kind: "terminal_conflict",
      message: "缺少本机执行证明，请使用对账功能",
      persisted: saved.persisted,
    };
  }

  const initialSave = saveSharedRecovery(entry);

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

  try {
    const res = await apiFetch<CompleteDeleteJobResponse>(
      `/api/delete-jobs/${entry.jobId}/complete`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      },
    );
    clearSharedRecovery(entry.jobId);
    return { kind: "synced", response: res, persisted: initialSave.persisted };
  } catch (err) {
    if (err instanceof ApiError) {
      if (err.status === 409 && err.code === "ALREADY_FINALIZED") {
        clearSharedRecovery(entry.jobId);
        return { kind: "already_finalized", persisted: initialSave.persisted };
      }
      if (err.status === 409 && (err.code === "PROTECTED_PHOTO" || err.code === "CONFLICT")) {
        const saved = saveSharedRecovery({
          ...entry,
          receipt: { ...receipt, needsReconcile: true },
          updatedAt: Date.now(),
        });
        return { kind: "needs_reconcile", message: err.message, persisted: saved.persisted };
      }
      if (err.status === 401 || err.status === 403 || err.status >= 500 || err.status === 429) {
        return { kind: "retryable_error", message: err.message, persisted: initialSave.persisted };
      }
      const saved = saveSharedRecovery({
        ...entry,
        receipt: { ...receipt, terminalConflictMessage: err.message },
        updatedAt: Date.now(),
      });
      return { kind: "terminal_conflict", message: err.message, persisted: saved.persisted };
    }
    return {
      kind: "retryable_error",
      message: err instanceof Error ? err.message : "网络连接失败",
      persisted: initialSave.persisted,
    };
  }
}

export interface ProtocolV3ExecutionContext {
  readonly bridgeUrl: string;
  readonly sessionToken: string;
  readonly deviceId: string;
  readonly refreshBridgeStatus: () => Promise<void>;
}

export type ExecuteProtocolV3JobResult =
  | { readonly kind: "existing_receipt_pending"; readonly jobId: number }
  | { readonly kind: "empty_delete_set"; readonly jobId: number; readonly message: string }
  | { readonly kind: "claim_failed"; readonly jobId: number; readonly message: string }
  | {
      readonly kind: "aborted_unexecuted";
      readonly jobId: number;
      readonly claimedPhotoIds: readonly string[];
      readonly protectedPhotoIds: readonly string[];
      readonly message: string;
      readonly abortStatus: "aborted" | "execution_started" | "abort_failed";
      readonly abortErrorMessage?: string;
    }
  | {
      readonly kind: "lock_preserved";
      readonly jobId: number;
      readonly claimedPhotoIds: readonly string[];
      readonly protectedPhotoIds: readonly string[];
      readonly reason: "timeout" | "network" | "unknown_http" | "invalid_receipt";
      readonly httpStatus?: number;
      readonly message: string;
    }
  | {
      readonly kind: "cancelled_on_bridge";
      readonly jobId: number;
      readonly claimedPhotoIds: readonly string[];
      readonly protectedPhotoIds: readonly string[];
      readonly message: string;
      readonly receiptOutcome: SubmitReceiptOutcome;
    }
  | {
      readonly kind: "completed";
      readonly jobId: number;
      readonly claimedPhotoIds: readonly string[];
      readonly protectedPhotoIds: readonly string[];
      readonly deletedIds: readonly string[];
      readonly skippedIds: readonly string[];
      readonly receiptOutcome: SubmitReceiptOutcome;
    };

/**
 * Single authoritative Protocol v3 Claim -> Bridge `/delete-jobs/execute` -> Complete / Abort
 * executor shared by both `StagingView` (`useStagingQueue`) and `OrganizeDayView` (`useOrganizeDay`).
 */
export async function executeProtocolV3ClaimedJob(
  jobId: number,
  ctx: ProtocolV3ExecutionContext,
): Promise<ExecuteProtocolV3JobResult> {
  // Cross-tab safety: if another tab or earlier attempt already saved a signed receipt, NEVER re-claim!
  const latestRecovery = readStoredRecovery(jobId);
  if (latestRecovery?.receipt !== undefined) {
    return { kind: "existing_receipt_pending", jobId };
  }

  const claimIdempotencyKey = latestRecovery?.claimIdempotencyKey ?? crypto.randomUUID();
  saveSharedRecovery({
    jobId,
    claimIdempotencyKey,
    executionToken: latestRecovery?.executionToken,
    updatedAt: Date.now(),
  });

  let claimed: ClaimDeleteJobResponse;
  try {
    claimed = await apiFetch<ClaimDeleteJobResponse>(`/api/delete-jobs/${jobId}/claim`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        claim_idempotency_key: claimIdempotencyKey,
        device_id: ctx.deviceId,
      }),
    });
  } catch (err) {
    if (err instanceof ApiError && err.code === "EMPTY_DELETE_SET") {
      if (readStoredRecovery(jobId)?.receipt === undefined) {
        clearSharedRecovery(jobId);
      }
      return {
        kind: "empty_delete_set",
        jobId,
        message: err.message,
      };
    }
    return {
      kind: "claim_failed",
      jobId,
      message:
        err instanceof Error
          ? err.message
          : "任务可能已在其他设备取消、正在执行或照片保护状态已变化",
    };
  }

  const claimedPhotoIds = [...claimed.photoIds];
  const protectedPhotoIds = [...(claimed.protectedIds ?? [])];

  saveSharedRecovery({
    jobId,
    claimIdempotencyKey,
    executionToken: claimed.executionToken,
    updatedAt: Date.now(),
  });

  const abortUnexecutedClaim = async (reasonMsg: string): Promise<ExecuteProtocolV3JobResult> => {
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
      clearSharedRecovery(jobId);
      return {
        kind: "aborted_unexecuted",
        jobId,
        claimedPhotoIds,
        protectedPhotoIds,
        message: reasonMsg,
        abortStatus: "aborted",
      };
    } catch (abortErr) {
      if (abortErr instanceof ApiError && abortErr.code === "EXECUTION_STARTED") {
        return {
          kind: "aborted_unexecuted",
          jobId,
          claimedPhotoIds,
          protectedPhotoIds,
          message: reasonMsg,
          abortStatus: "execution_started",
        };
      }
      return {
        kind: "aborted_unexecuted",
        jobId,
        claimedPhotoIds,
        protectedPhotoIds,
        message: reasonMsg,
        abortStatus: "abort_failed",
        abortErrorMessage:
          abortErr instanceof Error ? abortErr.message : "自动释放认领失败，请前往待删队列处理",
      };
    }
  };

  if (
    !claimed.bridgeGrant ||
    !claimed.bridgeGrant.deviceId ||
    claimed.bridgeGrant.deviceId !== ctx.deviceId
  ) {
    return abortUnexecutedClaim("云端未签发匹配当前 Mac Bridge 设备的 Protocol v3 删除授权");
  }

  const timeoutController = new AbortController();
  const timeoutHandle = setTimeout(() => timeoutController.abort(), BRIDGE_DELETE_TIMEOUT_MS);

  let bridgeRes: Response;
  try {
    bridgeRes = await fetch(`${ctx.bridgeUrl.replace(/\/+$/, "")}/delete-jobs/execute`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${ctx.sessionToken}`,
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
    void ctx.refreshBridgeStatus();
    const isTimeout = isAbortError(err);
    return {
      kind: "lock_preserved",
      jobId,
      claimedPhotoIds,
      protectedPhotoIds,
      reason: isTimeout ? "timeout" : "network",
      message: isTimeout
        ? "Mac Bridge 执行响应超时，已保留任务锁定，请前往「待删队列」查询结果或对账"
        : "与 Mac Bridge 连接中断，已保留任务锁定，请前往「待删队列」对账",
    };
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
      void ctx.refreshBridgeStatus();
    }

    if (
      isBridgeOrigin &&
      errCode === "DELETE_FAILED" &&
      typeof errJson?.deviceId === "string" &&
      typeof errJson?.executionNonce === "string" &&
      typeof errJson?.executedAtMs === "number" &&
      typeof errJson?.completionProof === "string"
    ) {
      const msg = errJson.error?.message ?? "用户在系统弹窗取消了删除或 PhotoKit 执行失败";
      const receiptOutcome = await submitSharedProtocolV3Receipt({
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
      return {
        kind: "cancelled_on_bridge",
        jobId,
        claimedPhotoIds,
        protectedPhotoIds,
        message: msg,
        receiptOutcome,
      };
    }

    if (
      isBridgeOrigin &&
      errCode &&
      (PRE_EXECUTION_BRIDGE_ERROR_CODES.has(errCode) || errCode === "DELETE_FAILED")
    ) {
      const msg =
        bridgeRes.status === 401
          ? "Mac Bridge 会话已过期，请刷新探测后重试"
          : (errJson?.error?.message ?? "Mac Bridge 拒绝执行该删除任务");
      return abortUnexecutedClaim(msg);
    }

    if (bridgeRes.status >= 500) {
      void ctx.refreshBridgeStatus();
    }
    return {
      kind: "lock_preserved",
      jobId,
      claimedPhotoIds,
      protectedPhotoIds,
      reason: "unknown_http",
      httpStatus: bridgeRes.status,
      message: `本机通道返回未确认状态（HTTP ${bridgeRes.status}），已保留任务锁定，请前往「待删队列」核验或对账`,
    };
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
    return {
      kind: "lock_preserved",
      jobId,
      claimedPhotoIds,
      protectedPhotoIds,
      reason: "invalid_receipt",
      message: "Mac Bridge 返回了无法解析的回执，已保留任务锁定，请前往「待删队列」对账",
    };
  }

  if (
    !Array.isArray(bridgePayload.deletedIds) ||
    !Array.isArray(bridgePayload.skippedIds) ||
    typeof bridgePayload.deviceId !== "string" ||
    typeof bridgePayload.executionNonce !== "string" ||
    typeof bridgePayload.executedAtMs !== "number" ||
    typeof bridgePayload.completionProof !== "string"
  ) {
    return {
      kind: "lock_preserved",
      jobId,
      claimedPhotoIds,
      protectedPhotoIds,
      reason: "invalid_receipt",
      message: "Mac Bridge 回执缺少签名证明或照片明细，已保留任务锁定，请前往「待删队列」对账",
    };
  }

  const deletedIds = bridgePayload.deletedIds.filter((x): x is string => typeof x === "string");
  const skippedIds = bridgePayload.skippedIds.filter((x): x is string => typeof x === "string");

  const receiptOutcome = await submitSharedProtocolV3Receipt({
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

  return {
    kind: "completed",
    jobId,
    claimedPhotoIds,
    protectedPhotoIds,
    deletedIds,
    skippedIds,
    receiptOutcome,
  };
}

export async function createAndExecuteProtocolV3DeleteBatch(
  photoIds: readonly string[],
  ctx: ProtocolV3ExecutionContext,
): Promise<ExecuteProtocolV3JobResult> {
  const uniqueIds = Array.from(new Set(photoIds)).slice(0, MAX_DELETE_JOB_BATCH_SIZE);
  const created = await apiFetch<CreateDeleteJobResponse>("/api/delete-jobs", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ photo_ids: uniqueIds }),
  });
  return executeProtocolV3ClaimedJob(created.job.id, ctx);
}
