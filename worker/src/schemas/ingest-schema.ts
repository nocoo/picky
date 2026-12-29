import * as v from "valibot";

export const MAX_PREVIEW_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_ATOMIC_STATEMENTS = 500;
export const MAX_CLUSTER_MEMBERS = 200;
export const MAX_SCENE_MEMBERS = 5000;
/** Conservative UTF-8 byte ceiling per D1 bind parameter (well below Cloudflare D1's 2,000,000-byte hard limit). */
export const MAX_D1_PARAM_BYTES = 1_500_000;

const ALLOWED_MEDIA_KEY_RE =
  /^(thumbs|previews)\/[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)*\.(webp|jpg|jpeg|png)$/;

/**
 * Validates and normalizes an R2 preview object key.
 * Only allows `thumbs/...` and `previews/...` paths with safe segments and image extensions.
 */
export function validateMediaKey(rawKey: string): string | null {
  if (!rawKey || rawKey.length > 256) return null;
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawKey);
  } catch {
    return null;
  }
  if (decoded.length > 256 || decoded.includes("\\") || decoded.includes("\0")) {
    return null;
  }
  if (!ALLOWED_MEDIA_KEY_RE.test(decoded)) {
    return null;
  }
  const segments = decoded.split("/");
  for (const seg of segments) {
    if (seg === "." || seg === ".." || seg.length === 0) {
      return null;
    }
  }
  return decoded;
}

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_DAY_RE = /^\d{2}-\d{2}$/;

const DayKeyStr = v.pipe(v.string(), v.regex(DAY_KEY_RE));
const PhotoIdStr = v.pipe(v.string(), v.minLength(1), v.maxLength(256));
const EntityIdStr = v.pipe(v.string(), v.minLength(1), v.maxLength(128));

function boundedStr(maxLen: number) {
  return v.pipe(v.string(), v.maxLength(maxLen));
}

function nullableBoundedStr(maxLen: number) {
  return v.optional(v.nullable(boundedStr(maxLen)), null);
}

function nullablePhotoId() {
  return v.optional(v.nullable(PhotoIdStr), null);
}

const NullableNumber = v.optional(v.nullable(v.number()), null);

function nullablePrefixedMediaKey(prefix: "thumbs/" | "previews/") {
  return v.optional(
    v.nullable(
      v.pipe(
        v.string(),
        v.check((k) => {
          const norm = validateMediaKey(k);
          return norm !== null && norm.startsWith(prefix);
        }, `Media key must be valid and start with ${prefix}`),
        v.transform((k) => validateMediaKey(k) as string),
      ),
    ),
    null,
  );
}

const GeoCacheItemSchema = v.object({
  geo_cell_key: EntityIdStr,
  lat: v.number(),
  lng: v.number(),
  country: nullableBoundedStr(128),
  city: nullableBoundedStr(128),
  district: nullableBoundedStr(128),
  poi_name: nullableBoundedStr(256),
  display_label: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  resolved_at: v.number(),
});

const PersonItemSchema = v.object({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  role_hint: nullableBoundedStr(64),
  display_name: nullableBoundedStr(128),
  external_alias: nullableBoundedStr(128),
  relationship: nullableBoundedStr(128),
  cover_face_id: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))), null),
  photo_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  source: v.optional(boundedStr(64), "local_cluster"),
  created_at: v.number(),
});

const DayItemSchema = v.object({
  day_key: DayKeyStr,
  month_day: v.pipe(v.string(), v.regex(MONTH_DAY_RE)),
  photo_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
  pending_quiz_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  sync_policy: v.optional(v.picklist(["inherit", "none", "thumb_only", "hd_preview"]), "inherit"),
  place_summary: nullableBoundedStr(512),
  cities_json: nullableBoundedStr(4096),
  story_title: nullableBoundedStr(512),
  story_body: nullableBoundedStr(65536),
  key_activities_json: nullableBoundedStr(8192),
  mood_tags_json: nullableBoundedStr(4096),
  highlight_ids_json: nullableBoundedStr(8192),
  story_model: nullableBoundedStr(128),
  story_tier: v.optional(v.picklist(["standard", "deep"]), "standard"),
  story_generated_at: NullableNumber,
  triage_status: v.optional(v.picklist(["unstarted", "in_progress", "done"]), "unstarted"),
  reviewed_at: NullableNumber,
});

const PhotoItemSchema = v.pipe(
  v.object({
    local_id: PhotoIdStr,
    cloud_id: nullableBoundedStr(256),
    asset_hash: EntityIdStr,
    filename: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    uti: nullableBoundedStr(128),
    orig_bytes: NullableNumber,
    creation_ts: v.number(),
    capture_tz_offset: v.optional(v.pipe(v.number(), v.integer()), 0),
    day_key: DayKeyStr,
    month_day: v.pipe(v.string(), v.regex(MONTH_DAY_RE)),
    pixel_width: v.pipe(v.number(), v.integer(), v.minValue(1)),
    pixel_height: v.pipe(v.number(), v.integer(), v.minValue(1)),
    is_live_photo: v.optional(v.picklist([0, 1]), 0),
    is_screenshot: v.optional(v.picklist([0, 1]), 0),
    is_favorite: v.optional(v.picklist([0, 1])),
    adjustments_state: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0))),
    burst_id: nullableBoundedStr(128),
    can_delete: v.optional(v.picklist([0, 1])),
    lat: NullableNumber,
    lng: NullableNumber,
    geo_cell_key: nullableBoundedStr(128),
    place_label: nullableBoundedStr(512),
    cloud_sync_tier: v.optional(v.picklist(["none", "thumb_only", "hd_preview"]), "none"),
    r2_thumb_key: nullablePrefixedMediaKey("thumbs/"),
    r2_preview_key: nullablePrefixedMediaKey("previews/"),
    preserve_existing_thumb: v.optional(v.boolean(), false),
    preserve_existing_preview: v.optional(v.boolean(), false),
    preserve_existing_metadata: v.optional(v.boolean(), false),
    asset_status: v.optional(v.picklist(["active", "deleted", "missing"]), "active"),
    synced_at: v.number(),
  }),
  v.check((p) => {
    if (p.preserve_existing_thumb && (p.asset_status !== "active" || p.r2_thumb_key !== null)) {
      return false;
    }
    if (p.preserve_existing_preview && (p.asset_status !== "active" || p.r2_preview_key !== null)) {
      return false;
    }
    if (p.cloud_sync_tier === "none") {
      return p.r2_thumb_key === null && p.r2_preview_key === null;
    }
    if (p.cloud_sync_tier === "thumb_only") {
      return p.r2_thumb_key !== null && p.r2_preview_key === null;
    }
    return p.r2_preview_key !== null;
  }, "Photo media keys and preserve_existing_* flags must strictly match cloud_sync_tier and active asset_status"),
);

const VisionSignalItemSchema = v.object({
  photo_id: PhotoIdStr,
  vision_version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  aesthetics_score: NullableNumber,
  is_utility: v.optional(v.nullable(v.picklist([0, 1])), null),
  laplacian_512: NullableNumber,
  face_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  max_face_quality: NullableNumber,
  top_labels_json: nullableBoundedStr(16384),
  ocr_text: nullableBoundedStr(65536),
  computed_at: v.number(),
});

const AiAnalysisItemSchema = v.object({
  photo_id: PhotoIdStr,
  triage_model: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  triage_prompt_ver: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  effective_category: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  category_probs_json: boundedStr(8192),
  blur_prob: v.number(),
  pflaw_prob: NullableNumber,
  qual_score: v.number(),
  triage_at: v.number(),
  caption_zh: nullableBoundedStr(8192),
  scene_tags_json: nullableBoundedStr(8192),
  caption_model: nullableBoundedStr(128),
  captioned_at: NullableNumber,
  preserve_existing_caption: v.optional(v.boolean(), false),
});

const FaceItemSchema = v.object({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  photo_id: PhotoIdStr,
  person_id: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))), null),
  bbox_x: v.number(),
  bbox_y: v.number(),
  bbox_w: v.number(),
  bbox_h: v.number(),
  capture_quality: NullableNumber,
});

const SceneItemSchema = v.pipe(
  v.strictObject({
    id: EntityIdStr,
    day_key: DayKeyStr,
    seq_index: v.pipe(v.number(), v.integer(), v.minValue(0)),
    start_ts: v.number(),
    end_ts: v.number(),
    center_lat: NullableNumber,
    center_lng: NullableNumber,
    place_label: nullableBoundedStr(512),
    scene_title: nullableBoundedStr(512),
    story_snippet: nullableBoundedStr(16384),
    decision_tip: nullableBoundedStr(4096),
    cover_photo_id: nullablePhotoId(),
    photo_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
    photo_ids: v.optional(v.pipe(v.array(PhotoIdStr), v.maxLength(MAX_SCENE_MEMBERS))),
  }),
  v.check(
    (s) => s.photo_ids === undefined || new Set(s.photo_ids).size === s.photo_count,
    "Scene photo_count must match unique photo_ids count",
  ),
);

const BurstMemberSchema = v.object({
  photo_id: PhotoIdStr,
  rank_order: v.pipe(v.number(), v.integer(), v.minValue(1)),
  choice_prob: NullableNumber,
  rank_score: NullableNumber,
  sharp_score: NullableNumber,
  expr_score: NullableNumber,
  redundant_prob: NullableNumber,
  recommended_keep: v.optional(v.picklist([0, 1]), 0),
});

const BurstClusterItemSchema = v.object({
  id: EntityIdStr,
  day_key: DayKeyStr,
  scene_id: v.optional(v.nullable(EntityIdStr), null),
  kind: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  start_ts: v.number(),
  span_sec: v.number(),
  photo_count: v.pipe(v.number(), v.integer(), v.minValue(1)),
  distinct_multi: NullableNumber,
  recommended_keep_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 1),
  winner_photo_id: nullablePhotoId(),
  winner_confidence: NullableNumber,
  stage2_model: nullableBoundedStr(128),
  cluster_status: v.optional(v.picklist(["pending", "resolved", "skipped"]), "pending"),
  updated_at: v.number(),
  members: v.optional(v.pipe(v.array(BurstMemberSchema), v.maxLength(MAX_CLUSTER_MEMBERS))),
  required_photo_ids: v.optional(v.pipe(v.array(PhotoIdStr), v.maxLength(MAX_CLUSTER_MEMBERS))),
  members_mode: v.optional(v.picklist(["replace", "append"]), "replace"),
});

const TriageDecisionItemSchema = v.object({
  photo_id: PhotoIdStr,
  decision: v.picklist(["pending", "keep", "stage_delete", "deleted", "protected"]),
  decided_by: v.literal("ai"),
  source_quiz_id: nullableBoundedStr(128),
  decided_at: v.number(),
});

const ReconcileSchema = v.object({
  active_face_ids_by_photo: v.optional(
    v.record(PhotoIdStr, v.array(v.pipe(v.number(), v.integer(), v.minValue(1)))),
    {},
  ),
  active_scene_ids_by_day: v.optional(v.record(DayKeyStr, v.array(EntityIdStr)), {}),
  active_cluster_ids_by_day: v.optional(v.record(DayKeyStr, v.array(EntityIdStr)), {}),
});

export const IngestBatchSchema = v.pipe(
  v.object({
    device_id: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
    library_id: v.optional(
      v.nullable(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256))),
    ),
    snapshot_at: v.optional(v.pipe(v.number(), v.minValue(0))),
    geo_cache: v.optional(v.pipe(v.array(GeoCacheItemSchema), v.maxLength(200)), []),
    people: v.optional(v.pipe(v.array(PersonItemSchema), v.maxLength(200)), []),
    days: v.optional(v.pipe(v.array(DayItemSchema), v.maxLength(100)), []),
    photos: v.optional(v.pipe(v.array(PhotoItemSchema), v.maxLength(200)), []),
    photo_vision_signals: v.optional(v.pipe(v.array(VisionSignalItemSchema), v.maxLength(200)), []),
    photo_ai_analysis: v.optional(v.pipe(v.array(AiAnalysisItemSchema), v.maxLength(200)), []),
    photo_faces: v.optional(v.pipe(v.array(FaceItemSchema), v.maxLength(500)), []),
    scenes: v.optional(v.pipe(v.array(SceneItemSchema), v.maxLength(200)), []),
    burst_clusters: v.optional(v.pipe(v.array(BurstClusterItemSchema), v.maxLength(200)), []),
    triage_decisions: v.optional(v.pipe(v.array(TriageDecisionItemSchema), v.maxLength(200)), []),
    reconcile: v.optional(ReconcileSchema),
  }),
  v.check((b) => {
    const hasReconcile =
      b.reconcile !== undefined &&
      (Object.keys(b.reconcile.active_scene_ids_by_day).length > 0 ||
        Object.keys(b.reconcile.active_cluster_ids_by_day).length > 0 ||
        Object.keys(b.reconcile.active_face_ids_by_photo).length > 0);
    const hasPersonCoverFace = b.people.some((p) => p.cover_face_id !== null);
    if (b.scenes.length > 0 || b.photo_faces.length > 0 || hasReconcile || hasPersonCoverFace) {
      return typeof b.snapshot_at === "number" && Number.isFinite(b.snapshot_at);
    }
    return true;
  }, "snapshot_at is required when ingesting scenes, photo_faces, people cover_face_id, or reconcile manifests"),
);

export type IngestBatchInput = v.InferOutput<typeof IngestBatchSchema>;

/**
 * Computes an exact upper bound of SQL statements generated by `handleBridgeIngest` for a
 * validated batch, synchronized 1-to-1 with every M3/M5 statement in `worker/src/routes/ingest.ts`
 * so client pre-flight checks NEVER allow a batch that Worker rejects with 413 PAYLOAD_TOO_LARGE.
 */
export function estimateIngestStatements(batch: IngestBatchInput): number {
  let count = 0;
  const directDirty = new Set<string>();
  const touchedPhotos = new Set<string>();
  let hasActivePhotos = false;
  let hasDeletedPhotos = false;
  let hasNewlyProtected = false;
  let hasAffectedDay = false;

  count += batch.geo_cache.length;
  for (const p of batch.people) {
    count += 1 + (p.cover_face_id !== null ? 1 : 0) + 4;
  }
  if (batch.days.length > 0) hasAffectedDay = true;
  count += batch.days.length * 2; // upsert + dirty-mark photos in day

  for (const photo of batch.photos) {
    hasAffectedDay = true;
    directDirty.add(photo.local_id);
    touchedPhotos.add(photo.local_id);
    count += 3; // 2 old-key replacement enqueues + 1 upsert
    if (photo.r2_thumb_key !== null) count += 1; // policy/stale enqueue
    if (photo.r2_preview_key !== null) count += 1; // policy/stale enqueue
    if (photo.asset_status === "active") hasActivePhotos = true;
    if (photo.asset_status === "deleted") hasDeletedPhotos = true;
    if (
      photo.is_favorite === 1 ||
      (photo.adjustments_state !== undefined && photo.adjustments_state !== 0) ||
      photo.can_delete === 0
    ) {
      hasNewlyProtected = true;
    }
  }
  // P2-4 scratch insert/delete (2) + P1-2 accepted-only photo_source_libraries claim (1)
  if (batch.photos.length > 0) count += 3;
  // P1-2 pre-existing deleted scratch snapshot + cleanup when incoming deleted photos exist
  if (hasDeletedPhotos) count += 2;

  for (const vs of batch.photo_vision_signals) {
    directDirty.add(vs.photo_id);
    touchedPhotos.add(vs.photo_id);
    count += 1;
  }
  for (const ai of batch.photo_ai_analysis) {
    directDirty.add(ai.photo_id);
    touchedPhotos.add(ai.photo_id);
    if (ai.effective_category === "document") hasNewlyProtected = true;
    count += 1;
  }
  for (const f of batch.photo_faces) {
    directDirty.add(f.photo_id);
    touchedPhotos.add(f.photo_id);
    count += 1;
  }
  if (batch.photo_faces.length > 0) count += 2; // P2-3 stale cover_face_id repair + photo_face_watermarks advance

  for (const sc of batch.scenes) {
    count += 2; // dirty-mark existing members + scene upsert
    if (sc.cover_photo_id !== null) touchedPhotos.add(sc.cover_photo_id);
    if (sc.photo_ids !== undefined) {
      count += 1; // DELETE scene_photos
      const uniqueIds = new Set(sc.photo_ids);
      if (uniqueIds.size > 0) count += 1; // bulk json_each INSERT scene_photos
      for (const pid of uniqueIds) {
        directDirty.add(pid);
        touchedPhotos.add(pid);
      }
    }
  }

  let hasCheckedScene = batch.scenes.length > 0;
  let hasClusterMembersUpdate = false;
  for (const cl of batch.burst_clusters) {
    hasAffectedDay = true;
    count += 1; // cluster upsert
    if (cl.scene_id !== null) hasCheckedScene = true;
    if (cl.winner_photo_id !== null) touchedPhotos.add(cl.winner_photo_id);
    if (cl.required_photo_ids !== undefined) {
      for (const pid of cl.required_photo_ids) touchedPhotos.add(pid);
    }
    if (cl.members !== undefined) {
      hasClusterMembersUpdate = true;
      if (cl.members_mode === "replace") count += 1; // DELETE members
      if (cl.members.length > 0) count += 1; // bulk json_each INSERT burst_cluster_members
      for (const m of cl.members) touchedPhotos.add(m.photo_id);
    }
  }
  if (hasCheckedScene) count += 1; // P1-2 + P2-3 atomic scene_source_libraries conflict guard
  if (batch.scenes.length > 0) count += 2; // P1-2 watermark-gated scene_source_libraries claim + P1-1 scenes day watermark
  if (batch.burst_clusters.length > 0) count += 3; // P1-2 cluster_source_libraries conflict guard + accepted claim + P1-1 clusters day watermark
  if (hasClusterMembersUpdate) count += 3; // P2-5 snapshot + re-open resolved/skipped clusters on new uncovered members + cleanup

  // Bulk triage_decisions statements: snapshot changed rows into scratch + upsert + watermark + version bump + cleanup
  for (const td of batch.triage_decisions) touchedPhotos.add(td.photo_id);
  const hasProtectedTriage = batch.triage_decisions.some((td) => td.decision === "protected");
  const hasNormalTriage = batch.triage_decisions.some((td) => td.decision !== "protected");
  if (hasProtectedTriage) {
    hasNewlyProtected = true;
    count += 4;
  }
  if (hasNormalTriage) {
    count += 4; // scratch + upsert + photo_ai_decision_watermarks + version bump
  }
  if (hasProtectedTriage || hasNormalTriage) {
    count += 1; // cleanup ingest_triage_changed_scratch
  }

  if (hasActivePhotos) count += 7; // restored-scratch snapshot/reopen/cleanup (3) + version/invalid/reset/clear-deleted_at (4)
  if (hasDeletedPhotos) count += 4; // deleted_at floor + running invalidation + version bump + detach/delete triage
  if (hasDeletedPhotos || hasProtectedTriage || hasActivePhotos) count += 2; // P2-4/P2-5 cancel empty queued jobs + recalc remaining queued counts
  if (hasNewlyProtected) count += 1; // delete_job_recovery.protection_invalidated

  if (batch.reconcile) {
    const facePhotoIds = Object.keys(batch.reconcile.active_face_ids_by_photo);
    for (const pid of facePhotoIds) touchedPhotos.add(pid);
    const faceCount = facePhotoIds.length;
    const sceneCount = Object.keys(batch.reconcile.active_scene_ids_by_day).length;
    const clusterCount = Object.keys(batch.reconcile.active_cluster_ids_by_day).length;
    if (sceneCount > 0 || clusterCount > 0) hasAffectedDay = true;
    count += faceCount * 2 + sceneCount * 2 + clusterCount;
    if (faceCount > 0) count += 1; // P2-3 photo_face_watermarks advance
    if (sceneCount > 0) count += 1; // P1-1 scenes day watermark
    if (clusterCount > 0) count += 1; // P1-1 clusters day watermark
  }

  // P1-4: Unified atomic photo_source_libraries ownership guard (1 statement whenever ANY photo is touched)
  if (touchedPhotos.size > 0) count += 1;

  if (hasAffectedDay) count += 1; // live D1 days photo_count / pending_quiz_count recalc
  if (directDirty.size > 0) count += 1; // bulk json_each fts_dirty_photos mark
  if (batch.device_id) count += 1;
  return count;
}

const utf8Encoder = new TextEncoder();

function strUtf8Bytes(str: string): number {
  return utf8Encoder.encode(str).byteLength;
}

function jsonUtf8Bytes(value: unknown): number {
  return strUtf8Bytes(JSON.stringify(value));
}

function boundedJsonArrayBytes(itemByteSizes: Iterable<number>, limit: number): number {
  let total = 2; // "[]"
  let count = 0;
  for (const sz of itemByteSizes) {
    total += sz + (count > 0 ? 1 : 0); // "," separator
    count += 1;
    if (total > limit) return total;
  }
  return total;
}

/**
 * Computes the complete per-cluster required photo union across all entries sharing the same
 * cluster id within a single ingest batch (shared 1-to-1 between pre-flight byte budgeting and
 * `handleBridgeIngest()` SQL binding).
 */
export function buildClusterReqPhotosById(
  clusters: IngestBatchInput["burst_clusters"],
): Map<string, string[]> {
  const byId = new Map<string, Set<string>>();
  for (const cl of clusters) {
    const set = byId.get(cl.id) ?? new Set<string>();
    if (cl.members !== undefined) {
      for (const m of cl.members) set.add(m.photo_id);
    }
    if (cl.required_photo_ids !== undefined) {
      for (const pid of cl.required_photo_ids) set.add(pid);
    }
    if (cl.winner_photo_id !== null) set.add(cl.winner_photo_id);
    byId.set(cl.id, set);
  }
  const result = new Map<string, string[]>();
  for (const [id, set] of byId) {
    result.set(id, Array.from(set));
  }
  return result;
}

/**
 * Builds the exact `clusterClaimSpecsJson` payload bound by `handleBridgeIngest()` for cluster
 * ownership claiming & day watermark advancement (shared verbatim with pre-flight byte check).
 */
export function buildClusterClaimSpecs(
  batch: IngestBatchInput,
  reqById: Map<string, string[]> = buildClusterReqPhotosById(batch.burst_clusters),
): Array<{
  id: string;
  day: string;
  updatedAt: number;
  snapAt: number;
  req: string[];
}> {
  const batchSnapshotAt = typeof batch.snapshot_at === "number" ? batch.snapshot_at : null;
  return batch.burst_clusters.map((c) => ({
    id: c.id,
    day: c.day_key,
    updatedAt: c.updated_at,
    snapAt: batchSnapshotAt ?? c.updated_at,
    req: reqById.get(c.id) ?? [],
  }));
}

/**
 * Computes the worst-case UTF-8 byte size across EVERY single-parameter JSON array, individual
 * persisted table row, and direct string bind produced by `handleBridgeIngest()`, using bounded
 * zero-expansion byte accumulation that short-circuits immediately above `limit` (so pathological
 * repeated-cluster payloads NEVER allocate multi-hundred-MB strings in a 128 MB Worker isolate).
 */
export function estimateMaxIngestParamBytes(
  batch: IngestBatchInput,
  limit = MAX_D1_PARAM_BYTES,
): number {
  let maxBytes = 0;
  const trackBytes = (bytes: number): boolean => {
    if (bytes > maxBytes) maxBytes = bytes;
    return maxBytes > limit;
  };
  const trackJson = (value: unknown): boolean => trackBytes(jsonUtf8Bytes(value));
  const trackStringSet = (values: Iterable<string>): boolean => {
    let total = 2;
    let count = 0;
    for (const s of values) {
      total += jsonUtf8Bytes(s) + (count > 0 ? 1 : 0);
      count += 1;
      if (total > limit) return trackBytes(total);
    }
    return trackBytes(total);
  };
  const walkStrings = (value: unknown): boolean => {
    if (typeof value === "string") {
      return trackBytes(strUtf8Bytes(value));
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        if (walkStrings(item)) return true;
      }
      return false;
    }
    if (value !== null && typeof value === "object") {
      for (const vItem of Object.values(value as Record<string, unknown>)) {
        if (walkStrings(vItem)) return true;
      }
    }
    return false;
  };

  // 1) Guard every raw string leaf AND every individual persisted table row across ALL 10 tables
  //    (guarding Cloudflare D1's 2,000,000-byte single-column AND single-table-row limits!).
  if (walkStrings(batch)) return maxBytes;
  for (const row of batch.geo_cache) if (trackJson(row)) return maxBytes;
  for (const row of batch.people) if (trackJson(row)) return maxBytes;
  for (const row of batch.days) if (trackJson(row)) return maxBytes;
  for (const row of batch.photos) if (trackJson(row)) return maxBytes;
  for (const row of batch.photo_vision_signals) if (trackJson(row)) return maxBytes;
  for (const row of batch.photo_ai_analysis) if (trackJson(row)) return maxBytes;
  for (const row of batch.photo_faces) if (trackJson(row)) return maxBytes;
  for (const row of batch.triage_decisions) if (trackJson(row)) return maxBytes;
  for (const sc of batch.scenes) {
    const { photo_ids: _ignored, ...persistedSceneRow } = sc;
    if (trackJson(persistedSceneRow)) return maxBytes;
  }
  for (const cl of batch.burst_clusters) {
    const { members: _m, required_photo_ids: _r, ...persistedClusterRow } = cl;
    if (trackJson(persistedClusterRow)) return maxBytes;
    if (cl.members !== undefined) {
      for (const m of cl.members) if (trackJson(m)) return maxBytes;
    }
  }

  const touchedPhotos = new Set<string>();
  const directDirty = new Set<string>();
  const incomingMediaKeys = new Set<string>();
  const checkedSceneIds = new Set<string>();
  const touchedClusterIds = new Set<string>();
  const affectedDayKeys = new Set<string>();
  const reconciledClusterDayKeys = new Set<string>();

  for (const d of batch.days) affectedDayKeys.add(d.day_key);

  // 2) Bounded byte accounting for every derived JSON bind parameter in handleBridgeIngest().
  if (batch.photos.length > 0) {
    const photoSpecSizes: number[] = [];
    for (const p of batch.photos) {
      affectedDayKeys.add(p.day_key);
      touchedPhotos.add(p.local_id);
      directDirty.add(p.local_id);
      if (p.r2_thumb_key) incomingMediaKeys.add(p.r2_thumb_key);
      if (p.r2_preview_key) incomingMediaKeys.add(p.r2_preview_key);
      photoSpecSizes.push(jsonUtf8Bytes({ id: p.local_id, at: p.synced_at, st: p.asset_status }));
    }
    if (trackBytes(boundedJsonArrayBytes(photoSpecSizes, limit))) return maxBytes;
  }
  if (incomingMediaKeys.size > 0 && trackStringSet(incomingMediaKeys)) return maxBytes;

  for (const vs of batch.photo_vision_signals) {
    touchedPhotos.add(vs.photo_id);
    directDirty.add(vs.photo_id);
  }
  for (const ai of batch.photo_ai_analysis) {
    touchedPhotos.add(ai.photo_id);
    directDirty.add(ai.photo_id);
  }
  if (batch.photo_faces.length > 0) {
    const facePairSizes: number[] = [];
    for (const f of batch.photo_faces) {
      touchedPhotos.add(f.photo_id);
      directDirty.add(f.photo_id);
      facePairSizes.push(jsonUtf8Bytes({ id: f.id, photoId: f.photo_id }));
    }
    if (trackBytes(boundedJsonArrayBytes(facePairSizes, limit))) return maxBytes;
  }

  if (batch.scenes.length > 0) {
    let writtenSpecsTotal = 2;
    let sceneIdx = 0;
    for (const sc of batch.scenes) {
      checkedSceneIds.add(sc.id);
      const req = new Set<string>();
      if (sc.cover_photo_id !== null) {
        req.add(sc.cover_photo_id);
        touchedPhotos.add(sc.cover_photo_id);
      }
      if (sc.photo_ids !== undefined) {
        for (const pid of sc.photo_ids) {
          req.add(pid);
          touchedPhotos.add(pid);
          directDirty.add(pid);
        }
      }
      let reqArrBytes = 2;
      let reqIdx = 0;
      for (const pid of req) {
        reqArrBytes += jsonUtf8Bytes(pid) + (reqIdx > 0 ? 1 : 0);
        reqIdx += 1;
        if (reqArrBytes > limit) {
          trackBytes(reqArrBytes);
          return maxBytes;
        }
      }
      const shellBytes = jsonUtf8Bytes({ id: sc.id, day: sc.day_key, req: [] });
      const entryBytes = shellBytes - 2 + reqArrBytes;
      writtenSpecsTotal += entryBytes + (sceneIdx > 0 ? 1 : 0);
      sceneIdx += 1;
      if (trackBytes(writtenSpecsTotal)) return maxBytes;
    }
  }

  if (batch.burst_clusters.length > 0) {
    const clusterReqById = buildClusterReqPhotosById(batch.burst_clusters);
    // Cache UTF-8 JSON array byte length ONCE per distinct cluster id so 200 duplicate-id entries
    // never expand or allocate an O(N*M) string before rejecting with 413!
    const reqArrBytesById = new Map<string, number>();
    for (const [cid, reqList] of clusterReqById) {
      let arrBytes = 2;
      let reqIdx = 0;
      for (const pid of reqList) {
        arrBytes += jsonUtf8Bytes(pid) + (reqIdx > 0 ? 1 : 0);
        reqIdx += 1;
        if (arrBytes > limit) {
          trackBytes(arrBytes);
          return maxBytes;
        }
      }
      reqArrBytesById.set(cid, arrBytes);
    }

    const batchSnapshotAt = typeof batch.snapshot_at === "number" ? batch.snapshot_at : null;
    let claimSpecsTotal = 2;
    let compatSpecsTotal = 2;
    let compatCount = 0;
    let clusterIdx = 0;
    for (const cl of batch.burst_clusters) {
      affectedDayKeys.add(cl.day_key);
      touchedClusterIds.add(cl.id);
      if (cl.scene_id !== null) checkedSceneIds.add(cl.scene_id);
      if (cl.winner_photo_id !== null) touchedPhotos.add(cl.winner_photo_id);
      if (cl.members !== undefined) {
        if (cl.members.length > 0 && trackJson(cl.members)) return maxBytes;
        for (const m of cl.members) touchedPhotos.add(m.photo_id);
        if (cl.members_mode === "replace" && cl.members.length > 0) {
          const uniqueMembers = Array.from(new Set(cl.members.map((m) => m.photo_id)));
          let memArrBytes = 2;
          let memIdx = 0;
          for (const pid of uniqueMembers) {
            memArrBytes += jsonUtf8Bytes(pid) + (memIdx > 0 ? 1 : 0);
            memIdx += 1;
            if (memArrBytes > limit) {
              trackBytes(memArrBytes);
              return maxBytes;
            }
          }
          const compatShell = jsonUtf8Bytes({ id: cl.id, day: cl.day_key, members: [] });
          compatSpecsTotal += compatShell - 2 + memArrBytes + (compatCount > 0 ? 1 : 0);
          compatCount += 1;
          if (trackBytes(compatSpecsTotal)) return maxBytes;
        }
      }
      if (cl.required_photo_ids !== undefined) {
        for (const pid of cl.required_photo_ids) touchedPhotos.add(pid);
      }
      const shellBytes = jsonUtf8Bytes({
        id: cl.id,
        day: cl.day_key,
        updatedAt: cl.updated_at,
        snapAt: batchSnapshotAt ?? cl.updated_at,
        req: [],
      });
      const reqBytes = reqArrBytesById.get(cl.id) ?? 2;
      claimSpecsTotal += shellBytes - 2 + reqBytes + (clusterIdx > 0 ? 1 : 0);
      clusterIdx += 1;
      if (trackBytes(claimSpecsTotal)) return maxBytes;
    }
  }

  if (checkedSceneIds.size > 0 && trackStringSet(checkedSceneIds)) return maxBytes;
  if (touchedClusterIds.size > 0 && trackStringSet(touchedClusterIds)) return maxBytes;

  if (batch.triage_decisions.length > 0) {
    const tdSizes: number[] = [];
    for (const td of batch.triage_decisions) {
      touchedPhotos.add(td.photo_id);
      tdSizes.push(
        jsonUtf8Bytes({
          id: td.photo_id,
          dec: td.decision,
          src: td.source_quiz_id,
          at: td.decided_at,
        }),
      );
    }
    if (trackBytes(boundedJsonArrayBytes(tdSizes, limit))) return maxBytes;
  }

  if (batch.reconcile) {
    const faceEntries = Object.entries(batch.reconcile.active_face_ids_by_photo);
    for (const [pid, keep] of faceEntries) {
      touchedPhotos.add(pid);
      if (trackJson(keep)) return maxBytes;
    }
    const sceneEntries = Object.entries(batch.reconcile.active_scene_ids_by_day);
    if (sceneEntries.length > 0) {
      for (const [day] of sceneEntries) affectedDayKeys.add(day);
      const sizes = sceneEntries.map(([day, keep]) => jsonUtf8Bytes({ day, keep }));
      if (trackBytes(boundedJsonArrayBytes(sizes, limit))) return maxBytes;
    }
    const clusterEntries = Object.entries(batch.reconcile.active_cluster_ids_by_day);
    if (clusterEntries.length > 0) {
      for (const [day] of clusterEntries) {
        affectedDayKeys.add(day);
        reconciledClusterDayKeys.add(day);
      }
      const sizes = clusterEntries.map(([day, keep]) => jsonUtf8Bytes({ day, keep }));
      if (trackBytes(boundedJsonArrayBytes(sizes, limit))) return maxBytes;
    }
  }

  if (affectedDayKeys.size > 0 && trackStringSet(affectedDayKeys)) return maxBytes;
  if (reconciledClusterDayKeys.size > 0 && trackStringSet(reconciledClusterDayKeys)) {
    return maxBytes;
  }
  if (touchedPhotos.size > 0 && trackStringSet(touchedPhotos)) return maxBytes;
  if (directDirty.size > 0 && trackStringSet(directDirty)) return maxBytes;

  return maxBytes;
}
