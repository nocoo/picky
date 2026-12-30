import * as v from "valibot";
import { errorJson } from "../errors.ts";
import { buildMarkPersonFtsDirtyStatements, drainDirtyMemoryFts } from "../fts-index.ts";
import { buildFtsMatchQuery } from "../fts.ts";
import {
  type AliasRenderMode,
  type PeopleLookup,
  type PersonAliasRecord,
  renderPeoplePlaceholders,
  resolvePersonLabel,
} from "../people-render.ts";
import type { Env } from "../types.ts";

const DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;
const MONTH_KEY_RE = /^\d{4}-(0[1-9]|1[0-2])$/;
const YEAR_KEY_RE = /^\d{4}$/;
const MONTH_DAY_RE = /^\d{2}-\d{2}$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const MAX_SEARCH_QUERY_LEN = 200;
const VALID_SYNC_POLICIES = new Set(["inherit", "none", "thumb_only", "hd_preview"]);

export function isValidCalendarDate(dayKey: string): boolean {
  if (!DAY_KEY_RE.test(dayKey)) return false;
  const parts = dayKey.split("-").map(Number);
  const year = parts[0] ?? 0;
  const month = parts[1] ?? 0;
  const day = parts[2] ?? 0;
  if (year < 1900 || year > 2200) return false;
  const dt = new Date(Date.UTC(year, month - 1, day));
  return dt.getUTCFullYear() === year && dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

export function isValidMonthDay(monthDay: string): boolean {
  if (!MONTH_DAY_RE.test(monthDay)) return false;
  const parts = monthDay.split("-").map(Number);
  const month = parts[0] ?? 0;
  const day = parts[1] ?? 0;
  // Use leap year 2024 so 02-29 is valid while 02-30 / 04-31 / 13-01 are rejected.
  const dt = new Date(Date.UTC(2024, month - 1, day));
  return dt.getUTCMonth() + 1 === month && dt.getUTCDate() === day;
}

export function todayMonthDayUtc(): string {
  const now = new Date();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${m}-${d}`;
}

export function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

export interface PersonDbRow {
  id: number;
  role_hint: string | null;
  display_name: string | null;
  external_alias: string | null;
  relationship: string | null;
  cover_face_id: number | null;
  photo_count: number;
  source: string;
  created_at: number;
}

export interface DayDbRow {
  day_key: string;
  month_day: string;
  photo_count: number;
  pending_quiz_count: number;
  sync_policy: string;
  place_summary: string | null;
  cities_json: string | null;
  story_title: string | null;
  story_body: string | null;
  key_activities_json: string | null;
  mood_tags_json: string | null;
  highlight_ids_json: string | null;
  story_model: string | null;
  story_tier: string;
  story_generated_at: number | null;
  triage_status: string;
  reviewed_at: number | null;
}

export interface PhotoJoinedRow {
  local_id: string;
  filename: string;
  uti: string | null;
  orig_bytes: number | null;
  creation_ts: number;
  capture_tz_offset: number;
  day_key: string;
  month_day: string;
  pixel_width: number;
  pixel_height: number;
  is_live_photo: number;
  is_screenshot: number;
  is_favorite: number;
  adjustments_state: number;
  burst_id: string | null;
  can_delete: number;
  lat: number | null;
  lng: number | null;
  place_label: string | null;
  cloud_sync_tier: string;
  r2_thumb_key: string | null;
  r2_preview_key: string | null;
  asset_status: string;
  effective_category: string | null;
  blur_prob: number | null;
  pflaw_prob: number | null;
  qual_score: number | null;
  caption_zh: string | null;
  scene_tags_json: string | null;
  caption_model: string | null;
  aesthetics_score: number | null;
  face_count: number | null;
  max_face_quality: number | null;
  ocr_text: string | null;
  decision: string | null;
  decided_by: string | null;
}

interface SceneDbRow {
  id: string;
  day_key: string;
  seq_index: number;
  start_ts: number;
  end_ts: number;
  center_lat: number | null;
  center_lng: number | null;
  place_label: string | null;
  scene_title: string | null;
  story_snippet: string | null;
  decision_tip: string | null;
  cover_photo_id: string | null;
  photo_count: number;
}

interface ScenePhotoRow {
  scene_id: string;
  photo_id: string;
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

interface BurstClusterRow {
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
}

interface BurstMemberRow {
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

export interface PhotoFaceDto {
  id: number;
  personId: number | null;
  personLabel: string | null;
  bboxX: number;
  bboxY: number;
  bboxW: number;
  bboxH: number;
  captureQuality: number | null;
}

export interface AlbumPhotoDto {
  localId: string;
  filename: string;
  uti: string | null;
  origBytes: number | null;
  creationTs: number;
  captureTzOffset: number;
  dayKey: string;
  monthDay: string;
  pixelWidth: number;
  pixelHeight: number;
  isLivePhoto: boolean;
  isScreenshot: boolean;
  isFavorite: boolean;
  adjustmentsState: number;
  burstId: string | null;
  canDelete: boolean;
  lat: number | null;
  lng: number | null;
  placeLabel: string | null;
  cloudSyncTier: "none" | "thumb_only" | "hd_preview";
  r2ThumbKey: string | null;
  r2PreviewKey: string | null;
  assetStatus: string;
  effectiveCategory: string | null;
  blurProb: number | null;
  pflawProb: number | null;
  qualScore: number | null;
  captionZh: string | null;
  sceneTags: string[];
  captionModel: string | null;
  aestheticsScore: number | null;
  faceCount: number;
  maxFaceQuality: number | null;
  ocrText: string | null;
  decision: string;
  decidedBy: string | null;
  faces?: PhotoFaceDto[];
}

export const PHOTO_SELECT_COLUMNS = `
  p.local_id,
  p.filename,
  p.uti,
  p.orig_bytes,
  p.creation_ts,
  p.capture_tz_offset,
  p.day_key,
  p.month_day,
  p.pixel_width,
  p.pixel_height,
  p.is_live_photo,
  p.is_screenshot,
  p.is_favorite,
  p.adjustments_state,
  p.burst_id,
  p.can_delete,
  p.lat,
  p.lng,
  p.place_label,
  p.cloud_sync_tier,
  p.r2_thumb_key,
  p.r2_preview_key,
  p.asset_status,
  ai.effective_category,
  ai.blur_prob,
  ai.pflaw_prob,
  ai.qual_score,
  ai.caption_zh,
  ai.scene_tags_json,
  ai.caption_model,
  vs.aesthetics_score,
  vs.face_count,
  vs.max_face_quality,
  vs.ocr_text,
  td.decision,
  td.decided_by
`;

export const PHOTO_FROM_JOINS = `
  FROM photos p
  LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
  LEFT JOIN photo_vision_signals vs ON vs.photo_id = p.local_id
  LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
`;

export function toAliasRecords(rows: readonly PersonDbRow[]): PersonAliasRecord[] {
  return rows.map((row) => ({
    id: row.id,
    roleHint: row.role_hint,
    displayName: row.display_name,
    externalAlias: row.external_alias,
  }));
}

export async function loadAllPeople(db: D1Database): Promise<{
  rows: PersonDbRow[];
  aliases: PersonAliasRecord[];
  byId: Map<number, PersonAliasRecord>;
}> {
  const res = await db
    .prepare(
      `SELECT id, role_hint, display_name, external_alias, relationship, cover_face_id, photo_count, source, created_at
       FROM people
       ORDER BY photo_count DESC, id ASC`,
    )
    .all<PersonDbRow>();
  const aliases = toAliasRecords(res.results);
  const byId = new Map<number, PersonAliasRecord>();
  for (const alias of aliases) {
    byId.set(alias.id, alias);
  }
  return { rows: res.results, aliases, byId };
}

function normalizeSyncTier(raw: string): "none" | "thumb_only" | "hd_preview" {
  if (raw === "hd_preview" || raw === "thumb_only") return raw;
  return "none";
}

export function renderOptionalText(
  raw: string | null | undefined,
  people: PeopleLookup,
  mode: AliasRenderMode,
): string | null {
  if (!raw) return null;
  return renderPeoplePlaceholders(raw, people, mode);
}

export function renderStringArray(
  rawJson: string | null | undefined,
  people: PeopleLookup,
  mode: AliasRenderMode,
): string[] {
  return parseJsonStringArray(rawJson).map((item) => renderPeoplePlaceholders(item, people, mode));
}

export function mapPhotoRow(
  row: PhotoJoinedRow,
  people: PeopleLookup,
  mode: AliasRenderMode,
  faces?: PhotoFaceDto[],
): AlbumPhotoDto {
  const dto: AlbumPhotoDto = {
    localId: row.local_id,
    filename: row.filename,
    uti: row.uti,
    origBytes: row.orig_bytes,
    creationTs: row.creation_ts,
    captureTzOffset: row.capture_tz_offset,
    dayKey: row.day_key,
    monthDay: row.month_day,
    pixelWidth: row.pixel_width,
    pixelHeight: row.pixel_height,
    isLivePhoto: row.is_live_photo === 1,
    isScreenshot: row.is_screenshot === 1,
    isFavorite: row.is_favorite === 1,
    adjustmentsState: row.adjustments_state,
    burstId: row.burst_id,
    canDelete: row.can_delete === 1,
    lat: row.lat,
    lng: row.lng,
    placeLabel: row.place_label,
    cloudSyncTier: normalizeSyncTier(row.cloud_sync_tier),
    r2ThumbKey: row.r2_thumb_key,
    r2PreviewKey: row.r2_preview_key,
    assetStatus: row.asset_status,
    effectiveCategory: row.effective_category,
    blurProb: row.blur_prob,
    pflawProb: row.pflaw_prob,
    qualScore: row.qual_score,
    captionZh: renderOptionalText(row.caption_zh, people, mode),
    sceneTags: renderStringArray(row.scene_tags_json, people, mode),
    captionModel: row.caption_model,
    aestheticsScore: row.aesthetics_score,
    faceCount: row.face_count ?? 0,
    maxFaceQuality: row.max_face_quality,
    ocrText: row.ocr_text,
    decision: row.decision ?? "pending",
    decidedBy: row.decided_by,
  };
  if (faces !== undefined) {
    dto.faces = faces;
  }
  return dto;
}

export function mapDaySummary(
  row: DayDbRow,
  people: PeopleLookup,
  mode: AliasRenderMode,
  highlights: AlbumPhotoDto[],
  activePhotoCount?: number,
) {
  return {
    dayKey: row.day_key,
    monthDay: row.month_day,
    photoCount: activePhotoCount ?? row.photo_count,
    pendingCurationCount: row.pending_quiz_count,
    syncPolicy: row.sync_policy,
    placeSummary: row.place_summary,
    cities: parseJsonStringArray(row.cities_json),
    storyTitle: renderOptionalText(row.story_title, people, mode),
    storyBody: renderOptionalText(row.story_body, people, mode),
    keyActivities: renderStringArray(row.key_activities_json, people, mode),
    moodTags: renderStringArray(row.mood_tags_json, people, mode),
    storyModel: row.story_model,
    storyTier: row.story_tier,
    storyGeneratedAt: row.story_generated_at,
    triageStatus: row.triage_status,
    reviewedAt: row.reviewed_at,
    highlights,
  };
}

/**
 * Computes per-day active photo counts and bounded top-N highlights inside SQLite using
 * `GROUP BY` + `ROW_NUMBER() OVER (PARTITION BY day_key ...)` plus targeted `json_each` hydration
 * for explicit `highlight_ids_json`, avoiding unbounded full-library scans.
 */
export async function attachHighlightsForDays(
  db: D1Database,
  dayRows: readonly DayDbRow[],
  peopleById: ReadonlyMap<number, PersonAliasRecord>,
  mode: AliasRenderMode,
  maxPerDay = 4,
  onlyActiveAssets = false,
): Promise<{
  highlightsByDay: Map<string, AlbumPhotoDto[]>;
  activeCountByDay: Map<string, number>;
}> {
  const highlightsByDay = new Map<string, AlbumPhotoDto[]>();
  const activeCountByDay = new Map<string, number>();
  if (dayRows.length === 0) return { highlightsByDay, activeCountByDay };

  const dayKeys = dayRows.map((d) => d.day_key);
  const dayKeysJson = JSON.stringify(dayKeys);
  const preferredByDay = new Map<string, string[]>();
  const allPreferredIds = new Set<string>();

  for (const day of dayRows) {
    const ids = parseJsonStringArray(day.highlight_ids_json).slice(0, maxPerDay);
    preferredByDay.set(day.day_key, ids);
    for (const id of ids) allPreferredIds.add(id);
  }

  const statusPredicate = onlyActiveAssets
    ? "asset_status = 'active'"
    : "asset_status != 'deleted'";
  const pStatusPredicate = onlyActiveAssets
    ? "p.asset_status = 'active'"
    : "p.asset_status != 'deleted'";

  const queries: [
    Promise<D1Result<{ day_key: string; cnt: number }>>,
    Promise<D1Result<PhotoJoinedRow>>,
    Promise<D1Result<PhotoJoinedRow> | null>,
  ] = [
    db
      .prepare(
        `SELECT day_key, COUNT(*) AS cnt
         FROM photos
         WHERE day_key IN (SELECT value FROM json_each(?))
           AND ${statusPredicate}
         GROUP BY day_key`,
      )
      .bind(dayKeysJson)
      .all<{ day_key: string; cnt: number }>(),
    db
      .prepare(
        `SELECT ${PHOTO_SELECT_COLUMNS}
         FROM (
           SELECT p.local_id,
                  ROW_NUMBER() OVER (
                    PARTITION BY p.day_key
                    ORDER BY COALESCE(ai.qual_score, 0) DESC, p.creation_ts ASC, p.local_id ASC
                  ) AS rn
           FROM photos p
           LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
           WHERE p.day_key IN (SELECT value FROM json_each(?))
             AND ${pStatusPredicate}
         ) ranked
         JOIN photos p ON p.local_id = ranked.local_id
         LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
         LEFT JOIN photo_vision_signals vs ON vs.photo_id = p.local_id
         LEFT JOIN triage_decisions td ON td.photo_id = p.local_id
         WHERE ranked.rn <= ?
         ORDER BY p.day_key DESC, ranked.rn ASC`,
      )
      .bind(dayKeysJson, maxPerDay)
      .all<PhotoJoinedRow>(),
    allPreferredIds.size > 0
      ? db
          .prepare(
            `SELECT ${PHOTO_SELECT_COLUMNS}
             ${PHOTO_FROM_JOINS}
             WHERE p.local_id IN (SELECT value FROM json_each(?))
               AND ${pStatusPredicate}`,
          )
          .bind(JSON.stringify(Array.from(allPreferredIds)))
          .all<PhotoJoinedRow>()
      : Promise.resolve(null),
  ];

  const [countsRes, topNRes, preferredRes] = await Promise.all(queries);

  for (const row of countsRes.results) {
    activeCountByDay.set(row.day_key, row.cnt);
  }

  const topNByDay = new Map<string, AlbumPhotoDto[]>();
  const photoById = new Map<string, AlbumPhotoDto>();

  for (const row of topNRes.results) {
    const dto = mapPhotoRow(row, peopleById, mode);
    photoById.set(dto.localId, dto);
    const list = topNByDay.get(dto.dayKey) ?? [];
    list.push(dto);
    topNByDay.set(dto.dayKey, list);
  }

  if (preferredRes) {
    for (const row of preferredRes.results) {
      if (!photoById.has(row.local_id)) {
        photoById.set(row.local_id, mapPhotoRow(row, peopleById, mode));
      }
    }
  }

  for (const day of dayRows) {
    const picked: AlbumPhotoDto[] = [];
    const seen = new Set<string>();
    for (const preferredId of preferredByDay.get(day.day_key) ?? []) {
      const photo = photoById.get(preferredId);
      if (photo && photo.dayKey === day.day_key && !seen.has(photo.localId)) {
        picked.push(photo);
        seen.add(photo.localId);
      }
      if (picked.length >= maxPerDay) break;
    }
    if (picked.length < maxPerDay) {
      for (const fallback of topNByDay.get(day.day_key) ?? []) {
        if (!seen.has(fallback.localId)) {
          picked.push(fallback);
          seen.add(fallback.localId);
        }
        if (picked.length >= maxPerDay) break;
      }
    }
    highlightsByDay.set(day.day_key, picked);
  }

  return { highlightsByDay, activeCountByDay };
}

function parseBoundedInt(
  raw: string | null,
  fallback: number,
  min: number,
  max: number,
): number | null {
  if (raw === null || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) return null;
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num < min || num > max) return null;
  return num;
}

export async function handleListDays(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const limit = parseBoundedInt(url.searchParams.get("limit"), 60, 1, 200);
  const offset = parseBoundedInt(url.searchParams.get("offset"), 0, 0, 100_000);
  if (limit === null || offset === null) {
    return errorJson("BAD_REQUEST", "Invalid pagination parameters", 400);
  }

  const syncPolicy = url.searchParams.get("sync_policy");
  if (syncPolicy && !VALID_SYNC_POLICIES.has(syncPolicy)) {
    return errorJson("BAD_REQUEST", "Invalid sync_policy filter", 400);
  }
  const untilDay = url.searchParams.get("until_day");
  if (untilDay && !isValidCalendarDate(untilDay)) {
    return errorJson("BAD_REQUEST", "Invalid until_day filter (expected YYYY-MM-DD)", 400);
  }

  const whereClauses: string[] = [];
  const binds: unknown[] = [];
  if (syncPolicy) {
    whereClauses.push("sync_policy = ?");
    binds.push(syncPolicy);
  }
  if (untilDay) {
    whereClauses.push("day_key <= ?");
    binds.push(untilDay);
  }
  const whereSql = whereClauses.length > 0 ? `WHERE ${whereClauses.join(" AND ")}` : "";

  const [peopleData, daysRes, filteredCountRow, statsRow] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
              cities_json, story_title, story_body, key_activities_json, mood_tags_json,
              highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
       FROM days
       ${whereSql}
       ORDER BY day_key DESC
       LIMIT ? OFFSET ?`,
    )
      .bind(...binds, limit, offset)
      .all<DayDbRow>(),
    env.DB.prepare(`SELECT COUNT(*) AS cnt FROM days ${whereSql}`)
      .bind(...binds)
      .first<{ cnt: number }>(),
    env.DB.prepare(
      `SELECT
         (SELECT COUNT(*) FROM days) AS total_days,
         (SELECT COUNT(*) FROM photos WHERE asset_status != 'deleted') AS total_photos,
         (SELECT COUNT(*) FROM burst_clusters WHERE cluster_status = 'pending') AS pending_clusters,
         (SELECT COUNT(*) FROM triage_decisions td JOIN photos p ON p.local_id = td.photo_id
          WHERE td.decision = 'stage_delete' AND p.asset_status != 'deleted') AS staged_deletes,
         (SELECT COUNT(*) FROM photos WHERE asset_status != 'deleted' AND cloud_sync_tier = 'hd_preview') AS hd_preview_photos,
         (SELECT COUNT(*) FROM photos WHERE asset_status != 'deleted' AND cloud_sync_tier = 'thumb_only') AS thumb_only_photos,
         (SELECT COUNT(*) FROM photos WHERE asset_status != 'deleted' AND cloud_sync_tier = 'none') AS local_only_photos`,
    ).first<{
      total_days: number;
      total_photos: number;
      pending_clusters: number;
      staged_deletes: number;
      hd_preview_photos: number;
      thumb_only_photos: number;
      local_only_photos: number;
    }>(),
  ]);

  const { highlightsByDay, activeCountByDay } = await attachHighlightsForDays(
    env.DB,
    daysRes.results,
    peopleData.byId,
    "display",
    4,
  );

  const days = daysRes.results.map((row) =>
    mapDaySummary(
      row,
      peopleData.byId,
      "display",
      highlightsByDay.get(row.day_key) ?? [],
      activeCountByDay.get(row.day_key) ?? 0,
    ),
  );

  const filteredTotalDays = filteredCountRow?.cnt ?? 0;

  return Response.json({
    days,
    filteredTotalDays,
    hasMore: offset + days.length < filteredTotalDays,
    stats: {
      totalDays: statsRow?.total_days ?? 0,
      totalPhotos: statsRow?.total_photos ?? 0,
      pendingClusters: statsRow?.pending_clusters ?? 0,
      stagedDeletes: statsRow?.staged_deletes ?? 0,
      hdPreviewPhotos: statsRow?.hd_preview_photos ?? 0,
      thumbOnlyPhotos: statsRow?.thumb_only_photos ?? 0,
      localOnlyPhotos: statsRow?.local_only_photos ?? 0,
    },
  });
}

export async function handleGetDaysByKeys(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const rawKeys = url.searchParams.get("keys") ?? "";
  const parsedKeys = Array.from(
    new Set(
      rawKeys
        .split(",")
        .map((k) => k.trim())
        .filter((k) => k.length > 0),
    ),
  );
  if (parsedKeys.length === 0) {
    return Response.json({ days: {} });
  }
  if (parsedKeys.length > 60) {
    return errorJson("BAD_REQUEST", "At most 60 day keys may be requested at once", 400);
  }
  for (const key of parsedKeys) {
    if (!isValidCalendarDate(key)) {
      return errorJson("BAD_REQUEST", `Invalid day key: ${key}`, 400);
    }
  }

  const keysJson = JSON.stringify(parsedKeys);
  const [peopleData, daysRes, countsRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
              cities_json, story_title, story_body, key_activities_json, mood_tags_json,
              highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
       FROM days
       WHERE day_key IN (SELECT value FROM json_each(?))`,
    )
      .bind(keysJson)
      .all<DayDbRow>(),
    env.DB.prepare(
      `SELECT day_key, COUNT(*) AS cnt
       FROM photos
       WHERE day_key IN (SELECT value FROM json_each(?)) AND asset_status = 'active'
       GROUP BY day_key`,
    )
      .bind(keysJson)
      .all<{ day_key: string; cnt: number }>(),
  ]);

  const activeCountByDay = new Map<string, number>();
  for (const row of countsRes.results) {
    activeCountByDay.set(row.day_key, Number(row.cnt ?? 0));
  }

  const byKey: Record<string, ReturnType<typeof mapDaySummary>> = {};
  for (const row of daysRes.results) {
    byKey[row.day_key] = mapDaySummary(
      row,
      peopleData.byId,
      "display",
      [],
      activeCountByDay.get(row.day_key),
    );
  }

  return Response.json({ days: byKey });
}

export async function handleGetCalendar(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const rawMonth = url.searchParams.get("month")?.trim() || null;
  const rawYear = url.searchParams.get("year")?.trim() || null;

  if (rawMonth) {
    if (!MONTH_KEY_RE.test(rawMonth)) {
      return errorJson("BAD_REQUEST", "Invalid month parameter (expected YYYY-MM)", 400);
    }
    const monthYear = Number(rawMonth.slice(0, 4));
    if (monthYear < 1900 || monthYear > 2200) {
      return errorJson("BAD_REQUEST", "Year out of supported range", 400);
    }
  }
  let parsedYear: number | null = null;
  if (rawYear) {
    if (!YEAR_KEY_RE.test(rawYear)) {
      return errorJson("BAD_REQUEST", "Invalid year parameter (expected YYYY)", 400);
    }
    parsedYear = Number(rawYear);
    if (parsedYear < 1900 || parsedYear > 2200) {
      return errorJson("BAD_REQUEST", "Year out of supported range", 400);
    }
  }
  if (rawMonth && parsedYear !== null && !rawMonth.startsWith(`${parsedYear}-`)) {
    return errorJson("BAD_REQUEST", "month parameter does not match year", 400);
  }

  const scope: "month" | "year" = rawMonth ? "month" : rawYear ? "year" : "month";
  const now = new Date();
  const effectiveYear =
    parsedYear ?? (rawMonth ? Number(rawMonth.slice(0, 4)) : now.getUTCFullYear());
  const effectiveMonth =
    scope === "month"
      ? (rawMonth ?? `${effectiveYear}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`)
      : null;
  const likePattern = scope === "month" ? `${effectiveMonth}-%` : `${effectiveYear}-%`;

  const [peopleData, yearsRes, daysRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT DISTINCT CAST(substr(p.day_key, 1, 4) AS INTEGER) AS y
       FROM photos p
       JOIN days d ON d.day_key = p.day_key
       WHERE p.asset_status = 'active'
       ORDER BY y DESC`,
    ).all<{ y: number }>(),
    env.DB.prepare(
      `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
              cities_json, story_title, story_body, key_activities_json, mood_tags_json,
              highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
       FROM days
       WHERE day_key LIKE ?
       ORDER BY day_key DESC`,
    )
      .bind(likePattern)
      .all<DayDbRow>(),
  ]);

  const { highlightsByDay, activeCountByDay } = await attachHighlightsForDays(
    env.DB,
    daysRes.results,
    peopleData.byId,
    "display",
    scope === "month" ? 4 : 1,
    true,
  );

  const days = daysRes.results
    .map((row) =>
      mapDaySummary(
        row,
        peopleData.byId,
        "display",
        highlightsByDay.get(row.day_key) ?? [],
        activeCountByDay.get(row.day_key) ?? 0,
      ),
    )
    .filter((d) => d.photoCount > 0);

  const availableYears = yearsRes.results
    .map((r) => Number(r.y))
    .filter((y) => Number.isInteger(y) && y >= 1900 && y <= 2200);

  return Response.json({
    scope,
    year: effectiveYear,
    month: effectiveMonth,
    availableYears,
    days,
  });
}

export function sqlDayWatermarkVersionExpr(scope: "scenes" | "clusters", dayExpr: string): string {
  return `COALESCE((
    SELECT GROUP_CONCAT(
      w.library_id || ':' || CAST(w.snapshot_at AS TEXT) || ':' || CAST(w.updated_at AS TEXT),
      ';' ORDER BY w.library_id ASC
    )
    FROM ingest_day_watermarks w
    WHERE w.day_key = ${dayExpr} AND w.scope = '${scope}'
  ), '')`;
}

export async function handleGetDayDetail(env: Env, dayKey: string): Promise<Response> {
  if (!isValidCalendarDate(dayKey)) {
    return errorJson("BAD_REQUEST", "Invalid day key (expected YYYY-MM-DD)", 400);
  }

  const dayRow = await env.DB.prepare(
    `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
            cities_json, story_title, story_body, key_activities_json, mood_tags_json,
            highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
     FROM days WHERE day_key = ?`,
  )
    .bind(dayKey)
    .first<DayDbRow>();

  if (!dayRow) {
    return errorJson("NOT_FOUND", `Day ${dayKey} not found`, 404);
  }

  const [
    peopleData,
    photosRes,
    scenesRes,
    scenePhotosRes,
    facesRes,
    clustersRes,
    membersRes,
    watermarksRes,
    prevRow,
    nextRow,
  ] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT ${PHOTO_SELECT_COLUMNS},
              COALESCE(tv.version, 1) AS decision_version
       ${PHOTO_FROM_JOINS}
       LEFT JOIN triage_decision_versions tv ON tv.photo_id = p.local_id
       WHERE p.day_key = ? AND p.asset_status != 'deleted'
       ORDER BY p.creation_ts ASC, p.local_id ASC`,
    )
      .bind(dayKey)
      .all<PhotoJoinedRow & { decision_version?: number }>(),
    env.DB.prepare(
      `SELECT id, day_key, seq_index, start_ts, end_ts, center_lat, center_lng,
              place_label, scene_title, story_snippet, decision_tip, cover_photo_id, photo_count
       FROM scenes WHERE day_key = ?
       ORDER BY seq_index ASC`,
    )
      .bind(dayKey)
      .all<SceneDbRow>(),
    env.DB.prepare(
      `SELECT sp.scene_id, sp.photo_id
       FROM scene_photos sp
       JOIN scenes s ON s.id = sp.scene_id
       WHERE s.day_key = ?`,
    )
      .bind(dayKey)
      .all<ScenePhotoRow>(),
    env.DB.prepare(
      `SELECT f.id, f.photo_id, f.person_id, f.bbox_x, f.bbox_y, f.bbox_w, f.bbox_h, f.capture_quality
       FROM photo_faces f
       JOIN photos p ON p.local_id = f.photo_id
       WHERE p.day_key = ? AND p.asset_status != 'deleted'`,
    )
      .bind(dayKey)
      .all<FaceRow>(),
    env.DB.prepare(
      `SELECT id, day_key, scene_id, kind, start_ts, span_sec, photo_count, distinct_multi,
              recommended_keep_count, winner_photo_id, winner_confidence, stage2_model, cluster_status, updated_at
       FROM burst_clusters WHERE day_key = ?
       ORDER BY start_ts ASC, id ASC`,
    )
      .bind(dayKey)
      .all<BurstClusterRow>(),
    env.DB.prepare(
      `SELECT m.cluster_id, m.photo_id, m.rank_order, m.choice_prob, m.rank_score,
              m.sharp_score, m.expr_score, m.redundant_prob, m.recommended_keep
       FROM burst_cluster_members m
       JOIN burst_clusters bc ON bc.id = m.cluster_id
       WHERE bc.day_key = ?
       ORDER BY m.cluster_id ASC, m.rank_order ASC`,
    )
      .bind(dayKey)
      .all<BurstMemberRow>(),
    env.DB.prepare(
      `SELECT
         ${sqlDayWatermarkVersionExpr("scenes", "?")} AS scenes_version,
         ${sqlDayWatermarkVersionExpr("clusters", "?")} AS clusters_version`,
    )
      .bind(dayKey, dayKey)
      .first<{ scenes_version: string; clusters_version: string }>(),
    env.DB.prepare("SELECT day_key FROM days WHERE day_key < ? ORDER BY day_key DESC LIMIT 1")
      .bind(dayKey)
      .first<{ day_key: string }>(),
    env.DB.prepare("SELECT day_key FROM days WHERE day_key > ? ORDER BY day_key ASC LIMIT 1")
      .bind(dayKey)
      .first<{ day_key: string }>(),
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

  const photos = photosRes.results.map((row) => ({
    ...mapPhotoRow(row, peopleData.byId, "display", facesByPhoto.get(row.local_id) ?? []),
    decisionVersion: Number(row.decision_version ?? 1),
  }));
  const photoById = new Map<string, AlbumPhotoDto>();
  for (const p of photos) {
    photoById.set(p.localId, p);
  }

  const photoIdsByScene = new Map<string, string[]>();
  const assignedPhotoIds = new Set<string>();
  for (const sp of scenePhotosRes.results) {
    if (!photoById.has(sp.photo_id)) continue;
    const list = photoIdsByScene.get(sp.scene_id) ?? [];
    list.push(sp.photo_id);
    photoIdsByScene.set(sp.scene_id, list);
    assignedPhotoIds.add(sp.photo_id);
  }

  const scenes = scenesRes.results.map((sc) => {
    const scenePhotos = (photoIdsByScene.get(sc.id) ?? [])
      .map((id) => photoById.get(id))
      .filter((p): p is AlbumPhotoDto => p !== undefined)
      .sort((a, b) => a.creationTs - b.creationTs || a.localId.localeCompare(b.localId));
    const scenePhotoIds = new Set(scenePhotos.map((p) => p.localId));
    const validCoverPhotoId =
      sc.cover_photo_id && scenePhotoIds.has(sc.cover_photo_id)
        ? sc.cover_photo_id
        : (scenePhotos[0]?.localId ?? null);
    return {
      id: sc.id,
      dayKey: sc.day_key,
      seqIndex: sc.seq_index,
      startTs: sc.start_ts,
      endTs: sc.end_ts,
      centerLat: sc.center_lat,
      centerLng: sc.center_lng,
      placeLabel: sc.place_label,
      sceneTitle: renderOptionalText(sc.scene_title, peopleData.byId, "display"),
      storySnippet: renderOptionalText(sc.story_snippet, peopleData.byId, "display"),
      decisionTip: renderOptionalText(sc.decision_tip, peopleData.byId, "display"),
      rawSceneTitle: sc.scene_title,
      rawStorySnippet: sc.story_snippet,
      rawDecisionTip: sc.decision_tip,
      coverPhotoId: validCoverPhotoId,
      photoCount: scenePhotos.length,
      photos: scenePhotos,
    };
  });

  const unassignedPhotos = photos.filter((p) => !assignedPhotoIds.has(p.localId));

  const membersByCluster = new Map<string, BurstMemberRow[]>();
  for (const m of membersRes.results) {
    if (!photoById.has(m.photo_id)) continue;
    const list = membersByCluster.get(m.cluster_id) ?? [];
    list.push(m);
    membersByCluster.set(m.cluster_id, list);
  }

  const burstClusters = clustersRes.results.map((bc) => {
    const activeMembers = membersByCluster.get(bc.id) ?? [];
    const activeMemberIds = new Set(activeMembers.map((m) => m.photo_id));
    const originalWinnerValid = Boolean(
      bc.winner_photo_id && activeMemberIds.has(bc.winner_photo_id),
    );
    const validWinnerPhotoId = originalWinnerValid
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
      winnerPhotoId: validWinnerPhotoId,
      winnerConfidence: originalWinnerValid ? bc.winner_confidence : null,
      stage2Model: bc.stage2_model,
      clusterStatus: bc.cluster_status,
      updatedAt: bc.updated_at,
      members: activeMembers.map((m) => ({
        photoId: m.photo_id,
        rankOrder: m.rank_order,
        choiceProb: m.choice_prob,
        rankScore: m.rank_score,
        sharpScore: m.sharp_score,
        exprScore: m.expr_score,
        redundantProb: m.redundant_prob,
        recommendedKeep: m.recommended_keep === 1,
      })),
    };
  });

  const highlightIds = parseJsonStringArray(dayRow.highlight_ids_json);
  const highlights: AlbumPhotoDto[] = [];
  for (const hid of highlightIds) {
    const p = photoById.get(hid);
    if (p) highlights.push(p);
  }
  if (highlights.length === 0) {
    highlights.push(...photos.slice(0, 4));
  }

  const scenesVersion = watermarksRes?.scenes_version ?? "";
  const clustersVersion = watermarksRes?.clusters_version ?? "";

  return Response.json({
    day: {
      ...mapDaySummary(dayRow, peopleData.byId, "display", highlights, photos.length),
      rawStoryTitle: dayRow.story_title,
      rawStoryBody: dayRow.story_body,
      rawKeyActivities: parseJsonStringArray(dayRow.key_activities_json),
      rawMoodTags: parseJsonStringArray(dayRow.mood_tags_json),
      highlightIds,
      dayCas: {
        existed: true,
        syncPolicy: dayRow.sync_policy,
        triageStatus: dayRow.triage_status,
        storyGeneratedAt: dayRow.story_generated_at,
        reviewedAt: dayRow.reviewed_at,
        storyTitle: dayRow.story_title,
        storyBody: dayRow.story_body,
        scenesVersion,
        clustersVersion,
        sceneCount: scenesRes.results.length,
        clusterCount: clustersRes.results.length,
      },
    },
    scenes,
    unassignedPhotos,
    photos,
    burstClusters,
    navigation: {
      prevDayKey: prevRow?.day_key ?? null,
      nextDayKey: nextRow?.day_key ?? null,
    },
  });
}

function nearbyMonthDays(monthDay: string, radius = 3): string[] {
  const parts = monthDay.split("-").map(Number);
  const month = parts[0] ?? 1;
  const day = parts[1] ?? 1;
  const baseMs = Date.UTC(2024, month - 1, day);
  const out: string[] = [];
  for (let delta = -radius; delta <= radius; delta += 1) {
    if (delta === 0) continue;
    const dt = new Date(baseMs + delta * 86_400_000);
    const m = String(dt.getUTCMonth() + 1).padStart(2, "0");
    const d = String(dt.getUTCDate()).padStart(2, "0");
    out.push(`${m}-${d}`);
  }
  return out;
}

export async function handleOnThisDay(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const mdParam = url.searchParams.get("md");
  const monthDayParam = url.searchParams.get("monthDay");
  if (mdParam && monthDayParam && mdParam !== monthDayParam) {
    return errorJson("BAD_REQUEST", "Conflicting md and monthDay parameters", 400);
  }
  const monthDay = mdParam ?? monthDayParam ?? todayMonthDayUtc();
  if (!isValidMonthDay(monthDay)) {
    return errorJson("BAD_REQUEST", "Invalid monthDay (expected MM-DD)", 400);
  }

  const nearbyKeys = nearbyMonthDays(monthDay, 3);
  const [peopleData, exactRes, nearbyRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
              cities_json, story_title, story_body, key_activities_json, mood_tags_json,
              highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
       FROM days WHERE month_day = ?
       ORDER BY day_key DESC`,
    )
      .bind(monthDay)
      .all<DayDbRow>(),
    env.DB.prepare(
      `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
              cities_json, story_title, story_body, key_activities_json, mood_tags_json,
              highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
       FROM days WHERE month_day IN (SELECT value FROM json_each(?))
       ORDER BY day_key DESC
       LIMIT 6`,
    )
      .bind(JSON.stringify(nearbyKeys))
      .all<DayDbRow>(),
  ]);

  const combinedRows = [...exactRes.results, ...nearbyRes.results];
  const { highlightsByDay, activeCountByDay } = await attachHighlightsForDays(
    env.DB,
    combinedRows,
    peopleData.byId,
    "display",
    3,
  );

  return Response.json({
    monthDay,
    exactMatches: exactRes.results.map((r) =>
      mapDaySummary(
        r,
        peopleData.byId,
        "display",
        highlightsByDay.get(r.day_key) ?? [],
        activeCountByDay.get(r.day_key) ?? 0,
      ),
    ),
    nearbyMatches: nearbyRes.results.map((r) =>
      mapDaySummary(
        r,
        peopleData.byId,
        "display",
        highlightsByDay.get(r.day_key) ?? [],
        activeCountByDay.get(r.day_key) ?? 0,
      ),
    ),
  });
}

export async function handleGetPhotoDetail(env: Env, localId: string): Promise<Response> {
  if (!localId || localId.length > 256) {
    return errorJson("BAD_REQUEST", "Invalid photo ID", 400);
  }

  const [peopleData, row, facesRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT ${PHOTO_SELECT_COLUMNS}
       ${PHOTO_FROM_JOINS}
       WHERE p.local_id = ? AND p.asset_status != 'deleted'`,
    )
      .bind(localId)
      .first<PhotoJoinedRow>(),
    env.DB.prepare(
      `SELECT id, photo_id, person_id, bbox_x, bbox_y, bbox_w, bbox_h, capture_quality
       FROM photo_faces WHERE photo_id = ?`,
    )
      .bind(localId)
      .all<FaceRow>(),
  ]);

  if (!row) {
    return errorJson("NOT_FOUND", `Photo ${localId} not found`, 404);
  }

  const faces: PhotoFaceDto[] = facesRes.results.map((f) => ({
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
  }));

  return Response.json({
    photo: mapPhotoRow(row, peopleData.byId, "display", faces),
  });
}

interface PeopleActiveLinks {
  readonly countByPerson: Map<number, number>;
  readonly samplePhotoIdsByPerson: Map<number, string[]>;
  readonly coverPhotoIdByFaceId: Map<number, string>;
}

/**
 * Shared lightweight active-photo aggregation for GET /api/people and PATCH /api/people/:id.
 * Reads day stories and scene snippets at most ONCE per day/scene (never multiplied by photo
 * rows), then links active photo IDs via bounded `json_each` lookups so full photo hydration is
 * capped at cover + 4 sample photo IDs per person.
 */
async function computePeopleActiveLinks(
  db: D1Database,
  validPersonIds: ReadonlySet<number>,
  coverFaceIds: readonly number[],
  maxSamplesPerPerson = 4,
): Promise<PeopleActiveLinks> {
  const countByPerson = new Map<number, number>();
  const samplePhotoIdsByPerson = new Map<number, string[]>();
  const coverPhotoIdByFaceId = new Map<number, string>();
  const seenPhotoPerPerson = new Map<number, Set<string>>();

  const record = (personId: number, photoId: string) => {
    if (!validPersonIds.has(personId)) return;
    let seen = seenPhotoPerPerson.get(personId);
    if (!seen) {
      seen = new Set<string>();
      seenPhotoPerPerson.set(personId, seen);
    }
    if (!seen.has(photoId)) {
      seen.add(photoId);
      countByPerson.set(personId, (countByPerson.get(personId) ?? 0) + 1);
      const list = samplePhotoIdsByPerson.get(personId) ?? [];
      if (list.length < maxSamplesPerPerson) {
        list.push(photoId);
        samplePhotoIdsByPerson.set(personId, list);
      }
    }
  };

  const singleId = validPersonIds.size === 1 ? Array.from(validPersonIds)[0] : null;
  const placeholderNeedle = singleId !== null ? `{{p:${singleId}}}` : "{{p:";

  const [faceLinksRes, aiPlaceholderRes, dayTemplatesRes, sceneTemplatesRes, coverFacesRes] =
    await Promise.all([
      singleId !== null
        ? db
            .prepare(
              `SELECT f.person_id, f.photo_id
               FROM photo_faces f
               JOIN photos p ON p.local_id = f.photo_id
               WHERE f.person_id = ? AND p.asset_status != 'deleted'
               ORDER BY COALESCE(f.capture_quality, 0) DESC, p.creation_ts DESC`,
            )
            .bind(singleId)
            .all<{ person_id: number; photo_id: string }>()
        : db
            .prepare(
              `SELECT f.person_id, f.photo_id
               FROM photo_faces f
               JOIN photos p ON p.local_id = f.photo_id
               WHERE f.person_id IS NOT NULL AND p.asset_status != 'deleted'
               ORDER BY COALESCE(f.capture_quality, 0) DESC, p.creation_ts DESC`,
            )
            .all<{ person_id: number; photo_id: string }>(),
      db
        .prepare(
          `SELECT p.local_id, ai.caption_zh, ai.scene_tags_json
           FROM photo_ai_analysis ai
           JOIN photos p ON p.local_id = ai.photo_id
           WHERE p.asset_status != 'deleted'
             AND (
               INSTR(COALESCE(ai.caption_zh, ''), ?) > 0
               OR INSTR(COALESCE(ai.scene_tags_json, ''), ?) > 0
             )
           ORDER BY COALESCE(ai.qual_score, 0) DESC, p.creation_ts DESC`,
        )
        .bind(placeholderNeedle, placeholderNeedle)
        .all<{ local_id: string; caption_zh: string | null; scene_tags_json: string | null }>(),
      db
        .prepare(
          `SELECT day_key, story_title, story_body
           FROM days
           WHERE INSTR(COALESCE(story_title, ''), ?) > 0
              OR INSTR(COALESCE(story_body, ''), ?) > 0`,
        )
        .bind(placeholderNeedle, placeholderNeedle)
        .all<{ day_key: string; story_title: string | null; story_body: string | null }>(),
      db
        .prepare(
          `SELECT id, scene_title, story_snippet
           FROM scenes
           WHERE INSTR(COALESCE(scene_title, ''), ?) > 0
              OR INSTR(COALESCE(story_snippet, ''), ?) > 0`,
        )
        .bind(placeholderNeedle, placeholderNeedle)
        .all<{ id: string; scene_title: string | null; story_snippet: string | null }>(),
      coverFaceIds.length > 0
        ? db
            .prepare(
              `SELECT f.id, f.photo_id
               FROM photo_faces f
               JOIN photos p ON p.local_id = f.photo_id
               WHERE f.id IN (SELECT value FROM json_each(?))
                 AND p.asset_status != 'deleted'`,
            )
            .bind(JSON.stringify(coverFaceIds))
            .all<{ id: number; photo_id: string }>()
        : Promise.resolve(null),
    ]);

  const peopleByDayKey = new Map<string, Set<number>>();
  for (const row of dayTemplatesRes.results) {
    const combined = `${row.story_title ?? ""} ${row.story_body ?? ""}`;
    for (const match of combined.matchAll(/\{\{p:(\d+)\}\}/g)) {
      const pid = Number(match[1]);
      if (Number.isSafeInteger(pid) && validPersonIds.has(pid)) {
        let set = peopleByDayKey.get(row.day_key);
        if (!set) {
          set = new Set<number>();
          peopleByDayKey.set(row.day_key, set);
        }
        set.add(pid);
      }
    }
  }

  const peopleBySceneId = new Map<string, Set<number>>();
  for (const row of sceneTemplatesRes.results) {
    const combined = `${row.scene_title ?? ""} ${row.story_snippet ?? ""}`;
    for (const match of combined.matchAll(/\{\{p:(\d+)\}\}/g)) {
      const pid = Number(match[1]);
      if (Number.isSafeInteger(pid) && validPersonIds.has(pid)) {
        let set = peopleBySceneId.get(row.id);
        if (!set) {
          set = new Set<number>();
          peopleBySceneId.set(row.id, set);
        }
        set.add(pid);
      }
    }
  }

  const matchedDayKeys = Array.from(peopleByDayKey.keys());
  const matchedSceneIds = Array.from(peopleBySceneId.keys());

  const [dayPhotoIdsRes, scenePhotoIdsRes] = await Promise.all([
    matchedDayKeys.length > 0
      ? db
          .prepare(
            `SELECT p.day_key, p.local_id
             FROM photos p
             LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
             WHERE p.day_key IN (SELECT value FROM json_each(?))
               AND p.asset_status != 'deleted'
             ORDER BY COALESCE(ai.qual_score, 0) DESC, p.creation_ts DESC`,
          )
          .bind(JSON.stringify(matchedDayKeys))
          .all<{ day_key: string; local_id: string }>()
      : Promise.resolve(null),
    matchedSceneIds.length > 0
      ? db
          .prepare(
            `SELECT sp.scene_id, sp.photo_id
             FROM scene_photos sp
             JOIN scenes s ON s.id = sp.scene_id
             JOIN photos p ON p.local_id = sp.photo_id
             WHERE sp.scene_id IN (SELECT value FROM json_each(?))
               AND p.day_key = s.day_key
               AND p.asset_status != 'deleted'
             ORDER BY p.creation_ts DESC`,
          )
          .bind(JSON.stringify(matchedSceneIds))
          .all<{ scene_id: string; photo_id: string }>()
      : Promise.resolve(null),
  ]);

  for (const row of faceLinksRes.results) {
    record(row.person_id, row.photo_id);
  }

  for (const row of aiPlaceholderRes.results) {
    const combined = `${row.caption_zh ?? ""} ${row.scene_tags_json ?? ""}`;
    for (const match of combined.matchAll(/\{\{p:(\d+)\}\}/g)) {
      const pid = Number(match[1]);
      if (Number.isSafeInteger(pid) && pid > 0) {
        record(pid, row.local_id);
      }
    }
  }

  if (dayPhotoIdsRes) {
    for (const row of dayPhotoIdsRes.results) {
      for (const pid of peopleByDayKey.get(row.day_key) ?? []) {
        record(pid, row.local_id);
      }
    }
  }

  if (scenePhotoIdsRes) {
    for (const row of scenePhotoIdsRes.results) {
      for (const pid of peopleBySceneId.get(row.scene_id) ?? []) {
        record(pid, row.photo_id);
      }
    }
  }

  if (coverFacesRes) {
    for (const row of coverFacesRes.results) {
      coverPhotoIdByFaceId.set(row.id, row.photo_id);
    }
  }

  return { countByPerson, samplePhotoIdsByPerson, coverPhotoIdByFaceId };
}

export async function handleListPeople(env: Env): Promise<Response> {
  const peopleData = await loadAllPeople(env.DB);
  const validIds = new Set(peopleData.rows.map((r) => r.id));
  const coverFaceIds = peopleData.rows
    .map((r) => r.cover_face_id)
    .filter((id): id is number => id !== null);

  const links = await computePeopleActiveLinks(env.DB, validIds, coverFaceIds, 4);

  const hydrateIds = new Set<string>();
  for (const ids of links.samplePhotoIdsByPerson.values()) {
    for (const id of ids) hydrateIds.add(id);
  }
  for (const id of links.coverPhotoIdByFaceId.values()) {
    hydrateIds.add(id);
  }

  const photoById = new Map<string, AlbumPhotoDto>();
  if (hydrateIds.size > 0) {
    const hydratedRes = await env.DB.prepare(
      `SELECT ${PHOTO_SELECT_COLUMNS}
       ${PHOTO_FROM_JOINS}
       WHERE p.local_id IN (SELECT value FROM json_each(?))
         AND p.asset_status != 'deleted'`,
    )
      .bind(JSON.stringify(Array.from(hydrateIds)))
      .all<PhotoJoinedRow>();
    for (const row of hydratedRes.results) {
      photoById.set(row.local_id, mapPhotoRow(row, peopleData.byId, "display"));
    }
  }

  const people = peopleData.rows.map((row) => {
    const alias = peopleData.byId.get(row.id);
    const sampleIds = links.samplePhotoIdsByPerson.get(row.id) ?? [];
    const samples = sampleIds
      .map((id) => photoById.get(id))
      .filter((p): p is AlbumPhotoDto => p !== undefined);
    const coverPhotoId =
      row.cover_face_id !== null ? links.coverPhotoIdByFaceId.get(row.cover_face_id) : undefined;
    const coverPhoto =
      (coverPhotoId ? photoById.get(coverPhotoId) : undefined) ?? samples[0] ?? null;

    return {
      id: row.id,
      roleHint: row.role_hint,
      displayName: row.display_name,
      externalAlias: row.external_alias,
      effectiveDisplayLabel: resolvePersonLabel(alias, row.id, "display"),
      effectiveExternalLabel: resolvePersonLabel(alias, row.id, "external"),
      relationship: row.relationship,
      photoCount: links.countByPerson.get(row.id) ?? 0,
      source: row.source,
      createdAt: row.created_at,
      coverPhoto,
      samplePhotos: samples,
    };
  });

  return Response.json({ people });
}

const NullableTrimmedLabel = v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(64)));
const NullableRelationship = v.nullable(v.pipe(v.string(), v.trim(), v.maxLength(32)));

const PatchPersonSchema = v.strictObject({
  display_name: v.optional(NullableTrimmedLabel),
  external_alias: v.optional(NullableTrimmedLabel),
  relationship: v.optional(NullableRelationship),
});

function emptyToNull(val: string | null | undefined): string | null {
  if (val === undefined || val === null) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function handlePatchPerson(
  request: Request,
  env: Env,
  rawId: string,
  ctx?: ExecutionContext,
): Promise<Response> {
  if (!POSITIVE_INT_RE.test(rawId)) {
    return errorJson("BAD_REQUEST", "Invalid person ID", 400);
  }
  const personId = Number(rawId);
  if (!Number.isSafeInteger(personId) || personId <= 0) {
    return errorJson("BAD_REQUEST", "Invalid person ID", 400);
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return errorJson("BAD_REQUEST", "Invalid JSON payload", 400);
  }

  const parsed = v.safeParse(PatchPersonSchema, rawBody);
  if (!parsed.success) {
    return errorJson("VALIDATION_ERROR", parsed.issues[0]?.message ?? "Invalid person update", 400);
  }

  const patch = parsed.output;
  if (
    patch.display_name === undefined &&
    patch.external_alias === undefined &&
    patch.relationship === undefined
  ) {
    return errorJson("VALIDATION_ERROR", "At least one editable field must be provided", 400);
  }

  const setClauses: string[] = [];
  const binds: unknown[] = [];
  if (patch.display_name !== undefined) {
    setClauses.push("display_name = ?");
    binds.push(emptyToNull(patch.display_name));
  }
  if (patch.external_alias !== undefined) {
    setClauses.push("external_alias = ?");
    binds.push(emptyToNull(patch.external_alias));
  }
  if (patch.relationship !== undefined) {
    setClauses.push("relationship = ?");
    binds.push(emptyToNull(patch.relationship));
  }

  const now = Math.floor(Date.now() / 1000);
  const mutationId = crypto.randomUUID();
  const dirtyStatements = buildMarkPersonFtsDirtyStatements(env.DB, personId, mutationId, now);

  // Atomically update the person row AND persist durable FTS dirty marks in one D1 transaction
  // so no failure window can leave stale search index entries without a pending repair mark.
  const batchResults = await env.DB.batch([
    env.DB.prepare(
      `UPDATE people
       SET ${setClauses.join(", ")}
       WHERE id = ?
       RETURNING id, role_hint, display_name, external_alias, relationship, cover_face_id, photo_count, source, created_at`,
    ).bind(...binds, personId),
    ...dirtyStatements,
  ]);

  const updated = (batchResults[0]?.results?.[0] as PersonDbRow | undefined) ?? null;
  if (!updated) {
    return errorJson("NOT_FOUND", `Person ${personId} not found`, 404);
  }

  let ftsIndexed = 0;
  let ftsRemaining = 0;
  let ftsDeferred = false;
  try {
    const fts = await drainDirtyMemoryFts(env.DB);
    ftsIndexed = fts.indexed;
    ftsRemaining = fts.remaining;
    if (ftsRemaining > 0 && ctx) {
      ctx.waitUntil(drainDirtyMemoryFts(env.DB, 50).catch(() => {}));
    }
  } catch {
    ftsDeferred = true;
    if (ctx) {
      ctx.waitUntil(drainDirtyMemoryFts(env.DB, 50).catch(() => {}));
    }
  }

  let activePhotoCount = updated.photo_count;
  try {
    const activeLinks = await computePeopleActiveLinks(env.DB, new Set([personId]), [], 0);
    activePhotoCount = activeLinks.countByPerson.get(personId) ?? 0;
  } catch {
    // Person rename is already durably committed; keep fallback count instead of reporting 500.
  }

  const alias: PersonAliasRecord = {
    id: updated.id,
    roleHint: updated.role_hint,
    displayName: updated.display_name,
    externalAlias: updated.external_alias,
  };

  return Response.json({
    person: {
      id: updated.id,
      roleHint: updated.role_hint,
      displayName: updated.display_name,
      externalAlias: updated.external_alias,
      effectiveDisplayLabel: resolvePersonLabel(alias, updated.id, "display"),
      effectiveExternalLabel: resolvePersonLabel(alias, updated.id, "external"),
      relationship: updated.relationship,
      photoCount: activePhotoCount,
      source: updated.source,
      createdAt: updated.created_at,
    },
    ftsIndexed,
    ftsRemaining,
    ftsDeferred,
  });
}

export async function handleSearchAlbum(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const rawQuery = (url.searchParams.get("q") ?? "").trim();
  if (rawQuery.length > MAX_SEARCH_QUERY_LEN) {
    return errorJson("BAD_REQUEST", `Search query exceeds ${MAX_SEARCH_QUERY_LEN} characters`, 400);
  }
  const limit = parseBoundedInt(url.searchParams.get("limit"), 30, 1, 100);
  if (limit === null) {
    return errorJson("BAD_REQUEST", "Invalid limit parameter", 400);
  }
  const syncPolicy = url.searchParams.get("sync_policy");
  if (syncPolicy && !VALID_SYNC_POLICIES.has(syncPolicy)) {
    return errorJson("BAD_REQUEST", "Invalid sync_policy filter", 400);
  }

  const matchQuery = buildFtsMatchQuery(rawQuery);
  if (!matchQuery) {
    return Response.json({ query: rawQuery, photos: [], days: [] });
  }

  const ftsBinds: unknown[] = [matchQuery];
  let policyClause = "";
  if (syncPolicy) {
    policyClause = "AND d.sync_policy = ?";
    ftsBinds.push(syncPolicy);
  }
  ftsBinds.push(limit);

  // Filter deleted photos and optional sync_policy INSIDE the FTS query before LIMIT so
  // deleted/filtered top hits never consume the result budget.
  const [peopleData, ftsRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT memory_fts.photo_id
       FROM memory_fts
       JOIN photos p ON p.local_id = memory_fts.photo_id
       LEFT JOIN days d ON d.day_key = p.day_key
       WHERE memory_fts MATCH ?
         AND p.asset_status != 'deleted'
         ${policyClause}
       ORDER BY bm25(memory_fts)
       LIMIT ?`,
    )
      .bind(...ftsBinds)
      .all<{ photo_id: string }>(),
  ]);

  if (ftsRes.results.length === 0) {
    return Response.json({ query: rawQuery, photos: [], days: [] });
  }

  const orderedIds = ftsRes.results.map((r) => r.photo_id);
  const photosRes = await env.DB.prepare(
    `SELECT ${PHOTO_SELECT_COLUMNS}
     ${PHOTO_FROM_JOINS}
     WHERE p.local_id IN (SELECT value FROM json_each(?))
       AND p.asset_status != 'deleted'`,
  )
    .bind(JSON.stringify(orderedIds))
    .all<PhotoJoinedRow>();

  const photoById = new Map<string, AlbumPhotoDto>();
  for (const row of photosRes.results) {
    photoById.set(row.local_id, mapPhotoRow(row, peopleData.byId, "display"));
  }

  const photos: AlbumPhotoDto[] = [];
  const dayMatchCounts = new Map<string, number>();
  const orderedDayKeys: string[] = [];
  for (const id of orderedIds) {
    const dto = photoById.get(id);
    if (!dto) continue;
    photos.push(dto);
    const prev = dayMatchCounts.get(dto.dayKey) ?? 0;
    if (prev === 0) orderedDayKeys.push(dto.dayKey);
    dayMatchCounts.set(dto.dayKey, prev + 1);
  }

  if (orderedDayKeys.length === 0) {
    return Response.json({ query: rawQuery, photos: [], days: [] });
  }

  const daysRes = await env.DB.prepare(
    `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
            cities_json, story_title, story_body, key_activities_json, mood_tags_json,
            highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
     FROM days WHERE day_key IN (SELECT value FROM json_each(?))`,
  )
    .bind(JSON.stringify(orderedDayKeys))
    .all<DayDbRow>();

  const dayRowByKey = new Map<string, DayDbRow>();
  for (const row of daysRes.results) {
    dayRowByKey.set(row.day_key, row);
  }

  const { highlightsByDay, activeCountByDay } = await attachHighlightsForDays(
    env.DB,
    daysRes.results,
    peopleData.byId,
    "display",
    3,
  );

  const days = orderedDayKeys
    .map((key) => {
      const row = dayRowByKey.get(key);
      if (!row) return null;
      return {
        ...mapDaySummary(
          row,
          peopleData.byId,
          "display",
          highlightsByDay.get(key) ?? [],
          activeCountByDay.get(key) ?? 0,
        ),
        matchedPhotoCount: dayMatchCounts.get(key) ?? 0,
      };
    })
    .filter((d): d is NonNullable<typeof d> => d !== null);

  return Response.json({
    query: rawQuery,
    photos,
    days,
  });
}
