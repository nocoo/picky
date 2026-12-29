import * as v from "valibot";
import {
  computeDeleteOutcomeDigest,
  constantTimeEqual,
  decryptSecret,
  signBridgeDeleteGrant,
  verifyBridgeCompletionProof,
  verifyBridgeReconcileProof,
} from "../crypto.ts";
import { errorJson } from "../errors.ts";
import { drainDirtyMemoryFts } from "../fts-index.ts";
import { drainR2PurgeQueue, sqlKeyUnreferencedInPhotos } from "../r2-purge.ts";
import type { AccessUser, Env } from "../types.ts";
import {
  PHOTO_FROM_JOINS,
  PHOTO_SELECT_COLUMNS,
  type PhotoJoinedRow,
  loadAllPeople,
  mapPhotoRow,
} from "./album.ts";
import {
  SQL_DAY_PENDING_ACTIVE_CLUSTERS,
  SQL_IS_NOT_PROTECTED,
  SQL_IS_PROTECTED,
  buildDayStatusSql,
  isPhotoProtectedRow,
} from "./curation.ts";

const POSITIVE_INT_RE = /^[1-9]\d*$/;
const NON_NEG_INT_RE = /^\d+$/;
const DELETE_PROTOCOL_VERSION = 3;
const DELETE_GRANT_TTL_SEC = 30;
const RECONCILE_CHALLENGE_TTL_SEC = 60;
const MAX_CLOCK_SKEW_SEC = 300;
export const LEGACY_PRE_0006_EXECUTION_NONCE = "legacy-pre-0006";

// P1-5: Unified trusted active sentinel definition — excludes photos locked by ANY other
// running delete job (whose live Apple Photos existence is uncertain) so two concurrent executing
// jobs can NEVER deadlock each other's ground-truth reconciliation!
const SQL_TRUSTED_SENTINEL_PHOTO = `(
  p.asset_status = 'active'
  AND NOT EXISTS (
    SELECT 1 FROM triage_decisions td_lock
    JOIN delete_jobs dj_lock ON dj_lock.id = td_lock.delete_job_id
    WHERE td_lock.photo_id = p.local_id
      AND dj_lock.status = 'running'
  )
)`;

export type DeleteClaimChannel = "user_direct" | "bridge_poll";

interface DeleteJobRow {
  id: number;
  requested_at: number;
  requested_by: string;
  status: string;
  photo_count: number;
  estimated_bytes: number;
  executed_at: number | null;
  error_message: string | null;
  claimed_by?: string | null;
  phase?: string | null;
  protection_invalidated?: number | null;
  exec_device_id?: string | null;
  exec_nonce?: string | null;
  exec_library_id?: string | null;
}

interface StagedPhotoJoinedRow extends PhotoJoinedRow {
  override_favorite: number;
  explicit_protected: number;
  decision_version: number;
  delete_job_id: number | null;
  delete_job_status: string | null;
  source_library_id: string | null;
}

export interface SignedBridgeDeleteGrant {
  readonly grantVersion: 3;
  readonly deviceId: string;
  readonly jobId: number;
  readonly executionToken: string;
  readonly exp: number;
  readonly sig: string;
}

function parseBoundedInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === null) return fallback;
  if (!NON_NEG_INT_RE.test(raw)) return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < min || n > max) return null;
  return n;
}

/**
 * P3-3: Scoped protection query restricted strictly to the relevant candidate photo IDs
 * so Bridge payloads remain tiny even when the full photo library has tens of thousands of
 * protected assets.
 */
async function loadProtectedPhotoIdsForSet(
  db: D1Database,
  photoIds: readonly string[],
): Promise<string[]> {
  if (photoIds.length === 0) return [];
  const res = await db
    .prepare(
      `SELECT p.local_id
       FROM photos p
       LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
       LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
       LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
       LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
       WHERE p.local_id IN (SELECT value FROM json_each(?))
         AND (p.asset_status != 'active' OR ${SQL_IS_PROTECTED})`,
    )
    .bind(JSON.stringify(Array.from(new Set(photoIds))))
    .all<{ local_id: string }>();
  return res.results.map((r) => r.local_id);
}

async function mintBridgeDeleteGrantIfRegistered(
  env: Env,
  params: {
    jobId: number;
    executionToken: string;
    localIds: readonly string[];
    protectedIds: readonly string[];
    now: number;
    preferredDeviceId?: string | null;
    sourceLibraryId?: string | null;
  },
): Promise<SignedBridgeDeleteGrant | null> {
  if (!env.BRIDGE_SECRET_ENC_KEY || env.BRIDGE_SECRET_ENC_KEY.length < 16) {
    return null;
  }
  let device: {
    device_id: string;
    secret_ciphertext: string;
    library_id: string | null;
  } | null;
  if (params.preferredDeviceId) {
    device = await env.DB.prepare(
      `SELECT d.device_id, d.secret_ciphertext, l.library_id
       FROM bridge_devices d
       LEFT JOIN bridge_device_libraries l ON l.device_id = d.device_id
       WHERE d.device_id = ?`,
    )
      .bind(params.preferredDeviceId)
      .first<{ device_id: string; secret_ciphertext: string; library_id: string | null }>();
    if (
      device &&
      params.sourceLibraryId &&
      device.library_id &&
      device.library_id !== params.sourceLibraryId
    ) {
      return null;
    }
  } else if (params.sourceLibraryId) {
    device = await env.DB.prepare(
      `SELECT d.device_id, d.secret_ciphertext, l.library_id
       FROM bridge_devices d
       JOIN bridge_device_libraries l ON l.device_id = d.device_id
       WHERE l.library_id = ?
       ORDER BY d.last_seen_at DESC, d.device_id ASC
       LIMIT 1`,
    )
      .bind(params.sourceLibraryId)
      .first<{ device_id: string; secret_ciphertext: string; library_id: string | null }>();
  } else {
    device = await env.DB.prepare(
      `SELECT d.device_id, d.secret_ciphertext, l.library_id
       FROM bridge_devices d
       LEFT JOIN bridge_device_libraries l ON l.device_id = d.device_id
       ORDER BY d.last_seen_at DESC, d.device_id ASC
       LIMIT 1`,
    ).first<{ device_id: string; secret_ciphertext: string; library_id: string | null }>();
  }
  if (!device) return null;
  try {
    const bridgeSecret = await decryptSecret(device.secret_ciphertext, env.BRIDGE_SECRET_ENC_KEY);
    const exp = params.now + DELETE_GRANT_TTL_SEC;
    const sig = await signBridgeDeleteGrant(
      {
        deviceId: device.device_id,
        jobId: params.jobId,
        executionToken: params.executionToken,
        localIds: params.localIds,
        protectedIds: params.protectedIds,
        exp,
      },
      bridgeSecret,
    );
    return {
      grantVersion: 3,
      deviceId: device.device_id,
      jobId: params.jobId,
      executionToken: params.executionToken,
      exp,
      sig,
    };
  } catch {
    return null;
  }
}

function buildAffectedDaysRecalcStmt(
  db: D1Database,
  deletedIdsJson: string,
  jobId: number,
  completionMutationId: string,
  now: number,
): D1PreparedStatement {
  // P2-6: Derive affected days from in-transaction photo rows and recalculate photo_count,
  // pending_quiz_count, triage_status, and reviewed_at under the same completion CAS gate.
  const { triageStatusExpr, reviewedAtExpr } = buildDayStatusSql();
  return db
    .prepare(
      `UPDATE days
       SET photo_count = (
             SELECT COUNT(*) FROM photos p
             WHERE p.day_key = days.day_key AND p.asset_status != 'deleted'
           ),
           pending_quiz_count = ${SQL_DAY_PENDING_ACTIVE_CLUSTERS},
           triage_status = ${triageStatusExpr},
           reviewed_at = ${reviewedAtExpr}
       WHERE day_key IN (
         SELECT DISTINCT p.day_key FROM photos p
         WHERE p.local_id IN (SELECT value FROM json_each(?))
       )
       AND EXISTS (
         SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
       )`,
    )
    .bind(now, deletedIdsJson, jobId, completionMutationId);
}

export async function handleGetStaging(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const historyLimit = parseBoundedInt(url.searchParams.get("history_limit"), 30, 1, 100);
  const historyOffset = parseBoundedInt(url.searchParams.get("history_offset"), 0, 0, 100_000);
  if (historyLimit === null || historyOffset === null) {
    return errorJson("BAD_REQUEST", "Invalid pagination parameters", 400);
  }

  const [
    peopleData,
    stagedRes,
    activeJobsRes,
    historyJobsRes,
    historyCountRow,
    jobLinksRes,
    sentinelRes,
  ] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT ${PHOTO_SELECT_COLUMNS},
                COALESCE(ppo.user_favorite, 0) AS override_favorite,
                COALESCE(pss.explicit_protected, 0) AS explicit_protected,
                COALESCE(tv.version, 1) AS decision_version,
                td.delete_job_id,
                dj.status AS delete_job_status,
                psl.library_id AS source_library_id
         ${PHOTO_FROM_JOINS}
         LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
         LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
         LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
         LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
         LEFT JOIN delete_jobs dj ON dj.id = td.delete_job_id
         WHERE td.decision = 'stage_delete'
           AND p.asset_status != 'deleted'
         ORDER BY p.day_key DESC, p.creation_ts ASC, p.local_id ASC`,
    ).all<StagedPhotoJoinedRow>(),
    // Always return ALL active queued/running jobs without truncation so no locked job is hidden.
    env.DB.prepare(
      `SELECT dj.id, dj.requested_at, dj.requested_by, dj.status, dj.photo_count,
                dj.estimated_bytes, dj.executed_at, dj.error_message,
                l.claimed_by,
                r.phase,
                COALESCE(r.protection_invalidated, 0) AS protection_invalidated,
                e.device_id AS exec_device_id,
                e.execution_nonce AS exec_nonce,
                e.library_id AS exec_library_id
         FROM delete_jobs dj
         LEFT JOIN delete_job_leases l ON l.job_id = dj.id
         LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
         LEFT JOIN delete_job_executions e ON e.job_id = dj.id
         WHERE dj.status IN ('queued', 'running')
         ORDER BY dj.id DESC`,
    ).all<DeleteJobRow>(),
    env.DB.prepare(
      `SELECT dj.id, dj.requested_at, dj.requested_by, dj.status, dj.photo_count,
                dj.estimated_bytes, dj.executed_at, dj.error_message,
                l.claimed_by,
                r.phase,
                COALESCE(r.protection_invalidated, 0) AS protection_invalidated,
                e.device_id AS exec_device_id,
                e.execution_nonce AS exec_nonce,
                e.library_id AS exec_library_id
         FROM delete_jobs dj
         LEFT JOIN delete_job_leases l ON l.job_id = dj.id
         LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
         LEFT JOIN delete_job_executions e ON e.job_id = dj.id
         WHERE dj.status NOT IN ('queued', 'running', 'creating')
         ORDER BY dj.id DESC
         LIMIT ? OFFSET ?`,
    )
      .bind(historyLimit + 1, historyOffset)
      .all<DeleteJobRow>(),
    env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM delete_jobs WHERE status NOT IN ('queued', 'running', 'creating')",
    ).first<{ cnt: number }>(),
    env.DB.prepare(
      `SELECT td.delete_job_id, td.photo_id, psl.library_id AS source_library_id
         FROM triage_decisions td
         JOIN delete_jobs dj ON dj.id = td.delete_job_id
         LEFT JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
         WHERE td.delete_job_id IS NOT NULL AND dj.status IN ('queued', 'running')`,
    ).all<{
      delete_job_id: number;
      photo_id: string;
      source_library_id: string | null;
    }>(),
    // P1-2: Return general active library photos (caller filters out only the specific job's own
    // photoIds) so multi-job queues never starve valid sentinels.
    env.DB.prepare(
      `SELECT p.local_id
         FROM photos p
         WHERE p.asset_status = 'active'
         ORDER BY p.is_favorite DESC, p.synced_at DESC, p.local_id ASC
         LIMIT 10`,
    ).all<{ local_id: string }>(),
  ]);

  const photoIdsByJob = new Map<number, string[]>();
  const sourceLibraryByJob = new Map<number, string>();
  for (const link of jobLinksRes.results) {
    const list = photoIdsByJob.get(link.delete_job_id) ?? [];
    list.push(link.photo_id);
    photoIdsByJob.set(link.delete_job_id, list);
    if (link.source_library_id && !sourceLibraryByJob.has(link.delete_job_id)) {
      sourceLibraryByJob.set(link.delete_job_id, link.source_library_id);
    }
  }

  let estimatedBytes = 0;
  let executableBytes = 0;
  let unknownBytesCount = 0;
  let unassignedCount = 0;
  let lockedInJobCount = 0;
  let protectedStagedCount = 0;
  let missingStagedCount = 0;
  let unownedStagedCount = 0;
  const protectedIds: string[] = [];

  const stagedPhotos = stagedRes.results.map((row) => {
    const isProtected = isPhotoProtectedRow(row);
    const isMissing = row.asset_status !== "active";
    const isUnowned = !row.source_library_id;
    const activeJobId =
      row.delete_job_status === "queued" || row.delete_job_status === "running"
        ? row.delete_job_id
        : null;

    if (isProtected) {
      protectedStagedCount += 1;
      protectedIds.push(row.local_id);
    } else if (isMissing) {
      missingStagedCount += 1;
    } else if (isUnowned && activeJobId === null) {
      unownedStagedCount += 1;
    } else {
      if (row.orig_bytes !== null && Number.isFinite(row.orig_bytes)) {
        estimatedBytes += row.orig_bytes;
        if (activeJobId === null) {
          executableBytes += row.orig_bytes;
        }
      } else {
        unknownBytesCount += 1;
      }
      if (activeJobId === null) {
        unassignedCount += 1;
      } else {
        lockedInJobCount += 1;
      }
    }

    return {
      ...mapPhotoRow(row, peopleData.byId, "display"),
      isFavorite: row.is_favorite === 1 || row.override_favorite === 1,
      decisionVersion: row.decision_version,
      isProtected,
      sourceLibraryId: row.source_library_id ?? null,
      deleteJobId: activeJobId,
      deleteJobStatus: activeJobId !== null ? row.delete_job_status : null,
    };
  });

  const sentinelsByJob = new Map<number, string[]>();
  if (activeJobsRes.results.length > 0) {
    // P1-1, P1-2, P1-5: Strict same-library trusted active sentinels outside ALL running delete jobs;
    // returns [] cleanly when all remaining same-library active photos are in running delete jobs.
    const sentinelStmts = activeJobsRes.results.map((job) =>
      env.DB.prepare(
        `SELECT p.local_id
         FROM photos p
         JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
         WHERE ${SQL_TRUSTED_SENTINEL_PHOTO}
           AND p.local_id NOT IN (
             SELECT td.photo_id FROM triage_decisions td WHERE td.delete_job_id = ?
           )
           AND psl.library_id = (
             SELECT psl2.library_id
             FROM triage_decisions td2
             JOIN photo_source_libraries psl2 ON psl2.photo_id = td2.photo_id
             WHERE td2.delete_job_id = ?
             LIMIT 1
           )
         ORDER BY p.is_favorite DESC, p.synced_at DESC, p.local_id ASC
         LIMIT 3`,
      ).bind(job.id, job.id),
    );
    const sentinelBatchRes = await env.DB.batch(sentinelStmts);
    for (let i = 0; i < activeJobsRes.results.length; i += 1) {
      const job = activeJobsRes.results[i];
      if (!job) continue;
      const rows = (sentinelBatchRes[i]?.results ?? []) as Array<{ local_id: string }>;
      sentinelsByJob.set(
        job.id,
        rows.map((r) => r.local_id),
      );
    }
  }

  const hasMoreHistory = historyJobsRes.results.length > historyLimit;
  const historyRows = hasMoreHistory
    ? historyJobsRes.results.slice(0, historyLimit)
    : historyJobsRes.results;

  const mapJob = (job: DeleteJobRow) => {
    const isLegacyExecuting =
      job.status === "running" &&
      job.phase === "executing" &&
      !job.exec_nonce &&
      !job.exec_device_id &&
      !job.exec_library_id;
    return {
      id: job.id,
      requestedAt: job.requested_at,
      requestedBy: job.requested_by,
      status: job.status,
      claimedBy: job.claimed_by ?? null,
      phase: job.phase ?? null,
      executionDeviceId: job.exec_device_id ?? null,
      executionNonce:
        job.exec_nonce ?? (isLegacyExecuting ? LEGACY_PRE_0006_EXECUTION_NONCE : null),
      executionLibraryId: job.exec_library_id ?? null,
      sourceLibraryId: job.exec_library_id ?? sourceLibraryByJob.get(job.id) ?? null,
      protectionInvalidated: job.protection_invalidated === 1,
      photoCount: job.photo_count,
      estimatedBytes: job.estimated_bytes,
      executedAt: job.executed_at,
      errorMessage: job.error_message,
      photoIds: photoIdsByJob.get(job.id) ?? [],
      reconcileSentinelIds: sentinelsByJob.get(job.id) ?? [],
    };
  };

  const deleteJobs = [...activeJobsRes.results.map(mapJob), ...historyRows.map(mapJob)];

  return Response.json({
    stagedPhotos,
    summary: {
      totalCount: unassignedCount + lockedInJobCount,
      unassignedCount,
      executableCount: unassignedCount,
      lockedInJobCount,
      protectedStagedCount,
      missingStagedCount,
      unownedStagedCount,
      estimatedBytes,
      executableBytes,
      unknownBytesCount,
    },
    deleteJobs,
    pagination: {
      activeJobCount: activeJobsRes.results.length,
      historyTotalCount: historyCountRow?.cnt ?? 0,
      hasMoreHistory,
    },
    protectedIds,
    librarySentinelIds: sentinelRes.results.map((r) => r.local_id),
  });
}

const CreateDeleteJobSchema = v.strictObject({
  photo_ids: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
    v.minLength(1),
    v.maxLength(500),
  ),
});

interface EligibleDeletePhotoRow {
  local_id: string;
  orig_bytes: number | null;
  is_favorite: number;
  override_favorite: number;
  explicit_protected: number;
  adjustments_state: number;
  can_delete: number;
  asset_status: string;
  effective_category: string | null;
  decision: string | null;
  delete_job_id: number | null;
  delete_job_status: string | null;
  source_library_id: string | null;
}

export async function handleCreateDeleteJob(
  request: Request,
  user: AccessUser,
  env: Env,
): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return errorJson("BAD_REQUEST", "Content-Type must be application/json", 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(CreateDeleteJobSchema, rawBody);
  if (!parsed.success) {
    return errorJson(
      "VALIDATION_ERROR",
      parsed.issues[0]?.message ?? "photo_ids must be a non-empty array (1-500 items)",
      400,
    );
  }

  const explicitIds = parsed.output.photo_ids;
  const dedup = Array.from(new Set(explicitIds));
  if (dedup.length !== explicitIds.length) {
    return errorJson("DUPLICATE_PHOTO_ID", "photo_ids contains duplicate entries", 400);
  }

  const res = await env.DB.prepare(
    `SELECT p.local_id, p.orig_bytes, p.is_favorite,
            COALESCE(ppo.user_favorite, 0) AS override_favorite,
            COALESCE(pss.explicit_protected, 0) AS explicit_protected,
            p.adjustments_state, p.can_delete, p.asset_status,
            ai.effective_category, td.decision, td.delete_job_id, dj.status AS delete_job_status,
            psl.library_id AS source_library_id
     FROM photos p
     LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
     LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
     LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
     LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
     LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
     LEFT JOIN delete_jobs dj ON dj.id = td.delete_job_id
     WHERE p.local_id IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(dedup))
    .all<EligibleDeletePhotoRow>();

  if (res.results.length !== dedup.length) {
    return errorJson("NOT_FOUND", "One or more requested photos do not exist", 404);
  }
  const distinctSourceLibraries = new Set<string>();
  for (const row of res.results) {
    if (row.asset_status !== "active") {
      return errorJson(
        "NOT_FOUND",
        `Photo ${row.local_id} is not active (${row.asset_status})`,
        404,
      );
    }
    if (isPhotoProtectedRow(row)) {
      return errorJson("PROTECTED_PHOTO", `Photo ${row.local_id} is protected`, 409);
    }
    if (row.decision !== "stage_delete") {
      return errorJson("BAD_REQUEST", `Photo ${row.local_id} is not staged for deletion`, 400);
    }
    if (row.delete_job_status === "queued" || row.delete_job_status === "running") {
      return errorJson(
        "DELETE_JOB_IN_FLIGHT",
        `Photo ${row.local_id} is already attached to delete job #${row.delete_job_id}`,
        409,
      );
    }
    if (!row.source_library_id) {
      return errorJson(
        "MISSING_SOURCE_LIBRARY",
        `Photo ${row.local_id} lacks a verified source Apple Photos library; re-sync from Mac Bridge before deleting`,
        409,
      );
    }
    distinctSourceLibraries.add(row.source_library_id);
  }
  if (distinctSourceLibraries.size !== 1) {
    return errorJson(
      "MIXED_SOURCE_LIBRARIES",
      "Requested photos belong to multiple Apple Photos libraries; create separate delete jobs per library",
      409,
    );
  }

  const selectedIds = dedup;
  const selectedIdsJson = JSON.stringify(selectedIds);
  const estimatedBytes = res.results.reduce((acc, c) => acc + (c.orig_bytes ?? 0), 0);
  const now = Math.floor(Date.now() / 1000);
  const creationToken = crypto.randomUUID();

  // Single-batch atomic create -> lease -> attach -> publish ('creating' -> 'queued').
  const batchRes = await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO delete_jobs (requested_at, requested_by, status, photo_count, estimated_bytes, error_message)
       SELECT ?, ?, 'creating', ?, ?, ?
       WHERE (
         SELECT COUNT(*)
         FROM json_each(?) j
         JOIN triage_decisions td ON td.photo_id = j.value
         JOIN photos p ON p.local_id = td.photo_id
         LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
         LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
         LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
         WHERE td.decision = 'stage_delete'
           AND (
             td.delete_job_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM delete_jobs dj WHERE dj.id = td.delete_job_id AND dj.status IN ('queued', 'running')
             )
           )
           AND p.asset_status = 'active'
           AND ${SQL_IS_NOT_PROTECTED}
       ) = ?
       AND (
         SELECT COUNT(*)
         FROM json_each(?) j
         JOIN photo_source_libraries psl ON psl.photo_id = j.value
       ) = ?
       AND (
         SELECT COUNT(DISTINCT psl.library_id)
         FROM json_each(?) j
         JOIN photo_source_libraries psl ON psl.photo_id = j.value
       ) = 1`,
    ).bind(
      now,
      user.email,
      selectedIds.length,
      estimatedBytes,
      creationToken,
      selectedIdsJson,
      selectedIds.length,
      selectedIdsJson,
      selectedIds.length,
      selectedIdsJson,
    ),
    env.DB.prepare(
      `INSERT INTO delete_job_leases (job_id, creation_token)
       SELECT id, ?
       FROM delete_jobs
       WHERE status = 'creating' AND error_message = ?`,
    ).bind(creationToken, creationToken),
    env.DB.prepare(
      `UPDATE triage_decisions
       SET delete_job_id = (SELECT job_id FROM delete_job_leases WHERE creation_token = ?),
           decided_at = ?
       WHERE photo_id IN (SELECT value FROM json_each(?))
         AND EXISTS (SELECT 1 FROM delete_job_leases WHERE creation_token = ?)
         AND decision = 'stage_delete'
         AND (
           delete_job_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM delete_jobs dj WHERE dj.id = triage_decisions.delete_job_id AND dj.status IN ('queued', 'running')
           )
         )
         AND EXISTS (
           SELECT 1 FROM photos p
           LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
           LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
           LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
           LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
           WHERE p.local_id = triage_decisions.photo_id
             AND p.asset_status = 'active'
             AND ${SQL_IS_NOT_PROTECTED}
         )`,
    ).bind(creationToken, now, selectedIdsJson, creationToken),
    env.DB.prepare(
      `UPDATE delete_jobs
       SET status = 'queued',
           error_message = NULL
       WHERE id = (SELECT job_id FROM delete_job_leases WHERE creation_token = ?)
         AND status = 'creating'
         AND (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = delete_jobs.id) = ?
       RETURNING id, requested_at, requested_by, status, photo_count, estimated_bytes`,
    ).bind(creationToken, selectedIds.length),
    env.DB.prepare(
      `UPDATE triage_decisions
       SET delete_job_id = NULL
       WHERE delete_job_id = (
         SELECT dj.id FROM delete_jobs dj
         JOIN delete_job_leases l ON l.job_id = dj.id
         WHERE l.creation_token = ? AND dj.status = 'creating'
       )`,
    ).bind(creationToken),
    env.DB.prepare(
      `DELETE FROM delete_jobs
       WHERE id = (SELECT job_id FROM delete_job_leases WHERE creation_token = ?)
         AND status = 'creating'`,
    ).bind(creationToken),
  ]);

  const job = batchRes[3]?.results?.[0] as
    | {
        id: number;
        requested_at: number;
        requested_by: string;
        status: string;
        photo_count: number;
        estimated_bytes: number;
      }
    | undefined;

  if (!job) {
    return errorJson(
      "CONFLICT",
      "Staged photo state changed concurrently; please refresh and retry",
      409,
    );
  }

  const protectedIds = await loadProtectedPhotoIdsForSet(env.DB, selectedIds);

  return Response.json(
    {
      job: {
        id: job.id,
        status: job.status,
        photoCount: job.photo_count,
        estimatedBytes: job.estimated_bytes,
        requestedAt: job.requested_at,
        requestedBy: job.requested_by,
        photoIds: selectedIds,
      },
      protectedIds,
    },
    { status: 201 },
  );
}

function parseJobId(rawId: string): number | null {
  if (!POSITIVE_INT_RE.test(rawId)) return null;
  const id = Number(rawId);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

export async function handleCancelDeleteJob(env: Env, rawId: string): Promise<Response> {
  const jobId = parseJobId(rawId);
  if (jobId === null) {
    return errorJson("BAD_REQUEST", "Invalid delete job ID", 400);
  }

  const existing = await env.DB.prepare("SELECT id, status FROM delete_jobs WHERE id = ?")
    .bind(jobId)
    .first<{ id: number; status: string }>();
  if (!existing || existing.status === "creating") {
    return errorJson("NOT_FOUND", `Delete job #${jobId} not found`, 404);
  }

  const now = Math.floor(Date.now() / 1000);
  const res = await env.DB.batch([
    env.DB.prepare(
      "UPDATE delete_jobs SET status = 'cancelled', executed_at = ? WHERE id = ? AND status = 'queued'",
    ).bind(now, jobId),
    env.DB.prepare(
      `UPDATE triage_decisions
       SET delete_job_id = NULL
       WHERE delete_job_id = ?
         AND decision = 'stage_delete'
         AND EXISTS (SELECT 1 FROM delete_jobs WHERE id = ? AND status = 'cancelled')`,
    ).bind(jobId, jobId),
  ]);

  if ((res[0]?.meta?.changes ?? 0) === 0) {
    return errorJson(
      "INVALID_JOB_STATE",
      `Delete job #${jobId} cannot be cancelled (current status: ${existing.status})`,
      409,
    );
  }

  return Response.json({
    jobId,
    status: "cancelled",
    releasedPhotos: res[1]?.meta?.changes ?? 0,
  });
}

export async function handleBridgePendingDeleteJobs(env: Env): Promise<Response> {
  const [jobsRes, linksRes] = await Promise.all([
    env.DB.prepare(
      `SELECT id, requested_at, requested_by, status, photo_count, estimated_bytes, executed_at, error_message
       FROM delete_jobs
       WHERE status = 'queued'
       ORDER BY id ASC
       LIMIT 20`,
    ).all<DeleteJobRow>(),
    env.DB.prepare(
      `SELECT td.delete_job_id, td.photo_id
       FROM triage_decisions td
       JOIN delete_jobs dj ON dj.id = td.delete_job_id
       JOIN photos p ON p.local_id = td.photo_id
       LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
       LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
       LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
       WHERE dj.status = 'queued'
         AND td.decision = 'stage_delete'
         AND p.asset_status = 'active'
         AND ${SQL_IS_NOT_PROTECTED}`,
    ).all<{ delete_job_id: number; photo_id: string }>(),
  ]);

  const idsByJob = new Map<number, string[]>();
  const allLinkedIds: string[] = [];
  for (const row of linksRes.results) {
    const list = idsByJob.get(row.delete_job_id) ?? [];
    list.push(row.photo_id);
    idsByJob.set(row.delete_job_id, list);
    allLinkedIds.push(row.photo_id);
  }

  const protectedSet = new Set(await loadProtectedPhotoIdsForSet(env.DB, allLinkedIds));

  return Response.json({
    jobs: jobsRes.results.map((job) => {
      const photoIds = idsByJob.get(job.id) ?? [];
      return {
        id: job.id,
        requestedAt: job.requested_at,
        requestedBy: job.requested_by,
        status: job.status,
        photoCount: photoIds.length,
        estimatedBytes: job.estimated_bytes,
        photoIds,
        protectedIds: photoIds.filter((id) => protectedSet.has(id)),
      };
    }),
  });
}

const ClaimDeleteJobSchema = v.strictObject({
  claim_idempotency_key: v.optional(v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(128))),
  device_id: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
});

export async function handleClaimDeleteJob(
  request: Request,
  env: Env,
  rawId: string,
  channel: DeleteClaimChannel,
): Promise<Response> {
  const jobId = parseJobId(rawId);
  if (jobId === null) {
    return errorJson("BAD_REQUEST", "Invalid delete job ID", 400);
  }

  let claimIdempotencyKey: string | null = null;
  let requestedDeviceId: string | null = null;
  const contentType = request.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    let rawBody: unknown;
    try {
      rawBody = await request.json();
    } catch {
      return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
    }
    const parsed = v.safeParse(ClaimDeleteJobSchema, rawBody);
    if (!parsed.success) {
      return errorJson(
        "VALIDATION_ERROR",
        parsed.issues[0]?.message ?? "Invalid claim payload",
        400,
      );
    }
    claimIdempotencyKey = parsed.output.claim_idempotency_key ?? null;
    requestedDeviceId = parsed.output.device_id ?? null;
  }

  const [existing, jobLibRows] = await Promise.all([
    env.DB.prepare(
      `SELECT dj.id, dj.requested_at, dj.requested_by, dj.status, dj.photo_count, dj.estimated_bytes,
              l.claimed_by, l.execution_token, l.completion_mutation_id,
              r.claim_idempotency_key, r.phase,
              COALESCE(r.protection_invalidated, 0) AS protection_invalidated
       FROM delete_jobs dj
       LEFT JOIN delete_job_leases l ON l.job_id = dj.id
       LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
       WHERE dj.id = ?`,
    )
      .bind(jobId)
      .first<
        DeleteJobRow & {
          execution_token: string | null;
          completion_mutation_id: string | null;
          claim_idempotency_key: string | null;
        }
      >(),
    env.DB.prepare(
      `SELECT DISTINCT psl.library_id
       FROM triage_decisions td
       JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
       WHERE td.delete_job_id = ?`,
    )
      .bind(jobId)
      .all<{ library_id: string }>(),
  ]);

  if (!existing || existing.status === "creating") {
    return errorJson("NOT_FOUND", `Delete job #${jobId} not found`, 404);
  }
  const jobSourceLibraryId =
    jobLibRows.results.length === 1 ? (jobLibRows.results[0]?.library_id ?? null) : null;

  // P2-2: Validate explicitly bound Bridge device_id & library match BEFORE claiming so a different
  // device updating last_seen_at can never cause cross-device grant/session mismatch!
  if (requestedDeviceId) {
    const targetDev = await env.DB.prepare(
      `SELECT d.device_id, l.library_id
       FROM bridge_devices d
       LEFT JOIN bridge_device_libraries l ON l.device_id = d.device_id
       WHERE d.device_id = ?`,
    )
      .bind(requestedDeviceId)
      .first<{ device_id: string; library_id: string | null }>();
    if (!targetDev) {
      return errorJson("UNKNOWN_BRIDGE_DEVICE", `Unknown Bridge device ${requestedDeviceId}`, 403);
    }
    if (jobSourceLibraryId && targetDev.library_id && targetDev.library_id !== jobSourceLibraryId) {
      return errorJson(
        "LIBRARY_MISMATCH",
        `Connected Bridge device ${requestedDeviceId} is on a different Apple Photos library than delete job #${jobId}`,
        409,
      );
    }
  }

  const now = Math.floor(Date.now() / 1000);

  // P1-1: Idempotent resume for the exact original claimer (e.g. lost claim response or tab reload
  // before calling Bridge), strictly ONLY while phase === 'claimed' and not protection_invalidated.
  if (
    existing.status === "running" &&
    existing.completion_mutation_id === null &&
    existing.claimed_by === channel &&
    existing.execution_token &&
    claimIdempotencyKey &&
    existing.claim_idempotency_key === claimIdempotencyKey
  ) {
    if (existing.phase !== "claimed") {
      return errorJson(
        "EXECUTION_STARTED",
        `Delete job #${jobId} has already entered Bridge execution (phase=${existing.phase ?? "unknown"}); reconcile instead of resuming`,
        409,
      );
    }
    if (existing.protection_invalidated === 1) {
      return errorJson(
        "PROTECTION_CHANGED",
        `Delete job #${jobId} was invalidated by new photo protection; reconcile before proceeding`,
        409,
      );
    }
    const attachedRes = await env.DB.prepare(
      `SELECT td.photo_id, p.asset_status, p.is_favorite,
              COALESCE(ppo.user_favorite, 0) AS override_favorite,
              COALESCE(pss.explicit_protected, 0) AS explicit_protected,
              p.adjustments_state, p.can_delete, ai.effective_category, td.decision
       FROM triage_decisions td
       JOIN photos p ON p.local_id = td.photo_id
       LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
       LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
       LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
       WHERE td.delete_job_id = ?
       ORDER BY td.photo_id ASC`,
    )
      .bind(jobId)
      .all<{
        photo_id: string;
        asset_status: string;
        is_favorite: number;
        override_favorite: number;
        explicit_protected: number;
        adjustments_state: number;
        can_delete: number;
        effective_category: string | null;
        decision: string | null;
      }>();

    const anyInvalid = attachedRes.results.some(
      (r) => r.asset_status !== "active" || r.decision !== "stage_delete" || isPhotoProtectedRow(r),
    );
    if (anyInvalid || attachedRes.results.length === 0) {
      await env.DB.prepare(
        "UPDATE delete_job_recovery SET protection_invalidated = 1, updated_at = ? WHERE job_id = ?",
      )
        .bind(now, jobId)
        .run();
      return errorJson(
        "PROTECTION_CHANGED",
        `One or more photos in delete job #${jobId} changed protection or status since claim; reconcile first`,
        409,
      );
    }

    const photoIds = attachedRes.results.map((r) => r.photo_id);
    const protectedIds = await loadProtectedPhotoIdsForSet(env.DB, photoIds);
    const bridgeGrant = await mintBridgeDeleteGrantIfRegistered(env, {
      jobId,
      executionToken: existing.execution_token,
      localIds: photoIds,
      protectedIds,
      now,
      preferredDeviceId: requestedDeviceId,
      sourceLibraryId: jobSourceLibraryId,
    });

    return Response.json({
      job: {
        id: existing.id,
        requestedAt: existing.requested_at,
        requestedBy: existing.requested_by,
        status: existing.status,
        claimedBy: channel,
        phase: "claimed",
        photoCount: photoIds.length,
        estimatedBytes: existing.estimated_bytes,
      },
      executionToken: existing.execution_token,
      photoIds,
      protectedIds,
      bridgeGrant,
      resumed: true,
    });
  }

  if (existing.status !== "queued") {
    return errorJson(
      "INVALID_JOB_STATE",
      `Delete job #${jobId} is already ${existing.status}`,
      409,
    );
  }

  const executionToken = crypto.randomUUID();
  const fallbackCreationToken = crypto.randomUUID();
  const effectiveClaimKey = claimIdempotencyKey ?? crypto.randomUUID();
  const detachMutationId = crypto.randomUUID();

  // Atomically transition queued -> running, bind exclusive claim channel + executionToken +
  // recovery key, bump CAS versions & detach any newly protected/non-active photos, and auto-cancel
  // if zero eligible photos remain.
  const claimBatch = await env.DB.batch([
    env.DB.prepare(
      `UPDATE delete_jobs
       SET status = 'running'
       WHERE id = ? AND status = 'queued'`,
    ).bind(jobId),
    env.DB.prepare(
      `INSERT INTO delete_job_leases (job_id, creation_token, claimed_by, execution_token, claimed_at, completion_mutation_id)
       SELECT id, ?, ?, ?, ?, NULL
       FROM delete_jobs
       WHERE id = ? AND status = 'running'
         AND NOT EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = delete_jobs.id AND execution_token IS NOT NULL
         )
       ON CONFLICT(job_id) DO UPDATE SET
         claimed_by = excluded.claimed_by,
         execution_token = excluded.execution_token,
         claimed_at = excluded.claimed_at
       WHERE delete_job_leases.execution_token IS NULL`,
    ).bind(fallbackCreationToken, channel, executionToken, now, jobId),
    env.DB.prepare(
      `INSERT INTO delete_job_recovery (job_id, claim_idempotency_key, phase, protection_invalidated, updated_at)
       SELECT job_id, ?, 'claimed', 0, ?
       FROM delete_job_leases
       WHERE job_id = ? AND execution_token = ?
       ON CONFLICT(job_id) DO NOTHING`,
    ).bind(effectiveClaimKey, now, jobId, executionToken),
    // P1-5: Advance CAS versions for any attached photos about to be detached/upgraded on claim.
    env.DB.prepare(
      `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
       SELECT td.photo_id, COALESCE(tv.version, 1) + 1, ?, ?
       FROM triage_decisions td
       LEFT JOIN triage_decision_versions tv ON tv.photo_id = td.photo_id
       WHERE td.delete_job_id = ?
         AND EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND execution_token = ?
         )
         AND (
           td.decision != 'stage_delete'
           OR NOT EXISTS (
             SELECT 1 FROM photos p
             LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
             LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
             LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
             WHERE p.local_id = td.photo_id
               AND p.asset_status = 'active'
               AND ${SQL_IS_NOT_PROTECTED}
           )
         )
       ON CONFLICT(photo_id) DO UPDATE SET
         version = triage_decision_versions.version + 1,
         last_mutation_id = excluded.last_mutation_id,
         updated_at = excluded.updated_at`,
    ).bind(detachMutationId, now, jobId, jobId, executionToken),
    env.DB.prepare(
      `UPDATE triage_decisions
       SET delete_job_id = NULL,
           decision = CASE
             WHEN decision = 'stage_delete' AND EXISTS (
               SELECT 1 FROM photos p
               LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
               WHERE p.local_id = triage_decisions.photo_id
                 AND p.asset_status = 'active'
                 AND COALESCE(pss.explicit_protected, 0) = 1
             ) THEN 'protected'
             WHEN decision = 'stage_delete' AND EXISTS (
               SELECT 1 FROM photos p
               LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
               LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
               LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
               WHERE p.local_id = triage_decisions.photo_id
                 AND p.asset_status = 'active'
                 AND (
                   p.is_favorite = 1
                   OR COALESCE(ppo.user_favorite, 0) = 1
                   OR p.adjustments_state != 0
                   OR p.can_delete = 0
                   OR COALESCE(ai.effective_category, '') = 'document'
                 )
             ) THEN 'keep'
             ELSE decision
           END
       WHERE delete_job_id = ?
         AND EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND execution_token = ?
         )
         AND (
           decision != 'stage_delete'
           OR NOT EXISTS (
             SELECT 1 FROM photos p
             LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
             LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
             LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
             LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
             WHERE p.local_id = triage_decisions.photo_id
               AND p.asset_status = 'active'
               AND ${SQL_IS_NOT_PROTECTED}
           )
         )`,
    ).bind(jobId, jobId, executionToken),
    env.DB.prepare(
      `UPDATE delete_jobs
       SET status = 'cancelled',
           executed_at = ?,
           photo_count = 0,
           error_message = '执行前所有待删照片均已受保护或不可删除'
       WHERE id = ?
         AND status = 'running'
         AND EXISTS (SELECT 1 FROM delete_job_leases WHERE job_id = ? AND execution_token = ?)
         AND NOT EXISTS (SELECT 1 FROM triage_decisions WHERE delete_job_id = ?)`,
    ).bind(now, jobId, jobId, executionToken, jobId),
    env.DB.prepare(
      `UPDATE delete_jobs
       SET photo_count = (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = ?),
           estimated_bytes = COALESCE((
             SELECT SUM(COALESCE(p.orig_bytes, 0))
             FROM triage_decisions td
             JOIN photos p ON p.local_id = td.photo_id
             WHERE td.delete_job_id = ?
           ), 0)
       WHERE id = ?
         AND status = 'running'
         AND EXISTS (SELECT 1 FROM delete_job_leases WHERE job_id = ? AND execution_token = ?)`,
    ).bind(jobId, jobId, jobId, jobId, executionToken),
    env.DB.prepare(
      `SELECT dj.id, dj.requested_at, dj.requested_by, dj.status, dj.photo_count, dj.estimated_bytes
       FROM delete_jobs dj
       JOIN delete_job_leases l ON l.job_id = dj.id
       WHERE dj.id = ? AND l.execution_token = ?`,
    ).bind(jobId, executionToken),
    env.DB.prepare(
      `SELECT td.photo_id
       FROM triage_decisions td
       JOIN delete_jobs dj ON dj.id = td.delete_job_id
       JOIN delete_job_leases l ON l.job_id = dj.id
       WHERE td.delete_job_id = ?
         AND dj.status = 'running'
         AND l.execution_token = ?
       ORDER BY td.photo_id ASC`,
    ).bind(jobId, executionToken),
  ]);

  if ((claimBatch[0]?.meta?.changes ?? 0) === 0 || (claimBatch[1]?.meta?.changes ?? 0) === 0) {
    return errorJson(
      "INVALID_JOB_STATE",
      `Delete job #${jobId} was already claimed or cancelled`,
      409,
    );
  }

  const claimed = claimBatch[7]?.results?.[0] as DeleteJobRow | undefined;
  if (!claimed || claimed.status !== "running") {
    return errorJson(
      "EMPTY_DELETE_SET",
      `Delete job #${jobId} had no remaining unprotected active photos and was cancelled`,
      409,
    );
  }

  const photoIds = ((claimBatch[8]?.results ?? []) as Array<{ photo_id: string }>).map(
    (r) => r.photo_id,
  );
  const protectedIds = await loadProtectedPhotoIdsForSet(env.DB, photoIds);
  const bridgeGrant = await mintBridgeDeleteGrantIfRegistered(env, {
    jobId: claimed.id,
    executionToken,
    localIds: photoIds,
    protectedIds,
    now,
    preferredDeviceId: requestedDeviceId,
    sourceLibraryId: jobSourceLibraryId,
  });

  return Response.json({
    job: {
      id: claimed.id,
      requestedAt: claimed.requested_at,
      requestedBy: claimed.requested_by,
      status: claimed.status,
      claimedBy: channel,
      phase: "claimed",
      photoCount: photoIds.length,
      estimatedBytes: claimed.estimated_bytes,
    },
    executionToken,
    photoIds,
    protectedIds,
    bridgeGrant,
    resumed: false,
  });
}

const ConsumeDeleteGrantSchema = v.strictObject({
  protocol_version: v.optional(v.pipe(v.number(), v.integer())),
  execution_token: v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(128)),
  device_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
  library_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
  local_ids: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
    v.maxLength(500),
  ),
  protected_ids: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
    v.maxLength(500),
  ),
});

/**
 * P0-1, P0-2, P1-1, P1-2: Mandatory online pre-PhotoKit grant consumption called by Mac Bridge
 * right before invoking PHAssetChangeRequest.deleteAssets. Atomically records exclusive
 * `(device_id, execution_nonce, library_id)` in `delete_job_executions` and flips
 * `phase: 'claimed' -> 'executing'` ONLY if the lease is active, unfinalized, unprotected,
 * matches exact job photo IDs, and matches registered library identity.
 */
export async function handleBridgeConsumeDeleteGrant(
  request: Request,
  env: Env,
  rawId: string,
): Promise<Response> {
  const jobId = parseJobId(rawId);
  if (jobId === null) {
    return errorJson("BAD_REQUEST", "Invalid delete job ID", 400);
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return errorJson("BAD_REQUEST", "Content-Type must be application/json", 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(ConsumeDeleteGrantSchema, rawBody);
  if (!parsed.success) {
    return errorJson(
      "VALIDATION_ERROR",
      parsed.issues[0]?.message ?? "Invalid consume-grant payload",
      400,
    );
  }

  const {
    protocol_version: protocolVersion,
    execution_token: executionToken,
    device_id: deviceId,
    library_id: libraryId,
    local_ids: localIds,
    protected_ids: protectedIds,
  } = parsed.output;
  // P2-4: Reject pre-v3 Bridge instances BEFORE they can invoke PhotoKit so an un-upgraded Mac
  // Bridge can never delete real photos and then emit an incompatible v2 receipt.
  if (protocolVersion !== DELETE_PROTOCOL_VERSION) {
    return errorJson(
      "BRIDGE_UPGRADE_REQUIRED",
      `Mac Bridge delete protocol v${protocolVersion ?? 2} is outdated; upgrade PickyBridge to v0.4.0+ (protocol v${DELETE_PROTOCOL_VERSION})`,
      409,
    );
  }
  const localSet = new Set(localIds);
  if (localSet.size !== localIds.length) {
    return errorJson("DUPLICATE_PHOTO_ID", "local_ids contains duplicate entries", 400);
  }
  const protectedSet = new Set(protectedIds);
  const deletableLocalIds = localIds.filter((id) => !protectedSet.has(id));

  const [deviceRow, stateRow, jobSourceStats] = await Promise.all([
    env.DB.prepare(
      `SELECT d.device_id, l.library_id AS registered_library_id
       FROM bridge_devices d
       LEFT JOIN bridge_device_libraries l ON l.device_id = d.device_id
       WHERE d.device_id = ?`,
    )
      .bind(deviceId)
      .first<{ device_id: string; registered_library_id: string | null }>(),
    env.DB.prepare(
      `SELECT dj.id, dj.status, l.execution_token, l.completion_mutation_id,
              r.phase, COALESCE(r.protection_invalidated, 0) AS protection_invalidated
       FROM delete_jobs dj
       LEFT JOIN delete_job_leases l ON l.job_id = dj.id
       LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
       WHERE dj.id = ?`,
    )
      .bind(jobId)
      .first<{
        id: number;
        status: string;
        execution_token: string | null;
        completion_mutation_id: string | null;
        phase: string | null;
        protection_invalidated: number;
      }>(),
    env.DB.prepare(
      `SELECT
         COUNT(*) AS total_cnt,
         SUM(CASE WHEN psl.library_id = ? THEN 1 ELSE 0 END) AS matched_cnt
       FROM triage_decisions td
       LEFT JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
       WHERE td.delete_job_id = ?`,
    )
      .bind(libraryId, jobId)
      .first<{ total_cnt: number; matched_cnt: number | null }>(),
  ]);

  if (!deviceRow) {
    return errorJson("UNKNOWN_BRIDGE_DEVICE", `Unregistered Bridge device: ${deviceId}`, 403);
  }
  if (deviceRow.registered_library_id && deviceRow.registered_library_id !== libraryId) {
    return errorJson(
      "LIBRARY_MISMATCH",
      "Mac Bridge Apple Photos library does not match the registered synced library",
      409,
    );
  }
  // P1-1: Fail closed unless EVERY job photo has a persisted source library matching Bridge libraryId!
  if (
    (jobSourceStats?.total_cnt ?? 0) === 0 ||
    (jobSourceStats?.matched_cnt ?? 0) !== (jobSourceStats?.total_cnt ?? 0)
  ) {
    return errorJson(
      "LIBRARY_MISMATCH",
      `Delete job #${jobId} contains photos whose source Apple Photos library is missing or does not match ${libraryId}`,
      409,
    );
  }

  if (!stateRow || stateRow.status === "creating") {
    return errorJson("NOT_FOUND", `Delete job #${jobId} not found`, 404);
  }
  if (stateRow.status !== "running" || stateRow.completion_mutation_id !== null) {
    return errorJson("INVALID_JOB_STATE", `Delete job #${jobId} is ${stateRow.status}`, 409);
  }
  if (stateRow.execution_token !== executionToken) {
    return errorJson(
      "INVALID_EXECUTION_TOKEN",
      `Delete job #${jobId} execution_token does not match active lease`,
      409,
    );
  }
  if (stateRow.phase === "executing") {
    return errorJson(
      "EXECUTION_STARTED",
      `Delete job #${jobId} grant was already consumed for PhotoKit execution`,
      409,
    );
  }
  if (stateRow.phase !== "claimed") {
    return errorJson(
      "INVALID_JOB_STATE",
      `Delete job #${jobId} phase is ${stateRow.phase ?? "missing"} and cannot be consumed`,
      409,
    );
  }
  if (stateRow.protection_invalidated === 1) {
    return errorJson(
      "PROTECTION_CHANGED",
      `Delete job #${jobId} was invalidated by newly detected photo protection; refusing PhotoKit execution`,
      409,
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const executionNonce = crypto.randomUUID();
  const localIdsJson = JSON.stringify(localIds);
  const deletableJson = JSON.stringify(deletableLocalIds);

  const consumeRes = await env.DB.batch([
    // Single-use execution binding: PRIMARY KEY(job_id) + WHERE phase='claimed' + live protection check
    env.DB.prepare(
      `INSERT OR IGNORE INTO delete_job_executions (job_id, device_id, execution_nonce, library_id, consumed_at)
       SELECT ?, ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM delete_job_recovery r
         JOIN delete_jobs dj ON dj.id = r.job_id
         JOIN delete_job_leases l ON l.job_id = r.job_id
         WHERE r.job_id = ?
           AND r.phase = 'claimed'
           AND r.protection_invalidated = 0
           AND dj.status = 'running'
           AND l.execution_token = ?
           AND l.completion_mutation_id IS NULL
       )
       AND (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = ?) = ?
       AND (
         SELECT COUNT(*)
         FROM json_each(?) j
         JOIN triage_decisions td ON td.photo_id = j.value
         WHERE td.delete_job_id = ?
       ) = ?
       AND (
         SELECT COUNT(*)
         FROM json_each(?) d
         JOIN triage_decisions td ON td.photo_id = d.value
         JOIN photos p ON p.local_id = td.photo_id
         LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
         LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
         LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
         WHERE td.delete_job_id = ?
           AND td.decision = 'stage_delete'
           AND p.asset_status = 'active'
           AND ${SQL_IS_NOT_PROTECTED}
       ) = ?
       AND (
         SELECT COUNT(*)
         FROM triage_decisions td
         JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
         WHERE td.delete_job_id = ? AND psl.library_id = ?
       ) = ?`,
    ).bind(
      jobId,
      deviceId,
      executionNonce,
      libraryId,
      now,
      jobId,
      executionToken,
      jobId,
      localIds.length,
      localIdsJson,
      jobId,
      localIds.length,
      deletableJson,
      jobId,
      deletableLocalIds.length,
      jobId,
      libraryId,
      localIds.length,
    ),
    // P1-4: Capture exact photos.synced_at baseline per job photo inside the consume-grant batch
    // so a delayed /complete receipt can NEVER overwrite a post-execution restored snapshot!
    env.DB.prepare(
      `INSERT OR REPLACE INTO delete_job_execution_baselines (job_id, photo_id, synced_at_at_consume)
       SELECT td.delete_job_id, p.local_id, p.synced_at
       FROM triage_decisions td
       JOIN photos p ON p.local_id = td.photo_id
       WHERE td.delete_job_id = ?
         AND EXISTS (
           SELECT 1 FROM delete_job_executions
           WHERE job_id = ? AND device_id = ? AND execution_nonce = ?
         )`,
    ).bind(jobId, jobId, deviceId, executionNonce),
    env.DB.prepare(
      `UPDATE delete_job_recovery
       SET phase = 'executing', updated_at = ?
       WHERE job_id = ?
         AND phase = 'claimed'
         AND EXISTS (
           SELECT 1 FROM delete_job_executions
           WHERE job_id = ? AND device_id = ? AND execution_nonce = ?
         )`,
    ).bind(now, jobId, jobId, deviceId, executionNonce),
    env.DB.prepare(
      `INSERT INTO bridge_device_libraries (device_id, library_id, updated_at)
       SELECT ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM delete_job_executions
         WHERE job_id = ? AND device_id = ? AND execution_nonce = ?
       )
       ON CONFLICT(device_id) DO NOTHING`,
    ).bind(deviceId, libraryId, now, jobId, deviceId, executionNonce),
  ]);

  if ((consumeRes[0]?.meta?.changes ?? 0) === 0 || (consumeRes[2]?.meta?.changes ?? 0) === 0) {
    const latest = await env.DB.prepare(
      `SELECT dj.status, l.completion_mutation_id, r.phase
       FROM delete_jobs dj
       LEFT JOIN delete_job_leases l ON l.job_id = dj.id
       LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
       WHERE dj.id = ?`,
    )
      .bind(jobId)
      .first<{ status: string; completion_mutation_id: string | null; phase: string | null }>();

    if (!latest || latest.status !== "running" || latest.completion_mutation_id !== null) {
      return errorJson(
        "INVALID_JOB_STATE",
        `Delete job #${jobId} is no longer running (${latest?.status ?? "missing"})`,
        409,
      );
    }
    if (latest.phase === "executing") {
      return errorJson(
        "EXECUTION_STARTED",
        `Delete job #${jobId} grant was already consumed concurrently`,
        409,
      );
    }

    const libCheck = await env.DB.prepare(
      `SELECT COUNT(*) AS total_cnt,
              SUM(CASE WHEN psl.library_id = ? THEN 1 ELSE 0 END) AS matched_cnt
       FROM triage_decisions td
       LEFT JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
       WHERE td.delete_job_id = ?`,
    )
      .bind(libraryId, jobId)
      .first<{ total_cnt: number; matched_cnt: number | null }>();
    if ((libCheck?.matched_cnt ?? 0) !== (libCheck?.total_cnt ?? 0)) {
      return errorJson(
        "LIBRARY_MISMATCH",
        `Delete job #${jobId} contains photos whose source Apple Photos library is missing or does not match ${libraryId}`,
        409,
      );
    }

    await env.DB.prepare(
      "UPDATE delete_job_recovery SET protection_invalidated = 1, updated_at = ? WHERE job_id = ?",
    )
      .bind(now, jobId)
      .run();
    return errorJson(
      "PROTECTION_CHANGED",
      `One or more photos in delete job #${jobId} became protected or ineligible before PhotoKit execution`,
      409,
    );
  }

  return Response.json({
    approved: true,
    protocolVersion: DELETE_PROTOCOL_VERSION,
    jobId,
    deviceId,
    executionToken,
    executionNonce,
    libraryId,
    phase: "executing",
    approvedCount: deletableLocalIds.length,
  });
}

const CompleteDeleteJobSchema = v.strictObject({
  execution_token: v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(128)),
  execution_nonce: v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(128)),
  device_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
  executed_at_ms: v.pipe(v.number(), v.integer(), v.minValue(1)),
  completion_proof: v.pipe(v.string(), v.trim(), v.minLength(16), v.maxLength(256)),
  status: v.picklist(["completed", "failed"]),
  deleted_ids: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
      v.maxLength(500),
    ),
  ),
  skipped_ids: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
      v.maxLength(500),
    ),
  ),
  error_message: v.optional(v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(500)))),
});

export async function handleCompleteDeleteJob(
  request: Request,
  env: Env,
  rawId: string,
  expectedChannel: DeleteClaimChannel,
  ctx?: ExecutionContext,
): Promise<Response> {
  const jobId = parseJobId(rawId);
  if (jobId === null) {
    return errorJson("BAD_REQUEST", "Invalid delete job ID", 400);
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return errorJson("BAD_REQUEST", "Content-Type must be application/json", 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(CompleteDeleteJobSchema, rawBody);
  if (!parsed.success) {
    return errorJson(
      "VALIDATION_ERROR",
      parsed.issues[0]?.message ?? "Invalid receipt payload",
      400,
    );
  }

  const receipt = parsed.output;
  if (
    receipt.status === "completed" &&
    (!Array.isArray(receipt.deleted_ids) || !Array.isArray(receipt.skipped_ids))
  ) {
    return errorJson(
      "VALIDATION_ERROR",
      "Both deleted_ids and skipped_ids arrays are required when status is 'completed'",
      400,
    );
  }
  const incomingDeletedForDigest =
    receipt.status === "completed" ? (receipt.deleted_ids ?? []) : [];
  const incomingSkippedForDigest =
    receipt.status === "completed" ? (receipt.skipped_ids ?? []) : [];
  const incomingResultDigest = await computeDeleteOutcomeDigest({
    status: receipt.status,
    deletedIds: incomingDeletedForDigest,
    skippedIds: incomingSkippedForDigest,
  });

  const jobRow = await env.DB.prepare(
    `SELECT dj.id, dj.status, l.claimed_by, l.execution_token, l.completion_mutation_id,
            r.phase,
            e.device_id AS exec_device_id,
            e.execution_nonce AS exec_nonce,
            fo.final_status AS final_outcome_status,
            fo.result_digest AS final_result_digest
     FROM delete_jobs dj
     LEFT JOIN delete_job_leases l ON l.job_id = dj.id
     LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
     LEFT JOIN delete_job_executions e ON e.job_id = dj.id
     LEFT JOIN delete_job_final_outcomes fo ON fo.job_id = dj.id
     WHERE dj.id = ?`,
  )
    .bind(jobId)
    .first<{
      id: number;
      status: string;
      claimed_by: string | null;
      execution_token: string | null;
      completion_mutation_id: string | null;
      phase: string | null;
      exec_device_id: string | null;
      exec_nonce: string | null;
      final_outcome_status: string | null;
      final_result_digest: string | null;
    }>();

  if (!jobRow || jobRow.status === "creating") {
    return errorJson("NOT_FOUND", `Delete job #${jobId} not found`, 404);
  }

  // P2-6: Distinguish exact idempotent replay (matching canonical final outcome digest) from
  // conflicting late receipts whose deleted/skipped sets disagree with the persisted final outcome.
  if (
    jobRow.status === receipt.status &&
    jobRow.claimed_by === expectedChannel &&
    jobRow.execution_token === receipt.execution_token &&
    jobRow.exec_nonce === receipt.execution_nonce &&
    jobRow.exec_device_id === receipt.device_id &&
    jobRow.completion_mutation_id !== null &&
    jobRow.final_outcome_status === receipt.status &&
    jobRow.final_result_digest !== null &&
    (await constantTimeEqual(jobRow.final_result_digest, incomingResultDigest))
  ) {
    return errorJson(
      "ALREADY_FINALIZED",
      `Delete job #${jobId} was already finalized as ${jobRow.status} with an identical outcome`,
      409,
    );
  }

  if (jobRow.status !== "running" || jobRow.completion_mutation_id !== null) {
    return errorJson("INVALID_JOB_STATE", `Delete job #${jobId} is ${jobRow.status}`, 409);
  }
  if (jobRow.claimed_by !== expectedChannel) {
    return errorJson(
      "CHANNEL_MISMATCH",
      `Delete job #${jobId} is claimed by a different execution channel`,
      403,
    );
  }
  if (jobRow.execution_token !== receipt.execution_token) {
    return errorJson(
      "INVALID_EXECUTION_TOKEN",
      `Delete job #${jobId} execution_token does not match active lease`,
      409,
    );
  }

  // P0-2 & P1-1: Normal /complete strictly requires consumed 'executing' phase + matching device &
  // execution_nonce + cryptographic Bridge completion_proof. Unexecuted claimed tasks MUST use abort_claimed!
  if (jobRow.phase !== "executing" || !jobRow.exec_device_id || !jobRow.exec_nonce) {
    return errorJson(
      "NOT_EXECUTING",
      `Delete job #${jobId} has not consumed an execution grant (phase=${jobRow.phase ?? "missing"}); use abort_claimed to release an unexecuted claim`,
      409,
    );
  }
  if (
    jobRow.exec_device_id !== receipt.device_id ||
    jobRow.exec_nonce !== receipt.execution_nonce
  ) {
    return errorJson(
      "EXECUTION_BINDING_MISMATCH",
      `Completion receipt does not match the executing Bridge device or execution_nonce for job #${jobId}`,
      403,
    );
  }

  if (!env.BRIDGE_SECRET_ENC_KEY || env.BRIDGE_SECRET_ENC_KEY.length < 16) {
    return errorJson("INVALID_COMPLETION_PROOF", "Bridge encryption key is not configured", 403);
  }
  const execDevice = await env.DB.prepare(
    "SELECT secret_ciphertext FROM bridge_devices WHERE device_id = ?",
  )
    .bind(jobRow.exec_device_id)
    .first<{ secret_ciphertext: string }>();
  if (!execDevice) {
    return errorJson(
      "INVALID_COMPLETION_PROOF",
      "Executing Bridge device is no longer registered",
      403,
    );
  }
  let bridgeSecret: string;
  try {
    bridgeSecret = await decryptSecret(execDevice.secret_ciphertext, env.BRIDGE_SECRET_ENC_KEY);
  } catch {
    return errorJson("INVALID_COMPLETION_PROOF", "Unable to verify Bridge completion proof", 403);
  }

  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  if (receipt.executed_at_ms > nowMs + MAX_CLOCK_SKEW_SEC * 1000) {
    return errorJson(
      "INVALID_COMPLETION_PROOF",
      "Completion receipt executed_at_ms exceeds allowed clock skew",
      400,
    );
  }
  const executedAtSec = receipt.executed_at_ms / 1000;
  const proofDeletedIds = receipt.status === "completed" ? (receipt.deleted_ids ?? []) : [];
  const proofSkippedIds = receipt.status === "completed" ? (receipt.skipped_ids ?? []) : [];
  const proofOk = await verifyBridgeCompletionProof(
    {
      deviceId: receipt.device_id,
      jobId,
      executionToken: receipt.execution_token,
      executionNonce: receipt.execution_nonce,
      status: receipt.status,
      executedAtMs: receipt.executed_at_ms,
      deletedIds: proofDeletedIds,
      skippedIds: proofSkippedIds,
    },
    receipt.completion_proof,
    bridgeSecret,
  );
  if (!proofOk) {
    return errorJson(
      "INVALID_COMPLETION_PROOF",
      "Bridge completion_proof signature does not match receipt payload",
      403,
    );
  }

  const completionMutationId = crypto.randomUUID();

  if (receipt.status === "failed") {
    const errMsg = receipt.error_message ?? "删除任务未能完成";
    const failBatch = await env.DB.batch([
      env.DB.prepare(
        `UPDATE delete_job_leases
         SET completion_mutation_id = ?
         WHERE job_id = ?
           AND claimed_by = ?
           AND execution_token = ?
           AND completion_mutation_id IS NULL
           AND EXISTS (SELECT 1 FROM delete_jobs WHERE id = ? AND status = 'running')
           AND EXISTS (SELECT 1 FROM delete_job_recovery WHERE job_id = ? AND phase = 'executing')
           AND EXISTS (
             SELECT 1 FROM delete_job_executions
             WHERE job_id = ? AND device_id = ? AND execution_nonce = ?
           )`,
      ).bind(
        completionMutationId,
        jobId,
        expectedChannel,
        receipt.execution_token,
        jobId,
        jobId,
        jobId,
        receipt.device_id,
        receipt.execution_nonce,
      ),
      env.DB.prepare(
        `UPDATE delete_jobs
         SET status = 'failed', executed_at = ?, error_message = ?
         WHERE id = ?
           AND status = 'running'
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(executedAtSec, errMsg, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `UPDATE triage_decisions
         SET delete_job_id = NULL
         WHERE delete_job_id = ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(jobId, jobId, completionMutationId),
      env.DB.prepare(
        `UPDATE delete_job_recovery
         SET phase = 'finalized', updated_at = ?
         WHERE job_id = ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(now, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT INTO delete_job_final_outcomes (job_id, final_status, result_digest, finalized_at)
         SELECT ?, 'failed', ?, ?
         WHERE EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )
         ON CONFLICT(job_id) DO NOTHING`,
      ).bind(jobId, incomingResultDigest, now, jobId, completionMutationId),
      // P3-1: Bounded cleanup of stale reconcile sessions for this finalized job (and expired rows).
      env.DB.prepare(
        `DELETE FROM delete_job_reconcile_sessions
         WHERE reconcile_token IN (
           SELECT reconcile_token FROM delete_job_reconcile_sessions
           WHERE (job_id = ? AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           ))
              OR expires_at < ?
           ORDER BY expires_at ASC
           LIMIT 100
         )`,
      ).bind(jobId, jobId, completionMutationId, now),
    ]);

    if ((failBatch[0]?.meta?.changes ?? 0) === 0) {
      return errorJson("INVALID_JOB_STATE", `Delete job #${jobId} changed state concurrently`, 409);
    }

    return Response.json({
      jobId,
      status: "failed",
      releasedPhotos: failBatch[2]?.meta?.changes ?? 0,
      errorMessage: errMsg,
    });
  }

  // status === "completed"
  if (!Array.isArray(receipt.deleted_ids) || !Array.isArray(receipt.skipped_ids)) {
    return errorJson(
      "VALIDATION_ERROR",
      "Both deleted_ids and skipped_ids arrays are required when status is 'completed'",
      400,
    );
  }

  const deletedSet = new Set<string>();
  for (const id of receipt.deleted_ids) {
    if (deletedSet.has(id)) {
      return errorJson("DUPLICATE_PHOTO_ID", `Duplicate deleted_ids entry: ${id}`, 400);
    }
    deletedSet.add(id);
  }

  const skippedSet = new Set<string>();
  for (const id of receipt.skipped_ids) {
    if (skippedSet.has(id)) {
      return errorJson("DUPLICATE_PHOTO_ID", `Duplicate skipped_ids entry: ${id}`, 400);
    }
    if (deletedSet.has(id)) {
      return errorJson(
        "OVERLAPPING_PHOTO_IDS",
        `Photo ${id} cannot appear in both deleted_ids and skipped_ids`,
        400,
      );
    }
    skippedSet.add(id);
  }

  const attachedRowsRes = await env.DB.prepare(
    `SELECT td.photo_id, p.day_key, p.is_favorite, p.synced_at,
            COALESCE(ppo.user_favorite, 0) AS override_favorite,
            COALESCE(pss.explicit_protected, 0) AS explicit_protected,
            p.adjustments_state, p.can_delete, p.asset_status,
            ai.effective_category, td.decision,
            b.synced_at_at_consume AS baseline_synced_at
     FROM triage_decisions td
     JOIN photos p ON p.local_id = td.photo_id
     LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
     LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
     LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
     LEFT JOIN delete_job_execution_baselines b
       ON b.job_id = td.delete_job_id AND b.photo_id = td.photo_id
     WHERE td.delete_job_id = ?`,
  )
    .bind(jobId)
    .all<{
      photo_id: string;
      day_key: string;
      is_favorite: number;
      synced_at: number;
      override_favorite: number;
      explicit_protected: number;
      adjustments_state: number;
      can_delete: number;
      asset_status: string;
      effective_category: string | null;
      decision: string | null;
      baseline_synced_at: number | null;
    }>();

  const attachedById = new Map(attachedRowsRes.results.map((r) => [r.photo_id, r]));
  const deletedIds = receipt.deleted_ids;
  const skippedIds = receipt.skipped_ids;

  for (const id of deletedIds) {
    const row = attachedById.get(id);
    if (!row) {
      return errorJson(
        "BAD_REQUEST",
        `deleted_ids entry ${id} does not belong to job #${jobId}`,
        400,
      );
    }
    if (row.asset_status !== "active" || row.decision !== "stage_delete") {
      return errorJson(
        "CONFLICT",
        `Photo ${id} is no longer eligible for deletion in job #${jobId}`,
        409,
      );
    }
    // P1-4 + P2-2: Require a persisted execution snapshot baseline for EVERY deleted photo;
    // pre-0008 tasks missing baselines OR photos updated post-consume fail closed to reconcile!
    if (row.baseline_synced_at === null || row.synced_at > row.baseline_synced_at) {
      return errorJson(
        "CONFLICT",
        row.baseline_synced_at === null
          ? `Delete job #${jobId} lacks an execution snapshot baseline for ${id}; use ground-truth reconcile`
          : `Photo ${id} received a newer sync snapshot after delete execution started; use ground-truth reconcile to verify Apple Photos state`,
        409,
      );
    }
    if (isPhotoProtectedRow(row)) {
      return errorJson(
        "PROTECTED_PHOTO",
        `Refusing to mark protected photo ${id} as deleted via normal receipt; use reconcile if already deleted in Apple Photos`,
        409,
      );
    }
  }

  for (const id of skippedIds) {
    if (!attachedById.has(id)) {
      return errorJson(
        "BAD_REQUEST",
        `skipped_ids entry ${id} does not belong to job #${jobId}`,
        400,
      );
    }
  }

  if (deletedIds.length + skippedIds.length !== attachedById.size) {
    return errorJson(
      "INCOMPLETE_RECEIPT",
      `Receipt covered ${deletedIds.length + skippedIds.length} of ${attachedById.size} job photos; exact full coverage is required`,
      400,
    );
  }

  const purgeMutationId = crypto.randomUUID();
  const ftsMutationId = crypto.randomUUID();
  const deletedIdsJson = JSON.stringify(deletedIds);
  const skippedIdsJson = JSON.stringify(skippedIds);

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `UPDATE delete_job_leases
       SET completion_mutation_id = ?
       WHERE job_id = ?
         AND claimed_by = ?
         AND execution_token = ?
         AND completion_mutation_id IS NULL
         AND EXISTS (SELECT 1 FROM delete_jobs WHERE id = ? AND status = 'running')
         AND EXISTS (SELECT 1 FROM delete_job_recovery WHERE job_id = ? AND phase = 'executing')
         AND EXISTS (
           SELECT 1 FROM delete_job_executions
           WHERE job_id = ? AND device_id = ? AND execution_nonce = ?
         )
         AND (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = ?) = ?
         AND (
           SELECT COUNT(*)
           FROM json_each(?) j
           JOIN triage_decisions td ON td.photo_id = j.value
           JOIN photos p ON p.local_id = td.photo_id
           LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
           LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
           LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
           WHERE td.delete_job_id = ?
             AND td.decision = 'stage_delete'
             AND p.asset_status = 'active'
             AND ${SQL_IS_NOT_PROTECTED}
         ) = ?
         AND (
           SELECT COUNT(*)
           FROM json_each(?) s
           JOIN triage_decisions td ON td.photo_id = s.value
           WHERE td.delete_job_id = ?
         ) = ?
         AND (
           SELECT COUNT(*)
           FROM json_each(?) j
           JOIN photos p ON p.local_id = j.value
           JOIN delete_job_execution_baselines b
             ON b.job_id = delete_job_leases.job_id AND b.photo_id = p.local_id
           WHERE p.synced_at <= b.synced_at_at_consume
         ) = ?`,
    ).bind(
      completionMutationId,
      jobId,
      expectedChannel,
      receipt.execution_token,
      jobId,
      jobId,
      jobId,
      receipt.device_id,
      receipt.execution_nonce,
      jobId,
      attachedById.size,
      deletedIdsJson,
      jobId,
      deletedIds.length,
      skippedIdsJson,
      jobId,
      skippedIds.length,
      deletedIdsJson,
      deletedIds.length,
    ),
    env.DB.prepare(
      `UPDATE delete_jobs
       SET status = 'completed', executed_at = ?, photo_count = ?, error_message = ?
       WHERE id = ?
         AND status = 'running'
         AND EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )`,
    ).bind(
      executedAtSec,
      deletedIds.length,
      receipt.error_message ?? null,
      jobId,
      jobId,
      completionMutationId,
    ),
    env.DB.prepare(
      `UPDATE delete_job_recovery
       SET phase = 'finalized', updated_at = ?
       WHERE job_id = ?
         AND EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )`,
    ).bind(now, jobId, jobId, completionMutationId),
    env.DB.prepare(
      `INSERT INTO delete_job_final_outcomes (job_id, final_status, result_digest, finalized_at)
       SELECT ?, 'completed', ?, ?
       WHERE EXISTS (
         SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
       )
       ON CONFLICT(job_id) DO NOTHING`,
    ).bind(jobId, incomingResultDigest, now, jobId, completionMutationId),
    // P3-1: Bounded cleanup of reconcile sessions belonging to this finalized job (and expired rows).
    env.DB.prepare(
      `DELETE FROM delete_job_reconcile_sessions
       WHERE reconcile_token IN (
         SELECT reconcile_token FROM delete_job_reconcile_sessions
         WHERE (job_id = ? AND EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         ))
            OR expires_at < ?
         ORDER BY expires_at ASC
         LIMIT 100
       )`,
    ).bind(jobId, jobId, completionMutationId, now),
  ];

  if (deletedIds.length > 0) {
    statements.push(
      // P2-1: Capture candidate old R2 keys BEFORE clearing photos, then enqueue into
      // r2_purge_queue AFTER UPDATE photos ONLY when zero live rows still reference each key.
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_thumb_key
         FROM photos p
         JOIN triage_decisions td ON td.photo_id = p.local_id
         WHERE p.local_id IN (SELECT value FROM json_each(?))
           AND p.r2_thumb_key IS NOT NULL
           AND td.delete_job_id = ?
           AND td.decision = 'stage_delete'
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(purgeMutationId, deletedIdsJson, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_preview_key
         FROM photos p
         JOIN triage_decisions td ON td.photo_id = p.local_id
         WHERE p.local_id IN (SELECT value FROM json_each(?))
           AND p.r2_preview_key IS NOT NULL
           AND td.delete_job_id = ?
           AND td.decision = 'stage_delete'
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(purgeMutationId, deletedIdsJson, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `UPDATE photos
         SET asset_status = 'deleted',
             cloud_sync_tier = 'none',
             r2_thumb_key = NULL,
             r2_preview_key = NULL
         WHERE local_id IN (SELECT value FROM json_each(?))
           AND asset_status = 'active'
           AND is_favorite = 0
           AND adjustments_state = 0
           AND can_delete = 1
           AND NOT EXISTS (
             SELECT 1 FROM photo_protection_overrides ppo
             WHERE ppo.photo_id = photos.local_id AND ppo.user_favorite = 1
           )
           AND NOT EXISTS (
             SELECT 1 FROM photo_safety_state pss
             WHERE pss.photo_id = photos.local_id AND pss.explicit_protected = 1
           )
           AND NOT EXISTS (
             SELECT 1 FROM photo_ai_analysis ai
             WHERE ai.photo_id = photos.local_id AND ai.effective_category = 'document'
           )
           AND EXISTS (
             SELECT 1 FROM triage_decisions td
             WHERE td.photo_id = photos.local_id AND td.delete_job_id = ? AND td.decision = 'stage_delete'
           )
           AND EXISTS (
             SELECT 1 FROM delete_job_execution_baselines b
             WHERE b.job_id = ? AND b.photo_id = photos.local_id AND photos.synced_at <= b.synced_at_at_consume
           )
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(deletedIdsJson, jobId, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
         SELECT SUBSTR(s.photo_id, 3), ?, ?, NULL
         FROM ingest_triage_changed_scratch s
         WHERE s.mutation_id = ?
           AND s.photo_id LIKE 'k:%'
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )
           AND ${sqlKeyUnreferencedInPhotos("SUBSTR(s.photo_id, 3)")}
         ON CONFLICT(object_key) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           queued_at = excluded.queued_at,
           purged_at = NULL`,
      ).bind(purgeMutationId, now, purgeMutationId, jobId, completionMutationId),
      env.DB.prepare("DELETE FROM ingest_triage_changed_scratch WHERE mutation_id = ?").bind(
        purgeMutationId,
      ),
      // P1-1 + P1-2: Anchor deleted_at to signed millisecond-precision post-PhotoKit executedAtSec
      // (and consumed_at / baseline floor) so same-second pre-delete snapshots can NEVER resurrect
      // freshly deleted photos, while post-delete restores succeed cleanly.
      env.DB.prepare(
        `INSERT INTO photo_safety_state (photo_id, explicit_protected, deleted_at, updated_at)
         SELECT
           j.value,
           0,
           MAX(
             CAST(? AS REAL),
             COALESCE((SELECT e.consumed_at FROM delete_job_executions e WHERE e.job_id = ?), 0),
             COALESCE((SELECT b.synced_at_at_consume FROM delete_job_execution_baselines b WHERE b.job_id = ? AND b.photo_id = j.value), 0)
           ),
           ?
         FROM json_each(?) j
         WHERE EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )
         ON CONFLICT(photo_id) DO UPDATE SET
           deleted_at = MAX(COALESCE(photo_safety_state.deleted_at, 0), excluded.deleted_at),
           updated_at = excluded.updated_at`,
      ).bind(executedAtSec, jobId, jobId, now, deletedIdsJson, jobId, completionMutationId),
      // P1-5: Advance triage_decision_versions on delete completion.
      env.DB.prepare(
        `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
         SELECT j.value, COALESCE(tv.version, 1) + 1, ?, ?
         FROM json_each(?) j
         LEFT JOIN triage_decision_versions tv ON tv.photo_id = j.value
         WHERE EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )
         ON CONFLICT(photo_id) DO UPDATE SET
           version = triage_decision_versions.version + 1,
           last_mutation_id = excluded.last_mutation_id,
           updated_at = excluded.updated_at`,
      ).bind(completionMutationId, now, deletedIdsJson, jobId, completionMutationId),
      env.DB.prepare(
        `UPDATE triage_decisions
         SET decision = 'deleted', decided_at = ?
         WHERE photo_id IN (SELECT value FROM json_each(?))
           AND delete_job_id = ?
           AND decision = 'stage_delete'
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(now, deletedIdsJson, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
         SELECT value, ?, ? FROM json_each(?)
         WHERE EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )
         ON CONFLICT(photo_id) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           updated_at = excluded.updated_at`,
      ).bind(ftsMutationId, now, deletedIdsJson, jobId, completionMutationId),
      buildAffectedDaysRecalcStmt(env.DB, deletedIdsJson, jobId, completionMutationId, now),
    );
  }

  if (skippedIds.length > 0) {
    statements.push(
      env.DB.prepare(
        `UPDATE triage_decisions
         SET delete_job_id = NULL
         WHERE photo_id IN (SELECT value FROM json_each(?))
           AND delete_job_id = ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(skippedIdsJson, jobId, jobId, completionMutationId),
    );
  }

  const results = await env.DB.batch(statements);
  if ((results[0]?.meta?.changes ?? 0) === 0) {
    return errorJson(
      "CONFLICT",
      `Delete job #${jobId} state or photo protection changed concurrently`,
      409,
    );
  }

  let purgedR2Keys = 0;
  let remainingR2PurgeKeys = 0;
  let r2PurgeFailed = false;
  if (deletedIds.length > 0) {
    try {
      const purge = await drainR2PurgeQueue(env.DB, env.MEDIA);
      purgedR2Keys = purge.purgedCount;
      remainingR2PurgeKeys = purge.remainingCount;
      r2PurgeFailed = purge.failed;
      if (purge.remainingCount > 0 && ctx) {
        ctx.waitUntil(drainR2PurgeQueue(env.DB, env.MEDIA, 200).catch(() => {}));
      }
    } catch {
      r2PurgeFailed = true;
    }
  }

  let ftsIndexed = 0;
  let ftsRemaining = 0;
  if (deletedIds.length > 0) {
    try {
      const fts = await drainDirtyMemoryFts(env.DB);
      ftsIndexed = fts.indexed;
      ftsRemaining = fts.remaining;
      if (fts.remaining > 0 && ctx) {
        ctx.waitUntil(drainDirtyMemoryFts(env.DB, 50).catch(() => {}));
      }
    } catch {
      // Dirty rows remain persisted for later drain.
    }
  }

  return Response.json({
    jobId,
    status: "completed",
    deletedCount: deletedIds.length,
    skippedCount: skippedIds.length,
    purgedR2Keys,
    remainingR2PurgeKeys,
    r2PurgeFailed,
    ftsIndexed,
    ftsRemaining,
  });
}

/**
 * P1-3: Server-side single-use reconciliation challenge that snapshots every job photo's current
 * `photos.synced_at` in D1 BEFORE the Mac Bridge inspects live Apple Photos and signs a
 * `reconcile-proof-v3` bound to `reconcile_token`. Eliminates client-supplied baseline tampering
 * or cross-tab stale proof / fresh baseline mixing.
 */
export async function handleCreateReconcileChallenge(env: Env, rawId: string): Promise<Response> {
  const jobId = parseJobId(rawId);
  if (jobId === null) {
    return errorJson("BAD_REQUEST", "Invalid delete job ID", 400);
  }

  const jobRow = await env.DB.prepare(
    `SELECT dj.id, dj.status, l.completion_mutation_id, r.phase,
            e.device_id AS exec_device_id,
            e.execution_nonce AS exec_nonce,
            e.library_id AS exec_library_id
     FROM delete_jobs dj
     LEFT JOIN delete_job_leases l ON l.job_id = dj.id
     LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
     LEFT JOIN delete_job_executions e ON e.job_id = dj.id
     WHERE dj.id = ?`,
  )
    .bind(jobId)
    .first<{
      id: number;
      status: string;
      completion_mutation_id: string | null;
      phase: string | null;
      exec_device_id: string | null;
      exec_nonce: string | null;
      exec_library_id: string | null;
    }>();

  if (!jobRow || jobRow.status === "creating") {
    return errorJson("NOT_FOUND", `Delete job #${jobId} not found`, 404);
  }
  if (jobRow.status !== "running" || jobRow.completion_mutation_id !== null) {
    return errorJson("INVALID_JOB_STATE", `Delete job #${jobId} is ${jobRow.status}`, 409);
  }
  if (jobRow.phase !== "executing") {
    return errorJson(
      "NOT_EXECUTING",
      `Delete job #${jobId} is in phase=${jobRow.phase ?? "missing"}; only executing jobs require reconcile-challenge`,
      409,
    );
  }

  const isLegacyPre0006Executing =
    !jobRow.exec_device_id && !jobRow.exec_nonce && !jobRow.exec_library_id;
  if (
    !isLegacyPre0006Executing &&
    (!jobRow.exec_device_id || !jobRow.exec_nonce || !jobRow.exec_library_id)
  ) {
    return errorJson("NOT_EXECUTING", `Delete job #${jobId} execution metadata is incomplete`, 409);
  }

  const attachedRes = await env.DB.prepare(
    `SELECT td.photo_id, p.synced_at, psl.library_id AS source_library_id
     FROM triage_decisions td
     JOIN photos p ON p.local_id = td.photo_id
     LEFT JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
     WHERE td.delete_job_id = ?
     ORDER BY td.photo_id ASC`,
  )
    .bind(jobId)
    .all<{ photo_id: string; synced_at: number; source_library_id: string | null }>();

  if (attachedRes.results.length === 0) {
    return errorJson("INVALID_JOB_STATE", `Delete job #${jobId} has no attached photos`, 409);
  }

  const distinctSourceLibs = new Set<string>();
  const photoIds: string[] = [];
  const baselines: Record<string, number> = {};
  for (const row of attachedRes.results) {
    if (!row.source_library_id) {
      return errorJson(
        "LIBRARY_MISMATCH",
        `Delete job #${jobId} contains photo ${row.photo_id} without persisted Apple Photos library ownership`,
        409,
      );
    }
    distinctSourceLibs.add(row.source_library_id);
    photoIds.push(row.photo_id);
    baselines[row.photo_id] = row.synced_at;
  }

  if (distinctSourceLibs.size !== 1) {
    return errorJson(
      "LIBRARY_MISMATCH",
      `Delete job #${jobId} spans multiple Apple Photos libraries`,
      409,
    );
  }
  const sourceLibraryId = Array.from(distinctSourceLibs)[0] ?? "";
  if (!isLegacyPre0006Executing && sourceLibraryId !== jobRow.exec_library_id) {
    return errorJson(
      "LIBRARY_MISMATCH",
      `Delete job #${jobId} source library ${sourceLibraryId} does not match executing library ${jobRow.exec_library_id}`,
      409,
    );
  }

  const sentinelRes = await env.DB.prepare(
    `SELECT p.local_id
     FROM photos p
     JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
     WHERE ${SQL_TRUSTED_SENTINEL_PHOTO}
       AND psl.library_id = ?
       AND p.local_id NOT IN (
         SELECT td.photo_id FROM triage_decisions td WHERE td.delete_job_id = ?
       )
     ORDER BY p.is_favorite DESC, p.synced_at DESC, p.local_id ASC
     LIMIT 3`,
  )
    .bind(sourceLibraryId, jobId)
    .all<{ local_id: string }>();

  const nowMs = Date.now();
  const createdAt = nowMs / 1000;
  const now = Math.floor(createdAt);
  const expiresAt = now + RECONCILE_CHALLENGE_TTL_SEC;
  const reconcileToken = crypto.randomUUID();
  const executionNonce = isLegacyPre0006Executing
    ? LEGACY_PRE_0006_EXECUTION_NONCE
    : (jobRow.exec_nonce ?? "");
  const boundDeviceId = isLegacyPre0006Executing ? null : (jobRow.exec_device_id ?? null);

  // P3-1: Bounded cleanup of expired/consumed reconcile sessions while preserving all still-valid
  // active challenges for concurrent requests, atomically alongside creating the new challenge.
  await env.DB.batch([
    env.DB.prepare(
      `DELETE FROM delete_job_reconcile_sessions
       WHERE reconcile_token IN (
         SELECT reconcile_token FROM delete_job_reconcile_sessions
         WHERE expires_at < ? OR consumed_at IS NOT NULL
         ORDER BY expires_at ASC
         LIMIT 100
       )`,
    ).bind(now),
    env.DB.prepare(
      `INSERT INTO delete_job_reconcile_sessions (
         reconcile_token, job_id, execution_nonce, device_id, library_id,
         photo_baselines_json, created_at, expires_at, consumed_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    ).bind(
      reconcileToken,
      jobId,
      executionNonce,
      boundDeviceId,
      sourceLibraryId,
      JSON.stringify(baselines),
      createdAt,
      expiresAt,
    ),
  ]);

  return Response.json({
    reconcileToken,
    jobId,
    executionNonce,
    deviceId: boundDeviceId,
    libraryId: sourceLibraryId,
    photoIds,
    sentinelIds: sentinelRes.results.map((r) => r.local_id),
    expiresAt,
  });
}

const ReconcileProofSchema = v.strictObject({
  device_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
  job_id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  execution_nonce: v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(128)),
  reconcile_token: v.pipe(v.string(), v.trim(), v.minLength(8), v.maxLength(128)),
  library_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
  checked_at_ms: v.pipe(v.number(), v.integer(), v.minValue(1)),
  verified_sentinel_ids: v.optional(
    v.pipe(
      v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
      v.maxLength(10),
    ),
  ),
  exp: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sig: v.pipe(v.string(), v.trim(), v.minLength(16), v.maxLength(256)),
});

const ReconcileDeleteJobSchema = v.strictObject({
  mode: v.picklist(["abort_claimed", "bridge_verified"]),
  confirmed_deleted_ids: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
    v.maxLength(500),
  ),
  remaining_ids: v.pipe(
    v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
    v.maxLength(500),
  ),
  reconcile_proof: v.optional(ReconcileProofSchema),
  error_message: v.optional(v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(500)))),
});

/**
 * P0-1, P1-1, P1-2, P1-3: Strict phase-partitioned reconciliation for `running` delete jobs:
 * - `abort_claimed`: allowed ONLY while `phase = 'claimed'` (atomically mutually exclusive with
 *   Bridge `consume-grant`).
 * - `bridge_verified`: allowed ONLY while `phase = 'executing'`, requiring a fresh HMAC-signed
 *   `reconcile-proof-v3` bound to a server-issued single-use `reconcile_token` snapshot, the exact
 *   executing `device_id`, `execution_nonce`, persistent `library_id`, and millisecond `checked_at_ms`.
 */
export async function handleReconcileDeleteJob(
  request: Request,
  env: Env,
  rawId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  const jobId = parseJobId(rawId);
  if (jobId === null) {
    return errorJson("BAD_REQUEST", "Invalid delete job ID", 400);
  }

  const contentType = request.headers.get("content-type") ?? "";
  if (!contentType.includes("application/json")) {
    return errorJson("BAD_REQUEST", "Content-Type must be application/json", 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(ReconcileDeleteJobSchema, rawBody);
  if (!parsed.success) {
    return errorJson(
      "VALIDATION_ERROR",
      parsed.issues[0]?.message ?? "Invalid reconcile payload",
      400,
    );
  }

  const jobRow = await env.DB.prepare(
    `SELECT dj.id, dj.status, l.completion_mutation_id, r.phase,
            e.device_id AS exec_device_id,
            e.execution_nonce AS exec_nonce,
            e.library_id AS exec_library_id
     FROM delete_jobs dj
     LEFT JOIN delete_job_leases l ON l.job_id = dj.id
     LEFT JOIN delete_job_recovery r ON r.job_id = dj.id
     LEFT JOIN delete_job_executions e ON e.job_id = dj.id
     WHERE dj.id = ?`,
  )
    .bind(jobId)
    .first<{
      id: number;
      status: string;
      completion_mutation_id: string | null;
      phase: string | null;
      exec_device_id: string | null;
      exec_nonce: string | null;
      exec_library_id: string | null;
    }>();

  if (!jobRow || jobRow.status === "creating") {
    return errorJson("NOT_FOUND", `Delete job #${jobId} not found`, 404);
  }
  if (jobRow.status !== "running" || jobRow.completion_mutation_id !== null) {
    return errorJson("INVALID_JOB_STATE", `Delete job #${jobId} is ${jobRow.status}`, 409);
  }

  const {
    mode,
    confirmed_deleted_ids: deletedIds,
    remaining_ids: remainingIds,
    reconcile_proof: proof,
  } = parsed.output;

  const deletedSet = new Set<string>();
  for (const id of deletedIds) {
    if (deletedSet.has(id)) {
      return errorJson("DUPLICATE_PHOTO_ID", `Duplicate confirmed_deleted_ids entry: ${id}`, 400);
    }
    deletedSet.add(id);
  }
  const remainingSet = new Set<string>();
  for (const id of remainingIds) {
    if (remainingSet.has(id)) {
      return errorJson("DUPLICATE_PHOTO_ID", `Duplicate remaining_ids entry: ${id}`, 400);
    }
    if (deletedSet.has(id)) {
      return errorJson(
        "OVERLAPPING_PHOTO_IDS",
        `Photo ${id} cannot appear in both confirmed_deleted_ids and remaining_ids`,
        400,
      );
    }
    remainingSet.add(id);
  }

  const attachedRes = await env.DB.prepare(
    `SELECT td.photo_id, p.synced_at
     FROM triage_decisions td
     JOIN photos p ON p.local_id = td.photo_id
     WHERE td.delete_job_id = ?`,
  )
    .bind(jobId)
    .all<{ photo_id: string; synced_at: number }>();
  const attachedSet = new Set(attachedRes.results.map((r) => r.photo_id));
  const currentSyncedAtByPhoto = new Map(attachedRes.results.map((r) => [r.photo_id, r.synced_at]));

  for (const id of [...deletedIds, ...remainingIds]) {
    if (!attachedSet.has(id)) {
      return errorJson("BAD_REQUEST", `Photo ${id} does not belong to job #${jobId}`, 400);
    }
  }
  if (deletedIds.length + remainingIds.length !== attachedSet.size) {
    return errorJson(
      "INCOMPLETE_RECEIPT",
      `Reconcile covered ${deletedIds.length + remainingIds.length} of ${attachedSet.size} job photos; exact full coverage required`,
      400,
    );
  }

  const nowMs = Date.now();
  const now = Math.floor(nowMs / 1000);
  const isLegacyPre0006Executing =
    jobRow.phase === "executing" &&
    !jobRow.exec_device_id &&
    !jobRow.exec_nonce &&
    !jobRow.exec_library_id;

  let serverReconcileBaselines: Record<string, number> | null = null;
  let checkedAtSec = now;

  if (mode === "abort_claimed") {
    if (deletedIds.length > 0) {
      return errorJson(
        "BAD_REQUEST",
        "abort_claimed cannot report deleted photos; use bridge_verified reconcile instead",
        400,
      );
    }
    if (jobRow.phase !== "claimed") {
      return errorJson(
        "EXECUTION_STARTED",
        `Delete job #${jobId} has already entered PhotoKit execution; reconcile with a signed Mac Bridge proof instead`,
        409,
      );
    }
  } else {
    // mode === "bridge_verified" — STRICTLY for phase === 'executing', bound to exact device,
    // nonce, persistent libraryId, and photo_source_libraries (with controlled legacy pre-0006 path).
    if (jobRow.phase !== "executing") {
      return errorJson(
        "NOT_EXECUTING",
        `Delete job #${jobId} is still in phase=${jobRow.phase ?? "missing"}; use abort_claimed instead of bridge_verified`,
        409,
      );
    }
    if (!proof || proof.job_id !== jobId) {
      return errorJson(
        "INVALID_RECONCILE_PROOF",
        "bridge_verified reconcile requires a signed reconcile_proof matching job_id",
        403,
      );
    }
    if (isLegacyPre0006Executing) {
      if (proof.execution_nonce !== LEGACY_PRE_0006_EXECUTION_NONCE) {
        return errorJson(
          "INVALID_RECONCILE_PROOF",
          `Legacy pre-0006 executing job #${jobId} requires execution_nonce=${LEGACY_PRE_0006_EXECUTION_NONCE}`,
          403,
        );
      }
    } else {
      if (!jobRow.exec_device_id || !jobRow.exec_nonce || !jobRow.exec_library_id) {
        return errorJson(
          "NOT_EXECUTING",
          `Delete job #${jobId} execution metadata is incomplete`,
          409,
        );
      }
      if (proof.device_id !== jobRow.exec_device_id) {
        return errorJson(
          "DEVICE_MISMATCH",
          `Reconcile proof device ${proof.device_id} does not match executing device ${jobRow.exec_device_id}`,
          403,
        );
      }
      if (proof.execution_nonce !== jobRow.exec_nonce) {
        return errorJson(
          "INVALID_RECONCILE_PROOF",
          "Reconcile proof execution_nonce does not match active execution",
          403,
        );
      }
      if (proof.library_id !== jobRow.exec_library_id) {
        return errorJson(
          "LIBRARY_MISMATCH",
          "Reconcile proof Apple Photos library identity does not match the executing library",
          409,
        );
      }
    }

    if (!env.BRIDGE_SECRET_ENC_KEY || env.BRIDGE_SECRET_ENC_KEY.length < 16) {
      return errorJson(
        "INVALID_RECONCILE_PROOF",
        "Bridge secret encryption key is not configured on Worker",
        403,
      );
    }
    const [device, jobSourceStats] = await Promise.all([
      env.DB.prepare(
        `SELECT d.device_id, d.secret_ciphertext, l.library_id AS registered_library_id
         FROM bridge_devices d
         LEFT JOIN bridge_device_libraries l ON l.device_id = d.device_id
         WHERE d.device_id = ?`,
      )
        .bind(proof.device_id)
        .first<{
          device_id: string;
          secret_ciphertext: string;
          registered_library_id: string | null;
        }>(),
      env.DB.prepare(
        `SELECT COUNT(*) AS matched_cnt
         FROM triage_decisions td
         JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
         WHERE td.delete_job_id = ? AND psl.library_id = ?`,
      )
        .bind(jobId, proof.library_id)
        .first<{ matched_cnt: number }>(),
    ]);
    if (!device) {
      return errorJson(
        "INVALID_RECONCILE_PROOF",
        `Unknown Bridge device ${proof.device_id} in reconcile_proof`,
        403,
      );
    }
    if (
      isLegacyPre0006Executing &&
      device.registered_library_id &&
      device.registered_library_id !== proof.library_id
    ) {
      return errorJson(
        "LIBRARY_MISMATCH",
        "Reconcile proof Apple Photos library does not match the registered Bridge library",
        409,
      );
    }
    // P1-1: Fail closed unless EVERY job photo has persisted source library matching proof.library_id!
    if ((jobSourceStats?.matched_cnt ?? 0) !== attachedSet.size) {
      return errorJson(
        "LIBRARY_MISMATCH",
        `Delete job #${jobId} contains photos whose source Apple Photos library is missing or does not match ${proof.library_id}`,
        409,
      );
    }

    let bridgeSecret: string;
    try {
      bridgeSecret = await decryptSecret(device.secret_ciphertext, env.BRIDGE_SECRET_ENC_KEY);
    } catch {
      return errorJson("INVALID_RECONCILE_PROOF", "Unable to verify Bridge device secret", 403);
    }

    if (proof.checked_at_ms > nowMs + MAX_CLOCK_SKEW_SEC * 1000) {
      return errorJson(
        "INVALID_RECONCILE_PROOF",
        "Reconcile proof checked_at_ms exceeds allowed clock skew",
        400,
      );
    }
    checkedAtSec = proof.checked_at_ms / 1000;

    // P1-3: Verify server-persisted single-use reconcile challenge snapshot (zero client baseline trust!).
    const challengeRow = await env.DB.prepare(
      `SELECT reconcile_token, job_id, execution_nonce, device_id, library_id,
              photo_baselines_json, expires_at, consumed_at
       FROM delete_job_reconcile_sessions
       WHERE reconcile_token = ?`,
    )
      .bind(proof.reconcile_token)
      .first<{
        reconcile_token: string;
        job_id: number;
        execution_nonce: string;
        device_id: string | null;
        library_id: string;
        photo_baselines_json: string;
        expires_at: number;
        consumed_at: number | null;
      }>();

    if (
      !challengeRow ||
      challengeRow.consumed_at !== null ||
      challengeRow.expires_at < now ||
      challengeRow.job_id !== jobId ||
      challengeRow.execution_nonce !== proof.execution_nonce ||
      challengeRow.library_id !== proof.library_id ||
      (challengeRow.device_id !== null && challengeRow.device_id !== proof.device_id)
    ) {
      return errorJson(
        "RECONCILE_CHALLENGE_INVALID",
        "Server reconcile snapshot is missing, expired, already consumed, or bound to a different execution; request a fresh reconcile challenge",
        409,
      );
    }

    let parsedBaselines: Record<string, number>;
    try {
      const raw = JSON.parse(challengeRow.photo_baselines_json) as unknown;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new Error("invalid baseline snapshot");
      }
      parsedBaselines = raw as Record<string, number>;
    } catch {
      return errorJson(
        "RECONCILE_CHALLENGE_INVALID",
        "Server reconcile baseline snapshot is unreadable; request a fresh reconcile challenge",
        409,
      );
    }
    serverReconcileBaselines = parsedBaselines;

    const verifiedSentinels = Array.from(new Set(proof.verified_sentinel_ids ?? []));
    const sigOk = await verifyBridgeReconcileProof(
      {
        deviceId: proof.device_id,
        jobId,
        executionNonce: proof.execution_nonce,
        reconcileToken: proof.reconcile_token,
        libraryId: proof.library_id,
        checkedAtMs: proof.checked_at_ms,
        confirmedDeletedIds: deletedIds,
        remainingIds,
        verifiedSentinelIds: verifiedSentinels,
        exp: proof.exp,
      },
      proof.sig,
      bridgeSecret,
      now,
    );
    if (!sigOk) {
      return errorJson(
        "INVALID_RECONCILE_PROOF",
        "Bridge reconcile_proof signature is invalid or expired",
        403,
      );
    }

    // P1-3: Compare every confirmed-deleted photo against the server-persisted challenge baseline
    // (also enforced atomically in the SQL CAS below) so photos restored & synced after the
    // challenge snapshot can NEVER be marked deleted.
    if (deletedIds.length > 0) {
      for (const id of deletedIds) {
        const baseTs = serverReconcileBaselines[id];
        if (typeof baseTs !== "number" || !Number.isFinite(baseTs)) {
          return errorJson(
            "RECONCILE_CHALLENGE_INVALID",
            `Server reconcile snapshot is missing baseline for ${id}; request a fresh reconcile challenge`,
            409,
          );
        }
        const curTs = currentSyncedAtByPhoto.get(id);
        if (curTs !== undefined && curTs > baseTs) {
          return errorJson(
            "CONFLICT",
            `Photo ${id} received a newer sync snapshot during reconciliation; request a fresh reconcile challenge and Bridge proof`,
            409,
          );
        }
      }
    }

    // Defense in depth on top of persistent library_id: verify trusted active non-job sentinels
    // strictly owned by proof.library_id (excluding photos locked in other running delete jobs).
    if (deletedIds.length > 0) {
      const otherActiveRow = await env.DB.prepare(
        `SELECT COUNT(*) AS cnt
         FROM photos p
         JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
         WHERE ${SQL_TRUSTED_SENTINEL_PHOTO}
           AND psl.library_id = ?
           AND p.local_id NOT IN (SELECT photo_id FROM triage_decisions WHERE delete_job_id = ?)`,
      )
        .bind(proof.library_id, jobId)
        .first<{ cnt: number }>();
      const otherActiveCount = otherActiveRow?.cnt ?? 0;
      if (otherActiveCount > 0) {
        if (verifiedSentinels.length === 0) {
          return errorJson(
            "LIBRARY_MISMATCH",
            "Reconcile proof did not verify any active sentinel photo from the synced Apple Photos library",
            409,
          );
        }
        const matchedRow = await env.DB.prepare(
          `SELECT COUNT(*) AS cnt
           FROM photos p
           JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
           WHERE p.local_id IN (SELECT value FROM json_each(?))
             AND ${SQL_TRUSTED_SENTINEL_PHOTO}
             AND psl.library_id = ?
             AND p.local_id NOT IN (SELECT photo_id FROM triage_decisions WHERE delete_job_id = ?)`,
        )
          .bind(JSON.stringify(verifiedSentinels), proof.library_id, jobId)
          .first<{ cnt: number }>();
        if ((matchedRow?.cnt ?? 0) !== verifiedSentinels.length) {
          return errorJson(
            "LIBRARY_MISMATCH",
            "One or more verified sentinels do not match active synced library photos",
            409,
          );
        }
      }
    }
  }

  const completionMutationId = crypto.randomUUID();
  const purgeMutationId = crypto.randomUUID();
  const ftsMutationId = crypto.randomUUID();
  const deletedIdsJson = JSON.stringify(deletedIds);
  const remainingIdsJson = JSON.stringify(remainingIds);
  const reconcileBaselinesArrJson = JSON.stringify(
    deletedIds.map((id) => ({ id, at: serverReconcileBaselines?.[id] ?? 0 })),
  );
  const finalStatus: "completed" | "failed" = deletedIds.length > 0 ? "completed" : "failed";
  const finalResultDigest = await computeDeleteOutcomeDigest({
    status: finalStatus,
    deletedIds: finalStatus === "completed" ? deletedIds : [],
    skippedIds: finalStatus === "completed" ? remainingIds : [],
  });
  const finalErrMsg =
    parsed.output.error_message ??
    (mode === "abort_claimed"
      ? "已安全中止尚未进入 PhotoKit 执行的认领任务并释放锁定"
      : finalStatus === "failed"
        ? "经本机核验，所有照片仍在 Apple Photos 中，已释放锁定"
        : "已按 Apple Photos 实际状态对账完成");

  const casLeaseStmt =
    mode === "abort_claimed"
      ? env.DB.prepare(
          `UPDATE delete_job_leases
           SET completion_mutation_id = ?
           WHERE job_id = ?
             AND completion_mutation_id IS NULL
             AND EXISTS (SELECT 1 FROM delete_jobs WHERE id = ? AND status = 'running')
             AND (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = ?) = ?
             AND EXISTS (
               SELECT 1 FROM delete_job_recovery
               WHERE job_id = delete_job_leases.job_id AND phase = 'claimed'
             )`,
        ).bind(completionMutationId, jobId, jobId, jobId, attachedSet.size)
      : isLegacyPre0006Executing
        ? env.DB.prepare(
            `UPDATE delete_job_leases
             SET completion_mutation_id = ?
             WHERE job_id = ?
               AND completion_mutation_id IS NULL
               AND EXISTS (SELECT 1 FROM delete_jobs WHERE id = ? AND status = 'running')
               AND (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = ?) = ?
               AND EXISTS (
                 SELECT 1 FROM delete_job_recovery
                 WHERE job_id = delete_job_leases.job_id AND phase = 'executing'
               )
               AND NOT EXISTS (
                 SELECT 1 FROM delete_job_executions
                 WHERE job_id = delete_job_leases.job_id
               )
               AND EXISTS (
                 SELECT 1 FROM delete_job_reconcile_sessions s
                 WHERE s.reconcile_token = ?
                   AND s.consumed_at IS NULL
                   AND s.expires_at >= ?
                   AND s.job_id = delete_job_leases.job_id
                   AND s.execution_nonce = ?
                   AND s.library_id = ?
                   AND (s.device_id IS NULL OR s.device_id = ?)
               )
               AND (
                 SELECT COUNT(*)
                 FROM triage_decisions td
                 JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
                 WHERE td.delete_job_id = delete_job_leases.job_id AND psl.library_id = ?
               ) = ?
               AND NOT EXISTS (
                 SELECT 1
                 FROM json_each(?) b
                 JOIN photos p ON p.local_id = json_extract(b.value, '$.id')
                 WHERE p.synced_at > CAST(json_extract(b.value, '$.at') AS REAL)
               )`,
          ).bind(
            completionMutationId,
            jobId,
            jobId,
            jobId,
            attachedSet.size,
            proof?.reconcile_token ?? "",
            now,
            proof?.execution_nonce ?? "",
            proof?.library_id ?? "",
            proof?.device_id ?? "",
            proof?.library_id ?? "",
            attachedSet.size,
            reconcileBaselinesArrJson,
          )
        : env.DB.prepare(
            `UPDATE delete_job_leases
             SET completion_mutation_id = ?
             WHERE job_id = ?
               AND completion_mutation_id IS NULL
               AND EXISTS (SELECT 1 FROM delete_jobs WHERE id = ? AND status = 'running')
               AND (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = ?) = ?
               AND EXISTS (
                 SELECT 1 FROM delete_job_recovery
                 WHERE job_id = delete_job_leases.job_id AND phase = 'executing'
               )
               AND EXISTS (
                 SELECT 1 FROM delete_job_executions
                 WHERE job_id = delete_job_leases.job_id
                   AND device_id = ?
                   AND execution_nonce = ?
                   AND library_id = ?
               )
               AND EXISTS (
                 SELECT 1 FROM delete_job_reconcile_sessions s
                 WHERE s.reconcile_token = ?
                   AND s.consumed_at IS NULL
                   AND s.expires_at >= ?
                   AND s.job_id = delete_job_leases.job_id
                   AND s.execution_nonce = ?
                   AND s.library_id = ?
                   AND s.device_id = ?
               )
               AND (
                 SELECT COUNT(*)
                 FROM triage_decisions td
                 JOIN photo_source_libraries psl ON psl.photo_id = td.photo_id
                 WHERE td.delete_job_id = delete_job_leases.job_id AND psl.library_id = ?
               ) = ?
               AND NOT EXISTS (
                 SELECT 1
                 FROM json_each(?) b
                 JOIN photos p ON p.local_id = json_extract(b.value, '$.id')
                 WHERE p.synced_at > CAST(json_extract(b.value, '$.at') AS REAL)
               )`,
          ).bind(
            completionMutationId,
            jobId,
            jobId,
            jobId,
            attachedSet.size,
            proof?.device_id ?? "",
            proof?.execution_nonce ?? "",
            proof?.library_id ?? "",
            proof?.reconcile_token ?? "",
            now,
            proof?.execution_nonce ?? "",
            proof?.library_id ?? "",
            proof?.device_id ?? "",
            proof?.library_id ?? "",
            attachedSet.size,
            reconcileBaselinesArrJson,
          );

  const statements: D1PreparedStatement[] = [casLeaseStmt];
  if (mode === "bridge_verified" && proof) {
    statements.push(
      env.DB.prepare(
        `UPDATE delete_job_reconcile_sessions
         SET consumed_at = ?
         WHERE reconcile_token = ?
           AND consumed_at IS NULL
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(now, proof.reconcile_token, jobId, completionMutationId),
    );
  }
  statements.push(
    env.DB.prepare(
      `UPDATE delete_jobs
       SET status = ?, executed_at = ?, photo_count = ?, error_message = ?
       WHERE id = ?
         AND status = 'running'
         AND EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )`,
    ).bind(
      finalStatus,
      mode === "bridge_verified" ? checkedAtSec : now,
      deletedIds.length,
      finalErrMsg,
      jobId,
      jobId,
      completionMutationId,
    ),
    env.DB.prepare(
      `UPDATE delete_job_recovery
       SET phase = 'finalized', updated_at = ?
       WHERE job_id = ?
         AND EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )`,
    ).bind(now, jobId, jobId, completionMutationId),
    env.DB.prepare(
      `INSERT INTO delete_job_final_outcomes (job_id, final_status, result_digest, finalized_at)
       SELECT ?, ?, ?, ?
       WHERE EXISTS (
         SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
       )
       ON CONFLICT(job_id) DO NOTHING`,
    ).bind(jobId, finalStatus, finalResultDigest, now, jobId, completionMutationId),
    // P3-1: Bounded cleanup of superseded/expired reconcile sessions once this job finalizes
    // (retaining the just-consumed session row until expiry/next challenge cleanup).
    env.DB.prepare(
      `DELETE FROM delete_job_reconcile_sessions
       WHERE reconcile_token IN (
         SELECT reconcile_token FROM delete_job_reconcile_sessions
         WHERE (
           job_id = ?
           AND reconcile_token != ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )
         )
            OR expires_at < ?
         ORDER BY expires_at ASC
         LIMIT 100
       )`,
    ).bind(jobId, proof?.reconcile_token ?? "", jobId, completionMutationId, now),
  );

  if (deletedIds.length > 0) {
    statements.push(
      // P2-1: Capture candidate old R2 keys BEFORE clearing photos, then enqueue into
      // r2_purge_queue AFTER UPDATE photos ONLY when zero live rows still reference each key.
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_thumb_key
         FROM photos p
         JOIN triage_decisions td ON td.photo_id = p.local_id
         WHERE p.local_id IN (SELECT value FROM json_each(?))
           AND p.r2_thumb_key IS NOT NULL
           AND td.delete_job_id = ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(purgeMutationId, deletedIdsJson, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_preview_key
         FROM photos p
         JOIN triage_decisions td ON td.photo_id = p.local_id
         WHERE p.local_id IN (SELECT value FROM json_each(?))
           AND p.r2_preview_key IS NOT NULL
           AND td.delete_job_id = ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(purgeMutationId, deletedIdsJson, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `UPDATE photos
         SET asset_status = 'deleted',
             cloud_sync_tier = 'none',
             r2_thumb_key = NULL,
             r2_preview_key = NULL
         WHERE local_id IN (SELECT value FROM json_each(?))
           AND EXISTS (
             SELECT 1 FROM triage_decisions td WHERE td.photo_id = photos.local_id AND td.delete_job_id = ?
           )
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(deletedIdsJson, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
         SELECT SUBSTR(s.photo_id, 3), ?, ?, NULL
         FROM ingest_triage_changed_scratch s
         WHERE s.mutation_id = ?
           AND s.photo_id LIKE 'k:%'
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )
           AND ${sqlKeyUnreferencedInPhotos("SUBSTR(s.photo_id, 3)")}
         ON CONFLICT(object_key) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           queued_at = excluded.queued_at,
           purged_at = NULL`,
      ).bind(purgeMutationId, now, purgeMutationId, jobId, completionMutationId),
      env.DB.prepare("DELETE FROM ingest_triage_changed_scratch WHERE mutation_id = ?").bind(
        purgeMutationId,
      ),
      env.DB.prepare(
        `INSERT INTO photo_safety_state (photo_id, explicit_protected, deleted_at, updated_at)
         SELECT
           json_extract(b.value, '$.id'),
           0,
           MAX(CAST(? AS REAL), CAST(json_extract(b.value, '$.at') AS REAL)),
           ?
         FROM json_each(?) b
         WHERE EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )
         ON CONFLICT(photo_id) DO UPDATE SET
           deleted_at = MAX(COALESCE(photo_safety_state.deleted_at, 0), excluded.deleted_at),
           updated_at = excluded.updated_at`,
      ).bind(checkedAtSec, now, reconcileBaselinesArrJson, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
         SELECT j.value, COALESCE(tv.version, 1) + 1, ?, ?
         FROM json_each(?) j
         LEFT JOIN triage_decision_versions tv ON tv.photo_id = j.value
         WHERE EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )
         ON CONFLICT(photo_id) DO UPDATE SET
           version = triage_decision_versions.version + 1,
           last_mutation_id = excluded.last_mutation_id,
           updated_at = excluded.updated_at`,
      ).bind(completionMutationId, now, deletedIdsJson, jobId, completionMutationId),
      env.DB.prepare(
        `UPDATE triage_decisions
         SET decision = 'deleted', decided_at = ?
         WHERE photo_id IN (SELECT value FROM json_each(?))
           AND delete_job_id = ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(now, deletedIdsJson, jobId, jobId, completionMutationId),
      env.DB.prepare(
        `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
         SELECT value, ?, ? FROM json_each(?)
         WHERE EXISTS (
           SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
         )
         ON CONFLICT(photo_id) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           updated_at = excluded.updated_at`,
      ).bind(ftsMutationId, now, deletedIdsJson, jobId, completionMutationId),
      buildAffectedDaysRecalcStmt(env.DB, deletedIdsJson, jobId, completionMutationId, now),
    );
  }

  if (remainingIds.length > 0) {
    statements.push(
      env.DB.prepare(
        `UPDATE triage_decisions
         SET delete_job_id = NULL
         WHERE photo_id IN (SELECT value FROM json_each(?))
           AND delete_job_id = ?
           AND EXISTS (
             SELECT 1 FROM delete_job_leases WHERE job_id = ? AND completion_mutation_id = ?
           )`,
      ).bind(remainingIdsJson, jobId, jobId, completionMutationId),
    );
  }

  const results = await env.DB.batch(statements);
  if ((results[0]?.meta?.changes ?? 0) === 0) {
    if (mode === "abort_claimed") {
      const latestPhase = await env.DB.prepare(
        "SELECT phase FROM delete_job_recovery WHERE job_id = ?",
      )
        .bind(jobId)
        .first<{ phase: string | null }>();
      if (latestPhase?.phase === "executing") {
        return errorJson(
          "EXECUTION_STARTED",
          `Delete job #${jobId} entered PhotoKit execution concurrently; reconcile with a signed Mac Bridge proof`,
          409,
        );
      }
    }
    return errorJson("INVALID_JOB_STATE", `Delete job #${jobId} changed state concurrently`, 409);
  }

  let purgedR2Keys = 0;
  let remainingR2PurgeKeys = 0;
  let r2PurgeFailed = false;
  if (deletedIds.length > 0) {
    try {
      const purge = await drainR2PurgeQueue(env.DB, env.MEDIA);
      purgedR2Keys = purge.purgedCount;
      remainingR2PurgeKeys = purge.remainingCount;
      r2PurgeFailed = purge.failed;
      if (purge.remainingCount > 0 && ctx) {
        ctx.waitUntil(drainR2PurgeQueue(env.DB, env.MEDIA, 200).catch(() => {}));
      }
    } catch {
      r2PurgeFailed = true;
    }
    try {
      const fts = await drainDirtyMemoryFts(env.DB);
      if (fts.remaining > 0 && ctx) {
        ctx.waitUntil(drainDirtyMemoryFts(env.DB, 50).catch(() => {}));
      }
    } catch {
      // Dirty rows remain persisted for later drain.
    }
  }

  return Response.json({
    jobId,
    status: finalStatus,
    deletedCount: deletedIds.length,
    skippedCount: remainingIds.length,
    purgedR2Keys,
    remainingR2PurgeKeys,
    r2PurgeFailed,
  });
}
