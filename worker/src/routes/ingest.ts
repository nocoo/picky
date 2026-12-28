import * as v from "valibot";
import { errorJson } from "../errors.ts";
import { drainDirtyMemoryFts } from "../fts-index.ts";
import { drainR2PurgeQueue } from "../r2-purge.ts";
import { IngestBatchSchema, MAX_ATOMIC_STATEMENTS } from "../schemas/ingest-schema.ts";
import type { Env } from "../types.ts";

export { IngestBatchSchema, MAX_ATOMIC_STATEMENTS };

function markPhotoDirtyStmt(
  db: D1Database,
  photoId: string,
  mutationId: string,
  now: number,
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(photo_id) DO UPDATE SET
         mutation_id = excluded.mutation_id,
         updated_at = excluded.updated_at`,
    )
    .bind(photoId, mutationId, now);
}

export async function handleBridgeGetSyncPolicies(env: Env): Promise<Response> {
  const res = await env.DB.prepare("SELECT day_key, sync_policy FROM days").all<{
    day_key: string;
    sync_policy: string;
  }>();
  const policies: Record<string, string> = {};
  for (const row of res.results) {
    policies[row.day_key] = row.sync_policy;
  }
  return Response.json({ policies });
}

export async function handleBridgeIngest(
  request: Request,
  env: Env,
  ctx?: ExecutionContext,
): Promise<Response> {
  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(IngestBatchSchema, rawBody);
  if (!parsed.success) {
    const issue = parsed.issues[0];
    const path = issue?.path?.map((p) => String(p.key)).join(".") ?? "";
    const msg = path ? `${path}: ${issue?.message}` : (issue?.message ?? "Validation error");
    return errorJson("VALIDATION_ERROR", msg, 400);
  }

  const batch = parsed.output;
  const db = env.DB;
  const now = Math.floor(Date.now() / 1000);
  const mutationId = crypto.randomUUID();

  // Tombstone guard: reject attaching any R2 key currently in `r2_purge_queue` so an in-flight
  // async R2 deletion can never delete an object referenced by D1.
  const incomingMediaKeys = new Set<string>();
  for (const photo of batch.photos) {
    if (photo.r2_thumb_key) incomingMediaKeys.add(photo.r2_thumb_key);
    if (photo.r2_preview_key) incomingMediaKeys.add(photo.r2_preview_key);
  }
  if (incomingMediaKeys.size > 0) {
    const conflict = await db
      .prepare(
        "SELECT object_key FROM r2_purge_queue WHERE object_key IN (SELECT value FROM json_each(?)) LIMIT 1",
      )
      .bind(JSON.stringify(Array.from(incomingMediaKeys)))
      .first<{ object_key: string }>();
    if (conflict) {
      return errorJson(
        "KEY_PENDING_PURGE",
        `Media key ${conflict.object_key} is pending R2 purge; publish under a fresh versioned key`,
        409,
      );
    }
  }

  const statements: D1PreparedStatement[] = [];
  const directDirtyPhotoIds = new Set<string>();

  for (const g of batch.geo_cache) {
    statements.push(
      db
        .prepare(
          `INSERT INTO geo_cache (geo_cell_key, lat, lng, country, city, district, poi_name, display_label, resolved_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(geo_cell_key) DO UPDATE SET
             lat = excluded.lat,
             lng = excluded.lng,
             country = excluded.country,
             city = excluded.city,
             district = excluded.district,
             poi_name = excluded.poi_name,
             display_label = excluded.display_label,
             resolved_at = excluded.resolved_at`,
        )
        .bind(
          g.geo_cell_key,
          g.lat,
          g.lng,
          g.country,
          g.city,
          g.district,
          g.poi_name,
          g.display_label,
          g.resolved_at,
        ),
    );
  }

  for (const person of batch.people) {
    statements.push(
      db
        .prepare(
          `INSERT INTO people (id, role_hint, display_name, external_alias, relationship, photo_count, source, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             role_hint = COALESCE(people.role_hint, excluded.role_hint),
             display_name = COALESCE(people.display_name, excluded.display_name),
             external_alias = COALESCE(people.external_alias, excluded.external_alias),
             relationship = COALESCE(people.relationship, excluded.relationship),
             photo_count = excluded.photo_count`,
        )
        .bind(
          person.id,
          person.role_hint,
          person.display_name,
          person.external_alias,
          person.relationship,
          person.photo_count,
          person.source,
          person.created_at,
        ),
    );
  }

  for (const day of batch.days) {
    statements.push(
      db
        .prepare(
          `INSERT INTO days (
             day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
             cities_json, story_title, story_body, key_activities_json, mood_tags_json,
             highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(day_key) DO UPDATE SET
             month_day = excluded.month_day,
             photo_count = excluded.photo_count,
             pending_quiz_count = excluded.pending_quiz_count,
             place_summary = excluded.place_summary,
             cities_json = excluded.cities_json,
             story_title = excluded.story_title,
             story_body = excluded.story_body,
             key_activities_json = excluded.key_activities_json,
             mood_tags_json = excluded.mood_tags_json,
             highlight_ids_json = excluded.highlight_ids_json,
             story_model = excluded.story_model,
             story_tier = excluded.story_tier,
             story_generated_at = excluded.story_generated_at`,
        )
        .bind(
          day.day_key,
          day.month_day,
          day.photo_count,
          day.pending_quiz_count,
          day.sync_policy,
          day.place_summary,
          day.cities_json,
          day.story_title,
          day.story_body,
          day.key_activities_json,
          day.mood_tags_json,
          day.highlight_ids_json,
          day.story_model,
          day.story_tier,
          day.story_generated_at,
          day.triage_status,
          day.reviewed_at,
        ),
    );
  }

  for (const photo of batch.photos) {
    directDirtyPhotoIds.add(photo.local_id);

    statements.push(
      db
        .prepare(
          `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
           SELECT p.r2_thumb_key, ?, ?, NULL
           FROM photos p
           WHERE p.local_id = ?
             AND p.r2_thumb_key IS NOT NULL
             AND p.r2_thumb_key IS NOT (
               CASE (SELECT sync_policy FROM days WHERE day_key = ?)
                 WHEN 'none' THEN NULL
                 ELSE ?
               END
             )
           ON CONFLICT(object_key) DO UPDATE SET
             mutation_id = excluded.mutation_id,
             queued_at = excluded.queued_at,
             purged_at = NULL`,
        )
        .bind(mutationId, now, photo.local_id, photo.day_key, photo.r2_thumb_key),
    );

    statements.push(
      db
        .prepare(
          `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
           SELECT p.r2_preview_key, ?, ?, NULL
           FROM photos p
           WHERE p.local_id = ?
             AND p.r2_preview_key IS NOT NULL
             AND p.r2_preview_key IS NOT (
               CASE (SELECT sync_policy FROM days WHERE day_key = ?)
                 WHEN 'none' THEN NULL
                 WHEN 'thumb_only' THEN NULL
                 ELSE ?
               END
             )
           ON CONFLICT(object_key) DO UPDATE SET
             mutation_id = excluded.mutation_id,
             queued_at = excluded.queued_at,
             purged_at = NULL`,
        )
        .bind(mutationId, now, photo.local_id, photo.day_key, photo.r2_preview_key),
    );

    if (photo.r2_thumb_key !== null) {
      statements.push(
        db
          .prepare(
            `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
             SELECT ?, ?, ?, NULL WHERE (SELECT sync_policy FROM days WHERE day_key = ?) = 'none'
             ON CONFLICT(object_key) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               queued_at = excluded.queued_at,
               purged_at = NULL`,
          )
          .bind(photo.r2_thumb_key, mutationId, now, photo.day_key),
      );
    }
    if (photo.r2_preview_key !== null) {
      statements.push(
        db
          .prepare(
            `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
             SELECT ?, ?, ?, NULL WHERE (SELECT sync_policy FROM days WHERE day_key = ?) IN ('none', 'thumb_only')
             ON CONFLICT(object_key) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               queued_at = excluded.queued_at,
               purged_at = NULL`,
          )
          .bind(photo.r2_preview_key, mutationId, now, photo.day_key),
      );
    }

    statements.push(
      db
        .prepare(
          `INSERT INTO photos (
             local_id, cloud_id, asset_hash, filename, uti, orig_bytes, creation_ts,
             capture_tz_offset, day_key, month_day, pixel_width, pixel_height,
             is_live_photo, is_screenshot, is_favorite, adjustments_state, burst_id,
             can_delete, lat, lng, geo_cell_key, place_label, cloud_sync_tier,
             r2_thumb_key, r2_preview_key, asset_status, synced_at
           )
           VALUES (
             ?, ?, ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             ?, ?, ?, ?, ?,
             CASE (SELECT sync_policy FROM days WHERE day_key = ?)
               WHEN 'none' THEN 'none'
               WHEN 'thumb_only' THEN CASE WHEN ? = 'none' OR ? IS NULL THEN 'none' ELSE 'thumb_only' END
               ELSE ?
             END,
             CASE (SELECT sync_policy FROM days WHERE day_key = ?)
               WHEN 'none' THEN NULL
               ELSE ?
             END,
             CASE (SELECT sync_policy FROM days WHERE day_key = ?)
               WHEN 'none' THEN NULL
               WHEN 'thumb_only' THEN NULL
               ELSE ?
             END,
             ?, ?
           )
           ON CONFLICT(local_id) DO UPDATE SET
             cloud_id = excluded.cloud_id,
             asset_hash = excluded.asset_hash,
             filename = excluded.filename,
             uti = excluded.uti,
             orig_bytes = excluded.orig_bytes,
             creation_ts = excluded.creation_ts,
             capture_tz_offset = excluded.capture_tz_offset,
             day_key = excluded.day_key,
             month_day = excluded.month_day,
             pixel_width = excluded.pixel_width,
             pixel_height = excluded.pixel_height,
             is_live_photo = excluded.is_live_photo,
             is_screenshot = excluded.is_screenshot,
             is_favorite = excluded.is_favorite,
             adjustments_state = excluded.adjustments_state,
             burst_id = excluded.burst_id,
             can_delete = excluded.can_delete,
             lat = excluded.lat,
             lng = excluded.lng,
             geo_cell_key = excluded.geo_cell_key,
             place_label = excluded.place_label,
             cloud_sync_tier = excluded.cloud_sync_tier,
             r2_thumb_key = excluded.r2_thumb_key,
             r2_preview_key = excluded.r2_preview_key,
             asset_status = excluded.asset_status,
             synced_at = excluded.synced_at`,
        )
        .bind(
          photo.local_id,
          photo.cloud_id,
          photo.asset_hash,
          photo.filename,
          photo.uti,
          photo.orig_bytes,
          photo.creation_ts,
          photo.capture_tz_offset,
          photo.day_key,
          photo.month_day,
          photo.pixel_width,
          photo.pixel_height,
          photo.is_live_photo,
          photo.is_screenshot,
          photo.is_favorite,
          photo.adjustments_state,
          photo.burst_id,
          photo.can_delete,
          photo.lat,
          photo.lng,
          photo.geo_cell_key,
          photo.place_label,
          photo.day_key,
          photo.cloud_sync_tier,
          photo.r2_thumb_key,
          photo.cloud_sync_tier,
          photo.day_key,
          photo.r2_thumb_key,
          photo.day_key,
          photo.r2_preview_key,
          photo.asset_status,
          photo.synced_at,
        ),
    );
  }

  for (const vs of batch.photo_vision_signals) {
    directDirtyPhotoIds.add(vs.photo_id);
    statements.push(
      db
        .prepare(
          `INSERT INTO photo_vision_signals (
             photo_id, vision_version, aesthetics_score, is_utility, laplacian_512,
             face_count, max_face_quality, top_labels_json, ocr_text, computed_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(photo_id) DO UPDATE SET
             vision_version = excluded.vision_version,
             aesthetics_score = excluded.aesthetics_score,
             is_utility = excluded.is_utility,
             laplacian_512 = excluded.laplacian_512,
             face_count = excluded.face_count,
             max_face_quality = excluded.max_face_quality,
             top_labels_json = excluded.top_labels_json,
             ocr_text = excluded.ocr_text,
             computed_at = excluded.computed_at`,
        )
        .bind(
          vs.photo_id,
          vs.vision_version,
          vs.aesthetics_score,
          vs.is_utility,
          vs.laplacian_512,
          vs.face_count,
          vs.max_face_quality,
          vs.top_labels_json,
          vs.ocr_text,
          vs.computed_at,
        ),
    );
  }

  for (const ai of batch.photo_ai_analysis) {
    directDirtyPhotoIds.add(ai.photo_id);
    statements.push(
      db
        .prepare(
          `INSERT INTO photo_ai_analysis (
             photo_id, triage_model, triage_prompt_ver, effective_category, category_probs_json,
             blur_prob, pflaw_prob, qual_score, triage_at, caption_zh, scene_tags_json,
             caption_model, captioned_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(photo_id) DO UPDATE SET
             triage_model = excluded.triage_model,
             triage_prompt_ver = excluded.triage_prompt_ver,
             effective_category = excluded.effective_category,
             category_probs_json = excluded.category_probs_json,
             blur_prob = excluded.blur_prob,
             pflaw_prob = excluded.pflaw_prob,
             qual_score = excluded.qual_score,
             triage_at = excluded.triage_at,
             caption_zh = excluded.caption_zh,
             scene_tags_json = excluded.scene_tags_json,
             caption_model = excluded.caption_model,
             captioned_at = excluded.captioned_at`,
        )
        .bind(
          ai.photo_id,
          ai.triage_model,
          ai.triage_prompt_ver,
          ai.effective_category,
          ai.category_probs_json,
          ai.blur_prob,
          ai.pflaw_prob,
          ai.qual_score,
          ai.triage_at,
          ai.caption_zh,
          ai.scene_tags_json,
          ai.caption_model,
          ai.captioned_at,
        ),
    );
  }

  for (const face of batch.photo_faces) {
    directDirtyPhotoIds.add(face.photo_id);
    statements.push(
      db
        .prepare(
          `INSERT INTO photo_faces (id, photo_id, person_id, bbox_x, bbox_y, bbox_w, bbox_h, capture_quality)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             photo_id = excluded.photo_id,
             person_id = excluded.person_id,
             bbox_x = excluded.bbox_x,
             bbox_y = excluded.bbox_y,
             bbox_w = excluded.bbox_w,
             bbox_h = excluded.bbox_h,
             capture_quality = excluded.capture_quality`,
        )
        .bind(
          face.id,
          face.photo_id,
          face.person_id,
          face.bbox_x,
          face.bbox_y,
          face.bbox_w,
          face.bbox_h,
          face.capture_quality,
        ),
    );
  }

  for (const person of batch.people) {
    if (person.cover_face_id !== null) {
      statements.push(
        db
          .prepare("UPDATE people SET cover_face_id = COALESCE(cover_face_id, ?) WHERE id = ?")
          .bind(person.cover_face_id, person.id),
      );
    }
  }

  for (const scene of batch.scenes) {
    if (scene.photo_ids_mode !== "append") {
      statements.push(
        db
          .prepare(
            `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
             SELECT DISTINCT photo_id, ?, ? FROM scene_photos WHERE scene_id = ?
             ON CONFLICT(photo_id) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               updated_at = excluded.updated_at`,
          )
          .bind(mutationId, now, scene.id),
      );
    }

    statements.push(
      db
        .prepare(
          `INSERT INTO scenes (
             id, day_key, seq_index, start_ts, end_ts, center_lat, center_lng,
             place_label, scene_title, story_snippet, decision_tip, cover_photo_id, photo_count
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             day_key = excluded.day_key,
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
             photo_count = excluded.photo_count`,
        )
        .bind(
          scene.id,
          scene.day_key,
          scene.seq_index,
          scene.start_ts,
          scene.end_ts,
          scene.center_lat,
          scene.center_lng,
          scene.place_label,
          scene.scene_title,
          scene.story_snippet,
          scene.decision_tip,
          scene.cover_photo_id,
          scene.photo_count,
        ),
    );

    if (scene.photo_ids !== undefined) {
      if (scene.photo_ids_mode === "replace") {
        statements.push(db.prepare("DELETE FROM scene_photos WHERE scene_id = ?").bind(scene.id));
      }
      for (const photoId of new Set(scene.photo_ids)) {
        directDirtyPhotoIds.add(photoId);
        statements.push(
          db
            .prepare("INSERT OR IGNORE INTO scene_photos (scene_id, photo_id) VALUES (?, ?)")
            .bind(scene.id, photoId),
        );
      }
    }
  }

  for (const cluster of batch.burst_clusters) {
    statements.push(
      db
        .prepare(
          `INSERT INTO burst_clusters (
             id, day_key, scene_id, kind, start_ts, span_sec, photo_count, distinct_multi,
             recommended_keep_count, winner_photo_id, winner_confidence, stage2_model,
             cluster_status, updated_at
           )
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             day_key = excluded.day_key,
             scene_id = excluded.scene_id,
             kind = excluded.kind,
             start_ts = excluded.start_ts,
             span_sec = excluded.span_sec,
             photo_count = excluded.photo_count,
             distinct_multi = excluded.distinct_multi,
             recommended_keep_count = excluded.recommended_keep_count,
             winner_photo_id = excluded.winner_photo_id,
             winner_confidence = excluded.winner_confidence,
             stage2_model = excluded.stage2_model,
             cluster_status = CASE
               WHEN burst_clusters.cluster_status = 'resolved' THEN 'resolved'
               ELSE excluded.cluster_status
             END,
             updated_at = excluded.updated_at`,
        )
        .bind(
          cluster.id,
          cluster.day_key,
          cluster.scene_id,
          cluster.kind,
          cluster.start_ts,
          cluster.span_sec,
          cluster.photo_count,
          cluster.distinct_multi,
          cluster.recommended_keep_count,
          cluster.winner_photo_id,
          cluster.winner_confidence,
          cluster.stage2_model,
          cluster.cluster_status,
          cluster.updated_at,
        ),
    );
    if (cluster.members !== undefined) {
      if (cluster.members_mode === "replace") {
        statements.push(
          db.prepare("DELETE FROM burst_cluster_members WHERE cluster_id = ?").bind(cluster.id),
        );
      }
      for (const m of cluster.members) {
        statements.push(
          db
            .prepare(
              `INSERT OR REPLACE INTO burst_cluster_members (
                 cluster_id, photo_id, rank_order, choice_prob, rank_score,
                 sharp_score, expr_score, redundant_prob, recommended_keep
               )
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .bind(
              cluster.id,
              m.photo_id,
              m.rank_order,
              m.choice_prob,
              m.rank_score,
              m.sharp_score,
              m.expr_score,
              m.redundant_prob,
              m.recommended_keep,
            ),
        );
      }
    }
  }

  for (const td of batch.triage_decisions) {
    statements.push(
      db
        .prepare(
          `INSERT INTO triage_decisions (photo_id, decision, decided_by, source_quiz_id, decided_at)
           VALUES (?, ?, 'ai', ?, ?)
           ON CONFLICT(photo_id) DO UPDATE SET
             decision = excluded.decision,
             source_quiz_id = excluded.source_quiz_id,
             decided_at = excluded.decided_at
           WHERE triage_decisions.decided_by != 'user'
             AND excluded.decided_at >= triage_decisions.decided_at`,
        )
        .bind(td.photo_id, td.decision, td.source_quiz_id, td.decided_at),
    );
  }

  // Fixed-parameter json_each(?) reconciliation (never exceeds Cloudflare D1's 100-param limit)
  if (batch.reconcile) {
    for (const [photoId, keepFaceIds] of Object.entries(batch.reconcile.active_face_ids_by_photo)) {
      const keepJson = JSON.stringify(keepFaceIds);
      statements.push(
        db
          .prepare(
            `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
             SELECT DISTINCT photo_id, ?, ? FROM photo_faces
             WHERE photo_id = ? AND id NOT IN (SELECT value FROM json_each(?))
             ON CONFLICT(photo_id) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               updated_at = excluded.updated_at`,
          )
          .bind(mutationId, now, photoId, keepJson),
        db
          .prepare(
            "DELETE FROM photo_faces WHERE photo_id = ? AND id NOT IN (SELECT value FROM json_each(?))",
          )
          .bind(photoId, keepJson),
      );
    }

    for (const [dayKey, keepSceneIds] of Object.entries(batch.reconcile.active_scene_ids_by_day)) {
      const keepJson = JSON.stringify(keepSceneIds);
      statements.push(
        db
          .prepare(
            `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
             SELECT DISTINCT sp.photo_id, ?, ? FROM scene_photos sp
             JOIN scenes s ON s.id = sp.scene_id
             WHERE s.day_key = ? AND s.id NOT IN (SELECT value FROM json_each(?))
             ON CONFLICT(photo_id) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               updated_at = excluded.updated_at`,
          )
          .bind(mutationId, now, dayKey, keepJson),
        db
          .prepare(
            "DELETE FROM scenes WHERE day_key = ? AND id NOT IN (SELECT value FROM json_each(?))",
          )
          .bind(dayKey, keepJson),
      );
    }

    for (const [dayKey, keepClusterIds] of Object.entries(
      batch.reconcile.active_cluster_ids_by_day,
    )) {
      const keepJson = JSON.stringify(keepClusterIds);
      statements.push(
        db
          .prepare(
            "DELETE FROM burst_clusters WHERE day_key = ? AND id NOT IN (SELECT value FROM json_each(?))",
          )
          .bind(dayKey, keepJson),
      );
    }
  }

  for (const photoId of directDirtyPhotoIds) {
    statements.push(markPhotoDirtyStmt(db, photoId, mutationId, now));
  }
  for (const day of batch.days) {
    statements.push(
      db
        .prepare(
          `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
           SELECT local_id, ?, ? FROM photos WHERE day_key = ?
           ON CONFLICT(photo_id) DO UPDATE SET
             mutation_id = excluded.mutation_id,
             updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, day.day_key),
    );
  }
  for (const person of batch.people) {
    const placeholder = `{{p:${person.id}}}`;
    statements.push(
      db
        .prepare(
          `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
           SELECT DISTINCT photo_id, ?, ? FROM photo_faces WHERE person_id = ?
           ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, person.id),
      db
        .prepare(
          `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
           SELECT DISTINCT photo_id, ?, ? FROM photo_ai_analysis
           WHERE INSTR(COALESCE(caption_zh, ''), ?) > 0 OR INSTR(COALESCE(scene_tags_json, ''), ?) > 0
           ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, placeholder, placeholder),
      db
        .prepare(
          `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
           SELECT DISTINCT p.local_id, ?, ? FROM photos p
           JOIN days d ON d.day_key = p.day_key
           WHERE INSTR(COALESCE(d.story_title, ''), ?) > 0 OR INSTR(COALESCE(d.story_body, ''), ?) > 0
           ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, placeholder, placeholder),
      db
        .prepare(
          `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
           SELECT DISTINCT sp.photo_id, ?, ? FROM scene_photos sp
           JOIN scenes s ON s.id = sp.scene_id
           WHERE INSTR(COALESCE(s.scene_title, ''), ?) > 0 OR INSTR(COALESCE(s.story_snippet, ''), ?) > 0
           ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id, updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, placeholder, placeholder),
    );
  }

  if (batch.device_id) {
    statements.push(
      db
        .prepare("UPDATE bridge_devices SET last_seen_at = ? WHERE device_id = ?")
        .bind(now, batch.device_id),
    );
  }

  if (statements.length > MAX_ATOMIC_STATEMENTS) {
    return errorJson(
      "PAYLOAD_TOO_LARGE",
      `Batch generates ${statements.length} SQL statements (limit ${MAX_ATOMIC_STATEMENTS}); split into smaller batches`,
      413,
    );
  }

  if (statements.length > 0) {
    try {
      await db.batch(statements);
    } catch (err) {
      const message = err instanceof Error ? err.message : "Database ingest failed";
      if (message.includes("KEY_PENDING_PURGE")) {
        return errorJson(
          "KEY_PENDING_PURGE",
          "One or more media keys were tombstoned by a concurrent purge; publish under a fresh versioned key",
          409,
        );
      }
      return errorJson("INGEST_ERROR", message, 409);
    }
  }

  let ftsResult: { indexed: number; remaining: number };
  try {
    ftsResult = await drainDirtyMemoryFts(db);
  } catch (err) {
    const message = err instanceof Error ? err.message : "FTS index rebuild failed";
    return errorJson("FTS_SYNC_ERROR", message, 500);
  }

  if (ftsResult.remaining > 0 && ctx) {
    ctx.waitUntil(drainDirtyMemoryFts(db, 100).catch(() => {}));
  }

  const purge = await drainR2PurgeQueue(db, env.MEDIA);
  if (purge.failed) {
    return Response.json(
      {
        error: {
          code: "R2_PURGE_ERROR",
          message:
            "Ingest committed, but pending R2 media purge failed and remains queued for retry",
        },
        ok: false,
        counts: {
          photos: batch.photos.length,
          ftsIndexed: ftsResult.indexed,
          ftsRemaining: ftsResult.remaining,
          purgedR2Keys: purge.purgedCount,
          pendingR2PurgeKeys: purge.remainingCount,
        },
        pendingPurgeKeys: purge.pendingKeys,
      },
      { status: 502 },
    );
  }

  if (purge.remainingCount > 0 && ctx) {
    ctx.waitUntil(drainR2PurgeQueue(db, env.MEDIA, 200).catch(() => {}));
  }

  return Response.json({
    ok: true,
    counts: {
      geoCache: batch.geo_cache.length,
      people: batch.people.length,
      days: batch.days.length,
      photos: batch.photos.length,
      visionSignals: batch.photo_vision_signals.length,
      aiAnalysis: batch.photo_ai_analysis.length,
      faces: batch.photo_faces.length,
      scenes: batch.scenes.length,
      clusters: batch.burst_clusters.length,
      decisions: batch.triage_decisions.length,
      ftsIndexed: ftsResult.indexed,
      ftsRemaining: ftsResult.remaining,
      purgedR2Keys: purge.purgedCount,
      remainingR2PurgeKeys: purge.remainingCount,
    },
  });
}
