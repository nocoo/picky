import * as v from "valibot";
import { errorJson } from "../errors.ts";
import { drainDirtyMemoryFts } from "../fts-index.ts";
import { drainR2PurgeQueue } from "../r2-purge.ts";
import {
  IngestBatchSchema,
  MAX_ATOMIC_STATEMENTS,
  MAX_CLUSTER_MEMBERS,
  MAX_D1_PARAM_BYTES,
  buildClusterClaimSpecs,
  buildClusterReqPhotosById,
  estimateMaxIngestParamBytes,
} from "../schemas/ingest-schema.ts";
import type { Env } from "../types.ts";
import {
  SQL_AI_ANALYSIS_UPSERT_CONFLICT_WHERE,
  SQL_DAY_PENDING_ACTIVE_CLUSTERS,
  SQL_IS_NOT_PROTECTED,
  buildDayStatusSql,
} from "./curation.ts";

export { IngestBatchSchema, MAX_ATOMIC_STATEMENTS };

/**
 * Monotonic per-(library, day, scope) watermark check with safe inheritance of pre-0009 legacy
 * unowned ('') watermarks until this library's own watermark reaches or exceeds the legacy floor.
 * Bind order after `dayExpr`: [snapAt, watermarkLibScope, watermarkLibScope].
 */
function dayWatermarkAllowsSql(scope: "scenes" | "clusters", dayExpr: string): string {
  return `NOT EXISTS (
    SELECT 1 FROM ingest_day_watermarks w
    WHERE w.day_key = ${dayExpr}
      AND w.scope = '${scope}'
      AND w.snapshot_at > ?
      AND (
        w.library_id = ?
        OR (
          w.library_id = ''
          AND NOT EXISTS (
            SELECT 1 FROM ingest_day_watermarks own
            WHERE own.library_id = ?
              AND own.day_key = w.day_key
              AND own.scope = w.scope
              AND own.snapshot_at >= w.snapshot_at
          )
        )
      )
  )`;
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
  // P2-1 (R18): Enforce Cloudflare D1 single-parameter UTF-8 byte ceiling BEFORE the very first
  // D1 query so oversized multi-scene JSON payloads reject deterministically with 413!
  const maxParamBytes = estimateMaxIngestParamBytes(batch);
  if (maxParamBytes > MAX_D1_PARAM_BYTES) {
    return errorJson(
      "PAYLOAD_TOO_LARGE",
      `Batch serialized D1 parameter reaches ${maxParamBytes} UTF-8 bytes (limit ${MAX_D1_PARAM_BYTES}); split into smaller batches`,
      413,
    );
  }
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

  // P2-3: Enforce unified MAX_CLUSTER_MEMBERS capacity across replace & append operations so no
  // cluster can exceed the atomic triage submission limit (200 editable members).
  const appendClusterIds = new Set<string>();
  const replacedInBatch = new Set<string>();
  for (const cluster of batch.burst_clusters) {
    if (cluster.members === undefined) continue;
    if (cluster.members_mode === "replace") {
      replacedInBatch.add(cluster.id);
    } else if (!replacedInBatch.has(cluster.id)) {
      appendClusterIds.add(cluster.id);
    }
  }
  const existingClusterMembers = new Map<string, Set<string>>();
  if (appendClusterIds.size > 0) {
    const existingMembersRes = await db
      .prepare(
        `SELECT cluster_id, photo_id
         FROM burst_cluster_members
         WHERE cluster_id IN (SELECT value FROM json_each(?))`,
      )
      .bind(JSON.stringify(Array.from(appendClusterIds)))
      .all<{ cluster_id: string; photo_id: string }>();
    for (const row of existingMembersRes.results) {
      const set = existingClusterMembers.get(row.cluster_id) ?? new Set<string>();
      set.add(row.photo_id);
      existingClusterMembers.set(row.cluster_id, set);
    }
  }
  const projectedClusterMembers = new Map<string, Set<string>>();
  for (const cluster of batch.burst_clusters) {
    if (cluster.members === undefined) continue;
    let memberSet: Set<string>;
    if (cluster.members_mode === "replace") {
      memberSet = new Set<string>();
    } else {
      memberSet =
        projectedClusterMembers.get(cluster.id) ??
        new Set<string>(existingClusterMembers.get(cluster.id) ?? []);
    }
    for (const m of cluster.members) {
      memberSet.add(m.photo_id);
    }
    projectedClusterMembers.set(cluster.id, memberSet);
    if (memberSet.size > MAX_CLUSTER_MEMBERS) {
      return errorJson(
        "CLUSTER_MEMBER_LIMIT_EXCEEDED",
        `Burst cluster ${cluster.id} would exceed the maximum of ${MAX_CLUSTER_MEMBERS} members (${memberSet.size})`,
        400,
      );
    }
  }

  // P1-4: Collect EVERY photo_id touched anywhere in this ingest batch (photos, AI analysis,
  // vision signals, faces, scenes, burst clusters, triage decisions, face reconcile) so unknown
  // origins or cross-library auxiliary-only batches can NEVER mutate photos owned by another library!
  const allTouchedPhotoIdSet = new Set<string>();
  for (const p of batch.photos) allTouchedPhotoIdSet.add(p.local_id);
  for (const vs of batch.photo_vision_signals) allTouchedPhotoIdSet.add(vs.photo_id);
  for (const ai of batch.photo_ai_analysis) allTouchedPhotoIdSet.add(ai.photo_id);
  for (const f of batch.photo_faces) allTouchedPhotoIdSet.add(f.photo_id);
  for (const sc of batch.scenes) {
    if (sc.cover_photo_id !== null) allTouchedPhotoIdSet.add(sc.cover_photo_id);
    if (sc.photo_ids !== undefined) {
      for (const pid of sc.photo_ids) allTouchedPhotoIdSet.add(pid);
    }
  }
  for (const cl of batch.burst_clusters) {
    if (cl.winner_photo_id !== null) allTouchedPhotoIdSet.add(cl.winner_photo_id);
    if (cl.members !== undefined) {
      for (const m of cl.members) allTouchedPhotoIdSet.add(m.photo_id);
    }
    if (cl.required_photo_ids !== undefined) {
      for (const pid of cl.required_photo_ids) allTouchedPhotoIdSet.add(pid);
    }
  }
  for (const td of batch.triage_decisions) allTouchedPhotoIdSet.add(td.photo_id);
  if (batch.reconcile) {
    for (const pid of Object.keys(batch.reconcile.active_face_ids_by_photo)) {
      allTouchedPhotoIdSet.add(pid);
    }
  }
  const allTouchedPhotoIds = Array.from(allTouchedPhotoIdSet);
  // P2-3: Include non-null cluster.scene_id references alongside batch.scenes so a cluster in
  // Library B can NEVER link to a scene owned by Library A!
  const checkedSceneIdSet = new Set<string>(batch.scenes.map((s) => s.id));
  for (const cl of batch.burst_clusters) {
    if (cl.scene_id !== null) checkedSceneIdSet.add(cl.scene_id);
  }
  const checkedSceneIds = Array.from(checkedSceneIdSet);
  const touchedClusterIds = Array.from(new Set(batch.burst_clusters.map((c) => c.id)));
  const batchSnapshotAt: number | null =
    typeof batch.snapshot_at === "number" ? batch.snapshot_at : null;

  // P2-1: Resolve source Apple Photos library identity STRICTLY from explicit caller identity
  // (`batch.library_id` or `batch.device_id` -> `bridge_device_libraries`). NEVER infer authority
  // from "there is only 1 library in bridge_device_libraries" so unknown-origin historical exports
  // can NEVER modify already-owned photos, scenes, or clusters even in single-library setups!
  let effectiveLibraryId: string | null = batch.library_id ?? null;
  if (!effectiveLibraryId && batch.device_id) {
    const devLib = await db
      .prepare("SELECT library_id FROM bridge_device_libraries WHERE device_id = ?")
      .bind(batch.device_id)
      .first<{ library_id: string }>();
    effectiveLibraryId = devLib?.library_id ?? null;
  }

  // P1-2 + P1-4 + P2-1: Pre-check ownership across ALL touched photos, scenes, and burst clusters
  // (including existing stored members of touched scenes/clusters!) before mutating ANY table.
  // Also enforced atomically inside db.batch() via 0009/0011 immutable-owner triggers!
  if (allTouchedPhotoIds.length > 0) {
    const touchedJson = JSON.stringify(allTouchedPhotoIds);
    if (effectiveLibraryId !== null) {
      const ownerConflict = await db
        .prepare(
          `SELECT photo_id, library_id
           FROM photo_source_libraries
           WHERE photo_id IN (SELECT value FROM json_each(?))
             AND library_id != ?
           LIMIT 1`,
        )
        .bind(touchedJson, effectiveLibraryId)
        .first<{ photo_id: string; library_id: string }>();
      if (ownerConflict) {
        return errorJson(
          "LIBRARY_MISMATCH",
          `Photo ${ownerConflict.photo_id} is owned by Apple Photos library ${ownerConflict.library_id}; refusing ingest from ${effectiveLibraryId}`,
          409,
        );
      }
    } else {
      const ownedConflict = await db
        .prepare(
          `SELECT photo_id, library_id
           FROM photo_source_libraries
           WHERE photo_id IN (SELECT value FROM json_each(?))
           LIMIT 1`,
        )
        .bind(touchedJson)
        .first<{ photo_id: string; library_id: string }>();
      if (ownedConflict) {
        return errorJson(
          "LIBRARY_MISMATCH",
          `Photo ${ownedConflict.photo_id} is owned by Apple Photos library ${ownedConflict.library_id}; refusing unknown-origin ingest without matching library_id`,
          409,
        );
      }
    }
  }

  const watermarkLibScope = effectiveLibraryId ?? "";
  // P1-1 (R13): When a known library calls ingest, auxiliary photo writes (vision, AI analysis,
  // faces, triage decisions, face reconcile, delete side-effects) MUST ONLY mutate photos owned
  // by this library (already in photo_source_libraries OR claimed by an accepted batch.photos row
  // earlier in this same db.batch() transaction), preventing cross-library pollution of unowned photos!
  const photoOwnedByCallerSql = (photoIdExpr: string): string =>
    effectiveLibraryId !== null
      ? `EXISTS (SELECT 1 FROM photo_source_libraries psl WHERE psl.photo_id = ${photoIdExpr} AND psl.library_id = ?)`
      : "1 = 1";
  const callerLibBind: string[] = effectiveLibraryId !== null ? [effectiveLibraryId] : [];

  if (checkedSceneIds.length > 0) {
    const sceneIdsJson = JSON.stringify(checkedSceneIds);
    if (effectiveLibraryId !== null) {
      const sceneConflict = await db
        .prepare(
          `SELECT scene_id, library_id FROM (
             SELECT scene_id, library_id FROM scene_source_libraries
             WHERE scene_id IN (SELECT value FROM json_each(?)) AND library_id != ?
             UNION ALL
             SELECT sp.scene_id, psl.library_id
             FROM scene_photos sp
             JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
             WHERE sp.scene_id IN (SELECT value FROM json_each(?)) AND psl.library_id != ?
           ) LIMIT 1`,
        )
        .bind(sceneIdsJson, effectiveLibraryId, sceneIdsJson, effectiveLibraryId)
        .first<{ scene_id: string; library_id: string }>();
      if (sceneConflict) {
        return errorJson(
          "LIBRARY_MISMATCH",
          `Scene ${sceneConflict.scene_id} is owned by Apple Photos library ${sceneConflict.library_id}; refusing ingest from ${effectiveLibraryId}`,
          409,
        );
      }
    } else {
      const ownedSceneConflict = await db
        .prepare(
          `SELECT scene_id, library_id FROM (
             SELECT scene_id, library_id FROM scene_source_libraries
             WHERE scene_id IN (SELECT value FROM json_each(?))
             UNION ALL
             SELECT sp.scene_id, psl.library_id
             FROM scene_photos sp
             JOIN photo_source_libraries psl ON psl.photo_id = sp.photo_id
             WHERE sp.scene_id IN (SELECT value FROM json_each(?))
           ) LIMIT 1`,
        )
        .bind(sceneIdsJson, sceneIdsJson)
        .first<{ scene_id: string; library_id: string }>();
      if (ownedSceneConflict) {
        return errorJson(
          "LIBRARY_MISMATCH",
          `Scene ${ownedSceneConflict.scene_id} is owned by Apple Photos library ${ownedSceneConflict.library_id}; refusing unknown-origin ingest`,
          409,
        );
      }
    }
  }

  // P2-4: Reject face ID ownership conflicts across photos/libraries BEFORE mutating any table
  // (also enforced atomically inside db.batch() by 0012 trigger trg_photo_faces_immutable_photo).
  if (batch.photo_faces.length > 0) {
    const facePairsJson = JSON.stringify(
      batch.photo_faces.map((f) => ({ id: f.id, pid: f.photo_id })),
    );
    const faceConflict = await db
      .prepare(
        `SELECT pf.id AS face_id, pf.photo_id AS existing_photo_id,
                psl.library_id AS existing_library_id
         FROM json_each(?) j
         JOIN photo_faces pf ON pf.id = CAST(json_extract(j.value, '$.id') AS INTEGER)
         LEFT JOIN photo_source_libraries psl ON psl.photo_id = pf.photo_id
         WHERE pf.photo_id != json_extract(j.value, '$.pid')
         LIMIT 1`,
      )
      .bind(facePairsJson)
      .first<{ face_id: number; existing_photo_id: string; existing_library_id: string | null }>();
    if (faceConflict) {
      const isCrossLib =
        faceConflict.existing_library_id !== null &&
        faceConflict.existing_library_id !== effectiveLibraryId;
      return errorJson(
        isCrossLib ? "LIBRARY_MISMATCH" : "FACE_OWNER_CONFLICT",
        `Face #${faceConflict.face_id} already belongs to photo ${faceConflict.existing_photo_id}; refusing reassignment`,
        409,
      );
    }
  }

  if (touchedClusterIds.length > 0) {
    const clusterIdsJson = JSON.stringify(touchedClusterIds);
    if (effectiveLibraryId !== null) {
      const clusterConflict = await db
        .prepare(
          `SELECT cluster_id, library_id FROM (
             SELECT cluster_id, library_id FROM cluster_source_libraries
             WHERE cluster_id IN (SELECT value FROM json_each(?)) AND library_id != ?
             UNION ALL
             SELECT m.cluster_id, psl.library_id
             FROM burst_cluster_members m
             JOIN photo_source_libraries psl ON psl.photo_id = m.photo_id
             WHERE m.cluster_id IN (SELECT value FROM json_each(?)) AND psl.library_id != ?
           ) LIMIT 1`,
        )
        .bind(clusterIdsJson, effectiveLibraryId, clusterIdsJson, effectiveLibraryId)
        .first<{ cluster_id: string; library_id: string }>();
      if (clusterConflict) {
        return errorJson(
          "LIBRARY_MISMATCH",
          `Burst cluster ${clusterConflict.cluster_id} is owned by Apple Photos library ${clusterConflict.library_id}; refusing ingest from ${effectiveLibraryId}`,
          409,
        );
      }
    } else {
      const ownedClusterConflict = await db
        .prepare(
          `SELECT cluster_id, library_id FROM (
             SELECT cluster_id, library_id FROM cluster_source_libraries
             WHERE cluster_id IN (SELECT value FROM json_each(?))
             UNION ALL
             SELECT m.cluster_id, psl.library_id
             FROM burst_cluster_members m
             JOIN photo_source_libraries psl ON psl.photo_id = m.photo_id
             WHERE m.cluster_id IN (SELECT value FROM json_each(?))
           ) LIMIT 1`,
        )
        .bind(clusterIdsJson, clusterIdsJson)
        .first<{ cluster_id: string; library_id: string }>();
      if (ownedClusterConflict) {
        return errorJson(
          "LIBRARY_MISMATCH",
          `Burst cluster ${ownedClusterConflict.cluster_id} is owned by Apple Photos library ${ownedClusterConflict.library_id}; refusing unknown-origin ingest`,
          409,
        );
      }
    }
  }

  // P1-1 (R14): Require a trusted Apple Photos library identity (`library_id` or registered
  // `device_id` -> `bridge_device_libraries`) for ALL auxiliary, classification, triage, scene,
  // cluster, face, cover-face, and reconcile ingests so unknown-origin callers can NEVER downgrade
  // `document` protection, write `stage_delete`, or advance AI/day watermarks on unowned photos!
  const hasNonEmptyReconcile =
    batch.reconcile !== undefined &&
    (Object.keys(batch.reconcile.active_face_ids_by_photo).length > 0 ||
      Object.keys(batch.reconcile.active_scene_ids_by_day).length > 0 ||
      Object.keys(batch.reconcile.active_cluster_ids_by_day).length > 0);
  const hasPersonCoverFace = batch.people.some((p) => p.cover_face_id !== null);
  if (
    effectiveLibraryId === null &&
    (batch.photo_vision_signals.length > 0 ||
      batch.photo_ai_analysis.length > 0 ||
      batch.photo_faces.length > 0 ||
      batch.scenes.length > 0 ||
      batch.burst_clusters.length > 0 ||
      batch.triage_decisions.length > 0 ||
      hasNonEmptyReconcile ||
      hasPersonCoverFace)
  ) {
    return errorJson(
      "MISSING_SOURCE_LIBRARY",
      "A trusted library_id or registered device_id is required to ingest AI analysis, vision signals, faces, scenes, burst clusters, triage decisions, or reconcile manifests",
      409,
    );
  }

  const statements: D1PreparedStatement[] = [];
  const directDirtyPhotoIds = new Set<string>();
  const newlyProtectedPhotoIds = new Set<string>();
  const incomingActivePhotoIds: string[] = [];
  const incomingDeletedPhotos: Array<{ id: string; at: number }> = [];
  const affectedDayKeysForRecalc = new Set<string>();
  const reconciledClusterDayKeys = new Set<string>();
  for (const d of batch.days) affectedDayKeysForRecalc.add(d.day_key);
  for (const p of batch.photos) affectedDayKeysForRecalc.add(p.day_key);
  for (const bc of batch.burst_clusters) affectedDayKeysForRecalc.add(bc.day_key);
  if (batch.reconcile) {
    for (const dayKey of Object.keys(batch.reconcile.active_cluster_ids_by_day)) {
      affectedDayKeysForRecalc.add(dayKey);
      reconciledClusterDayKeys.add(dayKey);
    }
    for (const dayKey of Object.keys(batch.reconcile.active_scene_ids_by_day)) {
      affectedDayKeysForRecalc.add(dayKey);
    }
  }

  // P2-4: Capture actual prior day_key values ATOMICALLY inside this db.batch() write transaction
  // BEFORE photo UPSERTs run so concurrent cross-day moves (A -> B -> C) never drop intermediate day B!
  if (batch.photos.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO ingest_affected_days_scratch (mutation_id, day_key)
           SELECT DISTINCT ?, p.day_key
           FROM photos p
           WHERE p.local_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(mutationId, JSON.stringify(batch.photos.map((p) => p.local_id))),
    );
  }
  const preActivePhotoIds = Array.from(
    new Set(batch.photos.filter((p) => p.asset_status === "active").map((p) => p.local_id)),
  );
  const preDeletedScratchKey = `${mutationId}:pre_del`;
  const preIncomingDeletedIds = Array.from(
    new Set(batch.photos.filter((p) => p.asset_status === "deleted").map((p) => p.local_id)),
  );
  // P2-4 (R7): Capture photos currently non-active ('deleted'/'missing') that are incoming as
  // 'active' so genuinely restored cluster members re-open resolved/skipped clusters even on photo-only ingest!
  if (preActivePhotoIds.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO ingest_restored_photos_scratch (mutation_id, photo_id)
           SELECT ?, p.local_id
           FROM photos p
           WHERE p.local_id IN (SELECT value FROM json_each(?))
             AND p.asset_status != 'active'`,
        )
        .bind(mutationId, JSON.stringify(preActivePhotoIds)),
    );
  }
  // P1-2 (R12) + P2-2 (R13): Capture already-deleted photos before photos UPSERT (for ALL callers)
  // and keep pre_del scratch alive through incomingDeletedPhotos so a rejected duplicate 'deleted'
  // snapshot on an unowned historical tombstone neither claims ownership NOR advances deleted_at!
  if (preIncomingDeletedIds.length > 0) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
           SELECT ?, p.local_id
           FROM photos p
           WHERE p.local_id IN (SELECT value FROM json_each(?))
             AND p.asset_status = 'deleted'`,
        )
        .bind(preDeletedScratchKey, JSON.stringify(preIncomingDeletedIds)),
    );
  }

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

  // P2-5: Monotonic story_generated_at guard on days metadata so older dataset replays NEVER
  // overwrite newer day stories, places, activities, moods, or highlights; NULL story_generated_at
  // never overwrites a timestamped story and preserves existing un-timestamped fields via COALESCE.
  const dayStoryIsFreshSql = `(
    (
      excluded.story_generated_at IS NOT NULL
      AND (
        days.story_generated_at IS NULL
        OR excluded.story_generated_at > days.story_generated_at
        OR (
          excluded.story_generated_at = days.story_generated_at
          AND (days.story_tier != 'deep' OR excluded.story_tier = 'deep')
        )
      )
    )
    OR (
      excluded.story_generated_at IS NULL
      AND days.story_generated_at IS NULL
    )
  )`;
  const pickFreshDayField = (col: string) =>
    `CASE
       WHEN NOT ${dayStoryIsFreshSql} THEN days.${col}
       WHEN excluded.story_generated_at IS NULL THEN COALESCE(excluded.${col}, days.${col})
       ELSE excluded.${col}
     END`;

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
             photo_count = CASE WHEN ${dayStoryIsFreshSql} THEN excluded.photo_count ELSE days.photo_count END,
             pending_quiz_count = CASE WHEN ${dayStoryIsFreshSql} THEN excluded.pending_quiz_count ELSE days.pending_quiz_count END,
             place_summary = ${pickFreshDayField("place_summary")},
             cities_json = ${pickFreshDayField("cities_json")},
             story_title = ${pickFreshDayField("story_title")},
             story_body = ${pickFreshDayField("story_body")},
             key_activities_json = ${pickFreshDayField("key_activities_json")},
             mood_tags_json = ${pickFreshDayField("mood_tags_json")},
             highlight_ids_json = ${pickFreshDayField("highlight_ids_json")},
             story_model = ${pickFreshDayField("story_model")},
             story_tier = CASE
               WHEN NOT ${dayStoryIsFreshSql} THEN days.story_tier
               WHEN excluded.story_generated_at IS NULL AND days.story_tier = 'deep' THEN days.story_tier
               ELSE excluded.story_tier
             END,
             story_generated_at = CASE
               WHEN ${dayStoryIsFreshSql} THEN COALESCE(excluded.story_generated_at, days.story_generated_at)
               ELSE days.story_generated_at
             END`,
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
    if (
      photo.is_favorite === 1 ||
      (photo.adjustments_state !== undefined && photo.adjustments_state !== 0) ||
      photo.can_delete === 0
    ) {
      newlyProtectedPhotoIds.add(photo.local_id);
    }
    if (photo.asset_status === "active") {
      incomingActivePhotoIds.push(photo.local_id);
    } else if (photo.asset_status === "deleted") {
      incomingDeletedPhotos.push({ id: photo.local_id, at: photo.synced_at });
    }

    // Queue replaced active R2 keys ONLY when this snapshot is genuinely monotonic & non-stale.
    // P1-1 / P1-4 / P1-6: Per-slot preserve_existing_thumb / preserve_existing_preview respect
    // target day sync_policy FIRST (so moving a photo onto a `none`/`thumb_only` day ALWAYS
    // strips disallowed media, while preserving allowed slots during organize prepare or cache miss).
    const preserveThumbFlag = photo.preserve_existing_thumb ? 1 : 0;
    const preservePreviewFlag = photo.preserve_existing_preview ? 1 : 0;
    const preserveMetaFlag = photo.preserve_existing_metadata ? 1 : 0;

    statements.push(
      db
        .prepare(
          `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
           SELECT p.r2_thumb_key, ?, ?, NULL
           FROM photos p
           WHERE p.local_id = ?
             AND p.synced_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM photo_safety_state pss
               WHERE pss.photo_id = p.local_id
                 AND pss.deleted_at IS NOT NULL
                 AND (? <= pss.deleted_at OR ? != 'active')
             )
             AND p.r2_thumb_key IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM photos other
               WHERE other.local_id != p.local_id
                 AND (other.r2_thumb_key = p.r2_thumb_key OR other.r2_preview_key = p.r2_thumb_key)
             )
             AND p.r2_thumb_key IS NOT (
               CASE (SELECT sync_policy FROM days WHERE day_key = ?)
                 WHEN 'none' THEN NULL
                 ELSE CASE WHEN ? = 1 AND ? = 'active' THEN p.r2_thumb_key ELSE ? END
               END
             )
           ON CONFLICT(object_key) DO UPDATE SET
             mutation_id = excluded.mutation_id,
             queued_at = excluded.queued_at,
             purged_at = NULL`,
        )
        .bind(
          mutationId,
          now,
          photo.local_id,
          photo.synced_at,
          photo.synced_at,
          photo.asset_status,
          photo.day_key,
          preserveThumbFlag,
          photo.asset_status,
          photo.r2_thumb_key,
        ),
    );

    statements.push(
      db
        .prepare(
          `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
           SELECT p.r2_preview_key, ?, ?, NULL
           FROM photos p
           WHERE p.local_id = ?
             AND p.synced_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM photo_safety_state pss
               WHERE pss.photo_id = p.local_id
                 AND pss.deleted_at IS NOT NULL
                 AND (? <= pss.deleted_at OR ? != 'active')
             )
             AND p.r2_preview_key IS NOT NULL
             AND NOT EXISTS (
               SELECT 1 FROM photos other
               WHERE other.local_id != p.local_id
                 AND (other.r2_thumb_key = p.r2_preview_key OR other.r2_preview_key = p.r2_preview_key)
             )
             AND p.r2_preview_key IS NOT (
               CASE (SELECT sync_policy FROM days WHERE day_key = ?)
                 WHEN 'none' THEN NULL
                 WHEN 'thumb_only' THEN NULL
                 ELSE CASE WHEN ? = 1 AND ? = 'active' THEN p.r2_preview_key ELSE ? END
               END
             )
           ON CONFLICT(object_key) DO UPDATE SET
             mutation_id = excluded.mutation_id,
             queued_at = excluded.queued_at,
             purged_at = NULL`,
        )
        .bind(
          mutationId,
          now,
          photo.local_id,
          photo.synced_at,
          photo.synced_at,
          photo.asset_status,
          photo.day_key,
          preservePreviewFlag,
          photo.asset_status,
          photo.r2_preview_key,
        ),
    );

    // P1-4: Independent deleted_at floor + historical deleted_at IS NULL fallback to photos.synced_at
    // (allowing strictly newer 'active' snapshots to restore while rejecting stale/non-active writes).
    const staleDeleteCond = `(
      (
        (SELECT pss.deleted_at FROM photo_safety_state pss WHERE pss.photo_id = photos.local_id) IS NOT NULL
        AND (
          excluded.synced_at <= (SELECT pss.deleted_at FROM photo_safety_state pss WHERE pss.photo_id = photos.local_id)
          OR excluded.asset_status != 'active'
        )
      )
      OR (
        photos.asset_status = 'deleted'
        AND (
          excluded.asset_status != 'active'
          OR (
            (SELECT pss.deleted_at FROM photo_safety_state pss WHERE pss.photo_id = photos.local_id) IS NULL
            AND excluded.synced_at <= photos.synced_at
          )
        )
      )
    )`;

    // P2-2 (R14) + P1-1 (R15): Distinguish explicitly submitted safety attributes from omitted fields:
    // - On NEW insert: fail-closed (`can_delete = 0`) whenever any safety attribute is omitted.
    // - On UPDATE: preserve existing `photos.is_favorite`, `photos.adjustments_state`, and
    //   `photos.can_delete` when omitted; explicit `can_delete = 0` always applies immediately,
    //   while promoting `can_delete` to `1` requires ALL 3 safety attributes explicitly supplied
    //   so retrying the exact same partial snapshot is strictly idempotent and stays fail-closed!
    const rawFavorite = photo.is_favorite ?? null;
    const rawAdjustments = photo.adjustments_state ?? null;
    const rawCanDelete = photo.can_delete ?? null;
    const hasCompleteSafetyAttrs =
      rawFavorite !== null && rawAdjustments !== null && rawCanDelete !== null;
    const insertFavorite = rawFavorite ?? 0;
    const insertAdjustments = rawAdjustments ?? 0;
    const insertCanDelete = hasCompleteSafetyAttrs ? rawCanDelete : 0;
    const updateCanDelete: number | null =
      rawCanDelete === 0 ? 0 : hasCompleteSafetyAttrs ? rawCanDelete : null;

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
             cloud_id = CASE WHEN ? = 1 THEN COALESCE(excluded.cloud_id, photos.cloud_id) ELSE excluded.cloud_id END,
             asset_hash = excluded.asset_hash,
             filename = excluded.filename,
             uti = CASE WHEN ? = 1 THEN COALESCE(excluded.uti, photos.uti) ELSE excluded.uti END,
             orig_bytes = CASE WHEN ? = 1 THEN COALESCE(excluded.orig_bytes, photos.orig_bytes) ELSE excluded.orig_bytes END,
             creation_ts = excluded.creation_ts,
             capture_tz_offset = CASE WHEN ? = 1 THEN photos.capture_tz_offset ELSE excluded.capture_tz_offset END,
             day_key = excluded.day_key,
             month_day = excluded.month_day,
             pixel_width = excluded.pixel_width,
             pixel_height = excluded.pixel_height,
             is_live_photo = excluded.is_live_photo,
             is_screenshot = excluded.is_screenshot,
             is_favorite = CASE
               WHEN ? IS NULL THEN photos.is_favorite
               WHEN ? = 1 THEN 1
               WHEN EXISTS (
                 SELECT 1 FROM photo_protection_overrides ppo
                 WHERE ppo.photo_id = photos.local_id AND ppo.user_favorite = 1
               ) THEN 1
               ELSE 0
             END,
             adjustments_state = CASE
               WHEN ? IS NULL THEN photos.adjustments_state
               ELSE ?
             END,
             burst_id = CASE WHEN ? = 1 THEN COALESCE(excluded.burst_id, photos.burst_id) ELSE excluded.burst_id END,
             can_delete = CASE
               WHEN ? IS NULL THEN photos.can_delete
               ELSE ?
             END,
             lat = CASE WHEN ? = 1 THEN COALESCE(excluded.lat, photos.lat) ELSE excluded.lat END,
             lng = CASE WHEN ? = 1 THEN COALESCE(excluded.lng, photos.lng) ELSE excluded.lng END,
             geo_cell_key = CASE WHEN ? = 1 THEN COALESCE(excluded.geo_cell_key, photos.geo_cell_key) ELSE excluded.geo_cell_key END,
             place_label = CASE WHEN ? = 1 THEN COALESCE(excluded.place_label, photos.place_label) ELSE excluded.place_label END,
             cloud_sync_tier = CASE
               WHEN ${staleDeleteCond} THEN 'none'
               WHEN (
                 CASE
                   WHEN ? = 1 AND excluded.asset_status = 'active'
                     AND COALESCE((SELECT sync_policy FROM days WHERE day_key = excluded.day_key), 'inherit') NOT IN ('none', 'thumb_only')
                     THEN photos.r2_preview_key
                   ELSE excluded.r2_preview_key
                 END
               ) IS NOT NULL THEN 'hd_preview'
               WHEN (
                 CASE
                   WHEN ? = 1 AND excluded.asset_status = 'active'
                     AND COALESCE((SELECT sync_policy FROM days WHERE day_key = excluded.day_key), 'inherit') != 'none'
                     THEN photos.r2_thumb_key
                   ELSE excluded.r2_thumb_key
                 END
               ) IS NOT NULL THEN 'thumb_only'
               ELSE 'none'
             END,
             r2_thumb_key = CASE
               WHEN ${staleDeleteCond} THEN NULL
               WHEN ? = 1 AND excluded.asset_status = 'active'
                 AND COALESCE((SELECT sync_policy FROM days WHERE day_key = excluded.day_key), 'inherit') != 'none'
                 THEN photos.r2_thumb_key
               ELSE excluded.r2_thumb_key
             END,
             r2_preview_key = CASE
               WHEN ${staleDeleteCond} THEN NULL
               WHEN ? = 1 AND excluded.asset_status = 'active'
                 AND COALESCE((SELECT sync_policy FROM days WHERE day_key = excluded.day_key), 'inherit') NOT IN ('none', 'thumb_only')
                 THEN photos.r2_preview_key
               ELSE excluded.r2_preview_key
             END,
             asset_status = CASE WHEN ${staleDeleteCond} THEN 'deleted' ELSE excluded.asset_status END,
             synced_at = CASE WHEN ${staleDeleteCond} THEN photos.synced_at ELSE excluded.synced_at END
           WHERE excluded.synced_at >= photos.synced_at
             AND NOT (${staleDeleteCond})`,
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
          insertFavorite,
          insertAdjustments,
          photo.burst_id,
          insertCanDelete,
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
          preserveMetaFlag,
          preserveMetaFlag,
          preserveMetaFlag,
          preserveMetaFlag,
          rawFavorite,
          rawFavorite,
          rawAdjustments,
          rawAdjustments,
          preserveMetaFlag,
          updateCanDelete,
          updateCanDelete,
          preserveMetaFlag,
          preserveMetaFlag,
          preserveMetaFlag,
          preserveMetaFlag,
          preservePreviewFlag,
          preserveThumbFlag,
          preserveThumbFlag,
          preservePreviewFlag,
        ),
    );

    // P2-1: Queue rejected/downgraded/stale incoming R2 keys AFTER INSERT INTO photos (so SQLite's
    // BEFORE INSERT trigger never self-trips on a stale snapshot) and ONLY when the key is not
    // actively referenced by any live photo row!
    if (photo.r2_thumb_key !== null) {
      statements.push(
        db
          .prepare(
            `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
             SELECT ?, ?, ?, NULL
             WHERE NOT EXISTS (
               SELECT 1 FROM photos p WHERE p.r2_thumb_key = ? OR p.r2_preview_key = ?
             )
               AND (
                 (SELECT sync_policy FROM days WHERE day_key = ?) = 'none'
                 OR EXISTS (
                   SELECT 1 FROM photo_safety_state pss
                   WHERE pss.photo_id = ? AND pss.deleted_at IS NOT NULL AND (? <= pss.deleted_at OR ? != 'active')
                 )
                 OR EXISTS (
                   SELECT 1 FROM photos p
                   WHERE p.local_id = ? AND (p.synced_at > ? OR (p.asset_status = 'deleted' AND NOT EXISTS (SELECT 1 FROM photo_safety_state pss WHERE pss.photo_id = p.local_id AND pss.deleted_at IS NOT NULL)))
                 )
               )
             ON CONFLICT(object_key) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               queued_at = excluded.queued_at,
               purged_at = NULL`,
          )
          .bind(
            photo.r2_thumb_key,
            mutationId,
            now,
            photo.r2_thumb_key,
            photo.r2_thumb_key,
            photo.day_key,
            photo.local_id,
            photo.synced_at,
            photo.asset_status,
            photo.local_id,
            photo.synced_at,
          ),
      );
    }
    if (photo.r2_preview_key !== null) {
      statements.push(
        db
          .prepare(
            `INSERT INTO r2_purge_queue (object_key, mutation_id, queued_at, purged_at)
             SELECT ?, ?, ?, NULL
             WHERE NOT EXISTS (
               SELECT 1 FROM photos p WHERE p.r2_thumb_key = ? OR p.r2_preview_key = ?
             )
               AND (
                 (SELECT sync_policy FROM days WHERE day_key = ?) IN ('none', 'thumb_only')
                 OR EXISTS (
                   SELECT 1 FROM photo_safety_state pss
                   WHERE pss.photo_id = ? AND pss.deleted_at IS NOT NULL AND (? <= pss.deleted_at OR ? != 'active')
                 )
                 OR EXISTS (
                   SELECT 1 FROM photos p
                   WHERE p.local_id = ? AND (p.synced_at > ? OR (p.asset_status = 'deleted' AND NOT EXISTS (SELECT 1 FROM photo_safety_state pss WHERE pss.photo_id = p.local_id AND pss.deleted_at IS NOT NULL)))
                 )
               )
             ON CONFLICT(object_key) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               queued_at = excluded.queued_at,
               purged_at = NULL`,
          )
          .bind(
            photo.r2_preview_key,
            mutationId,
            now,
            photo.r2_preview_key,
            photo.r2_preview_key,
            photo.day_key,
            photo.local_id,
            photo.synced_at,
            photo.asset_status,
            photo.local_id,
            photo.synced_at,
          ),
      );
    }
  }

  // P1-1 + P1-2 (R12) + P1-3 + P1-4: Separate atomic conflict enforcement (across ALL touched
  // photos, including auxiliary-only and unknown-origin batches) from NEW ownership claims (ONLY
  // for genuinely accepted rows in batch.photos, NEVER stale/rejected snapshots or auxiliary batches!).
  if (allTouchedPhotoIds.length > 0) {
    const touchedJson = JSON.stringify(allTouchedPhotoIds);
    if (effectiveLibraryId !== null) {
      statements.push(
        db
          .prepare(
            `UPDATE photo_source_libraries
             SET library_id = ?
             WHERE photo_id IN (SELECT value FROM json_each(?))
               AND library_id != ?`,
          )
          .bind(effectiveLibraryId, touchedJson, effectiveLibraryId),
      );
    } else {
      // Unknown origin: 0-row no-op if all touched photos are unowned legacy photos; raises
      // LIBRARY_MISMATCH via 0009 trigger if ANY touched photo is owned by a known library!
      statements.push(
        db
          .prepare(
            `UPDATE photo_source_libraries
             SET library_id = '__UNKNOWN_LIBRARY_REJECT__'
             WHERE photo_id IN (SELECT value FROM json_each(?))`,
          )
          .bind(touchedJson),
      );
    }
  }
  if (effectiveLibraryId !== null && batch.photos.length > 0) {
    const incomingPhotoSpecsJson = JSON.stringify(
      batch.photos.map((p) => ({ id: p.local_id, at: p.synced_at, st: p.asset_status })),
    );
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO photo_source_libraries (photo_id, library_id, updated_at)
           SELECT p.local_id, ?, ?
           FROM json_each(?) j
           JOIN photos p ON p.local_id = json_extract(j.value, '$.id')
           WHERE p.synced_at <= CAST(json_extract(j.value, '$.at') AS REAL)
             AND p.asset_status = json_extract(j.value, '$.st')
             AND NOT EXISTS (
               SELECT 1 FROM photo_safety_state pss
               WHERE pss.photo_id = p.local_id
                 AND pss.deleted_at IS NOT NULL
                 AND (
                   CAST(json_extract(j.value, '$.at') AS REAL) <= pss.deleted_at
                   OR json_extract(j.value, '$.st') != 'active'
                 )
             )
             AND NOT (
               json_extract(j.value, '$.st') = 'deleted'
               AND EXISTS (
                 SELECT 1 FROM ingest_triage_changed_scratch pre
                 WHERE pre.mutation_id = ? AND pre.photo_id = p.local_id
               )
             )`,
        )
        .bind(effectiveLibraryId, now, incomingPhotoSpecsJson, preDeletedScratchKey),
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
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${photoOwnedByCallerSql("?")}
           ON CONFLICT(photo_id) DO UPDATE SET
             vision_version = excluded.vision_version,
             aesthetics_score = excluded.aesthetics_score,
             is_utility = excluded.is_utility,
             laplacian_512 = excluded.laplacian_512,
             face_count = excluded.face_count,
             max_face_quality = excluded.max_face_quality,
             top_labels_json = excluded.top_labels_json,
             ocr_text = excluded.ocr_text,
             computed_at = excluded.computed_at
           WHERE excluded.computed_at >= photo_vision_signals.computed_at`,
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
          ...(effectiveLibraryId !== null ? [vs.photo_id, effectiveLibraryId] : []),
        ),
    );
  }

  for (const ai of batch.photo_ai_analysis) {
    directDirtyPhotoIds.add(ai.photo_id);
    if (ai.effective_category === "document") {
      newlyProtectedPhotoIds.add(ai.photo_id);
    }
    const preserveCaptionFlag = ai.preserve_existing_caption ? 1 : 0;
    statements.push(
      db
        .prepare(
          `INSERT INTO photo_ai_analysis (
             photo_id, triage_model, triage_prompt_ver, effective_category, category_probs_json,
             blur_prob, pflaw_prob, qual_score, triage_at, caption_zh, scene_tags_json,
             caption_model, captioned_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${photoOwnedByCallerSql("?")}
           ON CONFLICT(photo_id) DO UPDATE SET
             triage_model = excluded.triage_model,
             triage_prompt_ver = excluded.triage_prompt_ver,
             effective_category = excluded.effective_category,
             category_probs_json = excluded.category_probs_json,
             blur_prob = excluded.blur_prob,
             pflaw_prob = excluded.pflaw_prob,
             qual_score = excluded.qual_score,
             triage_at = excluded.triage_at,
             caption_zh = CASE WHEN ? = 1 THEN COALESCE(excluded.caption_zh, photo_ai_analysis.caption_zh) ELSE excluded.caption_zh END,
             scene_tags_json = CASE WHEN ? = 1 THEN COALESCE(excluded.scene_tags_json, photo_ai_analysis.scene_tags_json) ELSE excluded.scene_tags_json END,
             caption_model = CASE WHEN ? = 1 THEN COALESCE(excluded.caption_model, photo_ai_analysis.caption_model) ELSE excluded.caption_model END,
             captioned_at = CASE WHEN ? = 1 THEN COALESCE(excluded.captioned_at, photo_ai_analysis.captioned_at) ELSE excluded.captioned_at END
           WHERE ${SQL_AI_ANALYSIS_UPSERT_CONFLICT_WHERE}`,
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
          ...(effectiveLibraryId !== null ? [ai.photo_id, effectiveLibraryId] : []),
          preserveCaptionFlag,
          preserveCaptionFlag,
          preserveCaptionFlag,
          preserveCaptionFlag,
        ),
    );
  }

  // P2-3 + P1-1 (R13): Monotonic photo-level face analysis watermark + strict library ownership gate
  // so older snapshots OR cross-library auxiliary calls can never overwrite or inject faces.
  if (batch.photo_faces.length > 0) {
    const faceSnapAt = batchSnapshotAt as number;
    const facePhotoIds = Array.from(new Set(batch.photo_faces.map((f) => f.photo_id)));
    for (const face of batch.photo_faces) {
      directDirtyPhotoIds.add(face.photo_id);
      statements.push(
        db
          .prepare(
            `INSERT INTO photo_faces (id, photo_id, person_id, bbox_x, bbox_y, bbox_w, bbox_h, capture_quality)
             SELECT ?, ?, ?, ?, ?, ?, ?, ?
             WHERE ${photoOwnedByCallerSql("?")}
               AND NOT EXISTS (
                 SELECT 1 FROM photo_face_watermarks fw
                 WHERE fw.photo_id = ? AND fw.snapshot_at > ?
               )
             ON CONFLICT(id) DO UPDATE SET
               photo_id = excluded.photo_id,
               person_id = excluded.person_id,
               bbox_x = excluded.bbox_x,
               bbox_y = excluded.bbox_y,
               bbox_w = excluded.bbox_w,
               bbox_h = excluded.bbox_h,
               capture_quality = excluded.capture_quality
             WHERE NOT EXISTS (
               SELECT 1 FROM photo_face_watermarks fw
               WHERE fw.photo_id = photo_faces.photo_id AND fw.snapshot_at > ?
             )`,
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
            ...(effectiveLibraryId !== null ? [face.photo_id, effectiveLibraryId] : []),
            face.photo_id,
            faceSnapAt,
            faceSnapAt,
          ),
      );
    }
    // P2-3 (R12) + P2-4 (R13): If a newer face snapshot reassigned a face to a different person
    // (or NULL), re-pick best remaining ACTIVE photo's face (or clear to NULL) for any affected person.
    const touchedFaceIdsJson = JSON.stringify(
      Array.from(new Set(batch.photo_faces.map((f) => f.id))),
    );
    statements.push(
      db
        .prepare(
          `UPDATE people
           SET cover_face_id = (
             SELECT pf2.id
             FROM photo_faces pf2
             JOIN photos p2 ON p2.local_id = pf2.photo_id
             WHERE pf2.person_id = people.id
               AND p2.asset_status = 'active'
             ORDER BY COALESCE(pf2.capture_quality, 0) DESC, pf2.id ASC
             LIMIT 1
           )
           WHERE cover_face_id IN (SELECT value FROM json_each(?))
             AND NOT EXISTS (
               SELECT 1 FROM photo_faces pf
               WHERE pf.id = people.cover_face_id
                 AND pf.person_id = people.id
             )`,
        )
        .bind(touchedFaceIdsJson),
      db
        .prepare(
          `INSERT INTO photo_face_watermarks (photo_id, snapshot_at, updated_at)
           SELECT p.local_id, ?, ?
           FROM photos p
           WHERE p.local_id IN (SELECT value FROM json_each(?))
             AND ${photoOwnedByCallerSql("p.local_id")}
           ON CONFLICT(photo_id) DO UPDATE SET
             snapshot_at = MAX(photo_face_watermarks.snapshot_at, excluded.snapshot_at),
             updated_at = excluded.updated_at`,
        )
        .bind(faceSnapAt, now, JSON.stringify(facePhotoIds), ...callerLibBind),
    );
  }

  // P2-3 (R12) + P2-4 (R13): Guard people.cover_face_id by strict face->person ownership,
  // active photo status, caller library ownership, AND photo_face_watermarks!
  for (const person of batch.people) {
    if (person.cover_face_id !== null) {
      const coverSnapAt = batchSnapshotAt as number;
      statements.push(
        db
          .prepare(
            `UPDATE people
             SET cover_face_id = COALESCE(cover_face_id, ?)
             WHERE id = ?
               AND EXISTS (
                 SELECT 1 FROM photo_faces pf
                 JOIN photos p ON p.local_id = pf.photo_id
                 WHERE pf.id = ?
                   AND pf.person_id = people.id
                   AND p.asset_status = 'active'
                   AND ${photoOwnedByCallerSql("pf.photo_id")}
                   AND NOT EXISTS (
                     SELECT 1 FROM photo_face_watermarks fw
                     WHERE fw.photo_id = pf.photo_id AND fw.snapshot_at > ?
                   )
               )`,
          )
          .bind(
            person.cover_face_id,
            person.id,
            person.cover_face_id,
            ...callerLibBind,
            coverSnapAt,
          ),
      );
    }
  }

  // P1-1 + P1-2 (R14) + P2-1 (R16): Every scene write is ONE atomic full replace (bulk
  // `json_each(?)` INSERT into `scene_photos`), gated atomically on ALL required incoming photos
  // AND ALL existing stored members being owned by `libId`! Zero multi-request scene chunking!
  const sceneReqPhotos = (scene: (typeof batch.scenes)[number]): string[] =>
    Array.from(
      new Set([
        ...(scene.photo_ids ?? []),
        ...(scene.cover_photo_id !== null ? [scene.cover_photo_id] : []),
      ]),
    );
  const allReqOwnedSql = `NOT EXISTS (
    SELECT 1 FROM json_each(?) req
    WHERE NOT EXISTS (
      SELECT 1 FROM photo_source_libraries psl
      WHERE psl.photo_id = req.value AND psl.library_id = ?
    )
  )`;
  const noUnownedSceneMembersSql = `NOT EXISTS (
    SELECT 1 FROM scene_photos cur_sp
    WHERE cur_sp.scene_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM photo_source_libraries psl
        WHERE psl.photo_id = cur_sp.photo_id AND psl.library_id = ?
      )
  )`;

  if (batch.scenes.length > 0) {
    const libId = effectiveLibraryId as string;
    const sceneSnapAt = batchSnapshotAt as number;
    const sceneWmGate = dayWatermarkAllowsSql("scenes", "?");
    for (const scene of batch.scenes) {
      const reqJson = JSON.stringify(sceneReqPhotos(scene));
      const entityOwnedBinds = [reqJson, libId, scene.id, libId];

      statements.push(
        db
          .prepare(
            `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
             SELECT DISTINCT photo_id, ?, ? FROM scene_photos
             WHERE scene_id = ?
               AND ${sceneWmGate}
               AND ${allReqOwnedSql}
               AND ${noUnownedSceneMembersSql}
             ON CONFLICT(photo_id) DO UPDATE SET
               mutation_id = excluded.mutation_id,
               updated_at = excluded.updated_at`,
          )
          .bind(
            mutationId,
            now,
            scene.id,
            scene.day_key,
            sceneSnapAt,
            watermarkLibScope,
            watermarkLibScope,
            ...entityOwnedBinds,
          ),
      );

      statements.push(
        db
          .prepare(
            `INSERT INTO scenes (
               id, day_key, seq_index, start_ts, end_ts, center_lat, center_lng,
               place_label, scene_title, story_snippet, decision_tip, cover_photo_id, photo_count
             )
             SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
             WHERE ${sceneWmGate}
               AND ${allReqOwnedSql}
               AND ${noUnownedSceneMembersSql}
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
               photo_count = excluded.photo_count
             WHERE ${sceneWmGate}
               AND ${dayWatermarkAllowsSql("scenes", "scenes.day_key")}`,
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
            scene.day_key,
            sceneSnapAt,
            watermarkLibScope,
            watermarkLibScope,
            ...entityOwnedBinds,
            scene.day_key,
            sceneSnapAt,
            watermarkLibScope,
            watermarkLibScope,
            sceneSnapAt,
            watermarkLibScope,
            watermarkLibScope,
          ),
      );

      if (scene.photo_ids !== undefined) {
        const uniquePhotoIds = Array.from(new Set(scene.photo_ids));
        for (const photoId of uniquePhotoIds) {
          directDirtyPhotoIds.add(photoId);
        }
        statements.push(
          db
            .prepare(
              `DELETE FROM scene_photos
               WHERE scene_id = ?
                 AND EXISTS (SELECT 1 FROM scenes s WHERE s.id = ? AND s.day_key = ?)
                 AND ${sceneWmGate}
                 AND ${allReqOwnedSql}
                 AND ${noUnownedSceneMembersSql}`,
            )
            .bind(
              scene.id,
              scene.id,
              scene.day_key,
              scene.day_key,
              sceneSnapAt,
              watermarkLibScope,
              watermarkLibScope,
              ...entityOwnedBinds,
            ),
        );
        if (uniquePhotoIds.length > 0) {
          statements.push(
            db
              .prepare(
                `INSERT OR IGNORE INTO scene_photos (scene_id, photo_id)
                 SELECT ?, j.value
                 FROM json_each(?) j
                 WHERE EXISTS (SELECT 1 FROM scenes s WHERE s.id = ? AND s.day_key = ?)
                   AND ${sceneWmGate}
                   AND ${allReqOwnedSql}
                   AND ${noUnownedSceneMembersSql}`,
              )
              .bind(
                scene.id,
                JSON.stringify(uniquePhotoIds),
                scene.id,
                scene.day_key,
                scene.day_key,
                sceneSnapAt,
                watermarkLibScope,
                watermarkLibScope,
                ...entityOwnedBinds,
              ),
          );
        }
      }
    }
  }

  // P1-2 (R12/R14) + P2-1 (R13): Atomic conflict guard across ALL written scenes AND scene_ids
  // referenced by burst_clusters, while ONLY claiming ownership & advancing watermarks for
  // batch.scenes whose day_key matches, passes watermark, AND has 100% caller-owned members!
  if (checkedSceneIds.length > 0) {
    const libId = effectiveLibraryId as string;
    const sceneIdsJson = JSON.stringify(checkedSceneIds);
    statements.push(
      db
        .prepare(
          `UPDATE scene_source_libraries
           SET library_id = ?
           WHERE scene_id IN (SELECT value FROM json_each(?))
             AND library_id != ?`,
        )
        .bind(libId, sceneIdsJson, libId),
    );
  }
  if (batch.scenes.length > 0) {
    const libId = effectiveLibraryId as string;
    const sceneSnapAt = batchSnapshotAt as number;
    const writtenSceneSpecsJson = JSON.stringify(
      batch.scenes.map((s) => ({ id: s.id, day: s.day_key, req: sceneReqPhotos(s) })),
    );
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO scene_source_libraries (scene_id, library_id, updated_at)
           SELECT s.id, ?, ?
           FROM json_each(?) j
           JOIN scenes s ON s.id = json_extract(j.value, '$.id')
           WHERE s.day_key = json_extract(j.value, '$.day')
             AND ${dayWatermarkAllowsSql("scenes", "s.day_key")}
             AND NOT EXISTS (
               SELECT 1 FROM json_each(j.value, '$.req') req
               WHERE NOT EXISTS (
                 SELECT 1 FROM photo_source_libraries psl
                 WHERE psl.photo_id = req.value AND psl.library_id = ?
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM scene_photos cur_sp
               WHERE cur_sp.scene_id = s.id
                 AND NOT EXISTS (
                   SELECT 1 FROM photo_source_libraries psl
                   WHERE psl.photo_id = cur_sp.photo_id AND psl.library_id = ?
                 )
             )`,
        )
        .bind(
          libId,
          now,
          writtenSceneSpecsJson,
          sceneSnapAt,
          watermarkLibScope,
          watermarkLibScope,
          libId,
          libId,
        ),
      db
        .prepare(
          `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
           SELECT DISTINCT ?, s.day_key, 'scenes', ?, ?
           FROM json_each(?) j
           JOIN scenes s
             ON s.id = json_extract(j.value, '$.id')
            AND s.day_key = json_extract(j.value, '$.day')
           JOIN scene_source_libraries ssl
             ON ssl.scene_id = s.id
            AND ssl.library_id = ?
           WHERE ${dayWatermarkAllowsSql("scenes", "s.day_key")}
             AND NOT EXISTS (
               SELECT 1 FROM json_each(j.value, '$.req') req
               WHERE NOT EXISTS (
                 SELECT 1 FROM photo_source_libraries psl
                 WHERE psl.photo_id = req.value AND psl.library_id = ?
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM scene_photos cur_sp
               WHERE cur_sp.scene_id = s.id
                 AND NOT EXISTS (
                   SELECT 1 FROM photo_source_libraries psl
                   WHERE psl.photo_id = cur_sp.photo_id AND psl.library_id = ?
                 )
             )
           ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
             snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
             updated_at = MAX(ingest_day_watermarks.updated_at + 1, excluded.updated_at)`,
        )
        .bind(
          watermarkLibScope,
          sceneSnapAt,
          now,
          writtenSceneSpecsJson,
          libId,
          sceneSnapAt,
          watermarkLibScope,
          watermarkLibScope,
          libId,
          libId,
        ),
    );
  }

  const clustersWithUpdatedMembers = new Set<string>(
    batch.burst_clusters.filter((c) => c.members !== undefined).map((c) => c.id),
  );
  // P2-2: Detect 0011-era library-namespaced clusters (`cluster-<8hex>-YYYY-MM-DD-<12hex>`) with
  // exact same (library, day, member set) so upgrading to canonical cluster IDs preserves
  // 'resolved'/'skipped' curation progress without spuriously reopening unchanged members.
  const clusterCompatSpecs = batch.burst_clusters
    .filter((c) => c.members_mode === "replace" && c.members !== undefined && c.members.length > 0)
    .map((c) => ({
      id: c.id,
      day: c.day_key,
      members: Array.from(new Set((c.members ?? []).map((m) => m.photo_id))),
    }));
  if (clustersWithUpdatedMembers.size > 0) {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO ingest_cluster_members_scratch (mutation_id, cluster_id, photo_id)
           SELECT ?, cluster_id, photo_id
           FROM burst_cluster_members
           WHERE cluster_id IN (SELECT value FROM json_each(?))
           UNION
           SELECT ?, json_extract(spec.value, '$.id'), om.photo_id
           FROM json_each(?) spec
           JOIN burst_clusters old
             ON old.day_key = json_extract(spec.value, '$.day')
            AND old.id != json_extract(spec.value, '$.id')
            AND old.cluster_status IN ('resolved', 'skipped')
            AND old.id LIKE 'cluster-%-' || old.day_key || '-%'
            AND (
              EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = old.id AND csl.library_id = ?)
              OR (
                NOT EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = old.id)
                AND (
                  ? = ''
                  OR (
                    EXISTS (
                      SELECT 1 FROM burst_cluster_members m2
                      JOIN photo_source_libraries psl ON psl.photo_id = m2.photo_id
                      WHERE m2.cluster_id = old.id AND psl.library_id = ?
                    )
                    AND NOT EXISTS (
                      SELECT 1 FROM burst_cluster_members m2
                      WHERE m2.cluster_id = old.id
                        AND NOT EXISTS (
                          SELECT 1 FROM photo_source_libraries psl
                          WHERE psl.photo_id = m2.photo_id AND psl.library_id = ?
                        )
                    )
                  )
                )
              )
            )
            AND (SELECT COUNT(*) FROM burst_cluster_members cm WHERE cm.cluster_id = old.id) = json_array_length(spec.value, '$.members')
            AND NOT EXISTS (
              SELECT 1 FROM burst_cluster_members cm
              WHERE cm.cluster_id = old.id
                AND cm.photo_id NOT IN (SELECT value FROM json_each(spec.value, '$.members'))
            )
            AND NOT EXISTS (
              SELECT 1 FROM json_each(spec.value, '$.members') jm
              WHERE NOT EXISTS (
                SELECT 1 FROM burst_cluster_members cm
                WHERE cm.cluster_id = old.id AND cm.photo_id = jm.value
              )
            )
           JOIN burst_cluster_members om ON om.cluster_id = old.id`,
        )
        .bind(
          mutationId,
          JSON.stringify(Array.from(clustersWithUpdatedMembers)),
          mutationId,
          JSON.stringify(clusterCompatSpecs),
          watermarkLibScope,
          watermarkLibScope,
          watermarkLibScope,
          watermarkLibScope,
        ),
    );
  }

  const clusterWmGate = dayWatermarkAllowsSql("clusters", "?");
  const clusterReqPhotosById = buildClusterReqPhotosById(batch.burst_clusters);
  const clusterReqPhotos = (cluster: (typeof batch.burst_clusters)[number]): string[] =>
    clusterReqPhotosById.get(cluster.id) ?? [];
  const noUnownedClusterMembersSql = `NOT EXISTS (
    SELECT 1 FROM burst_cluster_members cur_m
    WHERE cur_m.cluster_id = ?
      AND NOT EXISTS (
        SELECT 1 FROM photo_source_libraries psl
        WHERE psl.photo_id = cur_m.photo_id AND psl.library_id = ?
      )
  )`;

  for (const cluster of batch.burst_clusters) {
    const libId = effectiveLibraryId as string;
    const clusterSnapAt = batchSnapshotAt ?? cluster.updated_at;
    const reqJson = JSON.stringify(clusterReqPhotos(cluster));
    const clusterOwnedBinds = [reqJson, libId, cluster.id, libId];
    const replaceMemberIds =
      cluster.members_mode === "replace" && cluster.members && cluster.members.length > 0
        ? Array.from(new Set(cluster.members.map((m) => m.photo_id)))
        : null;
    const initialStatusExpr =
      replaceMemberIds !== null
        ? `COALESCE(
             (
               SELECT old.cluster_status
               FROM burst_clusters old
               WHERE old.day_key = ?
                 AND old.id != ?
                 AND old.cluster_status IN ('resolved', 'skipped')
                 AND old.id LIKE 'cluster-%-' || old.day_key || '-%'
                 AND (
                   EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = old.id AND csl.library_id = ?)
                   OR (
                     NOT EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = old.id)
                     AND (
                       ? = ''
                       OR (
                         EXISTS (
                           SELECT 1 FROM burst_cluster_members m2
                           JOIN photo_source_libraries psl ON psl.photo_id = m2.photo_id
                           WHERE m2.cluster_id = old.id AND psl.library_id = ?
                         )
                         AND NOT EXISTS (
                           SELECT 1 FROM burst_cluster_members m2
                           WHERE m2.cluster_id = old.id
                             AND NOT EXISTS (
                               SELECT 1 FROM photo_source_libraries psl
                               WHERE psl.photo_id = m2.photo_id AND psl.library_id = ?
                             )
                         )
                       )
                     )
                   )
                 )
                 AND (SELECT COUNT(*) FROM burst_cluster_members cm WHERE cm.cluster_id = old.id) = ?
                 AND NOT EXISTS (
                   SELECT 1 FROM burst_cluster_members cm
                   WHERE cm.cluster_id = old.id
                     AND cm.photo_id NOT IN (SELECT value FROM json_each(?))
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM json_each(?) jm
                   WHERE NOT EXISTS (
                     SELECT 1 FROM burst_cluster_members cm
                     WHERE cm.cluster_id = old.id AND cm.photo_id = jm.value
                   )
                 )
               ORDER BY CASE WHEN old.cluster_status = 'resolved' THEN 0 ELSE 1 END ASC
               LIMIT 1
             ),
             ?
           )`
        : "?";
    const replaceMemberIdsJson = replaceMemberIds !== null ? JSON.stringify(replaceMemberIds) : "";
    const statusBinds =
      replaceMemberIds !== null
        ? [
            cluster.day_key,
            cluster.id,
            watermarkLibScope,
            watermarkLibScope,
            watermarkLibScope,
            watermarkLibScope,
            replaceMemberIds.length,
            replaceMemberIdsJson,
            replaceMemberIdsJson,
            cluster.cluster_status,
          ]
        : [cluster.cluster_status];

    // P1-1 + P2-2 + P1-2 (R14): Atomic entity-level gate requiring BOTH monotonic watermark AND
    // 100% caller ownership of all incoming required photos & existing stored members!
    statements.push(
      db
        .prepare(
          `INSERT INTO burst_clusters (
             id, day_key, scene_id, kind, start_ts, span_sec, photo_count, distinct_multi,
             recommended_keep_count, winner_photo_id, winner_confidence, stage2_model,
             cluster_status, updated_at
           )
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ${initialStatusExpr}, ?
           WHERE ${clusterWmGate}
             AND ${allReqOwnedSql}
             AND ${noUnownedClusterMembersSql}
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
               WHEN burst_clusters.cluster_status IN ('resolved', 'skipped') THEN burst_clusters.cluster_status
               ELSE excluded.cluster_status
             END,
             updated_at = excluded.updated_at
           WHERE excluded.updated_at >= burst_clusters.updated_at
             AND ${clusterWmGate}
             AND ${dayWatermarkAllowsSql("clusters", "burst_clusters.day_key")}`,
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
          ...statusBinds,
          cluster.updated_at,
          cluster.day_key,
          clusterSnapAt,
          watermarkLibScope,
          watermarkLibScope,
          ...clusterOwnedBinds,
          cluster.day_key,
          clusterSnapAt,
          watermarkLibScope,
          watermarkLibScope,
          clusterSnapAt,
          watermarkLibScope,
          watermarkLibScope,
        ),
    );
    if (cluster.members !== undefined) {
      if (cluster.members_mode === "replace") {
        statements.push(
          db
            .prepare(
              `DELETE FROM burst_cluster_members
               WHERE cluster_id = ?
                 AND EXISTS (
                   SELECT 1 FROM burst_clusters bc
                   WHERE bc.id = ? AND bc.day_key = ? AND bc.updated_at <= ?
                 )
                 AND ${clusterWmGate}
                 AND ${allReqOwnedSql}
                 AND ${noUnownedClusterMembersSql}`,
            )
            .bind(
              cluster.id,
              cluster.id,
              cluster.day_key,
              cluster.updated_at,
              cluster.day_key,
              clusterSnapAt,
              watermarkLibScope,
              watermarkLibScope,
              ...clusterOwnedBinds,
            ),
        );
      }
      if (cluster.members.length > 0) {
        statements.push(
          db
            .prepare(
              `INSERT OR REPLACE INTO burst_cluster_members (
                 cluster_id, photo_id, rank_order, choice_prob, rank_score,
                 sharp_score, expr_score, redundant_prob, recommended_keep
               )
               SELECT
                 ?,
                 json_extract(m.value, '$.photo_id'),
                 CAST(json_extract(m.value, '$.rank_order') AS INTEGER),
                 json_extract(m.value, '$.choice_prob'),
                 json_extract(m.value, '$.rank_score'),
                 json_extract(m.value, '$.sharp_score'),
                 json_extract(m.value, '$.expr_score'),
                 json_extract(m.value, '$.redundant_prob'),
                 CAST(json_extract(m.value, '$.recommended_keep') AS INTEGER)
               FROM json_each(?) m
               WHERE EXISTS (
                 SELECT 1 FROM burst_clusters bc
                 WHERE bc.id = ? AND bc.day_key = ? AND bc.updated_at <= ?
               )
               AND ${clusterWmGate}
               AND ${allReqOwnedSql}
               AND ${noUnownedClusterMembersSql}`,
            )
            .bind(
              cluster.id,
              JSON.stringify(cluster.members),
              cluster.id,
              cluster.day_key,
              cluster.updated_at,
              cluster.day_key,
              clusterSnapAt,
              watermarkLibScope,
              watermarkLibScope,
              ...clusterOwnedBinds,
            ),
        );
      }
    }
  }

  // P1-2 (R12/R14) + P2-1 (R13): Atomic conflict guard, accepted-only ownership claim (requiring
  // 100% caller-owned members & target day match), and watermark advance strictly for accepted days!
  if (touchedClusterIds.length > 0) {
    const libId = effectiveLibraryId as string;
    const clusterIdsJson = JSON.stringify(touchedClusterIds);
    const clusterClaimSpecsJson = JSON.stringify(
      buildClusterClaimSpecs(batch, clusterReqPhotosById),
    );
    statements.push(
      db
        .prepare(
          `UPDATE cluster_source_libraries
           SET library_id = ?
           WHERE cluster_id IN (SELECT value FROM json_each(?))
             AND library_id != ?`,
        )
        .bind(libId, clusterIdsJson, libId),
      db
        .prepare(
          `INSERT OR IGNORE INTO cluster_source_libraries (cluster_id, library_id, updated_at)
           SELECT bc.id, ?, ?
           FROM json_each(?) j
           JOIN burst_clusters bc ON bc.id = json_extract(j.value, '$.id')
           WHERE bc.day_key = json_extract(j.value, '$.day')
             AND bc.updated_at <= CAST(json_extract(j.value, '$.updatedAt') AS REAL)
             AND NOT EXISTS (
               SELECT 1 FROM json_each(j.value, '$.req') req
               WHERE NOT EXISTS (
                 SELECT 1 FROM photo_source_libraries psl
                 WHERE psl.photo_id = req.value AND psl.library_id = ?
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM burst_cluster_members cur_m
               WHERE cur_m.cluster_id = bc.id
                 AND NOT EXISTS (
                   SELECT 1 FROM photo_source_libraries psl
                   WHERE psl.photo_id = cur_m.photo_id AND psl.library_id = ?
                 )
             )
             AND NOT EXISTS (
               SELECT 1 FROM ingest_day_watermarks w
               WHERE w.day_key = bc.day_key
                 AND w.scope = 'clusters'
                 AND w.snapshot_at > CAST(json_extract(j.value, '$.snapAt') AS REAL)
                 AND (
                   w.library_id = ?
                   OR (
                     w.library_id = ''
                     AND NOT EXISTS (
                       SELECT 1 FROM ingest_day_watermarks own
                       WHERE own.library_id = ?
                         AND own.day_key = w.day_key
                         AND own.scope = 'clusters'
                         AND own.snapshot_at >= w.snapshot_at
                     )
                   )
                 )
             )`,
        )
        .bind(
          libId,
          now,
          clusterClaimSpecsJson,
          libId,
          libId,
          watermarkLibScope,
          watermarkLibScope,
        ),
      db
        .prepare(
          `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
           SELECT ?, bc.day_key, 'clusters', MAX(CAST(json_extract(j.value, '$.snapAt') AS REAL)), ?
           FROM json_each(?) j
           JOIN burst_clusters bc
             ON bc.id = json_extract(j.value, '$.id')
            AND bc.day_key = json_extract(j.value, '$.day')
            AND bc.updated_at <= CAST(json_extract(j.value, '$.updatedAt') AS REAL)
           JOIN cluster_source_libraries csl
             ON csl.cluster_id = bc.id
            AND csl.library_id = ?
           WHERE NOT EXISTS (
             SELECT 1 FROM json_each(j.value, '$.req') req
             WHERE NOT EXISTS (
               SELECT 1 FROM photo_source_libraries psl
               WHERE psl.photo_id = req.value AND psl.library_id = ?
             )
           )
           AND NOT EXISTS (
             SELECT 1 FROM burst_cluster_members cur_m
             WHERE cur_m.cluster_id = bc.id
               AND NOT EXISTS (
                 SELECT 1 FROM photo_source_libraries psl
                 WHERE psl.photo_id = cur_m.photo_id AND psl.library_id = ?
               )
           )
           AND NOT EXISTS (
             SELECT 1 FROM ingest_day_watermarks legacy
             WHERE legacy.library_id = ''
               AND legacy.day_key = bc.day_key
               AND legacy.scope = 'clusters'
               AND legacy.snapshot_at > CAST(json_extract(j.value, '$.snapAt') AS REAL)
               AND NOT EXISTS (
                 SELECT 1 FROM ingest_day_watermarks own
                 WHERE own.library_id = ?
                   AND own.day_key = legacy.day_key
                   AND own.scope = 'clusters'
                   AND own.snapshot_at >= legacy.snapshot_at
               )
           )
           GROUP BY bc.day_key
           ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
             snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
             updated_at = MAX(ingest_day_watermarks.updated_at + 1, excluded.updated_at)`,
        )
        .bind(
          watermarkLibScope,
          now,
          clusterClaimSpecsJson,
          libId,
          libId,
          libId,
          watermarkLibScope,
        ),
    );
  }

  const protectedDecisions = batch.triage_decisions.filter((td) => td.decision === "protected");
  const normalDecisions = batch.triage_decisions.filter((td) => td.decision !== "protected");
  const protScratchKey = `${mutationId}:p`;
  const normScratchKey = `${mutationId}:n`;

  if (protectedDecisions.length > 0) {
    for (const td of protectedDecisions) {
      newlyProtectedPhotoIds.add(td.photo_id);
    }
    const protJson = JSON.stringify(
      protectedDecisions.map((td) => ({
        id: td.photo_id,
        src: td.source_quiz_id,
        at: td.decided_at,
      })),
    );
    // P0-1 + P2-3 + P1-1 (R13): Explicit protection persists independently and takes highest
    // priority over user stage_delete & queued delete jobs, strictly gated by caller photo ownership!
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
           SELECT ?, json_extract(j.value, '$.id')
           FROM json_each(?) j
           LEFT JOIN triage_decisions td ON td.photo_id = json_extract(j.value, '$.id')
           WHERE ${photoOwnedByCallerSql("json_extract(j.value, '$.id')")}
             AND (
               td.photo_id IS NULL
               OR (
                 td.decision != 'deleted'
                 AND (
                   td.delete_job_id IS NULL
                   OR NOT EXISTS (
                     SELECT 1 FROM delete_jobs dj WHERE dj.id = td.delete_job_id AND dj.status = 'running'
                   )
                 )
                 AND (
                   td.decision != 'protected'
                   OR td.delete_job_id IS NOT NULL
                 )
               )
             )`,
        )
        .bind(protScratchKey, protJson, ...callerLibBind),
      db
        .prepare(
          `INSERT INTO photo_safety_state (photo_id, explicit_protected, explicit_protected_at, updated_at)
           SELECT json_extract(j.value, '$.id'), 1, json_extract(j.value, '$.at'), ?
           FROM json_each(?) j
           WHERE ${photoOwnedByCallerSql("json_extract(j.value, '$.id')")}
           ON CONFLICT(photo_id) DO UPDATE SET
             explicit_protected = 1,
             explicit_protected_at = MAX(COALESCE(photo_safety_state.explicit_protected_at, 0), excluded.explicit_protected_at),
             updated_at = excluded.updated_at`,
        )
        .bind(now, protJson, ...callerLibBind),
      db
        .prepare(
          `INSERT INTO triage_decisions (photo_id, decision, decided_by, source_quiz_id, delete_job_id, decided_at)
           SELECT
             json_extract(j.value, '$.id'),
             'protected',
             'ai',
             json_extract(j.value, '$.src'),
             NULL,
             json_extract(j.value, '$.at')
           FROM json_each(?) j
           WHERE ${photoOwnedByCallerSql("json_extract(j.value, '$.id')")}
             AND NOT EXISTS (
               SELECT 1 FROM triage_decisions cur
               JOIN delete_jobs dj ON dj.id = cur.delete_job_id
               WHERE cur.photo_id = json_extract(j.value, '$.id') AND dj.status = 'running'
             )
           ON CONFLICT(photo_id) DO UPDATE SET
             decision = 'protected',
             decided_by = 'ai',
             source_quiz_id = excluded.source_quiz_id,
             delete_job_id = NULL,
             decided_at = excluded.decided_at
           WHERE triage_decisions.decision != 'deleted'
             AND (
               triage_decisions.delete_job_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM delete_jobs dj
                 WHERE dj.id = triage_decisions.delete_job_id AND dj.status = 'running'
               )
             )`,
        )
        .bind(protJson, ...callerLibBind),
      db
        .prepare(
          `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
           SELECT s.photo_id, COALESCE(tv.version, 1) + 1, ?, ?
           FROM ingest_triage_changed_scratch s
           LEFT JOIN triage_decision_versions tv ON tv.photo_id = s.photo_id
           WHERE s.mutation_id = ?
           ON CONFLICT(photo_id) DO UPDATE SET
             version = triage_decision_versions.version + 1,
             last_mutation_id = excluded.last_mutation_id,
             updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, protScratchKey),
    );
  }

  if (normalDecisions.length > 0) {
    const normJson = JSON.stringify(
      normalDecisions.map((td) => ({
        id: td.photo_id,
        dec: td.decision,
        src: td.source_quiz_id,
        at: td.decided_at,
      })),
    );
    // P1-5 + P2-3 + P1-1 (R13): Normal AI triage decisions never overwrite user decisions,
    // explicit protection, deleted rows, active delete-job attachments, OR unowned photos from
    // another library, and only advance CAS versions when genuinely mutated!
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO ingest_triage_changed_scratch (mutation_id, photo_id)
           SELECT ?, json_extract(j.value, '$.id')
           FROM json_each(?) j
           LEFT JOIN triage_decisions td ON td.photo_id = json_extract(j.value, '$.id')
           WHERE ${photoOwnedByCallerSql("json_extract(j.value, '$.id')")}
             AND NOT EXISTS (
               SELECT 1 FROM photo_safety_state pss
               WHERE pss.photo_id = json_extract(j.value, '$.id') AND pss.explicit_protected = 1
             )
             AND (
               td.photo_id IS NULL
               OR (
                 td.decided_by != 'user'
                 AND td.decision NOT IN ('protected', 'deleted')
                 AND (
                   td.delete_job_id IS NULL
                   OR NOT EXISTS (
                     SELECT 1 FROM delete_jobs dj
                     WHERE dj.id = td.delete_job_id AND dj.status IN ('queued', 'running')
                   )
                 )
                 AND CAST(json_extract(j.value, '$.at') AS REAL) >= td.decided_at
                 AND (
                   td.decision != json_extract(j.value, '$.dec')
                   OR COALESCE(td.source_quiz_id, '') != COALESCE(json_extract(j.value, '$.src'), '')
                   OR td.decided_at != CAST(json_extract(j.value, '$.at') AS REAL)
                 )
               )
             )`,
        )
        .bind(normScratchKey, normJson, ...callerLibBind),
      db
        .prepare(
          `INSERT INTO triage_decisions (photo_id, decision, decided_by, source_quiz_id, delete_job_id, decided_at)
           SELECT
             json_extract(j.value, '$.id'),
             json_extract(j.value, '$.dec'),
             'ai',
             json_extract(j.value, '$.src'),
             NULL,
             json_extract(j.value, '$.at')
           FROM json_each(?) j
           WHERE ${photoOwnedByCallerSql("json_extract(j.value, '$.id')")}
             AND NOT EXISTS (
               SELECT 1 FROM photo_safety_state pss
               WHERE pss.photo_id = json_extract(j.value, '$.id') AND pss.explicit_protected = 1
             )
           ON CONFLICT(photo_id) DO UPDATE SET
             decision = excluded.decision,
             source_quiz_id = excluded.source_quiz_id,
             decided_at = excluded.decided_at
           WHERE triage_decisions.decided_by != 'user'
             AND triage_decisions.decision NOT IN ('protected', 'deleted')
             AND NOT EXISTS (
               SELECT 1 FROM photo_safety_state pss
               WHERE pss.photo_id = triage_decisions.photo_id AND pss.explicit_protected = 1
             )
             AND (
               triage_decisions.delete_job_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM delete_jobs dj
                 WHERE dj.id = triage_decisions.delete_job_id AND dj.status IN ('queued', 'running')
               )
             )
             AND excluded.decided_at >= triage_decisions.decided_at
             AND (
               triage_decisions.decision != excluded.decision
               OR COALESCE(triage_decisions.source_quiz_id, '') != COALESCE(excluded.source_quiz_id, '')
               OR triage_decisions.decided_at != excluded.decided_at
             )`,
        )
        .bind(normJson, ...callerLibBind),
      db
        .prepare(
          `INSERT INTO photo_ai_decision_watermarks (photo_id, last_ai_decided_at, updated_at)
           SELECT json_extract(j.value, '$.id'), CAST(json_extract(j.value, '$.at') AS REAL), ?
           FROM json_each(?) j
           WHERE EXISTS (SELECT 1 FROM photos WHERE local_id = json_extract(j.value, '$.id'))
             AND ${photoOwnedByCallerSql("json_extract(j.value, '$.id')")}
           ON CONFLICT(photo_id) DO UPDATE SET
             last_ai_decided_at = MAX(photo_ai_decision_watermarks.last_ai_decided_at, excluded.last_ai_decided_at),
             updated_at = excluded.updated_at`,
        )
        .bind(now, normJson, ...callerLibBind),
      db
        .prepare(
          `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
           SELECT s.photo_id, COALESCE(tv.version, 1) + 1, ?, ?
           FROM ingest_triage_changed_scratch s
           LEFT JOIN triage_decision_versions tv ON tv.photo_id = s.photo_id
           WHERE s.mutation_id = ?
           ON CONFLICT(photo_id) DO UPDATE SET
             version = triage_decision_versions.version + 1,
             last_mutation_id = excluded.last_mutation_id,
             updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, normScratchKey),
    );
  }

  if (protectedDecisions.length > 0 || normalDecisions.length > 0) {
    statements.push(
      db
        .prepare("DELETE FROM ingest_triage_changed_scratch WHERE mutation_id IN (?, ?)")
        .bind(protScratchKey, normScratchKey),
    );
  }

  // P1-1 + P1-2 (R10) + P1-3 + P1-6: If a genuinely restored photo (including historical
  // deleted_at IS NULL tombstones captured at transaction start in ingest_restored_photos_scratch!)
  // became active again, advance CAS version, invalidate any running job holding stale stage_delete,
  // persist `decision = 'pending', decided_by = 'user'` with monotonic high-water `decided_at` so
  // NEITHER the same batch's AI stage_delete NOR replaying older exports can reactivate deletion,
  // and clear deleted_at last.
  if (incomingActivePhotoIds.length > 0) {
    const activeIdsJson = JSON.stringify(Array.from(new Set(incomingActivePhotoIds)));
    const restoredEligibilityCond = `(
      td.decision = 'deleted'
      OR (
        td.decision = 'stage_delete'
        AND pss.deleted_at IS NOT NULL
        AND p.synced_at > pss.deleted_at
      )
      OR (
        EXISTS (
          SELECT 1 FROM ingest_restored_photos_scratch rs
          WHERE rs.mutation_id = ? AND rs.photo_id = p.local_id
        )
        AND COALESCE(td.decision, '') != 'protected'
        AND NOT (COALESCE(td.decided_by, '') = 'user' AND COALESCE(td.decision, '') = 'keep')
      )
    )`;
    statements.push(
      db
        .prepare(
          `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
           SELECT p.local_id, COALESCE(tv.version, 1) + 1, ?, ?
           FROM photos p
           LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
           LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
           LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
           WHERE p.local_id IN (SELECT value FROM json_each(?))
             AND p.asset_status = 'active'
             AND ${restoredEligibilityCond}
           ON CONFLICT(photo_id) DO UPDATE SET
             version = triage_decision_versions.version + 1,
             last_mutation_id = excluded.last_mutation_id,
             updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, activeIdsJson, mutationId),
      db
        .prepare(
          `UPDATE delete_job_recovery
           SET protection_invalidated = 1, updated_at = ?
           WHERE job_id IN (
             SELECT DISTINCT td.delete_job_id
             FROM triage_decisions td
             JOIN delete_jobs dj ON dj.id = td.delete_job_id
             JOIN photos p ON p.local_id = td.photo_id
             LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
             WHERE td.photo_id IN (SELECT value FROM json_each(?))
               AND p.asset_status = 'active'
               AND dj.status = 'running'
               AND (
                 (pss.deleted_at IS NOT NULL AND p.synced_at > pss.deleted_at)
                 OR EXISTS (
                   SELECT 1 FROM ingest_restored_photos_scratch rs
                   WHERE rs.mutation_id = ? AND rs.photo_id = p.local_id
                 )
               )
           )`,
        )
        .bind(now, activeIdsJson, mutationId),
      db
        .prepare(
          `INSERT INTO triage_decisions (photo_id, decision, decided_by, source_quiz_id, delete_job_id, decided_at)
           SELECT
             p.local_id,
             'pending',
             'user',
             NULL,
             NULL,
             p.synced_at
           FROM photos p
           LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
           LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
           WHERE p.local_id IN (SELECT value FROM json_each(?))
             AND p.asset_status = 'active'
             AND ${restoredEligibilityCond}
           ON CONFLICT(photo_id) DO UPDATE SET
             decision = 'pending',
             decided_by = 'user',
             delete_job_id = CASE
               WHEN triage_decisions.delete_job_id IS NOT NULL AND EXISTS (
                 SELECT 1 FROM delete_jobs dj WHERE dj.id = triage_decisions.delete_job_id AND dj.status = 'running'
               ) THEN triage_decisions.delete_job_id
               ELSE NULL
             END,
             decided_at = MAX(COALESCE(triage_decisions.decided_at, 0), excluded.decided_at)`,
        )
        .bind(activeIdsJson, mutationId),
      db
        .prepare(
          `UPDATE photo_safety_state
           SET deleted_at = NULL, updated_at = ?
           WHERE deleted_at IS NOT NULL
             AND photo_id IN (
               SELECT p.local_id FROM photos p
               WHERE p.local_id IN (SELECT value FROM json_each(?))
                 AND p.asset_status = 'active'
                 AND p.synced_at > photo_safety_state.deleted_at
             )`,
        )
        .bind(now, activeIdsJson),
      // P2-4 (R7) + P2-2 (R12): If a previously deleted/missing photo restored to active and now
      // lacks a valid user decision, re-open any resolved/skipped cluster containing it BEFORE day counters recalculate!
      db
        .prepare(
          `UPDATE burst_clusters
           SET cluster_status = 'pending'
           WHERE cluster_status IN ('resolved', 'skipped')
             AND EXISTS (
               SELECT 1
               FROM ingest_restored_photos_scratch rs
               JOIN burst_cluster_members m ON m.photo_id = rs.photo_id
               JOIN photos p ON p.local_id = m.photo_id
               LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
               LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
               LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
               LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
               WHERE rs.mutation_id = ?
                 AND m.cluster_id = burst_clusters.id
                 AND p.asset_status = 'active'
                 AND p.day_key = burst_clusters.day_key
                 AND ${SQL_IS_NOT_PROTECTED}
                 AND (
                   td.photo_id IS NULL
                   OR td.decided_by != 'user'
                   OR td.decision NOT IN ('keep', 'stage_delete')
                 )
             )`,
        )
        .bind(mutationId),
      db
        .prepare("DELETE FROM ingest_restored_photos_scratch WHERE mutation_id = ?")
        .bind(mutationId),
    );
  }

  // P1-3 + P1-4 + P2-3 + P2-2 (R13): Persist monotonic REAL-precision photo_safety_state.deleted_at
  // ONLY for genuinely accepted deleted snapshots (excluding pre-existing deleted tombstones in
  // pre_del scratch AND requiring caller library ownership), then clean up pre_del scratch!
  if (incomingDeletedPhotos.length > 0) {
    const deletedPhotosJson = JSON.stringify(incomingDeletedPhotos);
    const acceptedDeletedCond = `p.asset_status = 'deleted'
      AND ${photoOwnedByCallerSql("p.local_id")}
      AND NOT EXISTS (
        SELECT 1 FROM ingest_triage_changed_scratch pre
        WHERE pre.mutation_id = ? AND pre.photo_id = p.local_id
      )`;
    statements.push(
      db
        .prepare(
          `INSERT INTO photo_safety_state (photo_id, explicit_protected, deleted_at, updated_at)
           SELECT p.local_id, 0, CAST(json_extract(j.value, '$.at') AS REAL), ?
           FROM json_each(?) j
           JOIN photos p ON p.local_id = json_extract(j.value, '$.id')
           WHERE ${acceptedDeletedCond}
             AND CAST(json_extract(j.value, '$.at') AS REAL) >= p.synced_at
           ON CONFLICT(photo_id) DO UPDATE SET
             deleted_at = MAX(COALESCE(photo_safety_state.deleted_at, 0), excluded.deleted_at),
             updated_at = excluded.updated_at`,
        )
        .bind(now, deletedPhotosJson, ...callerLibBind, preDeletedScratchKey),
      db
        .prepare(
          `UPDATE delete_job_recovery
           SET protection_invalidated = 1, updated_at = ?
           WHERE job_id IN (
             SELECT DISTINCT td.delete_job_id
             FROM triage_decisions td
             JOIN delete_jobs dj ON dj.id = td.delete_job_id
             JOIN photos p ON p.local_id = td.photo_id
             WHERE td.photo_id IN (SELECT json_extract(j.value, '$.id') FROM json_each(?) j)
               AND ${acceptedDeletedCond}
               AND dj.status = 'running'
           )`,
        )
        .bind(now, deletedPhotosJson, ...callerLibBind, preDeletedScratchKey),
      db
        .prepare(
          `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
           SELECT td.photo_id, COALESCE(tv.version, 1) + 1, ?, ?
           FROM triage_decisions td
           JOIN photos p ON p.local_id = td.photo_id
           LEFT JOIN triage_decision_versions tv ON tv.photo_id = td.photo_id
           WHERE td.photo_id IN (SELECT json_extract(j.value, '$.id') FROM json_each(?) j)
             AND ${acceptedDeletedCond}
             AND td.decision != 'deleted'
             AND (
               td.delete_job_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM delete_jobs dj WHERE dj.id = td.delete_job_id AND dj.status = 'running'
               )
             )
           ON CONFLICT(photo_id) DO UPDATE SET
             version = triage_decision_versions.version + 1,
             last_mutation_id = excluded.last_mutation_id,
             updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, deletedPhotosJson, ...callerLibBind, preDeletedScratchKey),
      db
        .prepare(
          `UPDATE triage_decisions
           SET decision = 'deleted',
               decided_by = 'ai',
               delete_job_id = NULL,
               decided_at = ?
           WHERE photo_id IN (
             SELECT p.local_id FROM photos p
             WHERE p.local_id IN (SELECT json_extract(j.value, '$.id') FROM json_each(?) j)
               AND ${acceptedDeletedCond}
           )
             AND decision != 'deleted'
             AND (
               delete_job_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM delete_jobs dj WHERE dj.id = triage_decisions.delete_job_id AND dj.status = 'running'
               )
             )`,
        )
        .bind(now, deletedPhotosJson, ...callerLibBind, preDeletedScratchKey),
      db
        .prepare("DELETE FROM ingest_triage_changed_scratch WHERE mutation_id = ?")
        .bind(preDeletedScratchKey),
    );
  }

  // P2-4 + P2-5: Keep queued delete job counts and empty-job auto-cancellation synchronized across
  // ALL ingest branches that detach queued members (external deletion, explicit protection, AND
  // missing/deleted -> active restoration)!
  if (
    incomingDeletedPhotos.length > 0 ||
    protectedDecisions.length > 0 ||
    incomingActivePhotoIds.length > 0
  ) {
    statements.push(
      db
        .prepare(
          `UPDATE delete_jobs
           SET status = 'cancelled',
               executed_at = ?,
               photo_count = 0,
               estimated_bytes = 0,
               error_message = '任务中的照片已在同步后变为受保护、已删除或已恢复，已自动取消排队'
           WHERE status = 'queued'
             AND NOT EXISTS (SELECT 1 FROM triage_decisions WHERE delete_job_id = delete_jobs.id)`,
        )
        .bind(now),
      db.prepare(
        `UPDATE delete_jobs
           SET photo_count = (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = delete_jobs.id),
               estimated_bytes = COALESCE((
                 SELECT SUM(COALESCE(p.orig_bytes, 0))
                 FROM triage_decisions td
                 JOIN photos p ON p.local_id = td.photo_id
                 WHERE td.delete_job_id = delete_jobs.id
               ), 0)
           WHERE status = 'queued'
             AND (
               photo_count != (SELECT COUNT(*) FROM triage_decisions WHERE delete_job_id = delete_jobs.id)
               OR estimated_bytes != COALESCE((
                 SELECT SUM(COALESCE(p.orig_bytes, 0))
                 FROM triage_decisions td
                 JOIN photos p ON p.local_id = td.photo_id
                 WHERE td.delete_job_id = delete_jobs.id
               ), 0)
             )`,
      ),
    );
  }

  // P2-5 + P2-2 (R12): If member updates introduced a genuinely NEW active, non-protected, same-day
  // photo (absent from prior membership) lacking an explicit user keep/stage_delete decision into
  // an already-resolved or skipped cluster, re-open it to 'pending' BEFORE day counters recalculate!
  if (clustersWithUpdatedMembers.size > 0) {
    statements.push(
      db
        .prepare(
          `UPDATE burst_clusters
           SET cluster_status = 'pending'
           WHERE id IN (SELECT value FROM json_each(?))
             AND cluster_status IN ('resolved', 'skipped')
             AND EXISTS (
               SELECT 1
               FROM burst_cluster_members m
               JOIN photos p ON p.local_id = m.photo_id
               LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
               LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
               LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
               LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
               WHERE m.cluster_id = burst_clusters.id
                 AND p.asset_status = 'active'
                 AND p.day_key = burst_clusters.day_key
                 AND ${SQL_IS_NOT_PROTECTED}
                 AND (
                   td.photo_id IS NULL
                   OR td.decided_by != 'user'
                   OR td.decision NOT IN ('keep', 'stage_delete')
                 )
                 AND NOT EXISTS (
                   SELECT 1 FROM ingest_cluster_members_scratch prev
                   WHERE prev.mutation_id = ?
                     AND prev.cluster_id = burst_clusters.id
                     AND prev.photo_id = m.photo_id
                 )
             )`,
        )
        .bind(JSON.stringify(Array.from(clustersWithUpdatedMembers)), mutationId),
      db
        .prepare("DELETE FROM ingest_cluster_members_scratch WHERE mutation_id = ?")
        .bind(mutationId),
    );
  }

  // P0-2 + P2-1 (R14): Invalidate a running delete job ONLY when the touched photo is ACTUALLY
  // protected in D1 after UPSERTs (so a stale rejected document/favorite/adjustment/can_delete=0
  // replay NEVER spuriously invalidates an active running delete job!).
  if (newlyProtectedPhotoIds.size > 0) {
    statements.push(
      db
        .prepare(
          `UPDATE delete_job_recovery
           SET protection_invalidated = 1, updated_at = ?
           WHERE job_id IN (
             SELECT DISTINCT td.delete_job_id
             FROM triage_decisions td
             JOIN delete_jobs dj ON dj.id = td.delete_job_id
             JOIN photos p ON p.local_id = td.photo_id
             LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
             LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
             LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
             WHERE td.photo_id IN (SELECT value FROM json_each(?))
               AND ${photoOwnedByCallerSql("td.photo_id")}
               AND dj.status = 'running'
               AND NOT (${SQL_IS_NOT_PROTECTED})
           )`,
        )
        .bind(now, JSON.stringify(Array.from(newlyProtectedPhotoIds)), ...callerLibBind),
    );
  }

  // Fixed-parameter json_each(?) reconciliation (never exceeds Cloudflare D1's 100-param limit).
  // P1-1 + P2-3 + P1-1/P1-2 (R13): Schema guarantees batchSnapshotAt !== null whenever any
  // reconcile map is non-empty, and known libraries strictly only reconcile owned entities!
  if (batch.reconcile) {
    const reconcileFaceEntries = Object.entries(batch.reconcile.active_face_ids_by_photo);
    if (reconcileFaceEntries.length > 0) {
      const faceSnapAt = batchSnapshotAt as number;
      for (const [photoId, keepFaceIds] of reconcileFaceEntries) {
        const keepJson = JSON.stringify(keepFaceIds);
        statements.push(
          db
            .prepare(
              `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
               SELECT DISTINCT photo_id, ?, ? FROM photo_faces
               WHERE photo_id = ?
                 AND id NOT IN (SELECT value FROM json_each(?))
                 AND ${photoOwnedByCallerSql("photo_faces.photo_id")}
                 AND NOT EXISTS (
                   SELECT 1 FROM photo_face_watermarks fw
                   WHERE fw.photo_id = photo_faces.photo_id AND fw.snapshot_at > ?
                 )
               ON CONFLICT(photo_id) DO UPDATE SET
                 mutation_id = excluded.mutation_id,
                 updated_at = excluded.updated_at`,
            )
            .bind(mutationId, now, photoId, keepJson, ...callerLibBind, faceSnapAt),
          db
            .prepare(
              `DELETE FROM photo_faces
               WHERE photo_id = ?
                 AND id NOT IN (SELECT value FROM json_each(?))
                 AND ${photoOwnedByCallerSql("photo_faces.photo_id")}
                 AND NOT EXISTS (
                   SELECT 1 FROM photo_face_watermarks fw
                   WHERE fw.photo_id = photo_faces.photo_id AND fw.snapshot_at > ?
                 )`,
            )
            .bind(photoId, keepJson, ...callerLibBind, faceSnapAt),
        );
      }
      statements.push(
        db
          .prepare(
            `INSERT INTO photo_face_watermarks (photo_id, snapshot_at, updated_at)
             SELECT p.local_id, ?, ?
             FROM photos p
             WHERE p.local_id IN (SELECT value FROM json_each(?))
               AND ${photoOwnedByCallerSql("p.local_id")}
             ON CONFLICT(photo_id) DO UPDATE SET
               snapshot_at = MAX(photo_face_watermarks.snapshot_at, excluded.snapshot_at),
               updated_at = excluded.updated_at`,
          )
          .bind(
            faceSnapAt,
            now,
            JSON.stringify(reconcileFaceEntries.map(([pid]) => pid)),
            ...callerLibBind,
          ),
      );
    }

    // P1-1 (R10/R11/R16) + P1-2 (R13/R15): Day-level scene & burst_cluster reconciliation shares
    // ONE unified day+scope atomic gate (`noBlockedPartialSceneOnDaySql` / `noBlockedPartialClusterOnDaySql`)
    // across FTS dirty-marking, DELETE, AND ingest_day_watermarks advancement! If ANY omitted
    // caller-intersecting entity on a day has an unowned/foreign member, the ENTIRE day+scope
    // reconcile (including deleting other entities on that day AND advancing its watermark) skips
    // atomically so deleted entities can NEVER be resurrected by an older replay!
    const reconcileSceneEntries = Object.entries(batch.reconcile.active_scene_ids_by_day);
    if (reconcileSceneEntries.length > 0) {
      const libId = effectiveLibraryId as string;
      const recSnapAt = batchSnapshotAt as number;
      const sceneWmGate = dayWatermarkAllowsSql("scenes", "?");
      const sceneReconcileEligibleSql = (sceneIdExpr: string) => `(
        (
          EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = ${sceneIdExpr} AND ssl.library_id = ?)
          OR (
            NOT EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = ${sceneIdExpr})
            AND EXISTS (
              SELECT 1 FROM scene_photos sp2
              JOIN photo_source_libraries psl ON psl.photo_id = sp2.photo_id
              WHERE sp2.scene_id = ${sceneIdExpr} AND psl.library_id = ?
            )
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM scene_photos sp2
          WHERE sp2.scene_id = ${sceneIdExpr}
            AND NOT EXISTS (
              SELECT 1 FROM photo_source_libraries psl
              WHERE psl.photo_id = sp2.photo_id AND psl.library_id = ?
            )
        )
      )`;
      const noBlockedPartialSceneOnDaySql = (
        dayExpr: string,
        keepSelectSql: string,
      ) => `NOT EXISTS (
        SELECT 1 FROM scenes sb
        WHERE sb.day_key = ${dayExpr}
          AND sb.id NOT IN (${keepSelectSql})
          AND (
            EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = sb.id AND ssl.library_id = ?)
            OR (
              NOT EXISTS (SELECT 1 FROM scene_source_libraries ssl WHERE ssl.scene_id = sb.id)
              AND EXISTS (
                SELECT 1 FROM scene_photos sp2
                JOIN photo_source_libraries psl ON psl.photo_id = sp2.photo_id
                WHERE sp2.scene_id = sb.id AND psl.library_id = ?
              )
            )
          )
          AND EXISTS (
            SELECT 1 FROM scene_photos sp2
            WHERE sp2.scene_id = sb.id
              AND NOT EXISTS (
                SELECT 1 FROM photo_source_libraries psl
                WHERE psl.photo_id = sp2.photo_id AND psl.library_id = ?
              )
          )
      )`;
      for (const [dayKey, keepSceneIds] of reconcileSceneEntries) {
        const keepJson = JSON.stringify(keepSceneIds);
        const wmBinds = [dayKey, recSnapAt, watermarkLibScope, watermarkLibScope];
        const dayGuardBinds = [dayKey, keepJson, libId, libId, libId];
        statements.push(
          db
            .prepare(
              `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
               SELECT DISTINCT sp.photo_id, ?, ? FROM scene_photos sp
               JOIN scenes s ON s.id = sp.scene_id
               WHERE s.day_key = ?
                 AND s.id NOT IN (SELECT value FROM json_each(?))
                 AND ${sceneWmGate}
                 AND ${sceneReconcileEligibleSql("s.id")}
                 AND ${noBlockedPartialSceneOnDaySql("?", "SELECT value FROM json_each(?)")}
               ON CONFLICT(photo_id) DO UPDATE SET
                 mutation_id = excluded.mutation_id,
                 updated_at = excluded.updated_at`,
            )
            .bind(
              mutationId,
              now,
              dayKey,
              keepJson,
              ...wmBinds,
              libId,
              libId,
              libId,
              ...dayGuardBinds,
            ),
          db
            .prepare(
              `DELETE FROM scenes
               WHERE day_key = ?
                 AND id NOT IN (SELECT value FROM json_each(?))
                 AND ${sceneWmGate}
                 AND ${sceneReconcileEligibleSql("scenes.id")}
                 AND ${noBlockedPartialSceneOnDaySql("?", "SELECT value FROM json_each(?)")}`,
            )
            .bind(dayKey, keepJson, ...wmBinds, libId, libId, libId, ...dayGuardBinds),
        );
      }
      const sceneReconcileSpecsJson = JSON.stringify(
        reconcileSceneEntries.map(([day, keep]) => ({ day, keep })),
      );
      statements.push(
        db
          .prepare(
            `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
             SELECT ?, json_extract(j.value, '$.day'), 'scenes', ?, ?
             FROM json_each(?) j
             WHERE ${dayWatermarkAllowsSql("scenes", "json_extract(j.value, '$.day')")}
               AND ${noBlockedPartialSceneOnDaySql(
                 "json_extract(j.value, '$.day')",
                 "SELECT value FROM json_each(j.value, '$.keep')",
               )}
             ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
               snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
               updated_at = MAX(ingest_day_watermarks.updated_at + 1, excluded.updated_at)`,
          )
          .bind(
            watermarkLibScope,
            recSnapAt,
            now,
            sceneReconcileSpecsJson,
            recSnapAt,
            watermarkLibScope,
            watermarkLibScope,
            libId,
            libId,
            libId,
          ),
      );
    }

    const reconcileClusterEntries = Object.entries(batch.reconcile.active_cluster_ids_by_day);
    if (reconcileClusterEntries.length > 0) {
      const libId = effectiveLibraryId as string;
      const recSnapAt = batchSnapshotAt as number;
      const recClusterWmGate = dayWatermarkAllowsSql("clusters", "?");
      const clusterReconcileEligibleSql = (clusterIdExpr: string) => `(
        (
          EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = ${clusterIdExpr} AND csl.library_id = ?)
          OR (
            NOT EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = ${clusterIdExpr})
            AND EXISTS (
              SELECT 1 FROM burst_cluster_members m2
              JOIN photo_source_libraries psl ON psl.photo_id = m2.photo_id
              WHERE m2.cluster_id = ${clusterIdExpr} AND psl.library_id = ?
            )
          )
        )
        AND NOT EXISTS (
          SELECT 1 FROM burst_cluster_members m2
          WHERE m2.cluster_id = ${clusterIdExpr}
            AND NOT EXISTS (
              SELECT 1 FROM photo_source_libraries psl
              WHERE psl.photo_id = m2.photo_id AND psl.library_id = ?
            )
        )
      )`;
      const noBlockedPartialClusterOnDaySql = (
        dayExpr: string,
        keepSelectSql: string,
      ) => `NOT EXISTS (
        SELECT 1 FROM burst_clusters bc
        WHERE bc.day_key = ${dayExpr}
          AND bc.id NOT IN (${keepSelectSql})
          AND bc.updated_at <= ?
          AND (
            EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = bc.id AND csl.library_id = ?)
            OR (
              NOT EXISTS (SELECT 1 FROM cluster_source_libraries csl WHERE csl.cluster_id = bc.id)
              AND EXISTS (
                SELECT 1 FROM burst_cluster_members m2
                JOIN photo_source_libraries psl ON psl.photo_id = m2.photo_id
                WHERE m2.cluster_id = bc.id AND psl.library_id = ?
              )
            )
          )
          AND EXISTS (
            SELECT 1 FROM burst_cluster_members m2
            WHERE m2.cluster_id = bc.id
              AND NOT EXISTS (
                SELECT 1 FROM photo_source_libraries psl
                WHERE psl.photo_id = m2.photo_id AND psl.library_id = ?
              )
          )
      )`;
      for (const [dayKey, keepClusterIds] of reconcileClusterEntries) {
        const keepJson = JSON.stringify(keepClusterIds);
        const wmBinds = [recSnapAt, dayKey, recSnapAt, watermarkLibScope, watermarkLibScope];
        const dayGuardBinds = [dayKey, keepJson, recSnapAt, libId, libId, libId];
        statements.push(
          db
            .prepare(
              `DELETE FROM burst_clusters
               WHERE day_key = ?
                 AND id NOT IN (SELECT value FROM json_each(?))
                 AND burst_clusters.updated_at <= ?
                 AND ${recClusterWmGate}
                 AND ${clusterReconcileEligibleSql("burst_clusters.id")}
                 AND ${noBlockedPartialClusterOnDaySql("?", "SELECT value FROM json_each(?)")}`,
            )
            .bind(dayKey, keepJson, ...wmBinds, libId, libId, libId, ...dayGuardBinds),
        );
      }
      const clusterReconcileSpecsJson = JSON.stringify(
        reconcileClusterEntries.map(([day, keep]) => ({ day, keep })),
      );
      statements.push(
        db
          .prepare(
            `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
             SELECT ?, json_extract(j.value, '$.day'), 'clusters', ?, ?
             FROM json_each(?) j
             WHERE ${dayWatermarkAllowsSql("clusters", "json_extract(j.value, '$.day')")}
               AND ${noBlockedPartialClusterOnDaySql(
                 "json_extract(j.value, '$.day')",
                 "SELECT value FROM json_each(j.value, '$.keep')",
               )}
             ON CONFLICT(library_id, day_key, scope) DO UPDATE SET
               snapshot_at = MAX(ingest_day_watermarks.snapshot_at, excluded.snapshot_at),
               updated_at = MAX(ingest_day_watermarks.updated_at + 1, excluded.updated_at)`,
          )
          .bind(
            watermarkLibScope,
            recSnapAt,
            now,
            clusterReconcileSpecsJson,
            recSnapAt,
            watermarkLibScope,
            watermarkLibScope,
            recSnapAt,
            libId,
            libId,
            libId,
          ),
      );
    }
  }

  // P2-2 & P2-4: Reconcile server-authoritative day photo_count & pending_quiz_count AFTER all
  // photo moves, cluster re-opens, and reconciliations complete, including in-transaction prior
  // day_keys captured in ingest_affected_days_scratch!
  if (affectedDayKeysForRecalc.size > 0) {
    const reconciledClusterDaysJson = JSON.stringify(Array.from(reconciledClusterDayKeys));
    const affectedDaysJson = JSON.stringify(Array.from(affectedDayKeysForRecalc));
    const { triageStatusExpr, reviewedAtExpr } = buildDayStatusSql({
      ingestDoneGateSql:
        "EXISTS (SELECT 1 FROM burst_clusters bc WHERE bc.day_key = days.day_key) OR days.day_key IN (SELECT value FROM json_each(?)) OR triage_status = 'done'",
    });
    statements.push(
      db
        .prepare(
          `UPDATE days
           SET photo_count = CASE
                 WHEN EXISTS (SELECT 1 FROM photos p WHERE p.day_key = days.day_key)
                   THEN (SELECT COUNT(*) FROM photos p WHERE p.day_key = days.day_key AND p.asset_status != 'deleted')
                 WHEN days.day_key IN (SELECT value FROM json_each(?))
                   OR days.day_key IN (SELECT day_key FROM ingest_affected_days_scratch WHERE mutation_id = ?)
                   THEN 0
                 ELSE photo_count
               END,
               pending_quiz_count = CASE
                 WHEN EXISTS (SELECT 1 FROM burst_clusters bc WHERE bc.day_key = days.day_key)
                   THEN ${SQL_DAY_PENDING_ACTIVE_CLUSTERS}
                 WHEN days.day_key IN (SELECT value FROM json_each(?)) OR triage_status = 'done' THEN 0
                 ELSE pending_quiz_count
               END,
               triage_status = ${triageStatusExpr},
               reviewed_at = ${reviewedAtExpr}
           WHERE day_key IN (SELECT value FROM json_each(?))
              OR day_key IN (SELECT day_key FROM ingest_affected_days_scratch WHERE mutation_id = ?)`,
        )
        .bind(
          reconciledClusterDaysJson,
          mutationId,
          reconciledClusterDaysJson,
          reconciledClusterDaysJson,
          reconciledClusterDaysJson,
          now,
          affectedDaysJson,
          mutationId,
        ),
    );
  }
  if (batch.photos.length > 0) {
    statements.push(
      db.prepare("DELETE FROM ingest_affected_days_scratch WHERE mutation_id = ?").bind(mutationId),
    );
  }

  if (directDirtyPhotoIds.size > 0) {
    statements.push(
      db
        .prepare(
          `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
           SELECT value, ?, ? FROM json_each(?)
           WHERE 1 = 1
           ON CONFLICT(photo_id) DO UPDATE SET
             mutation_id = excluded.mutation_id,
             updated_at = excluded.updated_at`,
        )
        .bind(mutationId, now, JSON.stringify(Array.from(directDirtyPhotoIds))),
    );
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
      if (message.includes("CLUSTER_MEMBER_LIMIT_EXCEEDED")) {
        return errorJson(
          "CLUSTER_MEMBER_LIMIT_EXCEEDED",
          `Burst cluster exceeds the maximum of ${MAX_CLUSTER_MEMBERS} members`,
          400,
        );
      }
      if (message.includes("LIBRARY_MISMATCH")) {
        return errorJson(
          "LIBRARY_MISMATCH",
          "One or more photos already belong to a different Apple Photos library",
          409,
        );
      }
      if (message.includes("FACE_OWNER_CONFLICT")) {
        return errorJson(
          "FACE_OWNER_CONFLICT",
          "One or more face IDs already belong to a different photo",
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
