import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { resolve } from "node:path";
import * as v from "valibot";
import {
  IngestBatchSchema,
  MAX_ATOMIC_STATEMENTS,
  MAX_D1_PARAM_BYTES,
  MAX_PREVIEW_UPLOAD_BYTES,
  estimateIngestStatements,
  estimateMaxIngestParamBytes,
} from "../worker/src/schemas/ingest-schema.ts";
import { BridgeClientError, type BridgeCloudClient } from "./bridge-client.ts";
import {
  type MediaUploadSpec,
  type RawExp4Bench,
  type RawPhotoItem,
  type RawV3Results,
  type SyncPolicy,
  deriveDatasetSnapshotAt,
  mapDatasetToIngestPlan,
} from "./dataset-mapper.ts";

export interface SyncDatasetOptions {
  readonly client: BridgeCloudClient;
  readonly datasetDir: string;
  readonly photos: readonly RawPhotoItem[];
  readonly v3: RawV3Results;
  readonly exp4?: RawExp4Bench;
  readonly localDefaultPolicies?: Readonly<Record<string, SyncPolicy>>;
  readonly defaultPolicy?: SyncPolicy;
  readonly deviceId?: string;
  readonly libraryId: string;
  /** Authentic snapshot timestamp of the dataset export; defaults deterministically to max photo creationDate (NEVER Date.now()). */
  readonly snapshotAt?: number;
  readonly maxUploadConcurrency?: number;
  readonly onProgress?: (message: string) => void;
}

export interface SyncDatasetSummary {
  readonly uploadedMedia: number;
  readonly rekeyedTombstones: number;
  readonly batchesIngested: number;
  readonly totalFtsIndexed: number;
}

function isSyncPolicy(val: string | undefined): val is SyncPolicy {
  return val === "none" || val === "thumb_only" || val === "hd_preview";
}

async function runWithConcurrency<T>(
  items: readonly T[],
  limit: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      const item = items[idx];
      if (item !== undefined) {
        await worker(item);
      }
    }
  });
  await Promise.all(runners);
}

function validatePlanBatches(batches: readonly Record<string, unknown>[]): void {
  for (let i = 0; i < batches.length; i += 1) {
    const check = v.safeParse(IngestBatchSchema, batches[i]);
    if (!check.success) {
      throw new Error(
        `Pre-flight validation failed on batch #${i}: ${check.issues[0]?.message ?? "invalid payload"}`,
      );
    }
    const parsed = check.output;
    const hasReconcile = Boolean(
      parsed.reconcile &&
      (Object.keys(parsed.reconcile.active_face_ids_by_photo).length > 0 ||
        Object.keys(parsed.reconcile.active_scene_ids_by_day).length > 0 ||
        Object.keys(parsed.reconcile.active_cluster_ids_by_day).length > 0),
    );
    const requiresLibraryIdentity =
      parsed.photo_vision_signals.length > 0 ||
      parsed.photo_ai_analysis.length > 0 ||
      parsed.photo_faces.length > 0 ||
      parsed.scenes.length > 0 ||
      parsed.burst_clusters.length > 0 ||
      parsed.triage_decisions.length > 0 ||
      parsed.people.some((p) => p.cover_face_id !== null) ||
      hasReconcile;
    if (requiresLibraryIdentity && !parsed.library_id) {
      throw new Error(
        `Pre-flight batch #${i} requires explicit library_id for auxiliary/reconcile ingest`,
      );
    }
    const stmtCount = estimateIngestStatements(parsed);
    if (stmtCount > MAX_ATOMIC_STATEMENTS) {
      throw new Error(
        `Pre-flight batch #${i} exceeds SQL statement budget (${stmtCount} > ${MAX_ATOMIC_STATEMENTS})`,
      );
    }
    const maxParamBytes = estimateMaxIngestParamBytes(parsed);
    if (maxParamBytes > MAX_D1_PARAM_BYTES) {
      throw new Error(
        `Pre-flight batch #${i} exceeds D1 parameter byte budget (${maxParamBytes} > ${MAX_D1_PARAM_BYTES})`,
      );
    }
  }
}

/**
 * Executes the complete Bridge sync pipeline with automatic tombstone re-versioning:
 * 1. Reads live cloud sync policies (`GET /api/bridge/sync-policies`).
 * 2. Pre-flight validates local preview files (size bounds + SHA-256) without pinning buffers in RAM.
 * 3. Pre-flight validates all ingest batches against schema & 500-statement SQL budget.
 * 4. Uploads previews; if any key was previously purged (`409 KEY_PENDING_PURGE`), generates a fresh
 *    per-file nonce, rebuilds the plan so upload & ingest keys match identically, and uploads the
 *    re-versioned keys cleanly before ingesting all batches.
 */
export async function executeDatasetSync(options: SyncDatasetOptions): Promise<SyncDatasetSummary> {
  const {
    client,
    datasetDir,
    photos,
    v3,
    exp4,
    localDefaultPolicies = {},
    defaultPolicy = "hd_preview",
    deviceId,
    libraryId,
    snapshotAt,
    maxUploadConcurrency = 6,
    onProgress,
  } = options;
  const normalizedLibraryId = libraryId?.trim();
  if (!normalizedLibraryId) {
    throw new Error(
      "Missing required libraryId for dataset sync: provide a non-empty Apple Photos libraryId before uploading media or ingesting batches.",
    );
  }
  const effectiveSnapshotAt = snapshotAt ?? deriveDatasetSnapshotAt(photos);

  const cloudPolicies = await client.getSyncPolicies();
  const effectiveDayPolicies: Record<string, SyncPolicy> = { ...localDefaultPolicies };
  for (const [dayKey, policy] of Object.entries(cloudPolicies)) {
    if (isSyncPolicy(policy)) {
      effectiveDayPolicies[dayKey] = policy;
    }
  }

  const mediaContentHashes: Record<string, string> = {};
  for (const p of photos) {
    const policy = effectiveDayPolicies[p.day] ?? defaultPolicy;
    const neededPaths: string[] = [];
    if (policy !== "none" && p.thumb512Path) neededPaths.push(p.thumb512Path);
    if (policy === "hd_preview" && p.thumb1024Path) neededPaths.push(p.thumb1024Path);

    for (const relPath of neededPaths) {
      if (mediaContentHashes[relPath]) continue;
      const absPath = resolve(datasetDir, relPath);
      if (!existsSync(absPath)) {
        throw new Error(`Missing local preview file before upload: ${absPath}`);
      }
      const stat = statSync(absPath);
      if (stat.size <= 0) {
        throw new Error(`Empty local preview file before upload: ${absPath}`);
      }
      if (stat.size > MAX_PREVIEW_UPLOAD_BYTES) {
        throw new Error(`Preview file exceeds 4 MiB limit (${stat.size} bytes): ${absPath}`);
      }
      const bytes = readFileSync(absPath);
      mediaContentHashes[relPath] = createHash("sha256").update(bytes).digest("hex").slice(0, 12);
    }
  }

  const keyNonces: Record<string, string> = {};
  const uploadedKeys = new Set<string>();
  let plan = mapDatasetToIngestPlan({
    photos,
    v3,
    exp4,
    dayPolicies: effectiveDayPolicies,
    defaultPolicy,
    mediaContentHashes,
    keyNonces,
    deviceId,
    libraryId: normalizedLibraryId,
    snapshotAt: effectiveSnapshotAt,
  });
  validatePlanBatches(plan.batches);

  onProgress?.(
    `[sync] 预检通过：准备上传 ${plan.mediaUploads.length} 个 R2 预览文件，并分 ${plan.batches.length} 批原子入库 ${photos.length} 张照片...`,
  );

  let rekeyedTombstones = 0;
  const MAX_REKEY_ATTEMPTS = 3;

  for (let attempt = 0; attempt < MAX_REKEY_ATTEMPTS; attempt += 1) {
    const pendingUploads: MediaUploadSpec[] = plan.mediaUploads.filter(
      (spec) => !uploadedKeys.has(spec.key),
    );
    const tombstonedPaths = new Set<string>();

    await runWithConcurrency(pendingUploads, maxUploadConcurrency, async (spec) => {
      const absPath = resolve(datasetDir, spec.localRelativePath);
      const bytes = new Uint8Array(readFileSync(absPath));
      try {
        await client.uploadMedia(spec.key, bytes, spec.contentType);
        uploadedKeys.add(spec.key);
      } catch (err) {
        if (err instanceof BridgeClientError && err.status === 409) {
          tombstonedPaths.add(spec.localRelativePath);
          return;
        }
        throw err;
      }
    });

    if (tombstonedPaths.size === 0) {
      break;
    }

    if (attempt === MAX_REKEY_ATTEMPTS - 1) {
      throw new Error(
        `Exceeded max re-versioning attempts for tombstoned media (${tombstonedPaths.size} remaining)`,
      );
    }

    for (const relPath of tombstonedPaths) {
      keyNonces[relPath] = randomBytes(4).toString("hex");
      rekeyedTombstones += 1;
    }

    // Rebuild the plan with consistent per-file version nonces for BOTH uploads and ingest payloads.
    plan = mapDatasetToIngestPlan({
      photos,
      v3,
      exp4,
      dayPolicies: effectiveDayPolicies,
      defaultPolicy,
      mediaContentHashes,
      keyNonces,
      deviceId,
      libraryId: normalizedLibraryId,
      snapshotAt: effectiveSnapshotAt,
    });
    validatePlanBatches(plan.batches);
    onProgress?.(
      `[sync] 检测到 ${tombstonedPaths.size} 个已清理历史 Key，已自动生成新版本 Key 重试上传...`,
    );
  }

  onProgress?.(`[sync] R2 预览上传完成: ${uploadedKeys.size}/${plan.mediaUploads.length}`);

  let totalFtsIndexed = 0;
  for (let i = 0; i < plan.batches.length; i += 1) {
    const batch = plan.batches[i];
    if (!batch) continue;
    const result = await client.ingestBatch(batch);
    totalFtsIndexed += result.counts.ftsIndexed ?? 0;
    onProgress?.(
      `[sync] 批次 ${i + 1}/${plan.batches.length} 入库成功: ${JSON.stringify(result.counts)}`,
    );
  }

  return {
    uploadedMedia: uploadedKeys.size,
    rekeyedTombstones,
    batchesIngested: plan.batches.length,
    totalFtsIndexed,
  };
}
