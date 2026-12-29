import * as v from "valibot";
import { errorJson } from "../errors.ts";
import { resolvePersonLabel } from "../people-render.ts";
import type { Env } from "../types.ts";
import {
  type AlbumPhotoDto,
  PHOTO_FROM_JOINS,
  PHOTO_SELECT_COLUMNS,
  type PhotoFaceDto,
  type PhotoJoinedRow,
  isValidCalendarDate,
  loadAllPeople,
  mapPhotoRow,
  renderOptionalText,
} from "./album.ts";

export interface ProtectablePhotoRow {
  readonly is_favorite: number;
  readonly override_favorite?: number | null;
  readonly explicit_protected?: number | null;
  readonly adjustments_state: number;
  readonly can_delete: number;
  readonly effective_category: string | null;
  readonly decision: string | null;
}

export function isPhotoProtectedRow(row: ProtectablePhotoRow): boolean {
  return (
    row.is_favorite === 1 ||
    row.override_favorite === 1 ||
    row.explicit_protected === 1 ||
    row.adjustments_state !== 0 ||
    row.can_delete === 0 ||
    row.effective_category === "document" ||
    row.decision === "protected"
  );
}

interface CurationPhotoRow extends PhotoJoinedRow {
  override_favorite: number;
  explicit_protected: number;
  decision_version: number;
}

interface CurationClusterRow {
  id: string;
  day_key: string;
  scene_id: string | null;
  kind: string;
  start_ts: number;
  span_sec: number;
  photo_count: number;
  distinct_multi: number | null;
  recommended_keep_count: number;
  winner_photo_id: string | null;
  winner_confidence: number | null;
  stage2_model: string | null;
  cluster_status: string;
  updated_at: number;
  day_story_title: string | null;
  day_place_summary: string | null;
  scene_title: string | null;
  scene_place_label: string | null;
}

interface CurationMemberRow {
  cluster_id: string;
  photo_id: string;
  rank_order: number;
  choice_prob: number | null;
  rank_score: number | null;
  sharp_score: number | null;
  expr_score: number | null;
  redundant_prob: number | null;
  recommended_keep: number;
}

interface FaceRow {
  id: number;
  photo_id: string;
  person_id: number | null;
  bbox_x: number;
  bbox_y: number;
  bbox_w: number;
  bbox_h: number;
  capture_quality: number | null;
}

const NON_NEG_INT_RE = /^\d+$/;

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

export const CURATION_PHOTO_SELECT = `${PHOTO_SELECT_COLUMNS},
  COALESCE(ppo.user_favorite, 0) AS override_favorite,
  COALESCE(pss.explicit_protected, 0) AS explicit_protected,
  COALESCE(tv.version, 1) AS decision_version`;

export const CURATION_PHOTO_FROM = `${PHOTO_FROM_JOINS}
  LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
  LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
  LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id`;

export const SQL_IS_PROTECTED = `(
  p.is_favorite = 1
  OR COALESCE(ppo.user_favorite, 0) = 1
  OR COALESCE(pss.explicit_protected, 0) = 1
  OR p.adjustments_state != 0
  OR p.can_delete = 0
  OR COALESCE(ai.effective_category, '') = 'document'
  OR COALESCE(td.decision, 'pending') = 'protected'
)`;

export const SQL_IS_NOT_PROTECTED = `(
  p.is_favorite = 0
  AND COALESCE(ppo.user_favorite, 0) = 0
  AND COALESCE(pss.explicit_protected, 0) = 0
  AND p.adjustments_state = 0
  AND p.can_delete = 1
  AND COALESCE(ai.effective_category, '') != 'document'
  AND COALESCE(td.decision, 'pending') != 'protected'
)`;

export const SQL_CLUSTER_HAS_ACTIVE_MEMBER = `EXISTS (
  SELECT 1 FROM burst_cluster_members m
  JOIN photos p ON p.local_id = m.photo_id
  WHERE m.cluster_id = bc.id
    AND p.asset_status = 'active'
    AND p.day_key = bc.day_key
)`;

export const SQL_PHOTO_NOT_USER_DECIDED =
  "(td.photo_id IS NULL OR td.decided_by != 'user' OR td.decision NOT IN ('keep', 'stage_delete'))";

export const SQL_DAY_ALL_NON_PROTECTED_USER_DECIDED = `NOT EXISTS (
  SELECT 1
  FROM photos p
  LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
  LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
  LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
  LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
  WHERE p.day_key = days.day_key
    AND p.asset_status = 'active'
    AND ${SQL_IS_NOT_PROTECTED}
    AND ${SQL_PHOTO_NOT_USER_DECIDED}
)`;

export const SQL_DAY_HAS_USER_PROGRESS = `(
  EXISTS (
    SELECT 1 FROM burst_clusters bc
    WHERE bc.day_key = days.day_key
      AND bc.cluster_status = 'resolved'
      AND ${SQL_CLUSTER_HAS_ACTIVE_MEMBER}
  )
  OR EXISTS (
    SELECT 1 FROM photos p
    JOIN triage_decisions td ON td.photo_id = p.local_id
    WHERE p.day_key = days.day_key
      AND td.decided_by = 'user'
      AND td.decision IN ('keep', 'stage_delete', 'deleted')
  )
)`;

export const SQL_DAY_PENDING_ACTIVE_CLUSTERS = `(
  SELECT COUNT(*) FROM burst_clusters bc
  WHERE bc.day_key = days.day_key
    AND bc.cluster_status = 'pending'
    AND ${SQL_CLUSTER_HAS_ACTIVE_MEMBER}
)`;

export const SQL_DAY_IS_COMPLETE = `(
  ${SQL_DAY_PENDING_ACTIVE_CLUSTERS} = 0
  AND ${SQL_DAY_ALL_NON_PROTECTED_USER_DECIDED}
)`;

export const SQL_AI_ANALYSIS_UPSERT_CONFLICT_WHERE = `(
  excluded.triage_at > photo_ai_analysis.triage_at
  OR (
    excluded.triage_at = photo_ai_analysis.triage_at
    AND (
      COALESCE(photo_ai_analysis.effective_category, '') != 'document'
      OR excluded.effective_category = 'document'
    )
  )
)`;

/**
 * Shared day completion invariant (`SQL_DAY_IS_COMPLETE`) combined with explicit entry-specific
 * initialization rules across organize-commit, curation, delete-jobs, and ingest:
 * - Default (curation / delete-jobs): `done` iff complete; `in_progress` iff any human progress exists; else `unstarted`.
 * - `alwaysStarted: true` (active user organize-commit): committing an organize session always transitions the day
 *   at least to `in_progress` (or `done` when complete), never returning to `unstarted`.
 * - `ingestDoneGateSql` (passive background ingest): prevents passive sync from marking a burst-less all-protected
 *   day `done` before burst clusters exist, clusters were reconciled, or the day was already `done`.
 */
export function buildDayStatusSql(options?: {
  readonly alwaysStarted?: boolean;
  readonly ingestDoneGateSql?: string;
}): {
  readonly triageStatusExpr: string;
  readonly reviewedAtExpr: string;
} {
  const doneCond = options?.ingestDoneGateSql
    ? `(${SQL_DAY_IS_COMPLETE} AND (${options.ingestDoneGateSql}))`
    : SQL_DAY_IS_COMPLETE;
  const inProgressCond = options?.alwaysStarted
    ? `(${SQL_DAY_HAS_USER_PROGRESS} OR 1 = 1)`
    : SQL_DAY_HAS_USER_PROGRESS;
  return {
    triageStatusExpr: `CASE
      WHEN ${doneCond} THEN 'done'
      WHEN ${inProgressCond} THEN 'in_progress'
      ELSE 'unstarted'
    END`,
    reviewedAtExpr: `CASE
      WHEN ${doneCond} THEN COALESCE(reviewed_at, ?)
      ELSE NULL
    END`,
  };
}

const SQL_TOPIC_DECISION_ORDER = `CASE COALESCE(td.decision, 'pending')
  WHEN 'pending' THEN 0
  WHEN 'stage_delete' THEN 1
  ELSE 2
END ASC`;

export async function handleGetCurationQueue(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const dayFilter = url.searchParams.get("day");
  if (dayFilter && !isValidCalendarDate(dayFilter)) {
    return errorJson("BAD_REQUEST", "Invalid day filter (expected YYYY-MM-DD)", 400);
  }
  const statusFilter = url.searchParams.get("status") ?? "pending";
  if (statusFilter !== "pending" && statusFilter !== "all") {
    return errorJson("BAD_REQUEST", "status must be 'pending' or 'all'", 400);
  }
  const clusterLimit = parseBoundedInt(url.searchParams.get("cluster_limit"), 100, 1, 200);
  const clusterOffset = parseBoundedInt(url.searchParams.get("cluster_offset"), 0, 0, 100_000);
  const topicLimit = parseBoundedInt(url.searchParams.get("topic_limit"), 120, 1, 200);
  const topicOffset = parseBoundedInt(url.searchParams.get("topic_offset"), 0, 0, 100_000);
  if (
    clusterLimit === null ||
    clusterOffset === null ||
    topicLimit === null ||
    topicOffset === null
  ) {
    return errorJson("BAD_REQUEST", "Invalid pagination parameters", 400);
  }

  const clusterWhere: string[] = [SQL_CLUSTER_HAS_ACTIVE_MEMBER];
  const clusterBinds: unknown[] = [];
  if (statusFilter === "pending") {
    clusterWhere.push("bc.cluster_status = 'pending'");
  }
  if (dayFilter) {
    clusterWhere.push("bc.day_key = ?");
    clusterBinds.push(dayFilter);
  }
  const clusterWhereSql = `WHERE ${clusterWhere.join(" AND ")}`;

  const dayPhotoClause = dayFilter ? "AND p.day_key = ?" : "";
  const dayClusterClause = dayFilter ? "AND bc.day_key = ?" : "";
  const dayPhotoBinds = dayFilter ? [dayFilter] : [];
  const summaryBinds = dayFilter
    ? [dayFilter, dayFilter, dayFilter, dayFilter, dayFilter, dayFilter, dayFilter, dayFilter]
    : [];

  const [peopleData, clustersRes, summaryRow, foodRes, screenshotRes, lowQualityRes, protectedRes] =
    await Promise.all([
      loadAllPeople(env.DB),
      env.DB.prepare(
        `SELECT
           bc.id, bc.day_key, bc.scene_id, bc.kind, bc.start_ts, bc.span_sec,
           bc.photo_count, bc.distinct_multi, bc.recommended_keep_count,
           bc.winner_photo_id, bc.winner_confidence, bc.stage2_model,
           bc.cluster_status, bc.updated_at,
           d.story_title AS day_story_title,
           d.place_summary AS day_place_summary,
           s.scene_title,
           s.place_label AS scene_place_label
         FROM burst_clusters bc
         LEFT JOIN days d ON d.day_key = bc.day_key
         LEFT JOIN scenes s ON s.id = bc.scene_id AND s.day_key = bc.day_key
         ${clusterWhereSql}
         ORDER BY bc.day_key DESC, bc.start_ts ASC, bc.id ASC
         LIMIT ? OFFSET ?`,
      )
        .bind(...clusterBinds, clusterLimit + 1, clusterOffset)
        .all<CurationClusterRow>(),
      env.DB.prepare(
        `SELECT
           (SELECT COUNT(*) FROM burst_clusters bc
            WHERE bc.cluster_status = 'pending' AND ${SQL_CLUSTER_HAS_ACTIVE_MEMBER} ${dayClusterClause}) AS pending_clusters,
           (SELECT COUNT(*) FROM burst_clusters bc
            WHERE bc.cluster_status = 'resolved' AND ${SQL_CLUSTER_HAS_ACTIVE_MEMBER} ${dayClusterClause}) AS resolved_clusters,
           (SELECT COUNT(*) ${CURATION_PHOTO_FROM}
            WHERE td.decision = 'stage_delete' AND p.asset_status = 'active'
              AND ${SQL_IS_NOT_PROTECTED} ${dayPhotoClause}) AS staged_deletes,
           (SELECT COALESCE(SUM(COALESCE(p.orig_bytes, 0)), 0) ${CURATION_PHOTO_FROM}
            WHERE td.decision = 'stage_delete' AND p.asset_status = 'active'
              AND ${SQL_IS_NOT_PROTECTED} ${dayPhotoClause}) AS reclaimable_bytes,
           (SELECT COUNT(*) ${CURATION_PHOTO_FROM}
            WHERE p.asset_status = 'active' AND ${SQL_IS_PROTECTED} ${dayPhotoClause}) AS protected_count,
           (SELECT COUNT(*) ${CURATION_PHOTO_FROM}
            WHERE p.asset_status = 'active' AND ai.effective_category = 'food'
              AND ${SQL_IS_NOT_PROTECTED} ${dayPhotoClause}) AS food_count,
           (SELECT COUNT(*) ${CURATION_PHOTO_FROM}
            WHERE p.asset_status = 'active'
              AND (ai.effective_category = 'screenshot' OR p.is_screenshot = 1)
              AND ${SQL_IS_NOT_PROTECTED} ${dayPhotoClause}) AS screenshot_count,
           (SELECT COUNT(*) ${CURATION_PHOTO_FROM}
            WHERE p.asset_status = 'active'
              AND (ai.effective_category IN ('blur', 'accidental') OR COALESCE(ai.blur_prob, 0) >= 0.55)
              AND ${SQL_IS_NOT_PROTECTED} ${dayPhotoClause}) AS low_quality_count`,
      )
        .bind(...summaryBinds)
        .first<{
          pending_clusters: number;
          resolved_clusters: number;
          staged_deletes: number;
          reclaimable_bytes: number;
          protected_count: number;
          food_count: number;
          screenshot_count: number;
          low_quality_count: number;
        }>(),
      env.DB.prepare(
        `SELECT ${CURATION_PHOTO_SELECT}
         ${CURATION_PHOTO_FROM}
         WHERE p.asset_status = 'active'
           AND ai.effective_category = 'food'
           AND ${SQL_IS_NOT_PROTECTED}
           ${dayPhotoClause}
         ORDER BY ${SQL_TOPIC_DECISION_ORDER}, p.creation_ts DESC, p.local_id ASC
         LIMIT ? OFFSET ?`,
      )
        .bind(...dayPhotoBinds, topicLimit + 1, topicOffset)
        .all<CurationPhotoRow>(),
      env.DB.prepare(
        `SELECT ${CURATION_PHOTO_SELECT}
         ${CURATION_PHOTO_FROM}
         WHERE p.asset_status = 'active'
           AND (ai.effective_category = 'screenshot' OR p.is_screenshot = 1)
           AND ${SQL_IS_NOT_PROTECTED}
           ${dayPhotoClause}
         ORDER BY ${SQL_TOPIC_DECISION_ORDER}, p.creation_ts DESC, p.local_id ASC
         LIMIT ? OFFSET ?`,
      )
        .bind(...dayPhotoBinds, topicLimit + 1, topicOffset)
        .all<CurationPhotoRow>(),
      env.DB.prepare(
        `SELECT ${CURATION_PHOTO_SELECT}
         ${CURATION_PHOTO_FROM}
         WHERE p.asset_status = 'active'
           AND (ai.effective_category IN ('blur', 'accidental') OR COALESCE(ai.blur_prob, 0) >= 0.55)
           AND ${SQL_IS_NOT_PROTECTED}
           ${dayPhotoClause}
         ORDER BY ${SQL_TOPIC_DECISION_ORDER}, COALESCE(ai.blur_prob, 0) DESC, p.creation_ts DESC, p.local_id ASC
         LIMIT ? OFFSET ?`,
      )
        .bind(...dayPhotoBinds, topicLimit + 1, topicOffset)
        .all<CurationPhotoRow>(),
      env.DB.prepare(
        `SELECT ${CURATION_PHOTO_SELECT}
         ${CURATION_PHOTO_FROM}
         WHERE p.asset_status = 'active'
           AND ${SQL_IS_PROTECTED}
           ${dayPhotoClause}
         ORDER BY p.creation_ts DESC, p.local_id ASC
         LIMIT ? OFFSET ?`,
      )
        .bind(...dayPhotoBinds, topicLimit + 1, topicOffset)
        .all<CurationPhotoRow>(),
    ]);

  const hasMoreClusters = clustersRes.results.length > clusterLimit;
  const pageClusterRows = hasMoreClusters
    ? clustersRes.results.slice(0, clusterLimit)
    : clustersRes.results;

  const clusterIds = pageClusterRows.map((c) => c.id);
  const membersByCluster = new Map<string, CurationMemberRow[]>();
  const clusterPhotoById = new Map<string, AlbumPhotoDto & { decisionVersion: number }>();
  const protectedById = new Map<string, boolean>();

  if (clusterIds.length > 0) {
    const membersRes = await env.DB.prepare(
      `SELECT m.cluster_id, m.photo_id, m.rank_order, m.choice_prob, m.rank_score,
              m.sharp_score, m.expr_score, m.redundant_prob, m.recommended_keep
       FROM burst_cluster_members m
       WHERE m.cluster_id IN (SELECT value FROM json_each(?))
       ORDER BY m.cluster_id ASC, m.rank_order ASC`,
    )
      .bind(JSON.stringify(clusterIds))
      .all<CurationMemberRow>();

    const memberPhotoIds = Array.from(new Set(membersRes.results.map((m) => m.photo_id)));
    if (memberPhotoIds.length > 0) {
      const memberIdsJson = JSON.stringify(memberPhotoIds);
      const [photosRes, facesRes] = await Promise.all([
        env.DB.prepare(
          `SELECT ${CURATION_PHOTO_SELECT}
           ${CURATION_PHOTO_FROM}
           WHERE p.local_id IN (SELECT value FROM json_each(?))
             AND p.asset_status = 'active'`,
        )
          .bind(memberIdsJson)
          .all<CurationPhotoRow>(),
        env.DB.prepare(
          `SELECT id, photo_id, person_id, bbox_x, bbox_y, bbox_w, bbox_h, capture_quality
           FROM photo_faces
           WHERE photo_id IN (SELECT value FROM json_each(?))
           ORDER BY COALESCE(capture_quality, 0) DESC, id ASC`,
        )
          .bind(memberIdsJson)
          .all<FaceRow>(),
      ]);

      const facesByPhoto = new Map<string, PhotoFaceDto[]>();
      for (const f of facesRes.results) {
        const list = facesByPhoto.get(f.photo_id) ?? [];
        list.push({
          id: f.id,
          personId: f.person_id,
          personLabel:
            f.person_id !== null
              ? resolvePersonLabel(peopleData.byId.get(f.person_id), f.person_id, "display")
              : null,
          bboxX: f.bbox_x,
          bboxY: f.bbox_y,
          bboxW: f.bbox_w,
          bboxH: f.bbox_h,
          captureQuality: f.capture_quality,
        });
        facesByPhoto.set(f.photo_id, list);
      }

      for (const row of photosRes.results) {
        protectedById.set(row.local_id, isPhotoProtectedRow(row));
        clusterPhotoById.set(row.local_id, {
          ...mapPhotoRow(row, peopleData.byId, "display", facesByPhoto.get(row.local_id) ?? []),
          isFavorite: row.is_favorite === 1 || row.override_favorite === 1,
          decisionVersion: row.decision_version,
        });
      }
    }

    for (const m of membersRes.results) {
      if (!clusterPhotoById.has(m.photo_id)) continue;
      const list = membersByCluster.get(m.cluster_id) ?? [];
      list.push(m);
      membersByCluster.set(m.cluster_id, list);
    }
  }

  const clusters = pageClusterRows
    .map((bc) => {
      const activeMembers = (membersByCluster.get(bc.id) ?? []).filter(
        (m) => clusterPhotoById.get(m.photo_id)?.dayKey === bc.day_key,
      );
      if (activeMembers.length === 0) return null;
      const memberIds = new Set(activeMembers.map((m) => m.photo_id));
      const originalWinnerValid = Boolean(bc.winner_photo_id && memberIds.has(bc.winner_photo_id));
      const winnerPhotoId = originalWinnerValid
        ? bc.winner_photo_id
        : (activeMembers.find((m) => m.recommended_keep === 1)?.photo_id ??
          activeMembers[0]?.photo_id ??
          null);

      return {
        id: bc.id,
        dayKey: bc.day_key,
        sceneId: bc.scene_id,
        kind: bc.kind,
        startTs: bc.start_ts,
        spanSec: bc.span_sec,
        photoCount: activeMembers.length,
        distinctMulti: bc.distinct_multi,
        recommendedKeepCount: Math.min(bc.recommended_keep_count, activeMembers.length),
        winnerPhotoId,
        winnerConfidence: originalWinnerValid ? bc.winner_confidence : null,
        stage2Model: bc.stage2_model,
        clusterStatus: bc.cluster_status,
        updatedAt: bc.updated_at,
        dayStoryTitle: renderOptionalText(bc.day_story_title, peopleData.byId, "display"),
        sceneTitle: renderOptionalText(bc.scene_title, peopleData.byId, "display"),
        placeLabel: bc.scene_place_label ?? bc.day_place_summary,
        members: activeMembers.flatMap((m) => {
          const photo = clusterPhotoById.get(m.photo_id);
          if (!photo) return [];
          return [
            {
              photoId: m.photo_id,
              rankOrder: m.rank_order,
              choiceProb: m.choice_prob,
              rankScore: m.rank_score,
              sharpScore: m.sharp_score,
              exprScore: m.expr_score,
              redundantProb: m.redundant_prob,
              recommendedKeep: m.recommended_keep === 1,
              isProtected: protectedById.get(m.photo_id) === true,
              photo,
            },
          ];
        }),
      };
    })
    .filter((c): c is NonNullable<typeof c> => c !== null);

  const sliceTopic = (rows: readonly CurationPhotoRow[]) => {
    const hasMore = rows.length > topicLimit;
    const sliced = hasMore ? rows.slice(0, topicLimit) : rows;
    return {
      hasMore,
      items: sliced.map((r) => ({
        ...mapPhotoRow(r, peopleData.byId, "display"),
        isFavorite: r.is_favorite === 1 || r.override_favorite === 1,
        decisionVersion: r.decision_version,
        isProtected: isPhotoProtectedRow(r),
      })),
    };
  };

  const food = sliceTopic(foodRes.results);
  const screenshot = sliceTopic(screenshotRes.results);
  const lowQuality = sliceTopic(lowQualityRes.results);
  const protectedDocs = sliceTopic(protectedRes.results);

  return Response.json({
    clusters,
    topics: {
      food: food.items,
      screenshot: screenshot.items,
      lowQuality: lowQuality.items,
      protectedDocs: protectedDocs.items,
    },
    pagination: {
      hasMoreClusters,
      hasMoreFood: food.hasMore,
      hasMoreScreenshot: screenshot.hasMore,
      hasMoreLowQuality: lowQuality.hasMore,
      hasMoreProtectedDocs: protectedDocs.hasMore,
    },
    summary: {
      pendingClusterCount: summaryRow?.pending_clusters ?? 0,
      resolvedClusterCount: summaryRow?.resolved_clusters ?? 0,
      stagedDeleteCount: summaryRow?.staged_deletes ?? 0,
      estimatedReclaimableBytes: summaryRow?.reclaimable_bytes ?? 0,
      protectedCount: summaryRow?.protected_count ?? 0,
      foodCount: summaryRow?.food_count ?? 0,
      screenshotCount: summaryRow?.screenshot_count ?? 0,
      lowQualityCount: summaryRow?.low_quality_count ?? 0,
    },
  });
}

const TriageDecisionItemSchema = v.strictObject({
  photo_id: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(256)),
  decision: v.picklist(["keep", "stage_delete", "pending"]),
  // P1-2: Mandatory CAS expected_version on every triage write (no bypass path).
  expected_version: v.pipe(v.number(), v.integer(), v.minValue(1)),
  restore_decided_by: v.optional(v.picklist(["ai", "user"])),
});

const SubmitTriageDecisionsSchema = v.strictObject({
  // P2-3: Allow up to 2000 decisions so any legacy pre-0007 >200-member cluster remains atomically
  // resolvable in one json_each batch while new/updated clusters are capped at MAX_CLUSTER_MEMBERS (200).
  decisions: v.pipe(v.array(TriageDecisionItemSchema), v.maxLength(2000)),
  cluster_id: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
  cluster_status: v.optional(v.picklist(["resolved", "pending"])),
});

interface DecisionCheckRow {
  local_id: string;
  day_key: string;
  is_favorite: number;
  override_favorite: number;
  explicit_protected: number;
  adjustments_state: number;
  can_delete: number;
  asset_status: string;
  effective_category: string | null;
  decision: string | null;
  decision_version: number;
  delete_job_id: number | null;
  delete_job_status: string | null;
}

interface ClusterMemberCheckRow extends ProtectablePhotoRow {
  photo_id: string;
  day_key: string;
  asset_status: string;
}

export async function handleSubmitTriageDecisions(request: Request, env: Env): Promise<Response> {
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

  const parsed = v.safeParse(SubmitTriageDecisionsSchema, rawBody);
  if (!parsed.success) {
    return errorJson(
      "VALIDATION_ERROR",
      parsed.issues[0]?.message ?? "Invalid triage payload",
      400,
    );
  }

  const { decisions, cluster_id: clusterId } = parsed.output;
  const clusterStatus = parsed.output.cluster_status ?? (clusterId ? "resolved" : undefined);

  if (decisions.length === 0 && !clusterId) {
    return errorJson("VALIDATION_ERROR", "decisions must not be empty without cluster_id", 400);
  }

  const uniqueIds = new Set<string>();
  for (const item of decisions) {
    if (uniqueIds.has(item.photo_id)) {
      return errorJson("DUPLICATE_PHOTO_ID", `Duplicate photo_id: ${item.photo_id}`, 400);
    }
    uniqueIds.add(item.photo_id);
  }

  const photoIdsList = Array.from(uniqueIds);
  const [photosRes, clusterRow, clusterMembersRes] = await Promise.all([
    photoIdsList.length > 0
      ? env.DB.prepare(
          `SELECT
             p.local_id, p.day_key, p.is_favorite,
             COALESCE(ppo.user_favorite, 0) AS override_favorite,
             COALESCE(pss.explicit_protected, 0) AS explicit_protected,
             p.adjustments_state, p.can_delete, p.asset_status,
             ai.effective_category,
             td.decision,
             COALESCE(tv.version, 1) AS decision_version,
             td.delete_job_id,
             dj.status AS delete_job_status
           FROM photos p
           LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
           LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
           LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
           LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
           LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
           LEFT JOIN delete_jobs dj ON dj.id = td.delete_job_id
           WHERE p.local_id IN (SELECT value FROM json_each(?))`,
        )
          .bind(JSON.stringify(photoIdsList))
          .all<DecisionCheckRow>()
      : Promise.resolve({ results: [] as DecisionCheckRow[] }),
    clusterId
      ? env.DB.prepare("SELECT id, day_key, cluster_status FROM burst_clusters WHERE id = ?")
          .bind(clusterId)
          .first<{ id: string; day_key: string; cluster_status: string }>()
      : Promise.resolve(null),
    clusterId
      ? env.DB.prepare(
          `SELECT
             m.photo_id, p.day_key, p.asset_status,
             p.is_favorite,
             COALESCE(ppo.user_favorite, 0) AS override_favorite,
             COALESCE(pss.explicit_protected, 0) AS explicit_protected,
             p.adjustments_state, p.can_delete,
             ai.effective_category, td.decision
           FROM burst_cluster_members m
           JOIN photos p ON p.local_id = m.photo_id
           LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
           LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
           LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
           LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
           WHERE m.cluster_id = ?`,
        )
          .bind(clusterId)
          .all<ClusterMemberCheckRow>()
      : Promise.resolve(null),
  ]);

  if (clusterId && !clusterRow) {
    return errorJson("NOT_FOUND", `Cluster ${clusterId} not found`, 404);
  }

  const rowById = new Map(photosRes.results.map((r) => [r.local_id, r]));
  const sameDayActiveClusterMembers =
    clusterMembersRes && clusterRow
      ? clusterMembersRes.results.filter(
          (m) => m.asset_status === "active" && m.day_key === clusterRow.day_key,
        )
      : null;
  const clusterMemberIds = sameDayActiveClusterMembers
    ? new Set(sameDayActiveClusterMembers.map((m) => m.photo_id))
    : null;

  // P2-2: Resolving a cluster MUST cover every active, non-protected same-day member.
  if (clusterId && clusterStatus === "resolved" && sameDayActiveClusterMembers) {
    const missingEditable = sameDayActiveClusterMembers
      .filter((m) => !isPhotoProtectedRow(m) && !uniqueIds.has(m.photo_id))
      .map((m) => m.photo_id);
    if (missingEditable.length > 0) {
      return Response.json(
        {
          error: {
            code: "INCOMPLETE_CLUSTER_DECISIONS",
            message:
              "Resolving a burst cluster must include explicit decisions for every editable active member",
            photoIds: missingEditable,
          },
        },
        { status: 400 },
      );
    }
  }

  const protectedViolations: string[] = [];
  const lockedViolations: string[] = [];
  const versionConflicts: string[] = [];
  const affectedDayKeys = new Set<string>();

  for (const item of decisions) {
    const row = rowById.get(item.photo_id);
    if (!row || row.asset_status !== "active") {
      return errorJson("NOT_FOUND", `Photo ${item.photo_id} is not active or does not exist`, 404);
    }
    if (clusterMemberIds && !clusterMemberIds.has(item.photo_id)) {
      return errorJson(
        "BAD_REQUEST",
        `Photo ${item.photo_id} does not belong to active same-day members of cluster ${clusterId}`,
        400,
      );
    }
    if (row.delete_job_status === "queued" || row.delete_job_status === "running") {
      lockedViolations.push(item.photo_id);
    }
    if (row.decision === "protected" || row.explicit_protected === 1) {
      protectedViolations.push(item.photo_id);
    } else if (item.decision === "stage_delete" && isPhotoProtectedRow(row)) {
      protectedViolations.push(item.photo_id);
    }
    if (row.decision_version !== item.expected_version) {
      versionConflicts.push(item.photo_id);
    }
    affectedDayKeys.add(row.day_key);
  }

  if (lockedViolations.length > 0) {
    return Response.json(
      {
        error: {
          code: "DELETE_JOB_IN_FLIGHT",
          message: "One or more photos are locked by an active delete job",
          photoIds: lockedViolations,
        },
      },
      { status: 409 },
    );
  }

  if (protectedViolations.length > 0) {
    return Response.json(
      {
        error: {
          code: "PROTECTED_PHOTO",
          message:
            "Protected photos (explicitly protected, favorites, edited, documents, or non-deletable) cannot be overwritten or staged for deletion",
          photoIds: protectedViolations,
        },
      },
      { status: 409 },
    );
  }

  if (versionConflicts.length > 0) {
    return Response.json(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "One or more photos were updated on another device; please refresh",
          photoIds: versionConflicts,
        },
      },
      { status: 409 },
    );
  }

  if (clusterRow) {
    affectedDayKeys.add(clusterRow.day_key);
  }

  const now = Math.floor(Date.now() / 1000);
  const { triageStatusExpr, reviewedAtExpr } = buildDayStatusSql();
  const dayRecalcWhere = (extraGate: string) => `
    UPDATE days
    SET pending_quiz_count = ${SQL_DAY_PENDING_ACTIVE_CLUSTERS},
        triage_status = ${triageStatusExpr},
        reviewed_at = ${reviewedAtExpr}
    WHERE day_key = ? ${extraGate}`;

  // Special case: cluster-only transition with decisions: [] (all-protected cluster or reopen).
  if (decisions.length === 0 && clusterId && clusterStatus) {
    // Use transactional scratch token instead of mutating burst_clusters.updated_at (which is
    // strictly reserved for monotonic dataset analysis timestamps) to gate dayRecalc cleanly (P2-2).
    const transitionKey = `cluster-only:${crypto.randomUUID()}`;
    const clusterOnlyStmts: D1PreparedStatement[] = [];
    if (clusterStatus === "resolved") {
      clusterOnlyStmts.push(
        env.DB.prepare(
          `INSERT INTO ingest_triage_changed_scratch (mutation_id, photo_id)
           SELECT ?, ?
           WHERE EXISTS (
             SELECT 1 FROM burst_clusters
             WHERE id = ?
               AND cluster_status != 'resolved'
               AND NOT EXISTS (
                 SELECT 1 FROM burst_cluster_members m
                 JOIN photos p ON p.local_id = m.photo_id
                 LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
                 LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
                 LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
                 LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
                 WHERE m.cluster_id = burst_clusters.id
                   AND p.asset_status = 'active'
                   AND p.day_key = burst_clusters.day_key
                   AND ${SQL_IS_NOT_PROTECTED}
               )
           )`,
        ).bind(transitionKey, clusterId, clusterId),
      );
    } else {
      clusterOnlyStmts.push(
        env.DB.prepare(
          `INSERT INTO ingest_triage_changed_scratch (mutation_id, photo_id)
           SELECT ?, ?
           WHERE EXISTS (
             SELECT 1 FROM burst_clusters WHERE id = ? AND cluster_status != 'pending'
           )`,
        ).bind(transitionKey, clusterId, clusterId),
      );
    }
    clusterOnlyStmts.push(
      env.DB.prepare(
        `UPDATE burst_clusters
         SET cluster_status = ?
         WHERE id = ?
           AND EXISTS (
             SELECT 1 FROM ingest_triage_changed_scratch WHERE mutation_id = ?
           )`,
      ).bind(clusterStatus, clusterId, transitionKey),
    );
    for (const dayKey of affectedDayKeys) {
      clusterOnlyStmts.push(
        env.DB.prepare(
          dayRecalcWhere(
            "AND EXISTS (SELECT 1 FROM ingest_triage_changed_scratch WHERE mutation_id = ?)",
          ),
        ).bind(now, dayKey, transitionKey),
      );
    }
    clusterOnlyStmts.push(
      env.DB.prepare("DELETE FROM ingest_triage_changed_scratch WHERE mutation_id = ?").bind(
        transitionKey,
      ),
    );
    const res = await env.DB.batch(clusterOnlyStmts);
    if ((res[1]?.meta?.changes ?? 0) === 0) {
      return errorJson(
        "CONFLICT",
        "Cluster already in target status or has editable non-protected photos",
        409,
      );
    }
    const stagedRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt ${CURATION_PHOTO_FROM}
       WHERE td.decision = 'stage_delete' AND p.asset_status = 'active'
         AND ${SQL_IS_NOT_PROTECTED}`,
    ).first<{ cnt: number }>();

    return Response.json({
      updatedCount: 0,
      clusterId,
      clusterStatus,
      stagedDeleteCount: stagedRow?.cnt ?? 0,
      versions: {},
    });
  }

  // Single-batch atomic all-or-nothing gate using triage_decision_versions.last_mutation_id.
  // Statement 0 verifies ALL N photos AND (if cluster_id given) cluster existence, strict
  // same-day active membership, and full coverage of all editable members when resolving.
  const mutationId = crypto.randomUUID();
  const batchSpecJson = JSON.stringify(
    decisions.map((d) => ({
      id: d.photo_id,
      dec: d.decision,
      ver: d.expected_version,
      by: d.restore_decided_by ?? "user",
      ts: d.restore_decided_by === "ai" ? 0 : now,
    })),
  );

  let clusterGateSql = "";
  const clusterGateBinds: unknown[] = [];
  if (clusterId) {
    clusterGateSql += `
      AND EXISTS (SELECT 1 FROM burst_clusters bc WHERE bc.id = ?)
      AND (
        SELECT COUNT(*)
        FROM json_each(?) cm
        JOIN burst_cluster_members m ON m.cluster_id = ? AND m.photo_id = json_extract(cm.value, '$.id')
        JOIN burst_clusters bc ON bc.id = m.cluster_id
        JOIN photos p ON p.local_id = m.photo_id
        WHERE p.asset_status = 'active' AND p.day_key = bc.day_key
      ) = ?`;
    clusterGateBinds.push(clusterId, batchSpecJson, clusterId, decisions.length);

    if (clusterStatus === "resolved") {
      clusterGateSql += `
        AND NOT EXISTS (
          SELECT 1
          FROM burst_cluster_members m
          JOIN burst_clusters bc ON bc.id = m.cluster_id
          JOIN photos p ON p.local_id = m.photo_id
          LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
          LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
          LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
          LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
          WHERE m.cluster_id = ?
            AND p.asset_status = 'active'
            AND p.day_key = bc.day_key
            AND ${SQL_IS_NOT_PROTECTED}
            AND m.photo_id NOT IN (SELECT json_extract(value, '$.id') FROM json_each(?))
        )`;
      clusterGateBinds.push(clusterId, batchSpecJson);
    }
  }

  const statements: D1PreparedStatement[] = [
    env.DB.prepare(
      `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
       SELECT
         json_extract(j.value, '$.id'),
         COALESCE(tv.version, 1) + 1,
         ?,
         ?
       FROM json_each(?) j
       LEFT JOIN triage_decision_versions tv ON tv.photo_id = json_extract(j.value, '$.id')
       WHERE (
         SELECT COUNT(*)
         FROM json_each(?) chk
         JOIN photos p ON p.local_id = json_extract(chk.value, '$.id')
         LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
         LEFT JOIN photo_protection_overrides ppo ON ppo.photo_id = p.local_id
         LEFT JOIN photo_safety_state pss ON pss.photo_id = p.local_id
         LEFT JOIN triage_decisions cur ON cur.photo_id = p.local_id
         LEFT JOIN triage_decision_versions ctv ON ctv.photo_id = p.local_id
         WHERE p.asset_status = 'active'
           AND COALESCE(cur.decision, 'pending') != 'protected'
           AND COALESCE(pss.explicit_protected, 0) = 0
           AND (
             cur.delete_job_id IS NULL
             OR NOT EXISTS (
               SELECT 1 FROM delete_jobs dj
               WHERE dj.id = cur.delete_job_id AND dj.status IN ('queued', 'running')
             )
           )
           AND COALESCE(ctv.version, 1) = json_extract(chk.value, '$.ver')
           AND (
             json_extract(chk.value, '$.dec') != 'stage_delete'
             OR (
               p.is_favorite = 0
               AND COALESCE(ppo.user_favorite, 0) = 0
               AND p.adjustments_state = 0
               AND p.can_delete = 1
               AND COALESCE(ai.effective_category, '') != 'document'
             )
           )
       ) = ?
       ${clusterGateSql}
       ON CONFLICT(photo_id) DO UPDATE SET
         version = triage_decision_versions.version + 1,
         last_mutation_id = excluded.last_mutation_id,
         updated_at = excluded.updated_at`,
    ).bind(mutationId, now, batchSpecJson, batchSpecJson, decisions.length, ...clusterGateBinds),
    env.DB.prepare(
      `INSERT INTO triage_decisions (photo_id, decision, decided_by, source_quiz_id, delete_job_id, decided_at)
       SELECT
         json_extract(j.value, '$.id'),
         json_extract(j.value, '$.dec'),
         json_extract(j.value, '$.by'),
         ?,
         NULL,
         CASE
           WHEN json_extract(j.value, '$.by') = 'ai' THEN MAX(
             COALESCE((SELECT w.last_ai_decided_at FROM photo_ai_decision_watermarks w WHERE w.photo_id = json_extract(j.value, '$.id')), 0),
             COALESCE((SELECT ai.triage_at FROM photo_ai_analysis ai WHERE ai.photo_id = json_extract(j.value, '$.id')), 0)
           )
           ELSE CAST(json_extract(j.value, '$.ts') AS REAL)
         END
       FROM json_each(?) j
       WHERE EXISTS (SELECT 1 FROM triage_decision_versions WHERE last_mutation_id = ?)
       ON CONFLICT(photo_id) DO UPDATE SET
         decision = excluded.decision,
         decided_by = excluded.decided_by,
         source_quiz_id = excluded.source_quiz_id,
         delete_job_id = NULL,
         decided_at = excluded.decided_at`,
    ).bind(clusterId ?? null, batchSpecJson, mutationId),
  ];

  if (clusterId && clusterStatus) {
    statements.push(
      env.DB.prepare(
        `UPDATE burst_clusters
         SET cluster_status = ?
         WHERE id = ?
           AND EXISTS (SELECT 1 FROM triage_decision_versions WHERE last_mutation_id = ?)`,
      ).bind(clusterStatus, clusterId, mutationId),
    );
  }

  for (const dayKey of affectedDayKeys) {
    statements.push(
      env.DB.prepare(
        dayRecalcWhere(
          "AND EXISTS (SELECT 1 FROM triage_decision_versions WHERE last_mutation_id = ?)",
        ),
      ).bind(now, dayKey, mutationId),
    );
  }

  statements.push(
    env.DB.prepare(
      "SELECT photo_id, version FROM triage_decision_versions WHERE last_mutation_id = ?",
    ).bind(mutationId),
  );

  const results = await env.DB.batch(statements);
  const gatedCount = results[0]?.meta?.changes ?? 0;

  if (gatedCount !== decisions.length) {
    return errorJson(
      "CONFLICT",
      "One or more photos changed protection, version, membership, or delete-job state concurrently; please refresh",
      409,
    );
  }

  const versionRows = (results[results.length - 1]?.results ?? []) as Array<{
    photo_id: string;
    version: number;
  }>;
  const versions: Record<string, number> = {};
  for (const vr of versionRows) {
    versions[vr.photo_id] = vr.version;
  }

  const stagedRow = await env.DB.prepare(
    `SELECT COUNT(*) AS cnt ${CURATION_PHOTO_FROM}
     WHERE td.decision = 'stage_delete' AND p.asset_status = 'active'
       AND ${SQL_IS_NOT_PROTECTED}`,
  ).first<{ cnt: number }>();

  return Response.json({
    updatedCount: gatedCount,
    clusterId: clusterId ?? null,
    clusterStatus: clusterStatus ?? null,
    stagedDeleteCount: stagedRow?.cnt ?? 0,
    versions,
  });
}

const ToggleFavoriteSchema = v.strictObject({
  is_favorite: v.boolean(),
  // P2-4: Mandatory CAS expected_version so stale tabs cannot overwrite newer favorite/protection decisions.
  expected_version: v.pipe(v.number(), v.integer(), v.minValue(1)),
});

export async function handleTogglePhotoFavorite(
  request: Request,
  env: Env,
  localId: string,
): Promise<Response> {
  if (!localId || localId.length > 256) {
    return errorJson("BAD_REQUEST", "Invalid photo ID", 400);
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

  const parsed = v.safeParse(ToggleFavoriteSchema, rawBody);
  if (!parsed.success) {
    return errorJson("VALIDATION_ERROR", parsed.issues[0]?.message ?? "Invalid payload", 400);
  }

  const row = await env.DB.prepare(
    `SELECT p.local_id, p.asset_status, td.decision,
            COALESCE(tv.version, 1) AS decision_version,
            dj.status AS delete_job_status
     FROM photos p
     LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
     LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
     LEFT JOIN delete_jobs dj ON dj.id = td.delete_job_id
     WHERE p.local_id = ?`,
  )
    .bind(localId)
    .first<{
      local_id: string;
      asset_status: string;
      decision: string | null;
      decision_version: number;
      delete_job_status: string | null;
    }>();

  if (!row || row.asset_status !== "active") {
    return errorJson("NOT_FOUND", `Photo ${localId} not found or not active`, 404);
  }

  if (row.delete_job_status === "queued" || row.delete_job_status === "running") {
    return errorJson(
      "DELETE_JOB_IN_FLIGHT",
      "Photo is locked by an active delete job; cancel the job first",
      409,
    );
  }

  const expectedVersion = parsed.output.expected_version;
  if (row.decision_version !== expectedVersion) {
    return errorJson(
      "VERSION_CONFLICT",
      "Photo protection or triage state was updated on another device; please refresh",
      409,
    );
  }

  const nextFavorite = parsed.output.is_favorite;
  const now = Math.floor(Date.now() / 1000);
  const mutationId = crypto.randomUUID();

  // Atomic CAS gate: advance triage_decision_versions FIRST strictly when photo is active,
  // unlocked, and at expected_version; every subsequent statement keys off last_mutation_id.
  const casVersionGateStmt = env.DB.prepare(
    `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
     SELECT p.local_id, COALESCE(tv.version, 1) + 1, ?, ?
     FROM photos p
     LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
     WHERE p.local_id = ?
       AND p.asset_status = 'active'
       AND COALESCE(tv.version, 1) = ?
       AND NOT EXISTS (
         SELECT 1 FROM triage_decisions td
         JOIN delete_jobs dj ON dj.id = td.delete_job_id
         WHERE td.photo_id = p.local_id AND dj.status IN ('queued', 'running')
       )
     ON CONFLICT(photo_id) DO UPDATE SET
       version = triage_decision_versions.version + 1,
       last_mutation_id = excluded.last_mutation_id,
       updated_at = excluded.updated_at
     WHERE triage_decision_versions.version = ?`,
  ).bind(mutationId, now, localId, expectedVersion, expectedVersion);

  const mutationGateExists = `EXISTS (
    SELECT 1 FROM triage_decision_versions
    WHERE photo_id = ? AND last_mutation_id = ?
  )`;

  if (nextFavorite) {
    const favBatch = await env.DB.batch([
      casVersionGateStmt,
      env.DB.prepare(
        `UPDATE photos
         SET is_favorite = 1
         WHERE local_id = ? AND ${mutationGateExists}`,
      ).bind(localId, localId, mutationId),
      env.DB.prepare(
        `INSERT INTO photo_protection_overrides (photo_id, user_favorite, updated_at)
         SELECT ?, 1, ?
         WHERE ${mutationGateExists}
         ON CONFLICT(photo_id) DO UPDATE SET
           user_favorite = 1,
           updated_at = excluded.updated_at`,
      ).bind(localId, now, localId, mutationId),
      env.DB.prepare(
        `INSERT INTO triage_decisions (photo_id, decision, decided_by, delete_job_id, decided_at)
         SELECT ?, 'keep', 'user', NULL, ?
         WHERE ${mutationGateExists}
         ON CONFLICT(photo_id) DO UPDATE SET
           decision = CASE WHEN triage_decisions.decision = 'stage_delete' THEN 'keep' ELSE triage_decisions.decision END,
           decided_by = CASE WHEN triage_decisions.decision = 'stage_delete' THEN 'user' ELSE triage_decisions.decided_by END,
           delete_job_id = CASE WHEN triage_decisions.decision = 'stage_delete' THEN NULL ELSE triage_decisions.delete_job_id END,
           decided_at = CASE WHEN triage_decisions.decision = 'stage_delete' THEN excluded.decided_at ELSE triage_decisions.decided_at END`,
      ).bind(localId, now, localId, mutationId),
    ]);
    if ((favBatch[0]?.meta?.changes ?? 0) === 0) {
      return errorJson(
        "VERSION_CONFLICT",
        "Photo state changed concurrently or is locked by an active delete job",
        409,
      );
    }
  } else {
    const unfavBatch = await env.DB.batch([
      casVersionGateStmt,
      env.DB.prepare(
        `UPDATE photos
         SET is_favorite = 0
         WHERE local_id = ? AND ${mutationGateExists}`,
      ).bind(localId, localId, mutationId),
      env.DB.prepare(
        `DELETE FROM photo_protection_overrides
         WHERE photo_id = ? AND ${mutationGateExists}`,
      ).bind(localId, localId, mutationId),
    ]);
    if ((unfavBatch[0]?.meta?.changes ?? 0) === 0) {
      return errorJson(
        "VERSION_CONFLICT",
        "Photo state changed concurrently or is locked by an active delete job",
        409,
      );
    }
  }

  const finalState = await env.DB.prepare(
    `SELECT COALESCE(td.decision, 'pending') AS decision,
            COALESCE(tv.version, 1) AS version
     FROM photos p
     LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
     LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
     WHERE p.local_id = ?`,
  )
    .bind(localId)
    .first<{ decision: string; version: number }>();

  return Response.json({
    localId,
    isFavorite: nextFavorite,
    decision: finalState?.decision ?? "pending",
    decisionVersion: finalState?.version ?? 1,
  });
}
