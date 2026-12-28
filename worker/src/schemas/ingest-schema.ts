import * as v from "valibot";

export const MAX_PREVIEW_UPLOAD_BYTES = 4 * 1024 * 1024;
export const MAX_ATOMIC_STATEMENTS = 500;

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

const NullableString = v.optional(v.nullable(v.string()), null);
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
  geo_cell_key: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  lat: v.number(),
  lng: v.number(),
  country: NullableString,
  city: NullableString,
  district: NullableString,
  poi_name: NullableString,
  display_label: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
  resolved_at: v.number(),
});

const PersonItemSchema = v.object({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  role_hint: NullableString,
  display_name: NullableString,
  external_alias: NullableString,
  relationship: NullableString,
  cover_face_id: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))), null),
  photo_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  source: v.optional(v.string(), "local_cluster"),
  created_at: v.number(),
});

const DayItemSchema = v.object({
  day_key: v.pipe(v.string(), v.regex(DAY_KEY_RE)),
  month_day: v.pipe(v.string(), v.regex(MONTH_DAY_RE)),
  photo_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
  pending_quiz_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  sync_policy: v.optional(v.picklist(["inherit", "none", "thumb_only", "hd_preview"]), "inherit"),
  place_summary: NullableString,
  cities_json: NullableString,
  story_title: NullableString,
  story_body: NullableString,
  key_activities_json: NullableString,
  mood_tags_json: NullableString,
  highlight_ids_json: NullableString,
  story_model: NullableString,
  story_tier: v.optional(v.picklist(["standard", "deep"]), "standard"),
  story_generated_at: NullableNumber,
  triage_status: v.optional(v.picklist(["unstarted", "in_progress", "done"]), "unstarted"),
  reviewed_at: NullableNumber,
});

const PhotoItemSchema = v.pipe(
  v.object({
    local_id: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    cloud_id: NullableString,
    asset_hash: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
    filename: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
    uti: NullableString,
    orig_bytes: NullableNumber,
    creation_ts: v.number(),
    capture_tz_offset: v.optional(v.pipe(v.number(), v.integer()), 0),
    day_key: v.pipe(v.string(), v.regex(DAY_KEY_RE)),
    month_day: v.pipe(v.string(), v.regex(MONTH_DAY_RE)),
    pixel_width: v.pipe(v.number(), v.integer(), v.minValue(1)),
    pixel_height: v.pipe(v.number(), v.integer(), v.minValue(1)),
    is_live_photo: v.optional(v.picklist([0, 1]), 0),
    is_screenshot: v.optional(v.picklist([0, 1]), 0),
    is_favorite: v.optional(v.picklist([0, 1]), 0),
    adjustments_state: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
    burst_id: NullableString,
    can_delete: v.optional(v.picklist([0, 1]), 1),
    lat: NullableNumber,
    lng: NullableNumber,
    geo_cell_key: NullableString,
    place_label: NullableString,
    cloud_sync_tier: v.optional(v.picklist(["none", "thumb_only", "hd_preview"]), "none"),
    r2_thumb_key: nullablePrefixedMediaKey("thumbs/"),
    r2_preview_key: nullablePrefixedMediaKey("previews/"),
    asset_status: v.optional(v.picklist(["active", "deleted", "missing"]), "active"),
    synced_at: v.number(),
  }),
  v.check((p) => {
    if (p.cloud_sync_tier === "none") {
      return p.r2_thumb_key === null && p.r2_preview_key === null;
    }
    if (p.cloud_sync_tier === "thumb_only") {
      return p.r2_thumb_key !== null && p.r2_preview_key === null;
    }
    return p.r2_preview_key !== null;
  }, "Photo r2_thumb_key/r2_preview_key must strictly match cloud_sync_tier"),
);

const VisionSignalItemSchema = v.object({
  photo_id: v.pipe(v.string(), v.minLength(1)),
  vision_version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  aesthetics_score: NullableNumber,
  is_utility: v.optional(v.nullable(v.picklist([0, 1])), null),
  laplacian_512: NullableNumber,
  face_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 0),
  max_face_quality: NullableNumber,
  top_labels_json: NullableString,
  ocr_text: NullableString,
  computed_at: v.number(),
});

const AiAnalysisItemSchema = v.object({
  photo_id: v.pipe(v.string(), v.minLength(1)),
  triage_model: v.pipe(v.string(), v.minLength(1)),
  triage_prompt_ver: v.pipe(v.string(), v.minLength(1)),
  effective_category: v.pipe(v.string(), v.minLength(1)),
  category_probs_json: v.string(),
  blur_prob: v.number(),
  pflaw_prob: NullableNumber,
  qual_score: v.number(),
  triage_at: v.number(),
  caption_zh: NullableString,
  scene_tags_json: NullableString,
  caption_model: NullableString,
  captioned_at: NullableNumber,
});

const FaceItemSchema = v.object({
  id: v.pipe(v.number(), v.integer(), v.minValue(1)),
  photo_id: v.pipe(v.string(), v.minLength(1)),
  person_id: v.optional(v.nullable(v.pipe(v.number(), v.integer(), v.minValue(1))), null),
  bbox_x: v.number(),
  bbox_y: v.number(),
  bbox_w: v.number(),
  bbox_h: v.number(),
  capture_quality: NullableNumber,
});

const SceneItemSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  day_key: v.pipe(v.string(), v.regex(DAY_KEY_RE)),
  seq_index: v.pipe(v.number(), v.integer(), v.minValue(0)),
  start_ts: v.number(),
  end_ts: v.number(),
  center_lat: NullableNumber,
  center_lng: NullableNumber,
  place_label: NullableString,
  scene_title: NullableString,
  story_snippet: NullableString,
  decision_tip: NullableString,
  cover_photo_id: NullableString,
  photo_count: v.pipe(v.number(), v.integer(), v.minValue(0)),
  photo_ids: v.optional(v.array(v.string())),
  photo_ids_mode: v.optional(v.picklist(["replace", "append"]), "replace"),
});

const BurstMemberSchema = v.object({
  photo_id: v.pipe(v.string(), v.minLength(1)),
  rank_order: v.pipe(v.number(), v.integer(), v.minValue(1)),
  choice_prob: NullableNumber,
  rank_score: NullableNumber,
  sharp_score: NullableNumber,
  expr_score: NullableNumber,
  redundant_prob: NullableNumber,
  recommended_keep: v.optional(v.picklist([0, 1]), 0),
});

const BurstClusterItemSchema = v.object({
  id: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  day_key: v.pipe(v.string(), v.regex(DAY_KEY_RE)),
  scene_id: NullableString,
  kind: v.pipe(v.string(), v.minLength(1)),
  start_ts: v.number(),
  span_sec: v.number(),
  photo_count: v.pipe(v.number(), v.integer(), v.minValue(1)),
  distinct_multi: NullableNumber,
  recommended_keep_count: v.optional(v.pipe(v.number(), v.integer(), v.minValue(0)), 1),
  winner_photo_id: NullableString,
  winner_confidence: NullableNumber,
  stage2_model: NullableString,
  cluster_status: v.optional(v.picklist(["pending", "resolved", "skipped"]), "pending"),
  updated_at: v.number(),
  members: v.optional(v.array(BurstMemberSchema)),
  members_mode: v.optional(v.picklist(["replace", "append"]), "replace"),
});

const TriageDecisionItemSchema = v.object({
  photo_id: v.pipe(v.string(), v.minLength(1)),
  decision: v.picklist(["pending", "keep", "stage_delete", "deleted", "protected"]),
  decided_by: v.literal("ai"),
  source_quiz_id: NullableString,
  decided_at: v.number(),
});

const ReconcileSchema = v.object({
  active_face_ids_by_photo: v.optional(
    v.record(v.string(), v.array(v.pipe(v.number(), v.integer(), v.minValue(1)))),
    {},
  ),
  active_scene_ids_by_day: v.optional(v.record(v.string(), v.array(v.string())), {}),
  active_cluster_ids_by_day: v.optional(v.record(v.string(), v.array(v.string())), {}),
});

export const IngestBatchSchema = v.object({
  device_id: v.optional(v.pipe(v.string(), v.minLength(1), v.maxLength(128))),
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
});

export type IngestBatchInput = v.InferOutput<typeof IngestBatchSchema>;

/**
 * Computes the EXACT SQL statement count generated by `handleBridgeIngest` for a validated batch,
 * matching Worker deduplication (`directDirtyPhotoIds`) 1-to-1 so pre-flight checks never disagree.
 */
export function estimateIngestStatements(batch: IngestBatchInput): number {
  let count = 0;
  const directDirty = new Set<string>();

  count += batch.geo_cache.length;
  for (const p of batch.people) {
    count += 1 + (p.cover_face_id !== null ? 1 : 0) + 4;
  }
  count += batch.days.length * 2; // upsert + dirty-mark photos in day

  for (const photo of batch.photos) {
    directDirty.add(photo.local_id);
    count += 3; // 2 old-key replacement enqueues + 1 upsert
    if (photo.r2_thumb_key !== null) count += 1; // policy-stripped enqueue
    if (photo.r2_preview_key !== null) count += 1; // policy-stripped enqueue
  }

  for (const vs of batch.photo_vision_signals) {
    directDirty.add(vs.photo_id);
    count += 1;
  }
  for (const ai of batch.photo_ai_analysis) {
    directDirty.add(ai.photo_id);
    count += 1;
  }
  for (const f of batch.photo_faces) {
    directDirty.add(f.photo_id);
    count += 1;
  }

  for (const sc of batch.scenes) {
    count += 1; // scene upsert
    if (sc.photo_ids_mode !== "append") count += 1; // dirty-mark existing members
    if (sc.photo_ids !== undefined) {
      if (sc.photo_ids_mode === "replace") count += 1; // DELETE scene_photos
      const uniqueIds = new Set(sc.photo_ids);
      count += uniqueIds.size;
      for (const pid of uniqueIds) directDirty.add(pid);
    }
  }

  for (const cl of batch.burst_clusters) {
    count += 1; // cluster upsert
    if (cl.members !== undefined) {
      if (cl.members_mode === "replace") count += 1; // DELETE members
      count += cl.members.length;
    }
  }

  count += batch.triage_decisions.length;

  if (batch.reconcile) {
    count += Object.keys(batch.reconcile.active_face_ids_by_photo).length * 2;
    count += Object.keys(batch.reconcile.active_scene_ids_by_day).length * 2;
    count += Object.keys(batch.reconcile.active_cluster_ids_by_day).length;
  }

  count += directDirty.size;
  if (batch.device_id) count += 1;
  return count;
}
