import * as v from "valibot";
import {
  type BridgeOrganizePrepareSeedPhotoItem,
  type BridgeOrganizePrepareStagedItem,
  decryptSecret,
  verifyBridgeOrganizePrepareProof,
} from "../crypto.ts";
import { errorJson } from "../errors.ts";
import { drainDirtyMemoryFts } from "../fts-index.ts";
import { drainR2PurgeQueue, sqlKeyUnreferencedInPhotos } from "../r2-purge.ts";
import { MAX_D1_PARAM_BYTES } from "../schemas/ingest-schema.ts";
import type { Env } from "../types.ts";
import { isValidCalendarDate, sqlDayWatermarkVersionExpr } from "./album.ts";
import {
  SQL_AI_ANALYSIS_UPSERT_CONFLICT_WHERE,
  SQL_DAY_PENDING_ACTIVE_CLUSTERS,
  SQL_IS_NOT_PROTECTED,
  SQL_PHOTO_NOT_USER_DECIDED,
  buildDayStatusSql,
} from "./curation.ts";

const encoder = new TextEncoder();

const nullablePrefixedMediaKey = (prefix: "thumbs/" | "previews/") =>
  v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.minLength(prefix.length + 1),
        v.maxLength(512),
        v.check(
          (k) => k.startsWith(prefix) && !k.includes("..") && !k.includes("\\"),
          `Media key must start with ${prefix} and contain no path traversal`,
        ),
      ),
    ),
    null,
  );

const PhotoDecisionItemSchema = v.object({
  photo_id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  decision: v.picklist(["keep", "stage_delete"]),
  expected_version: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

const StagedMediaItemSchema = v.pipe(
  v.object({
    photo_id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    thumb_key: nullablePrefixedMediaKey("thumbs/"),
    preview_key: nullablePrefixedMediaKey("previews/"),
    preserve_thumb: v.optional(v.boolean(), false),
    preserve_preview: v.optional(v.boolean(), false),
  }),
  v.check(
    (m) =>
      (!m.preserve_thumb || m.thumb_key === null) &&
      (!m.preserve_preview || m.preview_key === null),
    "preserve_thumb/preserve_preview cannot be true when a new key is supplied for that slot",
  ),
);

const SeedPhotoItemSchema = v.object({
  local_id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  asset_hash: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  filename: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  uti: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(128))), null),
  orig_bytes: v.optional(v.nullable(v.number()), null),
  creation_ts: v.number(),
  capture_tz_offset: v.optional(v.pipe(v.number(), v.integer()), 0),
  day_key: v.pipe(v.string(), v.regex(/^\d{4}-\d{2}-\d{2}$/)),
  month_day: v.pipe(v.string(), v.regex(/^\d{2}-\d{2}$/)),
  pixel_width: v.pipe(v.number(), v.integer(), v.minValue(1)),
  pixel_height: v.pipe(v.number(), v.integer(), v.minValue(1)),
  is_live_photo: v.optional(v.picklist([0, 1]), 0),
  is_screenshot: v.optional(v.picklist([0, 1]), 0),
  is_favorite: v.optional(v.picklist([0, 1]), 0),
  adjustments_state: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  burst_id: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(128))), null),
  can_delete: v.optional(v.picklist([0, 1]), 1),
  lat: v.optional(v.nullable(v.number()), null),
  lng: v.optional(v.nullable(v.number()), null),
  synced_at: v.number(),
});

const AiAnalysisItemSchema = v.object({
  photo_id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  triage_model: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  triage_prompt_ver: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  effective_category: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  category_probs_json: v.pipe(v.string(), v.minLength(2), v.maxLength(4096)),
  blur_prob: v.pipe(v.number(), v.minValue(0), v.maxValue(1)),
  pflaw_prob: v.optional(v.nullable(v.pipe(v.number(), v.minValue(0), v.maxValue(1))), null),
  qual_score: v.number(),
  triage_at: v.number(),
});

const PrepareProofSchema = v.object({
  prepare_id: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  device_id: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  library_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
  exp: v.pipe(v.number(), v.integer(), v.minValue(1)),
  sig: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
});

const ExpectedDayCasSchema = v.union([
  v.object({
    existed: v.literal(false),
  }),
  v.object({
    existed: v.literal(true),
    sync_policy: v.picklist(["inherit", "none", "thumb_only", "hd_preview"]),
    triage_status: v.picklist(["unstarted", "in_progress", "done"]),
    story_generated_at: v.nullable(v.number()),
    reviewed_at: v.nullable(v.number()),
    story_title: v.nullable(v.pipe(v.string(), v.maxLength(512))),
    story_body: v.nullable(v.pipe(v.string(), v.maxLength(65536))),
    scenes_version: v.pipe(v.string(), v.maxLength(8192)),
    clusters_version: v.pipe(v.string(), v.maxLength(8192)),
    scene_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
    cluster_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
  }),
]);

const OrganizeSceneItemSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  seq_index: v.pipe(v.number(), v.integer(), v.minValue(0)),
  start_ts: v.number(),
  end_ts: v.number(),
  center_lat: v.optional(v.nullable(v.number()), null),
  center_lng: v.optional(v.nullable(v.number()), null),
  place_label: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(512))), null),
  scene_title: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(512))), null),
  story_snippet: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(16384))), null),
  decision_tip: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(4096))), null),
  cover_photo_id: v.optional(
    v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
    null,
  ),
  photo_ids: v.pipe(
    v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
    v.minLength(1),
    v.maxLength(5000),
  ),
});

const OrganizeClusterMemberSchema = v.object({
  photo_id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  rank_order: v.pipe(v.number(), v.integer(), v.minValue(1)),
  choice_prob: v.optional(v.nullable(v.number()), null),
  rank_score: v.optional(v.nullable(v.number()), null),
  sharp_score: v.optional(v.nullable(v.number()), null),
  expr_score: v.optional(v.nullable(v.number()), null),
  redundant_prob: v.optional(v.nullable(v.number()), null),
  recommended_keep: v.optional(v.picklist([0, 1]), 0),
});

const OrganizeClusterItemSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  kind: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  start_ts: v.number(),
  span_sec: v.pipe(v.number(), v.minValue(0)),
  distinct_multi: v.optional(v.nullable(v.number()), null),
  recommended_keep_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 1),
  winner_photo_id: v.optional(
    v.nullable(v.pipe(v.string(), v.minLength(1), v.maxLength(256))),
    null,
  ),
  winner_confidence: v.optional(v.nullable(v.number()), null),
  stage2_model: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(128))), null),
  members: v.pipe(v.array(OrganizeClusterMemberSchema), v.minLength(2), v.maxLength(200)),
});

const OrganizeCommitSchema = v.pipe(
  v.object({
    story_title: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(512)),
    story_body: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(65536)),
    place_summary: v.optional(v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(512))), null),
    key_activities: v.optional(
      v.pipe(
        v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
        v.maxLength(20),
      ),
      [],
    ),
    mood_tags: v.optional(
      v.pipe(
        v.array(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(64))),
        v.maxLength(12),
      ),
      [],
    ),
    highlight_ids: v.optional(
      v.pipe(v.array(v.pipe(v.string(), v.minLength(1), v.maxLength(256))), v.maxLength(12)),
      [],
    ),
    story_model: v.optional(v.nullable(v.pipe(v.string(), v.maxLength(128))), null),
    story_tier: v.optional(v.picklist(["standard", "deep"]), "standard"),
    sync_policy: v.optional(v.picklist(["inherit", "none", "thumb_only", "hd_preview"]), "inherit"),
    library_id: v.optional(
      v.nullable(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
      null,
    ),
    expected_day_cas: ExpectedDayCasSchema,
    prepare_proof: v.optional(PrepareProofSchema),
    seed_photos: v.optional(v.pipe(v.array(SeedPhotoItemSchema), v.maxLength(2000)), []),
    ai_analysis: v.optional(v.pipe(v.array(AiAnalysisItemSchema), v.maxLength(2000)), []),
    decisions: v.optional(v.pipe(v.array(PhotoDecisionItemSchema), v.maxLength(2000)), []),
    staged_media: v.optional(v.pipe(v.array(StagedMediaItemSchema), v.maxLength(2000)), []),
    reconcile_scenes: v.optional(v.boolean(), false),
    scenes: v.optional(v.pipe(v.array(OrganizeSceneItemSchema), v.maxLength(200)), []),
    reconcile_clusters: v.optional(v.boolean(), false),
    clusters: v.optional(v.pipe(v.array(OrganizeClusterItemSchema), v.maxLength(200)), []),
  }),
  v.check(
    (p) => (!p.reconcile_scenes && !p.reconcile_clusters) || p.library_id !== null,
    "library_id is required when reconcile_scenes or reconcile_clusters is enabled",
  ),
);

interface DayPreflightRow {
  day_key: string;
  sync_policy: string;
  triage_status: string;
  story_generated_at: number | null;
  reviewed_at: number | null;
  story_title: string | null;
  story_body: string | null;
}

interface PhotoPreflightRow {
  local_id: string;
  day_key: string;
  asset_status: string;
  is_favorite: number;
  override_favorite: number;
  explicit_protected: number;
  adjustments_state: number;
  can_delete: number;
  effective_category: string | null;
  ai_triage_at: number | null;
  cur_decision: string | null;
  active_job_locked: number;
  cur_version: number;
  source_library_id: string | null;
}

/**
 * Atomically tombstones and enqueues unreferenced R2 keys from a cryptographically verified
 * rejected/conflicted Bridge prepare into `r2_purge_queue`, then best-effort drains R2.
 */
async function enqueueUnreferencedKeysForPurge(
  env: Env,
  verifiedKeys: readonly string[],
): Promise<void> {
  const unique = Array.from(new Set(verifiedKeys));
  if (unique.length === 0) return;

  const now = Math.floor(Date.now() / 1000);
  const cleanupMutId = crypto.randomUUID();
  try {
    for (let i = 0; i < unique.length; i += 200) {
      const sliceJson = JSON.stringify(unique.slice(i, i + 200));
      await env.DB.prepare(
        `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
         SELECT j.value, ?, ?, NULL
         FROM json_each(?) j
         WHERE ${sqlKeyUnreferencedInPhotos("j.value")}
         ON CONFLICT(object_key) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           queued_at = excluded.queued_at,
           purged_at = NULL`,
      )
        .bind(cleanupMutId, now, sliceJson)
        .run();
    }
    await drainR2PurgeQueue(env.DB, env.MEDIA);
  } catch {
    // Best-effort drain; queued tombstone rows will be drained on the next purge pass.
  }
}

export async function handleOrganizeCommit(
  request: Request,
  env: Env,
  dayKey: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (!isValidCalendarDate(dayKey)) {
    return errorJson("BAD_REQUEST", "Invalid day key (expected YYYY-MM-DD)", 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(OrganizeCommitSchema, rawBody);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    const path = issue?.path?.map((p) => String(p.key)).join(".") ?? "";
    const msg = path ? `${path}: ${issue?.message}` : (issue?.message ?? "Validation error");
    return errorJson("VALIDATION_ERROR", msg, 400);
  }

  const payload = parsed.output;
  const allStagedKeys: string[] = [];
  for (const sm of payload.staged_media) {
    if (sm.thumb_key) allStagedKeys.push(sm.thumb_key);
    if (sm.preview_key) allStagedKeys.push(sm.preview_key);
  }

  // P1-5C: Require cryptographic Bridge prepare_proof whenever staged R2 media, seed photos,
  // or AI analysis are present. Never purge unverified keys before proof verification passes!
  const needsPrepareProof =
    payload.seed_photos.length > 0 || allStagedKeys.length > 0 || payload.ai_analysis.length > 0;
  let verifiedPrepareKeys: string[] = [];

  if (needsPrepareProof || payload.prepare_proof !== undefined) {
    const proof = payload.prepare_proof;
    if (!proof) {
      return errorJson(
        "INVALID_PREPARE_PROOF",
        "Bridge prepare_proof is required when committing staged media, seed photos, or AI analysis",
        403,
      );
    }
    if (!payload.library_id || payload.library_id !== proof.library_id) {
      return errorJson(
        "INVALID_PREPARE_PROOF",
        "prepare_proof.library_id must match payload library_id",
        403,
      );
    }

    const deviceRow = await env.DB.prepare(
      `SELECT bd.device_id, bd.secret_ciphertext, bdl.library_id
       FROM bridge_devices bd
       LEFT JOIN bridge_device_libraries bdl ON bdl.device_id = bd.device_id
       WHERE bd.device_id = ?`,
    )
      .bind(proof.device_id)
      .first<{ device_id: string; secret_ciphertext: string; library_id: string | null }>();

    if (!deviceRow || !deviceRow.library_id || deviceRow.library_id !== proof.library_id) {
      return errorJson(
        "INVALID_PREPARE_PROOF",
        "Unknown bridge device or library_id does not match registered device library",
        403,
      );
    }

    let bridgeSecret: string;
    try {
      bridgeSecret = await decryptSecret(deviceRow.secret_ciphertext, env.BRIDGE_SECRET_ENC_KEY);
    } catch {
      return errorJson("INVALID_PREPARE_PROOF", "Failed to verify bridge device credentials", 403);
    }

    const stagedClaims: BridgeOrganizePrepareStagedItem[] = payload.staged_media.map((m) => ({
      photoId: m.photo_id,
      thumbKey: m.thumb_key,
      previewKey: m.preview_key,
      preserveThumb: m.preserve_thumb,
      preservePreview: m.preserve_preview,
    }));
    const seedClaims: BridgeOrganizePrepareSeedPhotoItem[] = payload.seed_photos.map((p) => ({
      localId: p.local_id,
      assetHash: p.asset_hash,
      dayKey: p.day_key,
      isFavorite: p.is_favorite,
      adjustmentsState: p.adjustments_state,
      canDelete: p.can_delete,
      syncedAt: p.synced_at,
    }));

    const validProof = await verifyBridgeOrganizePrepareProof(
      {
        prepareId: proof.prepare_id,
        deviceId: proof.device_id,
        libraryId: proof.library_id,
        dayKey,
        exp: proof.exp,
        stagedMedia: stagedClaims,
        seedPhotos: seedClaims,
      },
      proof.sig,
      bridgeSecret,
    );
    if (!validProof) {
      return errorJson(
        "INVALID_PREPARE_PROOF",
        "Invalid or expired Bridge prepare_proof signature",
        403,
      );
    }

    verifiedPrepareKeys = allStagedKeys;
  }

  // Duplicate & day consistency checks across all collections
  const expectedMonthDay = dayKey.slice(5);
  const seedPhotoById = new Map<string, (typeof payload.seed_photos)[number]>();
  const seenAssetHashes = new Set<string>();
  for (const sp of payload.seed_photos) {
    if (sp.day_key !== dayKey || sp.month_day !== expectedMonthDay) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson(
        "BAD_REQUEST",
        `seed_photos entry ${sp.local_id} does not match target day ${dayKey}`,
        400,
      );
    }
    if (seedPhotoById.has(sp.local_id)) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("BAD_REQUEST", `Duplicate local_id in seed_photos: ${sp.local_id}`, 400);
    }
    if (seenAssetHashes.has(sp.asset_hash)) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("BAD_REQUEST", `Duplicate asset_hash in seed_photos: ${sp.asset_hash}`, 400);
    }
    seedPhotoById.set(sp.local_id, sp);
    seenAssetHashes.add(sp.asset_hash);
  }

  const aiAnalysisById = new Map<string, (typeof payload.ai_analysis)[number]>();
  for (const ai of payload.ai_analysis) {
    if (aiAnalysisById.has(ai.photo_id)) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("BAD_REQUEST", `Duplicate photo_id in ai_analysis: ${ai.photo_id}`, 400);
    }
    aiAnalysisById.set(ai.photo_id, ai);
  }

  const seenDecisionIds = new Set<string>();
  for (const item of payload.decisions) {
    if (seenDecisionIds.has(item.photo_id)) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("BAD_REQUEST", `Duplicate photo_id in decisions: ${item.photo_id}`, 400);
    }
    seenDecisionIds.add(item.photo_id);
  }

  const seenStagedMediaIds = new Set<string>();
  for (const item of payload.staged_media) {
    if (seenStagedMediaIds.has(item.photo_id)) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("BAD_REQUEST", `Duplicate photo_id in staged_media: ${item.photo_id}`, 400);
    }
    seenStagedMediaIds.add(item.photo_id);
  }

  const seenSceneIds = new Set<string>();
  for (const sc of payload.scenes) {
    if (seenSceneIds.has(sc.id)) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("BAD_REQUEST", `Duplicate scene id: ${sc.id}`, 400);
    }
    seenSceneIds.add(sc.id);
  }

  const seenClusterIds = new Set<string>();
  for (const cl of payload.clusters) {
    if (seenClusterIds.has(cl.id)) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("BAD_REQUEST", `Duplicate cluster id: ${cl.id}`, 400);
    }
    seenClusterIds.add(cl.id);
    const seenMemberIds = new Set<string>();
    for (const m of cl.members) {
      if (seenMemberIds.has(m.photo_id)) {
        await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
        return errorJson(
          "BAD_REQUEST",
          `Duplicate member photo_id ${m.photo_id} in cluster ${cl.id}`,
          400,
        );
      }
      seenMemberIds.add(m.photo_id);
    }
  }

  // Preflight day row + per-library ordered watermark versions + counts + caller library max watermarks
  const effectiveLibId = payload.library_id;
  const [existingDay, versionMetaRow, callerWmRes] = await Promise.all([
    env.DB.prepare(
      `SELECT day_key, sync_policy, triage_status, story_generated_at, reviewed_at, story_title, story_body
       FROM days WHERE day_key = ?`,
    )
      .bind(dayKey)
      .first<DayPreflightRow>(),
    env.DB.prepare(
      `SELECT
         ${sqlDayWatermarkVersionExpr("scenes", "?")} AS scenes_version,
         ${sqlDayWatermarkVersionExpr("clusters", "?")} AS clusters_version,
         (SELECT COUNT(*) FROM scenes WHERE day_key = ?) AS scene_count,
         (SELECT COUNT(*) FROM burst_clusters WHERE day_key = ?) AS cluster_count`,
    )
      .bind(dayKey, dayKey, dayKey, dayKey)
      .first<{
        scenes_version: string;
        clusters_version: string;
        scene_count: number;
        cluster_count: number;
      }>(),
    effectiveLibId
      ? env.DB.prepare(
          `SELECT scope, snapshot_at, updated_at
           FROM ingest_day_watermarks
           WHERE library_id = ? AND day_key = ? AND scope IN ('scenes', 'clusters')`,
        )
          .bind(effectiveLibId, dayKey)
          .all<{ scope: string; snapshot_at: number; updated_at: number }>()
      : Promise.resolve({
          results: [] as Array<{ scope: string; snapshot_at: number; updated_at: number }>,
        }),
  ]);

  const existingScenesVersion = versionMetaRow?.scenes_version ?? "";
  const existingClustersVersion = versionMetaRow?.clusters_version ?? "";
  const existingSceneCount = Number(versionMetaRow?.scene_count ?? 0);
  const existingClusterCount = Number(versionMetaRow?.cluster_count ?? 0);

  let callerScenesSnap = 0;
  let callerScenesUpdated = 0;
  let callerClustersSnap = 0;
  let callerClustersUpdated = 0;
  for (const row of callerWmRes.results) {
    if (row.scope === "scenes") {
      callerScenesSnap = Number(row.snapshot_at ?? 0);
      callerScenesUpdated = Number(row.updated_at ?? 0);
    }
    if (row.scope === "clusters") {
      callerClustersSnap = Number(row.snapshot_at ?? 0);
      callerClustersUpdated = Number(row.updated_at ?? 0);
    }
  }

  // P1-4 + P2-4: Strict REQUIRED Day-CAS preflight check using per-library watermark versions
  // (never masked by another library's higher MAX(snapshot_at) or same-timestamp rewrites!).
  const expCas = payload.expected_day_cas;
  if (!expCas.existed) {
    if (existingDay !== null) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return Response.json(
        {
          error: {
            code: "VERSION_CONFLICT",
            message: "该日期已在其他页面或同步任务中被创建，请刷新后重试",
          },
        },
        { status: 409 },
      );
    }
  } else {
    if (!existingDay) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson("NOT_FOUND", `Day ${dayKey} not found`, 404);
    }
    const dayMatches =
      existingDay.sync_policy === expCas.sync_policy &&
      existingDay.triage_status === expCas.triage_status &&
      existingDay.story_generated_at === expCas.story_generated_at &&
      existingDay.reviewed_at === expCas.reviewed_at &&
      existingDay.story_title === expCas.story_title &&
      existingDay.story_body === expCas.story_body &&
      existingScenesVersion === expCas.scenes_version &&
      existingClustersVersion === expCas.clusters_version &&
      existingSceneCount === expCas.scene_count &&
      existingClusterCount === expCas.cluster_count;
    if (!dayMatches) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return Response.json(
        {
          error: {
            code: "VERSION_CONFLICT",
            message: "该日期的故事、整理状态、同步策略或场景/连拍数据已被更新，请刷新后重试",
          },
        },
        { status: 409 },
      );
    }
  }

  // Collect ALL photo IDs referenced anywhere in this request for single-query preflight validation.
  const allReferencedPhotoIds = new Set<string>();
  for (const sp of payload.seed_photos) allReferencedPhotoIds.add(sp.local_id);
  for (const ai of payload.ai_analysis) allReferencedPhotoIds.add(ai.photo_id);
  for (const d of payload.decisions) allReferencedPhotoIds.add(d.photo_id);
  for (const m of payload.staged_media) allReferencedPhotoIds.add(m.photo_id);
  if (payload.reconcile_scenes) {
    for (const sc of payload.scenes) {
      for (const pid of sc.photo_ids) allReferencedPhotoIds.add(pid);
      if (sc.cover_photo_id) allReferencedPhotoIds.add(sc.cover_photo_id);
    }
  }
  if (payload.reconcile_clusters) {
    for (const cl of payload.clusters) {
      if (cl.winner_photo_id) allReferencedPhotoIds.add(cl.winner_photo_id);
      for (const m of cl.members) allReferencedPhotoIds.add(m.photo_id);
    }
  }

  const byId = new Map<string, PhotoPreflightRow>();
  const refList = Array.from(allReferencedPhotoIds);
  for (let i = 0; i < refList.length; i += 200) {
    const sliceJson = JSON.stringify(refList.slice(i, i + 200));
    const rowsRes = await env.DB.prepare(
      `SELECT
         p.local_id,
         p.day_key,
         p.asset_status,
         p.is_favorite,
         COALESCE(ppo.user_favorite, 0) AS override_favorite,
         COALESCE(pss.explicit_protected, 0) AS explicit_protected,
         p.adjustments_state,
         p.can_delete,
         ai.effective_category,
         ai.triage_at AS ai_triage_at,
         td.decision AS cur_decision,
         CASE
           WHEN td.delete_job_id IS NOT NULL AND EXISTS (
             SELECT 1 FROM delete_jobs dj
             WHERE dj.id = td.delete_job_id AND dj.status IN ('queued', 'running')
           ) THEN 1
           ELSE 0
         END AS active_job_locked,
         COALESCE(tv.version, 1) AS cur_version,
         psl.library_id AS source_library_id
       FROM photos p
       LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
       LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
       LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
       LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
       LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
       LEFT JOIN photo_source_libraries psl ON psl.photo_id = p.local_id
       WHERE p.local_id IN (SELECT value FROM json_each(?))`,
    )
      .bind(sliceJson)
      .all<PhotoPreflightRow>();
    for (const r of rowsRes.results) {
      byId.set(r.local_id, r);
    }
  }

  // Partition ALL referenced photos into existing D1 rows vs brand-new seeded rows (P1-3!)
  const allExistingRefIds: string[] = [];
  const allBrandNewRefIds: string[] = [];
  const brandNewSeedPhotos: Array<(typeof payload.seed_photos)[number]> = [];
  const invalidIds: string[] = [];

  for (const pid of refList) {
    const row = byId.get(pid);
    if (row) {
      if (row.day_key !== dayKey || row.asset_status !== "active") {
        invalidIds.push(pid);
      } else {
        allExistingRefIds.push(pid);
      }
    } else {
      const sp = seedPhotoById.get(pid);
      if (!sp) {
        invalidIds.push(pid);
      } else {
        allBrandNewRefIds.push(pid);
        brandNewSeedPhotos.push(sp);
      }
    }
  }

  if (invalidIds.length > 0) {
    await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
    return Response.json(
      {
        error: {
          code: "INVALID_PHOTO_IDS",
          message: `${invalidIds.length} photo IDs do not belong to active assets of ${dayKey}`,
          invalidIds,
        },
      },
      { status: 400 },
    );
  }

  // Check asset_hash collisions against different local_ids for brand-new seed_photos
  if (brandNewSeedPhotos.length > 0) {
    const hashList = brandNewSeedPhotos.map((sp) => sp.asset_hash);
    for (let i = 0; i < hashList.length; i += 200) {
      const sliceJson = JSON.stringify(hashList.slice(i, i + 200));
      const hashConflict = await env.DB.prepare(
        `SELECT local_id, asset_hash FROM photos
         WHERE asset_hash IN (SELECT value FROM json_each(?))
         LIMIT 1`,
      )
        .bind(sliceJson)
        .first<{ local_id: string; asset_hash: string }>();
      if (hashConflict) {
        const expected = brandNewSeedPhotos.find((s) => s.asset_hash === hashConflict.asset_hash);
        if (expected && expected.local_id !== hashConflict.local_id) {
          await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
          return errorJson(
            "ASSET_HASH_CONFLICT",
            `asset_hash ${hashConflict.asset_hash} already belongs to photo ${hashConflict.local_id}`,
            409,
          );
        }
      }
    }
  }

  // Cross-library preflight for ALL existing touched photos
  if (effectiveLibId) {
    for (const row of byId.values()) {
      if (row.source_library_id && row.source_library_id !== effectiveLibId) {
        await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
        return errorJson(
          "LIBRARY_MISMATCH",
          `Photo ${row.local_id} is owned by Apple Photos library ${row.source_library_id}; refusing commit from ${effectiveLibId}`,
          409,
        );
      }
    }
  }

  // P1-3: Preflight cross-library & cross-day ownership validation for incoming scenes and clusters
  if (payload.reconcile_scenes && payload.scenes.length > 0 && effectiveLibId) {
    const sceneIdsJson = JSON.stringify(payload.scenes.map((s) => s.id));
    const sceneConflict = await env.DB.prepare(
      `SELECT id AS scene_id, reason FROM (
         SELECT id, 'WRONG_DAY' AS reason FROM scenes
         WHERE id IN (SELECT value FROM json_each(?)) AND day_key != ?
         UNION ALL
         SELECT scene_id AS id, library_id AS reason FROM scene_source_libraries
         WHERE scene_id IN (SELECT value FROM json_each(?)) AND library_id != ?
         UNION ALL
         SELECT sp.scene_id AS id, psl.library_id AS reason
         FROM scene_photos sp
         JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
         WHERE sp.scene_id IN (SELECT value FROM json_each(?)) AND psl.library_id != ?
       ) LIMIT 1`,
    )
      .bind(sceneIdsJson, dayKey, sceneIdsJson, effectiveLibId, sceneIdsJson, effectiveLibId)
      .first<{ scene_id: string; reason: string }>();
    if (sceneConflict) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson(
        "LIBRARY_MISMATCH",
        `Scene ${sceneConflict.scene_id} belongs to another library or day (${sceneConflict.reason}); refusing commit from ${effectiveLibId}`,
        409,
      );
    }
  }

  if (payload.reconcile_clusters && payload.clusters.length > 0 && effectiveLibId) {
    const clusterIdsJson = JSON.stringify(payload.clusters.map((c) => c.id));
    const clusterConflict = await env.DB.prepare(
      `SELECT id AS cluster_id, reason FROM (
         SELECT id, 'WRONG_DAY' AS reason FROM burst_clusters
         WHERE id IN (SELECT value FROM json_each(?)) AND day_key != ?
         UNION ALL
         SELECT cluster_id AS id, library_id AS reason FROM cluster_source_libraries
         WHERE cluster_id IN (SELECT value FROM json_each(?)) AND library_id != ?
         UNION ALL
         SELECT m.cluster_id AS id, psl.library_id AS reason
         FROM burst_cluster_members m
         JOIN photo_source_libraries psl ON psl.photo_id = m.photo_id
         WHERE m.cluster_id IN (SELECT value FROM json_each(?)) AND psl.library_id != ?
       ) LIMIT 1`,
    )
      .bind(clusterIdsJson, dayKey, clusterIdsJson, effectiveLibId, clusterIdsJson, effectiveLibId)
      .first<{ cluster_id: string; reason: string }>();
    if (clusterConflict) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson(
        "LIBRARY_MISMATCH",
        `Burst cluster ${clusterConflict.cluster_id} belongs to another library or day (${clusterConflict.reason}); refusing commit from ${effectiveLibId}`,
        409,
      );
    }
  }

  const existingDecisionChecks: Array<{ id: string; dec: "keep" | "stage_delete"; ver: number }> =
    [];
  const preflightDecisions: Array<{ id: string; dec: "keep" | "stage_delete"; ver: number }> = [];
  const skippedProtectedIds: string[] = [];
  const conflicts: Array<{
    photoId: string;
    expectedVersion: number;
    actualVersion: number;
    currentDecision: string;
  }> = [];

  for (const item of payload.decisions) {
    const row = byId.get(item.photo_id);
    const seed = seedPhotoById.get(item.photo_id);
    const incomingAi = aiAnalysisById.get(item.photo_id);
    const actualVersion = row ? row.cur_version : 1;
    const currentDecision = row?.cur_decision ?? "pending";

    if (actualVersion !== item.expected_version) {
      conflicts.push({
        photoId: item.photo_id,
        expectedVersion: item.expected_version,
        actualVersion,
        currentDecision,
      });
      continue;
    }

    const incomingAiWins =
      incomingAi !== undefined &&
      (row?.ai_triage_at == null ||
        incomingAi.triage_at > row.ai_triage_at ||
        (incomingAi.triage_at === row.ai_triage_at &&
          (row.effective_category !== "document" || incomingAi.effective_category === "document")));
    const incomingAiEffectiveCategory = incomingAiWins ? incomingAi.effective_category : null;

    const isHardProtected =
      (row !== undefined &&
        (row.is_favorite === 1 ||
          row.override_favorite === 1 ||
          row.explicit_protected === 1 ||
          row.adjustments_state !== 0 ||
          row.can_delete === 0 ||
          row.effective_category === "document" ||
          row.cur_decision === "protected" ||
          row.active_job_locked === 1)) ||
      (seed !== undefined &&
        (seed.is_favorite === 1 || seed.adjustments_state !== 0 || seed.can_delete === 0)) ||
      incomingAiEffectiveCategory === "document";

    if (item.decision === "stage_delete" && isHardProtected) {
      skippedProtectedIds.push(item.photo_id);
      continue;
    }

    if (
      row !== undefined &&
      (row.cur_decision === "protected" ||
        row.explicit_protected === 1 ||
        row.active_job_locked === 1)
    ) {
      skippedProtectedIds.push(item.photo_id);
      continue;
    }

    const entry = {
      id: item.photo_id,
      dec: item.decision,
      ver: item.expected_version,
    };
    preflightDecisions.push(entry);
    if (row) {
      existingDecisionChecks.push(entry);
    }
  }

  if (conflicts.length > 0) {
    await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
    return Response.json(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: `检测到 ${conflicts.length} 张照片在其他页面被更新，请刷新后重试`,
          conflicts,
        },
      },
      { status: 409 },
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const nextStoryGenAt = Math.max(now, Math.floor(existingDay?.story_generated_at ?? 0) + 1);
  const nextScenesSnap = Math.max(now, Math.floor(callerScenesSnap) + 1);
  const nextScenesUpdated = Math.max(now, Math.floor(callerScenesUpdated) + 1);
  const nextClustersSnap = Math.max(now, Math.floor(callerClustersSnap) + 1);
  const nextClustersUpdated = Math.max(now, Math.floor(callerClustersUpdated) + 1);
  const mutationId = crypto.randomUUID();
  const purgeCandidateMutId = crypto.randomUUID();
  const purgeMutationId = crypto.randomUUID();
  const ftsMutationId = crypto.randomUUID();
  const placeSummary =
    payload.place_summary && payload.place_summary.length > 0 ? payload.place_summary : null;
  const policy = payload.sync_policy;

  const appliedKeepIds = preflightDecisions.filter((d) => d.dec === "keep").map((d) => d.id);
  const appliedDeleteIds = preflightDecisions
    .filter((d) => d.dec === "stage_delete")
    .map((d) => d.id);
  const appliedDeleteSet = new Set(appliedDeleteIds);

  // Exclude photos locked by an active delete job from staged_media publishing as well (P1-3!)
  const eligibleStagedMedia = payload.staged_media.filter((m) => {
    if (appliedDeleteSet.has(m.photo_id)) return false;
    const row = byId.get(m.photo_id);
    return row === undefined || row.active_job_locked === 0;
  });

  // Photos that were unlocked at preflight and will receive staged_media updates MUST still be unlocked in Statement 0!
  const unlockedMediaTargetIds = Array.from(
    new Set(
      eligibleStagedMedia
        .map((m) => m.photo_id)
        .filter((pid) => {
          const row = byId.get(pid);
          return row !== undefined && row.active_job_locked === 0;
        }),
    ),
  );

  const decisionsJson = JSON.stringify(preflightDecisions);
  const existingDecisionChecksJson = JSON.stringify(existingDecisionChecks);
  const appliedDeleteIdsJson = JSON.stringify(appliedDeleteIds);
  const seedPhotosJson = JSON.stringify(payload.seed_photos);
  const aiAnalysisJson = JSON.stringify(payload.ai_analysis);
  const allStagedKeysJson = JSON.stringify(Array.from(new Set(allStagedKeys)));
  const stagedJson = JSON.stringify(
    eligibleStagedMedia.map((m) => ({
      photo_id: m.photo_id,
      thumb_key: m.thumb_key,
      preview_key: policy === "thumb_only" ? null : m.preview_key,
      preserve_thumb: m.preserve_thumb ? 1 : 0,
      preserve_preview: policy === "thumb_only" ? 0 : m.preserve_preview ? 1 : 0,
    })),
  );

  for (const param of [decisionsJson, seedPhotosJson, aiAnalysisJson, stagedJson]) {
    const bytes = encoder.encode(param).byteLength;
    if (bytes > MAX_D1_PARAM_BYTES) {
      await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
      return errorJson(
        "PAYLOAD_TOO_LARGE",
        `Serialized organize-commit parameter reaches ${bytes} bytes (limit ${MAX_D1_PARAM_BYTES})`,
        413,
      );
    }
  }

  // Build atomic Statement 0 predicates covering ALL referenced photos (not only decisions! — P1-3)
  const existingPhotoCasSql =
    existingDecisionChecks.length === 0
      ? "1 = 1"
      : `(
          SELECT COUNT(*)
          FROM json_each(?) chk
          JOIN photos p ON p.local_id = json_extract(chk.value, '$.id')
          LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
          LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
          LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
          LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
          LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
          WHERE p.day_key = ?
            AND p.asset_status = 'active'
            AND COALESCE(td.decision, 'pending') != 'protected'
            AND COALESCE(pss.explicit_protected, 0) = 0
            AND (
              td.delete_job_id IS NULL
              OR NOT EXISTS (
                SELECT 1 FROM delete_jobs dj
                WHERE dj.id = td.delete_job_id AND dj.status IN ('queued', 'running')
              )
            )
            AND COALESCE(tv.version, 1) = json_extract(chk.value, '$.ver')
            AND (
              json_extract(chk.value, '$.dec') != 'stage_delete'
              OR ${SQL_IS_NOT_PROTECTED}
            )
        ) = ?`;
  const existingPhotoCasBinds =
    existingDecisionChecks.length === 0
      ? []
      : [existingDecisionChecksJson, dayKey, existingDecisionChecks.length];

  const gateExtraClauses: string[] = [];
  const gateExtraBinds: unknown[] = [];

  // P1-3: Re-verify EVERY existing referenced photo still belongs to dayKey and is active!
  if (allExistingRefIds.length > 0) {
    gateExtraClauses.push(
      `(
        SELECT COUNT(*) FROM photos p
        WHERE p.local_id IN (SELECT value FROM json_each(?))
          AND p.day_key = ?
          AND p.asset_status = 'active'
      ) = ?`,
    );
    gateExtraBinds.push(JSON.stringify(allExistingRefIds), dayKey, allExistingRefIds.length);
  }
  // P1-3: Re-verify EVERY brand-new referenced photo still does NOT exist (no concurrent creation!)
  if (allBrandNewRefIds.length > 0) {
    gateExtraClauses.push(
      `NOT EXISTS (
        SELECT 1 FROM photos p
        WHERE p.local_id IN (SELECT value FROM json_each(?))
      )`,
    );
    gateExtraBinds.push(JSON.stringify(allBrandNewRefIds));
  }
  // P1-3: Re-verify unlocked staged_media targets did NOT concurrently enter an active delete job!
  if (unlockedMediaTargetIds.length > 0) {
    gateExtraClauses.push(
      `NOT EXISTS (
        SELECT 1 FROM triage_decisions td_m
        JOIN delete_jobs dj_m ON dj_m.id = td_m.delete_job_id
        WHERE td_m.photo_id IN (SELECT value FROM json_each(?))
          AND dj_m.status IN ('queued', 'running')
      )`,
    );
    gateExtraBinds.push(JSON.stringify(unlockedMediaTargetIds));
  }
  if (brandNewSeedPhotos.length > 0) {
    gateExtraClauses.push(
      `NOT EXISTS (
        SELECT 1 FROM photos p
        WHERE p.asset_hash IN (SELECT value FROM json_each(?))
          AND p.local_id NOT IN (SELECT value FROM json_each(?))
      )`,
    );
    gateExtraBinds.push(
      JSON.stringify(brandNewSeedPhotos.map((s) => s.asset_hash)),
      JSON.stringify(brandNewSeedPhotos.map((s) => s.local_id)),
    );
  }
  if (effectiveLibId && refList.length > 0) {
    gateExtraClauses.push(
      `NOT EXISTS (
        SELECT 1 FROM photo_source_libraries psl
        WHERE psl.photo_id IN (SELECT value FROM json_each(?))
          AND psl.library_id != ?
      )`,
    );
    gateExtraBinds.push(JSON.stringify(refList), effectiveLibId);
  }
  if (payload.reconcile_scenes && payload.scenes.length > 0 && effectiveLibId) {
    const sceneIdsJson = JSON.stringify(payload.scenes.map((s) => s.id));
    gateExtraClauses.push(
      `NOT EXISTS (
        SELECT 1 FROM scenes s
        WHERE s.id IN (SELECT value FROM json_each(?))
          AND (
            s.day_key != ?
            OR EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = s.id AND ssl.library_id != ?)
            OR EXISTS (
              SELECT 1 FROM scene_photos sp
              JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
              WHERE sp.scene_id = s.id AND psl.library_id != ?
            )
          )
      )`,
    );
    gateExtraBinds.push(sceneIdsJson, dayKey, effectiveLibId, effectiveLibId);
  }
  if (payload.reconcile_clusters && payload.clusters.length > 0 && effectiveLibId) {
    const clusterIdsJson = JSON.stringify(payload.clusters.map((c) => c.id));
    gateExtraClauses.push(
      `NOT EXISTS (
        SELECT 1 FROM burst_clusters bc
        WHERE bc.id IN (SELECT value FROM json_each(?))
          AND (
            bc.day_key != ?
            OR EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = bc.id AND csl.library_id != ?)
            OR EXISTS (
              SELECT 1 FROM burst_cluster_members m
              JOIN photo_source_libraries psl ON psl.photo_id = m.photo_id
              WHERE m.cluster_id = bc.id AND psl.library_id != ?
            )
          )
      )`,
    );
    gateExtraBinds.push(clusterIdsJson, dayKey, effectiveLibId, effectiveLibId);
  }
  const extraGateSql = gateExtraClauses.length > 0 ? `AND ${gateExtraClauses.join(" AND ")}` : "";

  const gateExistsSql =
    "EXISTS (SELECT 1 FROM ingest_triage_changed_scratch WHERE mutation_id = ? AND photo_id = '__day_commit_gate__')";

  const statements: D1PreparedStatement[] = [];

  // Statement 0: Single Atomic Transaction Gate combining Day-CAS + Full Photo-CAS + Ownership Guards!
  if (!expCas.existed) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, '__day_commit_gate__'
         WHERE NOT EXISTS (SELECT 1 FROM days WHERE day_key = ?)
           AND (${existingPhotoCasSql})
           ${extraGateSql}`,
      ).bind(mutationId, dayKey, ...existingPhotoCasBinds, ...gateExtraBinds),
    );
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO days (
           day_key, month_day, photo_count, pending_quiz_count, sync_policy, triage_status
         )
         SELECT ?, ?, 0, 0, 'inherit', 'unstarted'
         WHERE ${gateExistsSql}`,
      ).bind(dayKey, expectedMonthDay, mutationId),
    );
  } else {
    statements.push(
      env.DB.prepare(
        `INSERT INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, '__day_commit_gate__'
         FROM days
         WHERE days.day_key = ?
           AND days.sync_policy = ?
           AND days.triage_status = ?
           AND COALESCE(days.story_generated_at, -1) = ?
           AND COALESCE(days.reviewed_at, -1) = ?
           AND COALESCE(days.story_title, '') = ?
           AND COALESCE(days.story_body, '') = ?
           AND ${sqlDayWatermarkVersionExpr("scenes", "days.day_key")} = ?
           AND ${sqlDayWatermarkVersionExpr("clusters", "days.day_key")} = ?
           AND (SELECT COUNT(*) FROM scenes WHERE day_key = days.day_key) = ?
           AND (SELECT COUNT(*) FROM burst_clusters WHERE day_key = days.day_key) = ?
           AND (${existingPhotoCasSql})
           ${extraGateSql}`,
      ).bind(
        mutationId,
        dayKey,
        expCas.sync_policy,
        expCas.triage_status,
        expCas.story_generated_at ?? -1,
        expCas.reviewed_at ?? -1,
        expCas.story_title ?? "",
        expCas.story_body ?? "",
        expCas.scenes_version,
        expCas.clusters_version,
        expCas.scene_count,
        expCas.cluster_count,
        ...existingPhotoCasBinds,
        ...gateExtraBinds,
      ),
    );
  }

  // 2. P1-2 + P1-3 + P2-1: Atomically seed missing photos + monotonically update existing metadata
  // while preserving original capture_tz_offset, cloud Web favorite overrides, existing burst_id,
  // and active delete-job baselines!
  if (payload.seed_photos.length > 0 && effectiveLibId) {
    const seedPhotoIdsJson = JSON.stringify(payload.seed_photos.map((p) => p.local_id));
    statements.push(
      env.DB.prepare(
        `UPDATE photo_source_libraries
         SET library_id = ?
         WHERE photo_id IN (SELECT value FROM json_each(?))
           AND library_id != ?
           AND ${gateExistsSql}`,
      ).bind(effectiveLibId, seedPhotoIdsJson, effectiveLibId, mutationId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO photos (
           local_id, cloud_id, asset_hash, filename, uti, orig_bytes, creation_ts, capture_tz_offset,
           day_key, month_day, pixel_width, pixel_height, is_live_photo, is_screenshot,
           is_favorite, adjustments_state, burst_id, can_delete, lat, lng,
           geo_cell_key, place_label, cloud_sync_tier, r2_thumb_key, r2_preview_key,
           asset_status, synced_at
         )
         SELECT
           json_extract(j.value, '$.local_id'),
           NULL,
           json_extract(j.value, '$.asset_hash'),
           json_extract(j.value, '$.filename'),
           json_extract(j.value, '$.uti'),
           json_extract(j.value, '$.orig_bytes'),
           json_extract(j.value, '$.creation_ts'),
           json_extract(j.value, '$.capture_tz_offset'),
           json_extract(j.value, '$.day_key'),
           json_extract(j.value, '$.month_day'),
           json_extract(j.value, '$.pixel_width'),
           json_extract(j.value, '$.pixel_height'),
           json_extract(j.value, '$.is_live_photo'),
           json_extract(j.value, '$.is_screenshot'),
           json_extract(j.value, '$.is_favorite'),
           json_extract(j.value, '$.adjustments_state'),
           json_extract(j.value, '$.burst_id'),
           json_extract(j.value, '$.can_delete'),
           json_extract(j.value, '$.lat'),
           json_extract(j.value, '$.lng'),
           NULL,
           NULL,
           'none',
           NULL,
           NULL,
           'active',
           json_extract(j.value, '$.synced_at')
         FROM json_each(?) j
         WHERE ${gateExistsSql}`,
      ).bind(seedPhotosJson, mutationId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO photo_source_libraries (photo_id, library_id, updated_at)
         SELECT p.local_id, ?, ?
         FROM photos p
         WHERE p.local_id IN (SELECT value FROM json_each(?))
           AND ${gateExistsSql}`,
      ).bind(effectiveLibId, now, seedPhotoIdsJson, mutationId),
      env.DB.prepare(
        `UPDATE photos
         SET filename = json_extract(j.value, '$.filename'),
             uti = COALESCE(json_extract(j.value, '$.uti'), photos.uti),
             orig_bytes = COALESCE(json_extract(j.value, '$.orig_bytes'), photos.orig_bytes),
             pixel_width = json_extract(j.value, '$.pixel_width'),
             pixel_height = json_extract(j.value, '$.pixel_height'),
             is_live_photo = json_extract(j.value, '$.is_live_photo'),
             is_screenshot = json_extract(j.value, '$.is_screenshot'),
             is_favorite = CASE
               WHEN json_extract(j.value, '$.is_favorite') = 1 THEN 1
               WHEN EXISTS (
                 SELECT 1 FROM photo_protection_overrides ppo
                 WHERE ppo.photo_id = photos.local_id AND ppo.user_favorite = 1
               ) THEN 1
               ELSE 0
             END,
             adjustments_state = json_extract(j.value, '$.adjustments_state'),
             burst_id = COALESCE(json_extract(j.value, '$.burst_id'), photos.burst_id),
             can_delete = json_extract(j.value, '$.can_delete'),
             lat = COALESCE(json_extract(j.value, '$.lat'), photos.lat),
             lng = COALESCE(json_extract(j.value, '$.lng'), photos.lng),
             synced_at = MAX(photos.synced_at, json_extract(j.value, '$.synced_at'))
         FROM json_each(?) j
         WHERE photos.local_id = json_extract(j.value, '$.local_id')
           AND photos.day_key = ?
           AND photos.asset_status = 'active'
           AND photos.synced_at <= json_extract(j.value, '$.synced_at')
           AND EXISTS (
             SELECT 1 FROM photo_source_libraries psl
             WHERE psl.photo_id = photos.local_id AND psl.library_id = ?
           )
           AND (
             NOT EXISTS (
               SELECT 1 FROM triage_decisions td_lock
               JOIN delete_jobs dj_lock ON dj_lock.id = td_lock.delete_job_id
               WHERE td_lock.photo_id = photos.local_id
                 AND dj_lock.status IN ('queued', 'running')
             )
             OR json_extract(j.value, '$.is_favorite') = 1
             OR json_extract(j.value, '$.adjustments_state') != 0
             OR json_extract(j.value, '$.can_delete') = 0
           )
           AND ${gateExistsSql}`,
      ).bind(seedPhotosJson, dayKey, effectiveLibId, mutationId),
    );
  }

  // 3. P1-2: Atomically upsert photo_ai_analysis with original analysis timestamp (`triage_at`),
  // strictly monotonic so stale snapshots can never overwrite newer AI analysis, preserving captions.
  if (payload.ai_analysis.length > 0) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO photo_ai_analysis (
           photo_id, triage_model, triage_prompt_ver, effective_category,
           category_probs_json, blur_prob, pflaw_prob, qual_score, triage_at
         )
         SELECT
           json_extract(j.value, '$.photo_id'),
           json_extract(j.value, '$.triage_model'),
           json_extract(j.value, '$.triage_prompt_ver'),
           json_extract(j.value, '$.effective_category'),
           json_extract(j.value, '$.category_probs_json'),
           json_extract(j.value, '$.blur_prob'),
           json_extract(j.value, '$.pflaw_prob'),
           json_extract(j.value, '$.qual_score'),
           json_extract(j.value, '$.triage_at')
         FROM json_each(?) j
         JOIN photos p ON p.local_id = json_extract(j.value, '$.photo_id')
         WHERE p.day_key = ?
           AND p.asset_status = 'active'
           AND ${gateExistsSql}
         ON CONFLICT(photo_id) DO UPDATE SET
           triage_model = excluded.triage_model,
           triage_prompt_ver = excluded.triage_prompt_ver,
           effective_category = excluded.effective_category,
           category_probs_json = excluded.category_probs_json,
           blur_prob = excluded.blur_prob,
           pflaw_prob = excluded.pflaw_prob,
           qual_score = excluded.qual_score,
           triage_at = excluded.triage_at
         WHERE ${SQL_AI_ANALYSIS_UPSERT_CONFLICT_WHERE}`,
      ).bind(aiAnalysisJson, dayKey, mutationId),
      env.DB.prepare(
        `INSERT INTO photo_ai_decision_watermarks (photo_id, last_ai_decided_at, updated_at)
         SELECT
           json_extract(j.value, '$.photo_id'),
           json_extract(j.value, '$.triage_at'),
           ?
         FROM json_each(?) j
         JOIN photos p ON p.local_id = json_extract(j.value, '$.photo_id')
         WHERE p.day_key = ?
           AND p.asset_status = 'active'
           AND ${gateExistsSql}
         ON CONFLICT(photo_id) DO UPDATE SET
           last_ai_decided_at = MAX(photo_ai_decision_watermarks.last_ai_decided_at, excluded.last_ai_decided_at),
           updated_at = excluded.updated_at`,
      ).bind(now, aiAnalysisJson, dayKey, mutationId),
    );
  }

  // 3b. P1-4 & P2-1: Reconcile newly-protected photos strictly from ACTUAL persisted post-UPDATE D1 state!
  // - Invalidates running delete jobs whenever a photo is genuinely protected in D1.
  // - For unlocked `stage_delete` rows NOT already receiving an explicit human `keep` in Step 4,
  //   bumps `triage_decision_versions` ONCE and resets `stage_delete` back to `'pending'`
  //   (photos explicitly `keep`ed in Step 4 get a single bump + `keep` there, never double-bumped!).
  const protectionAuditIds = Array.from(
    new Set([
      ...payload.seed_photos.map((p) => p.local_id),
      ...payload.ai_analysis.map((a) => a.photo_id),
    ]),
  );
  const appliedKeepIdsJson = JSON.stringify(appliedKeepIds);
  if (protectionAuditIds.length > 0 && effectiveLibId) {
    const protectionAuditJson = JSON.stringify(protectionAuditIds);
    statements.push(
      env.DB.prepare(
        `UPDATE delete_job_recovery
         SET protection_invalidated = 1, updated_at = ?
         WHERE ${gateExistsSql}
           AND job_id IN (
             SELECT DISTINCT td.delete_job_id
             FROM triage_decisions td
             JOIN delete_jobs dj ON dj.id = td.delete_job_id
             JOIN photos p ON p.local_id = td.photo_id
             LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
             LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
             LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
             WHERE td.photo_id IN (SELECT value FROM json_each(?))
               AND EXISTS (
                 SELECT 1 FROM photo_source_libraries psl
                 WHERE psl.photo_id = p.local_id AND psl.library_id = ?
               )
               AND dj.status IN ('queued', 'running')
               AND NOT (${SQL_IS_NOT_PROTECTED})
           )`,
      ).bind(now, mutationId, protectionAuditJson, effectiveLibId),
      env.DB.prepare(
        `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
         SELECT td.photo_id, COALESCE(tv.version, 1) + 1, ?, ?
         FROM triage_decisions td
         JOIN photos p ON p.local_id = td.photo_id
         LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
         LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
         LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
         LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
         WHERE td.photo_id IN (SELECT value FROM json_each(?))
           AND td.photo_id NOT IN (SELECT value FROM json_each(?))
           AND td.decision = 'stage_delete'
           AND (
             td.delete_job_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM delete_jobs dj
               WHERE dj.id = td.delete_job_id AND dj.status IN ('queued', 'running')
             )
           )
           AND NOT (${SQL_IS_NOT_PROTECTED})
           AND ${gateExistsSql}
         ON CONFLICT(photo_id) DO UPDATE SET
           version = triage_decision_versions.version + 1,
           last_mutation_id = excluded.last_mutation_id,
           updated_at = excluded.updated_at`,
      ).bind(mutationId, now, protectionAuditJson, appliedKeepIdsJson, mutationId),
      env.DB.prepare(
        `UPDATE triage_decisions
         SET decision = 'pending',
             decided_by = 'ai',
             source_quiz_id = NULL,
             delete_job_id = NULL,
             decided_at = ?
         WHERE photo_id IN (SELECT value FROM json_each(?))
           AND photo_id NOT IN (SELECT value FROM json_each(?))
           AND decision = 'stage_delete'
           AND (
             delete_job_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM delete_jobs dj
               WHERE dj.id = triage_decisions.delete_job_id AND dj.status IN ('queued', 'running')
             )
           )
           AND EXISTS (
             SELECT 1
             FROM photos p
             LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
             LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
             LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
             LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
             WHERE p.local_id = triage_decisions.photo_id
               AND NOT (${SQL_IS_NOT_PROTECTED})
           )
           AND ${gateExistsSql}`,
      ).bind(now, protectionAuditJson, appliedKeepIdsJson, mutationId),
    );
  }

  // 4. Apply confirmed user decisions + bump CAS versions
  if (preflightDecisions.length > 0) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
         SELECT
           json_extract(j.value, '$.id'),
           COALESCE(tv.version, 1) + 1,
           ?,
           ?
         FROM json_each(?) j
         LEFT JOIN triage_decision_versions tv ON tv.photo_id = json_extract(j.value, '$.id')
         WHERE ${gateExistsSql}
         ON CONFLICT(photo_id) DO UPDATE SET
           version = triage_decision_versions.version + 1,
           last_mutation_id = excluded.last_mutation_id,
           updated_at = excluded.updated_at`,
      ).bind(mutationId, now, decisionsJson, mutationId),
      env.DB.prepare(
        `INSERT INTO triage_decisions (photo_id, decision, decided_by, source_quiz_id, delete_job_id, decided_at)
         SELECT
           json_extract(j.value, '$.id'),
           json_extract(j.value, '$.dec'),
           'user',
           NULL,
           NULL,
           ?
         FROM json_each(?) j
         WHERE ${gateExistsSql}
         ON CONFLICT(photo_id) DO UPDATE SET
           decision = excluded.decision,
           decided_by = 'user',
           source_quiz_id = NULL,
           delete_job_id = NULL,
           decided_at = excluded.decided_at`,
      ).bind(now, decisionsJson, mutationId),
    );
  }

  // 5. P2-1 + P1-5B + P2-2: Capture ALL existing R2 keys that may be replaced or stripped BEFORE
  // any UPDATE photos statements run.
  if (eligibleStagedMedia.length > 0 && policy !== "none") {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_thumb_key
         FROM json_each(?) sm
         JOIN photos p ON p.local_id = json_extract(sm.value, '$.photo_id')
         WHERE p.day_key = ? AND p.asset_status = 'active'
           AND p.r2_thumb_key IS NOT NULL
           AND json_extract(sm.value, '$.preserve_thumb') = 0
           AND ${gateExistsSql}`,
      ).bind(purgeCandidateMutId, stagedJson, dayKey, mutationId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_preview_key
         FROM json_each(?) sm
         JOIN photos p ON p.local_id = json_extract(sm.value, '$.photo_id')
         WHERE p.day_key = ? AND p.asset_status = 'active'
           AND p.r2_preview_key IS NOT NULL
           AND json_extract(sm.value, '$.preserve_preview') = 0
           AND ${gateExistsSql}`,
      ).bind(purgeCandidateMutId, stagedJson, dayKey, mutationId),
    );
  }
  if (appliedDeleteIds.length > 0) {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_thumb_key
         FROM photos p
         WHERE p.day_key = ? AND p.local_id IN (SELECT value FROM json_each(?))
           AND p.r2_thumb_key IS NOT NULL AND ${gateExistsSql}`,
      ).bind(purgeCandidateMutId, dayKey, appliedDeleteIdsJson, mutationId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_preview_key
         FROM photos p
         WHERE p.day_key = ? AND p.local_id IN (SELECT value FROM json_each(?))
           AND p.r2_preview_key IS NOT NULL AND ${gateExistsSql}`,
      ).bind(purgeCandidateMutId, dayKey, appliedDeleteIdsJson, mutationId),
    );
  }
  if (policy === "none") {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_thumb_key
         FROM photos p
         WHERE p.day_key = ? AND p.r2_thumb_key IS NOT NULL AND ${gateExistsSql}`,
      ).bind(purgeCandidateMutId, dayKey, mutationId),
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_preview_key
         FROM photos p
         WHERE p.day_key = ? AND p.r2_preview_key IS NOT NULL AND ${gateExistsSql}`,
      ).bind(purgeCandidateMutId, dayKey, mutationId),
    );
  } else if (policy === "thumb_only") {
    statements.push(
      env.DB.prepare(
        `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
         SELECT ?, 'k:' || p.r2_preview_key
         FROM photos p
         WHERE p.day_key = ? AND p.r2_preview_key IS NOT NULL AND ${gateExistsSql}`,
      ).bind(purgeCandidateMutId, dayKey, mutationId),
    );
  }

  // 6. Publish staged R2 media INSIDE the CAS-gated atomic transaction
  if (eligibleStagedMedia.length > 0 && policy !== "none") {
    statements.push(
      env.DB.prepare(
        `UPDATE photos
         SET r2_thumb_key = CASE
               WHEN json_extract(sm.value, '$.preserve_thumb') = 1 THEN photos.r2_thumb_key
               ELSE json_extract(sm.value, '$.thumb_key')
             END,
             r2_preview_key = CASE
               WHEN json_extract(sm.value, '$.preserve_preview') = 1 THEN photos.r2_preview_key
               ELSE json_extract(sm.value, '$.preview_key')
             END,
             cloud_sync_tier = CASE
               WHEN (
                 CASE
                   WHEN json_extract(sm.value, '$.preserve_preview') = 1 THEN photos.r2_preview_key
                   ELSE json_extract(sm.value, '$.preview_key')
                 END
               ) IS NOT NULL THEN 'hd_preview'
               WHEN (
                 CASE
                   WHEN json_extract(sm.value, '$.preserve_thumb') = 1 THEN photos.r2_thumb_key
                   ELSE json_extract(sm.value, '$.thumb_key')
                 END
               ) IS NOT NULL THEN 'thumb_only'
               ELSE 'none'
             END
         FROM json_each(?) sm
         WHERE photos.local_id = json_extract(sm.value, '$.photo_id')
           AND photos.day_key = ?
           AND photos.asset_status = 'active'
           AND COALESCE((SELECT td.decision FROM triage_decisions td WHERE td.photo_id = photos.local_id), 'pending') != 'stage_delete'
           AND ${gateExistsSql}`,
      ).bind(stagedJson, dayKey, mutationId),
    );
  }

  // 7. Strip media ONLY for THIS mutation's confirmed `appliedDeleteIds`
  if (appliedDeleteIds.length > 0) {
    statements.push(
      env.DB.prepare(
        `UPDATE photos
         SET cloud_sync_tier = 'none', r2_thumb_key = NULL, r2_preview_key = NULL
         WHERE day_key = ?
           AND local_id IN (SELECT value FROM json_each(?))
           AND ${gateExistsSql}`,
      ).bind(dayKey, appliedDeleteIdsJson, mutationId),
    );
  }

  // 8. Enforce explicit day `sync_policy` downgrade atomically
  if (policy === "none") {
    statements.push(
      env.DB.prepare(
        `UPDATE photos
         SET cloud_sync_tier = 'none', r2_thumb_key = NULL, r2_preview_key = NULL
         WHERE day_key = ? AND ${gateExistsSql}`,
      ).bind(dayKey, mutationId),
    );
  } else if (policy === "thumb_only") {
    statements.push(
      env.DB.prepare(
        `UPDATE photos
         SET cloud_sync_tier = CASE WHEN r2_thumb_key IS NOT NULL THEN 'thumb_only' ELSE 'none' END,
             r2_preview_key = NULL
         WHERE day_key = ? AND ${gateExistsSql}`,
      ).bind(dayKey, mutationId),
    );
  }

  // 9. P2-1 + P2-2: Atomically enqueue ALL now-unreferenced keys using dual covering-index NOT EXISTS!
  const hasPurgeCandidates =
    (eligibleStagedMedia.length > 0 && policy !== "none") ||
    appliedDeleteIds.length > 0 ||
    policy === "none" ||
    policy === "thumb_only" ||
    allStagedKeys.length > 0;
  if (hasPurgeCandidates) {
    statements.push(
      env.DB.prepare(
        `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
         SELECT cand.object_key, ?, ?, NULL
         FROM (
           SELECT SUBSTR(s.photo_id, 3) AS object_key
           FROM ingest_triage_changed_scratch s
           WHERE s.mutation_id = ? AND s.photo_id LIKE 'k:%'
           UNION
           SELECT j.value AS object_key
           FROM json_each(?) j
         ) cand
         WHERE ${gateExistsSql}
           AND ${sqlKeyUnreferencedInPhotos("cand.object_key")}
         ON CONFLICT(object_key) DO UPDATE SET
           mutation_id = excluded.mutation_id,
           queued_at = excluded.queued_at,
           purged_at = NULL`,
      ).bind(purgeMutationId, now, purgeCandidateMutId, allStagedKeysJson, mutationId),
    );
  }

  // 10. P1-3: Atomic Scenes Publish & Library-Scoped Reconcile
  if (payload.reconcile_scenes && effectiveLibId) {
    const activeSceneIds = payload.scenes.map((s) => s.id);
    const activeSceneIdsJson = JSON.stringify(activeSceneIds);
    const scenesJson = JSON.stringify(
      payload.scenes.map((s) => {
        const uniquePhotoIds = Array.from(new Set(s.photo_ids));
        return {
          id: s.id,
          day_key: dayKey,
          seq_index: s.seq_index,
          start_ts: s.start_ts,
          end_ts: Math.max(s.start_ts, s.end_ts),
          center_lat: s.center_lat,
          center_lng: s.center_lng,
          place_label: s.place_label,
          scene_title: s.scene_title,
          story_snippet: s.story_snippet,
          decision_tip: s.decision_tip,
          cover_photo_id:
            s.cover_photo_id && uniquePhotoIds.includes(s.cover_photo_id)
              ? s.cover_photo_id
              : (uniquePhotoIds[0] ?? null),
          photo_count: uniquePhotoIds.length,
        };
      }),
    );
    const scenePhotoPairs: Array<{ scene_id: string; photo_id: string }> = [];
    for (const s of payload.scenes) {
      for (const pid of new Set(s.photo_ids)) {
        scenePhotoPairs.push({ scene_id: s.id, photo_id: pid });
      }
    }
    const scenePhotoPairsJson = JSON.stringify(scenePhotoPairs);

    if (payload.scenes.length > 0) {
      statements.push(
        env.DB.prepare(
          `UPDATE scene_source_libraries
           SET library_id = ?
           WHERE scene_id IN (SELECT value FROM json_each(?))
             AND library_id != ?
             AND ${gateExistsSql}`,
        ).bind(effectiveLibId, activeSceneIdsJson, effectiveLibId, mutationId),
        env.DB.prepare(
          `INSERT INTO scenes (
             id, day_key, seq_index, start_ts, end_ts, center_lat, center_lng,
             place_label, scene_title, story_snippet, decision_tip, cover_photo_id, photo_count
           )
           SELECT
             json_extract(j.value, '$.id'),
             json_extract(j.value, '$.day_key'),
             json_extract(j.value, '$.seq_index'),
             json_extract(j.value, '$.start_ts'),
             json_extract(j.value, '$.end_ts'),
             json_extract(j.value, '$.center_lat'),
             json_extract(j.value, '$.center_lng'),
             json_extract(j.value, '$.place_label'),
             json_extract(j.value, '$.scene_title'),
             json_extract(j.value, '$.story_snippet'),
             json_extract(j.value, '$.decision_tip'),
             json_extract(j.value, '$.cover_photo_id'),
             json_extract(j.value, '$.photo_count')
           FROM json_each(?) j
           WHERE ${gateExistsSql}
           ON CONFLICT(id) DO UPDATE SET
             seq_index = excluded.seq_index,
             start_ts = excluded.start_ts,
             end_ts = excluded.end_ts,
             center_lat = excluded.center_lat,
             center_lng = excluded.center_lng,
             place_label = excluded.place_label,
             scene_title = excluded.scene_title,
             story_snippet = excluded.story_snippet,
             decision_tip = excluded.decision_tip,
             cover_photo_id = excluded.cover_photo_id,
             photo_count = excluded.photo_count
           WHERE scenes.day_key = excluded.day_key`,
        ).bind(scenesJson, mutationId),
        env.DB.prepare(
          `DELETE FROM scene_photos
           WHERE scene_id IN (SELECT value FROM json_each(?))
             AND ${gateExistsSql}`,
        ).bind(activeSceneIdsJson, mutationId),
        env.DB.prepare(
          `INSERT OR IGNORE INTO scene_photos (scene_id, photo_id)
           SELECT json_extract(j.value, '$.scene_id'), json_extract(j.value, '$.photo_id')
           FROM json_each(?) j
           WHERE ${gateExistsSql}`,
        ).bind(scenePhotoPairsJson, mutationId),
        env.DB.prepare(
          `INSERT OR IGNORE INTO scene_source_libraries (scene_id, library_id, updated_at)
           SELECT value, ?, ? FROM json_each(?)
           WHERE ${gateExistsSql}`,
        ).bind(effectiveLibId, now, activeSceneIdsJson, mutationId),
      );
    }

    statements.push(
      env.DB.prepare(
        `DELETE FROM scenes
         WHERE day_key = ?
           AND ${gateExistsSql}
           AND id NOT IN (SELECT value FROM json_each(?))
           AND (
             EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = scenes.id AND ssl.library_id = ?)
             OR (
               NOT EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = scenes.id)
               AND NOT EXISTS (
                 SELECT 1 FROM scene_photos sp
                 JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
                 WHERE sp.scene_id = scenes.id AND psl.library_id != ?
               )
             )
           )`,
      ).bind(dayKey, mutationId, activeSceneIdsJson, effectiveLibId, effectiveLibId),
      env.DB.prepare(
        `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
         SELECT ?, ?, 'scenes', ?, ?
         WHERE ${gateExistsSql}
         ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
           snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
           updated_at = MAX(ingest_day_watermarks.updated_at + 1, excluded.updated_at)`,
      ).bind(effectiveLibId, dayKey, nextScenesSnap, nextScenesUpdated, mutationId),
    );
  }

  // 11. P1-3: Atomic Burst Clusters Publish & Library-Scoped Reconcile
  if (payload.reconcile_clusters && effectiveLibId) {
    const activeClusterIds = payload.clusters.map((c) => c.id);
    const activeClusterIdsJson = JSON.stringify(activeClusterIds);
    const clustersJson = JSON.stringify(
      payload.clusters.map((c) => ({
        id: c.id,
        day_key: dayKey,
        kind: c.kind,
        start_ts: c.start_ts,
        span_sec: c.span_sec,
        photo_count: c.members.length,
        distinct_multi: c.distinct_multi,
        recommended_keep_count: c.recommended_keep_count,
        winner_photo_id: c.winner_photo_id,
        winner_confidence: c.winner_confidence,
        stage2_model: c.stage2_model,
        updated_at: now,
      })),
    );
    const clusterMembersFlat: Array<{
      cluster_id: string;
      photo_id: string;
      rank_order: number;
      choice_prob: number | null;
      rank_score: number | null;
      sharp_score: number | null;
      expr_score: number | null;
      redundant_prob: number | null;
      recommended_keep: number;
    }> = [];
    for (const c of payload.clusters) {
      for (const m of c.members) {
        clusterMembersFlat.push({
          cluster_id: c.id,
          photo_id: m.photo_id,
          rank_order: m.rank_order,
          choice_prob: m.choice_prob,
          rank_score: m.rank_score,
          sharp_score: m.sharp_score,
          expr_score: m.expr_score,
          redundant_prob: m.redundant_prob,
          recommended_keep: m.recommended_keep,
        });
      }
    }
    const clusterMembersJson = JSON.stringify(clusterMembersFlat);

    if (payload.clusters.length > 0) {
      statements.push(
        env.DB.prepare(
          `UPDATE cluster_source_libraries
           SET library_id = ?
           WHERE cluster_id IN (SELECT value FROM json_each(?))
             AND library_id != ?
             AND ${gateExistsSql}`,
        ).bind(effectiveLibId, activeClusterIdsJson, effectiveLibId, mutationId),
        env.DB.prepare(
          `INSERT INTO burst_clusters (
             id, day_key, scene_id, kind, start_ts, span_sec, photo_count, distinct_multi,
             recommended_keep_count, winner_photo_id, winner_confidence, stage2_model,
             cluster_status, updated_at
           )
           SELECT
             json_extract(j.value, '$.id'),
             json_extract(j.value, '$.day_key'),
             NULL,
             json_extract(j.value, '$.kind'),
             json_extract(j.value, '$.start_ts'),
             json_extract(j.value, '$.span_sec'),
             json_extract(j.value, '$.photo_count'),
             json_extract(j.value, '$.distinct_multi'),
             json_extract(j.value, '$.recommended_keep_count'),
             json_extract(j.value, '$.winner_photo_id'),
             json_extract(j.value, '$.winner_confidence'),
             json_extract(j.value, '$.stage2_model'),
             'pending',
             json_extract(j.value, '$.updated_at')
           FROM json_each(?) j
           WHERE ${gateExistsSql}
           ON CONFLICT(id) DO UPDATE SET
             kind = excluded.kind,
             start_ts = excluded.start_ts,
             span_sec = excluded.span_sec,
             photo_count = excluded.photo_count,
             distinct_multi = excluded.distinct_multi,
             recommended_keep_count = excluded.recommended_keep_count,
             winner_photo_id = excluded.winner_photo_id,
             winner_confidence = excluded.winner_confidence,
             stage2_model = excluded.stage2_model,
             cluster_status = 'pending',
             updated_at = excluded.updated_at
           WHERE burst_clusters.day_key = excluded.day_key`,
        ).bind(clustersJson, mutationId),
        env.DB.prepare(
          `DELETE FROM burst_cluster_members
           WHERE cluster_id IN (SELECT value FROM json_each(?))
             AND ${gateExistsSql}`,
        ).bind(activeClusterIdsJson, mutationId),
        env.DB.prepare(
          `INSERT INTO burst_cluster_members (
             cluster_id, photo_id, rank_order, choice_prob, rank_score,
             sharp_score, expr_score, redundant_prob, recommended_keep
           )
           SELECT
             json_extract(j.value, '$.cluster_id'),
             json_extract(j.value, '$.photo_id'),
             json_extract(j.value, '$.rank_order'),
             json_extract(j.value, '$.choice_prob'),
             json_extract(j.value, '$.rank_score'),
             json_extract(j.value, '$.sharp_score'),
             json_extract(j.value, '$.expr_score'),
             json_extract(j.value, '$.redundant_prob'),
             json_extract(j.value, '$.recommended_keep')
           FROM json_each(?) j
           WHERE ${gateExistsSql}`,
        ).bind(clusterMembersJson, mutationId),
        env.DB.prepare(
          `INSERT OR IGNORE INTO cluster_source_libraries (cluster_id, library_id, updated_at)
           SELECT value, ?, ? FROM json_each(?)
           WHERE ${gateExistsSql}`,
        ).bind(effectiveLibId, now, activeClusterIdsJson, mutationId),
      );
    }

    statements.push(
      env.DB.prepare(
        `DELETE FROM burst_clusters
         WHERE day_key = ?
           AND ${gateExistsSql}
           AND id NOT IN (SELECT value FROM json_each(?))
           AND (
             EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = burst_clusters.id AND csl.library_id = ?)
             OR (
               NOT EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = burst_clusters.id)
               AND NOT EXISTS (
                 SELECT 1 FROM burst_cluster_members m
                 JOIN photo_source_libraries psl ON psl.photo_id = m.photo_id
                 WHERE m.cluster_id = burst_clusters.id AND psl.library_id != ?
               )
             )
           )`,
      ).bind(dayKey, mutationId, activeClusterIdsJson, effectiveLibId, effectiveLibId),
      env.DB.prepare(
        `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
         SELECT ?, ?, 'clusters', ?, ?
         WHERE ${gateExistsSql}
         ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
           snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
           updated_at = MAX(ingest_day_watermarks.updated_at + 1, excluded.updated_at)`,
      ).bind(effectiveLibId, dayKey, nextClustersSnap, nextClustersUpdated, mutationId),
    );
  }

  // 12. Resolve ONLY burst clusters whose non-protected active members are ALL decided by the user.
  statements.push(
    env.DB.prepare(
      `UPDATE burst_clusters
       SET cluster_status = 'resolved', updated_at = ?
       WHERE day_key = ?
         AND cluster_status = 'pending'
         AND ${gateExistsSql}
         AND NOT EXISTS (
           SELECT 1
           FROM burst_cluster_members m
           JOIN photos p ON p.local_id = m.photo_id
           LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
           LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
           LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
           LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
           WHERE m.cluster_id = burst_clusters.id
             AND p.day_key = burst_clusters.day_key
             AND p.asset_status = 'active'
             AND ${SQL_IS_NOT_PROTECTED}
             AND ${SQL_PHOTO_NOT_USER_DECIDED}
         )`,
    ).bind(now, dayKey, mutationId),
  );

  // 13. P3-1: Update editorial story, sync_policy, photo_count, and unified day triage_status/reviewed_at!
  const { triageStatusExpr, reviewedAtExpr } = buildDayStatusSql({ alwaysStarted: true });
  statements.push(
    env.DB.prepare(
      `UPDATE days
       SET story_title = ?,
           story_body = ?,
           place_summary = ?,
           key_activities_json = ?,
           mood_tags_json = ?,
           highlight_ids_json = ?,
           story_model = COALESCE(?, story_model),
           story_tier = ?,
           story_generated_at = ?,
           sync_policy = ?,
           photo_count = (
             SELECT COUNT(*) FROM photos p
             WHERE p.day_key = days.day_key AND p.asset_status != 'deleted'
           ),
           pending_quiz_count = ${SQL_DAY_PENDING_ACTIVE_CLUSTERS},
           triage_status = ${triageStatusExpr},
           reviewed_at = ${reviewedAtExpr}
       WHERE day_key = ? AND ${gateExistsSql}`,
    ).bind(
      payload.story_title,
      payload.story_body,
      placeSummary,
      JSON.stringify(payload.key_activities),
      JSON.stringify(payload.mood_tags),
      JSON.stringify(payload.highlight_ids),
      payload.story_model,
      payload.story_tier,
      nextStoryGenAt,
      policy,
      now,
      dayKey,
      mutationId,
    ),
  );

  // 14. Mark dirty FTS rows
  statements.push(
    env.DB.prepare(
      `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
       SELECT local_id, ?, ?
       FROM photos
       WHERE day_key = ? AND ${gateExistsSql}
       ON CONFLICT(photo_id) DO UPDATE SET
         mutation_id = excluded.mutation_id,
         updated_at = excluded.updated_at`,
    ).bind(ftsMutationId, now, dayKey, mutationId),
  );

  // 15. Update bridge device last_seen_at if prepare_proof present
  if (payload.prepare_proof) {
    statements.push(
      env.DB.prepare(
        `UPDATE bridge_devices SET last_seen_at = ? WHERE device_id = ? AND ${gateExistsSql}`,
      ).bind(now, payload.prepare_proof.device_id, mutationId),
    );
  }

  // 16. In-batch gate verification, accurate post-commit decision breakdown, and final dayCas!
  const gateCheckIndex = statements.length;
  statements.push(
    env.DB.prepare(
      "SELECT COUNT(*) AS ok FROM ingest_triage_changed_scratch WHERE mutation_id = ? AND photo_id = '__day_commit_gate__'",
    ).bind(mutationId),
  );
  const countsIndex = statements.length;
  statements.push(
    env.DB.prepare(
      `SELECT
         SUM(CASE WHEN COALESCE(td.decision, 'pending') = 'stage_delete' THEN 1 ELSE 0 END) AS staged_delete_count,
         SUM(CASE WHEN COALESCE(td.decision, 'pending') != 'stage_delete' THEN 1 ELSE 0 END) AS keep_count,
         SUM(CASE WHEN td.decided_by = 'user' AND td.decision = 'keep' THEN 1 ELSE 0 END) AS human_keep_count,
         SUM(CASE WHEN td.decided_by = 'user' AND td.decision = 'stage_delete' THEN 1 ELSE 0 END) AS human_staged_delete_count,
         SUM(CASE WHEN ${SQL_IS_NOT_PROTECTED} AND ${SQL_PHOTO_NOT_USER_DECIDED} THEN 1 ELSE 0 END) AS undecided_count
       FROM photos p
       LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
       LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
       LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
       LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
       WHERE p.day_key = ? AND p.asset_status = 'active'`,
    ).bind(dayKey),
  );
  const dayStateIndex = statements.length;
  statements.push(
    env.DB.prepare(
      `SELECT
         d.triage_status,
         d.pending_quiz_count,
         d.sync_policy,
         d.story_generated_at,
         d.reviewed_at,
         d.story_title,
         d.story_body,
         ${sqlDayWatermarkVersionExpr("scenes", "d.day_key")} AS scenes_version,
         ${sqlDayWatermarkVersionExpr("clusters", "d.day_key")} AS clusters_version,
         (SELECT COUNT(*) FROM scenes WHERE day_key = d.day_key) AS scene_count,
         (SELECT COUNT(*) FROM burst_clusters WHERE day_key = d.day_key) AS cluster_count
       FROM days d WHERE d.day_key = ?`,
    ).bind(dayKey),
  );
  const versionsIndex = statements.length;
  statements.push(
    env.DB.prepare(
      `SELECT p.local_id AS photo_id, COALESCE(tv.version, 1) AS version
       FROM photos p
       LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
       WHERE p.day_key = ? AND p.asset_status = 'active'`,
    ).bind(dayKey),
  );
  // 17. Clean up BOTH scratch mutations inside the exact same transaction
  statements.push(
    env.DB.prepare("DELETE FROM ingest_triage_changed_scratch WHERE mutation_id IN (?, ?)").bind(
      mutationId,
      purgeCandidateMutId,
    ),
  );

  let batchResults: D1Result[];
  try {
    batchResults = await env.DB.batch(statements);
  } catch (err) {
    await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
    const message = err instanceof Error ? err.message : "Database commit failed";
    if (message.includes("LIBRARY_MISMATCH")) {
      return errorJson(
        "LIBRARY_MISMATCH",
        "One or more photos, scenes, or clusters already belong to a different Apple Photos library",
        409,
      );
    }
    if (message.includes("KEY_PENDING_PURGE")) {
      return errorJson(
        "KEY_PENDING_PURGE",
        "One or more staged media keys were tombstoned; retry prepare to mint fresh keys",
        409,
      );
    }
    return errorJson("COMMIT_CONFLICT", message, 409);
  }

  const gateRow = batchResults[gateCheckIndex]?.results?.[0] as { ok?: number } | undefined;
  if (Number(gateRow?.ok ?? 0) !== 1) {
    await enqueueUnreferencedKeysForPurge(env, verifiedPrepareKeys);
    return Response.json(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "检测到并发决策更新、日故事变更或保护状态变更，本次提交已安全中止，请刷新后重试",
        },
      },
      { status: 409 },
    );
  }

  const countsRow = batchResults[countsIndex]?.results?.[0] as
    | {
        staged_delete_count?: number | null;
        keep_count?: number | null;
        human_keep_count?: number | null;
        human_staged_delete_count?: number | null;
        undecided_count?: number | null;
      }
    | undefined;
  const dayStateRow = batchResults[dayStateIndex]?.results?.[0] as
    | {
        triage_status?: string;
        pending_quiz_count?: number;
        sync_policy?: string;
        story_generated_at?: number | null;
        reviewed_at?: number | null;
        story_title?: string | null;
        story_body?: string | null;
        scenes_version?: string | null;
        clusters_version?: string | null;
        scene_count?: number | null;
        cluster_count?: number | null;
      }
    | undefined;

  const versionRows =
    (batchResults[versionsIndex]?.results as
      Array<{ photo_id: string; version: number }> | undefined) ?? [];
  const decisionVersions: Record<string, number> = {};
  for (const r of versionRows) {
    decisionVersions[r.photo_id] = Number(r.version ?? 1);
  }

  let purgedR2Keys = 0;
  let r2PurgePending: boolean;
  try {
    const purge = await drainR2PurgeQueue(env.DB, env.MEDIA);
    purgedR2Keys = purge.purgedCount;
    r2PurgePending = purge.failed || purge.remainingCount > 0;
    if (purge.remainingCount > 0 && ctx) {
      ctx.waitUntil(drainR2PurgeQueue(env.DB, env.MEDIA, 200).catch(() => {}));
    }
  } catch {
    r2PurgePending = true;
  }

  let ftsIndexed = 0;
  let ftsPending: boolean;
  try {
    const fts = await drainDirtyMemoryFts(env.DB, 5);
    ftsIndexed = fts.indexed;
    ftsPending = fts.remaining > 0;
    if (fts.remaining > 0 && ctx) {
      ctx.waitUntil(drainDirtyMemoryFts(env.DB, 20).catch(() => {}));
    }
  } catch {
    ftsPending = true;
  }

  return Response.json({
    dayKey,
    syncPolicy: dayStateRow?.sync_policy ?? policy,
    triageStatus: dayStateRow?.triage_status ?? "in_progress",
    pendingCurationCount: Number(dayStateRow?.pending_quiz_count ?? 0),
    keepCount: Number(countsRow?.keep_count ?? 0),
    stagedDeleteCount: Number(countsRow?.staged_delete_count ?? 0),
    humanKeepCount: Number(countsRow?.human_keep_count ?? 0),
    humanStagedDeleteCount: Number(countsRow?.human_staged_delete_count ?? 0),
    undecidedCount: Number(countsRow?.undecided_count ?? 0),
    appliedKeepIds,
    appliedDeleteIds,
    skippedProtectedIds,
    skippedProtectedCount: skippedProtectedIds.length,
    decisionVersions,
    purgedR2Keys,
    r2PurgePending,
    ftsIndexed,
    ftsPending,
    dayCas: {
      existed: true,
      syncPolicy: dayStateRow?.sync_policy ?? policy,
      triageStatus: dayStateRow?.triage_status ?? "in_progress",
      storyGeneratedAt: dayStateRow?.story_generated_at ?? nextStoryGenAt,
      reviewedAt: dayStateRow?.reviewed_at ?? null,
      storyTitle: dayStateRow?.story_title ?? payload.story_title,
      storyBody: dayStateRow?.story_body ?? payload.story_body,
      scenesVersion: dayStateRow?.scenes_version ?? "",
      clustersVersion: dayStateRow?.clusters_version ?? "",
      sceneCount: Number(dayStateRow?.scene_count ?? 0),
      clusterCount: Number(dayStateRow?.cluster_count ?? 0),
    },
  });
}
