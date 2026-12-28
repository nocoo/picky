import { errorJson } from "../errors.ts";
import { buildFtsMatchQuery } from "../fts.ts";
import { type AliasRenderMode, type PeopleLookup, resolvePersonLabel } from "../people-render.ts";
import type { Env } from "../types.ts";
import {
  type DayDbRow,
  PHOTO_FROM_JOINS,
  PHOTO_SELECT_COLUMNS,
  type PhotoJoinedRow,
  isValidCalendarDate,
  isValidMonthDay,
  loadAllPeople,
  parseJsonStringArray,
  renderOptionalText,
  renderStringArray,
  todayMonthDayUtc,
} from "./album.ts";

const MAX_RANGE_INCLUSIVE_DAYS = 90;
const MAX_SEARCH_QUERY_LEN = 200;
const POSITIVE_INT_RE = /^[1-9]\d*$/;
const MAX_FILTER_LEN = 64;

function parseAliasMode(url: URL): AliasRenderMode | null {
  const raw = url.searchParams.get("alias_mode");
  if (!raw) return "external";
  if (raw === "external" || raw === "display") return raw;
  return null;
}

function daysBetweenCalendarDates(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  const fromMs = Date.UTC(fy ?? 0, (fm ?? 1) - 1, fd ?? 1);
  const toMs = Date.UTC(ty ?? 0, (tm ?? 1) - 1, td ?? 1);
  return Math.round((toMs - fromMs) / 86_400_000);
}

interface MemorySceneRow {
  id: string;
  day_key: string;
  seq_index: number;
  start_ts: number;
  end_ts: number;
  place_label: string | null;
  scene_title: string | null;
  story_snippet: string | null;
  photo_count: number;
}

function formatMemoryDay(
  row: DayDbRow,
  people: PeopleLookup,
  aliasMode: AliasRenderMode,
  activePhotoCount?: number,
) {
  return {
    dayKey: row.day_key,
    monthDay: row.month_day,
    placeSummary: row.place_summary,
    cities: parseJsonStringArray(row.cities_json),
    storyTitle: renderOptionalText(row.story_title, people, aliasMode),
    storyBody: renderOptionalText(row.story_body, people, aliasMode),
    keyActivities: renderStringArray(row.key_activities_json, people, aliasMode),
    moodTags: renderStringArray(row.mood_tags_json, people, aliasMode),
    photoCount: activePhotoCount ?? row.photo_count,
    storyModel: row.story_model,
    storyTier: row.story_tier,
    storyGeneratedAt: row.story_generated_at,
  };
}

export async function handleMemoryApiRoute(
  request: Request,
  env: Env,
  subpath: string,
): Promise<Response> {
  const response = await dispatchMemoryApiRoute(request, env, subpath);
  if (request.method === "HEAD") {
    return new Response(null, { status: response.status, headers: response.headers });
  }
  return response;
}

async function dispatchMemoryApiRoute(
  request: Request,
  env: Env,
  subpath: string,
): Promise<Response> {
  if (subpath === "ping") {
    return Response.json({ status: "ok", api: "day-memory-v1" });
  }

  const url = new URL(request.url);
  const aliasMode = parseAliasMode(url);
  if (!aliasMode) {
    return errorJson("VALIDATION_ERROR", "alias_mode must be 'external' or 'display'", 400);
  }

  if (subpath.startsWith("day/")) {
    const rawDay = subpath.slice("day/".length);
    let dayKey: string;
    try {
      dayKey = decodeURIComponent(rawDay);
    } catch {
      return errorJson("BAD_REQUEST", "Malformed day key", 400);
    }
    if (!isValidCalendarDate(dayKey)) {
      return errorJson("BAD_REQUEST", "Invalid day key (expected YYYY-MM-DD)", 400);
    }
    return handleMemoryDay(env, dayKey, aliasMode);
  }

  if (subpath === "range") {
    return handleMemoryRange(url, env, aliasMode);
  }

  if (subpath === "on-this-day") {
    return handleMemoryOnThisDay(url, env, aliasMode);
  }

  if (subpath === "search") {
    return handleMemorySearch(url, env, aliasMode);
  }

  return errorJson("NOT_FOUND", `No Day-Memory endpoint: ${subpath}`, 404);
}

async function handleMemoryDay(
  env: Env,
  dayKey: string,
  aliasMode: AliasRenderMode,
): Promise<Response> {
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

  const [peopleData, scenesRes, sceneCountsRes, photosRes, facePeopleRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT id, day_key, seq_index, start_ts, end_ts, place_label, scene_title, story_snippet, photo_count
       FROM scenes WHERE day_key = ? ORDER BY seq_index ASC`,
    )
      .bind(dayKey)
      .all<MemorySceneRow>(),
    env.DB.prepare(
      `SELECT sp.scene_id, COUNT(*) AS cnt
       FROM scene_photos sp
       JOIN scenes s ON s.id = sp.scene_id
       JOIN photos p ON p.local_id = sp.photo_id
       WHERE s.day_key = ? AND p.day_key = s.day_key AND p.asset_status != 'deleted'
       GROUP BY sp.scene_id`,
    )
      .bind(dayKey)
      .all<{ scene_id: string; cnt: number }>(),
    env.DB.prepare(
      `SELECT ${PHOTO_SELECT_COLUMNS}
       ${PHOTO_FROM_JOINS}
       WHERE p.day_key = ? AND p.asset_status != 'deleted'
       ORDER BY COALESCE(ai.qual_score, 0) DESC, p.creation_ts ASC`,
    )
      .bind(dayKey)
      .all<PhotoJoinedRow>(),
    env.DB.prepare(
      `SELECT f.person_id, COUNT(DISTINCT f.photo_id) AS photo_count
       FROM photo_faces f
       JOIN photos p ON p.local_id = f.photo_id
       WHERE p.day_key = ? AND p.asset_status != 'deleted' AND f.person_id IS NOT NULL
       GROUP BY f.person_id`,
    )
      .bind(dayKey)
      .all<{ person_id: number; photo_count: number }>(),
  ]);

  const activeSceneCountById = new Map(sceneCountsRes.results.map((r) => [r.scene_id, r.cnt]));
  const photoById = new Map<string, PhotoJoinedRow>();
  for (const p of photosRes.results) {
    photoById.set(p.local_id, p);
  }

  const preferredIds = parseJsonStringArray(dayRow.highlight_ids_json);
  const picked: PhotoJoinedRow[] = [];
  const seen = new Set<string>();
  for (const id of preferredIds) {
    const p = photoById.get(id);
    if (p && !seen.has(p.local_id)) {
      picked.push(p);
      seen.add(p.local_id);
    }
  }
  for (const p of photosRes.results) {
    if (picked.length >= 6) break;
    if (!seen.has(p.local_id)) {
      picked.push(p);
      seen.add(p.local_id);
    }
  }

  const peopleByRowId = new Map(peopleData.rows.map((r) => [r.id, r]));
  const people = facePeopleRes.results.map((fp) => ({
    id: fp.person_id,
    label: resolvePersonLabel(peopleData.byId.get(fp.person_id), fp.person_id, aliasMode),
    relationship: peopleByRowId.get(fp.person_id)?.relationship ?? null,
    photoCount: fp.photo_count,
  }));

  return Response.json({
    apiVersion: "v1",
    aliasMode,
    day: formatMemoryDay(dayRow, peopleData.byId, aliasMode, photosRes.results.length),
    scenes: scenesRes.results.map((sc) => ({
      id: sc.id,
      seqIndex: sc.seq_index,
      startTs: sc.start_ts,
      endTs: sc.end_ts,
      placeLabel: sc.place_label,
      sceneTitle: renderOptionalText(sc.scene_title, peopleData.byId, aliasMode),
      storySnippet: renderOptionalText(sc.story_snippet, peopleData.byId, aliasMode),
      photoCount: activeSceneCountById.get(sc.id) ?? 0,
    })),
    people,
    highlights: picked.map((p) => ({
      localId: p.local_id,
      creationTs: p.creation_ts,
      placeLabel: p.place_label,
      effectiveCategory: p.effective_category,
      captionZh: renderOptionalText(p.caption_zh, peopleData.byId, aliasMode),
      sceneTags: renderStringArray(p.scene_tags_json, peopleData.byId, aliasMode),
    })),
  });
}

async function handleMemoryRange(
  url: URL,
  env: Env,
  aliasMode: AliasRenderMode,
): Promise<Response> {
  const from = url.searchParams.get("from") ?? "";
  const to = url.searchParams.get("to") ?? "";
  if (!isValidCalendarDate(from) || !isValidCalendarDate(to)) {
    return errorJson(
      "BAD_REQUEST",
      "Valid from and to query parameters (YYYY-MM-DD) required",
      400,
    );
  }
  const span = daysBetweenCalendarDates(from, to);
  if (span < 0 || span + 1 > MAX_RANGE_INCLUSIVE_DAYS) {
    return errorJson(
      "BAD_REQUEST",
      `Date range must satisfy from <= to and include at most ${MAX_RANGE_INCLUSIVE_DAYS} calendar days`,
      400,
    );
  }

  const [peopleData, daysRes, scenesRes, sceneCountsRes, activeCountsRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT day_key, month_day, photo_count, pending_quiz_count, sync_policy, place_summary,
              cities_json, story_title, story_body, key_activities_json, mood_tags_json,
              highlight_ids_json, story_model, story_tier, story_generated_at, triage_status, reviewed_at
       FROM days
       WHERE day_key >= ? AND day_key <= ?
       ORDER BY day_key DESC`,
    )
      .bind(from, to)
      .all<DayDbRow>(),
    env.DB.prepare(
      `SELECT id, day_key, seq_index, start_ts, end_ts, place_label, scene_title, story_snippet, photo_count
       FROM scenes
       WHERE day_key >= ? AND day_key <= ?
       ORDER BY day_key DESC, seq_index ASC`,
    )
      .bind(from, to)
      .all<MemorySceneRow>(),
    env.DB.prepare(
      `SELECT sp.scene_id, COUNT(*) AS cnt
       FROM scene_photos sp
       JOIN scenes s ON s.id = sp.scene_id
       JOIN photos p ON p.local_id = sp.photo_id
       WHERE s.day_key >= ? AND s.day_key <= ? AND p.day_key = s.day_key AND p.asset_status != 'deleted'
       GROUP BY sp.scene_id`,
    )
      .bind(from, to)
      .all<{ scene_id: string; cnt: number }>(),
    env.DB.prepare(
      `SELECT day_key, COUNT(*) AS cnt FROM photos
       WHERE day_key >= ? AND day_key <= ? AND asset_status != 'deleted'
       GROUP BY day_key`,
    )
      .bind(from, to)
      .all<{ day_key: string; cnt: number }>(),
  ]);

  const activeCountByDay = new Map(activeCountsRes.results.map((r) => [r.day_key, r.cnt]));
  const activeSceneCountById = new Map(sceneCountsRes.results.map((r) => [r.scene_id, r.cnt]));
  const scenesByDay = new Map<string, MemorySceneRow[]>();
  for (const sc of scenesRes.results) {
    const list = scenesByDay.get(sc.day_key) ?? [];
    list.push(sc);
    scenesByDay.set(sc.day_key, list);
  }

  const days = daysRes.results.map((row) => ({
    ...formatMemoryDay(row, peopleData.byId, aliasMode, activeCountByDay.get(row.day_key) ?? 0),
    scenes: (scenesByDay.get(row.day_key) ?? []).map((sc) => ({
      id: sc.id,
      seqIndex: sc.seq_index,
      placeLabel: sc.place_label,
      sceneTitle: renderOptionalText(sc.scene_title, peopleData.byId, aliasMode),
      storySnippet: renderOptionalText(sc.story_snippet, peopleData.byId, aliasMode),
      photoCount: activeSceneCountById.get(sc.id) ?? 0,
    })),
  }));

  return Response.json({
    apiVersion: "v1",
    aliasMode,
    from,
    to,
    count: days.length,
    days,
  });
}

async function handleMemoryOnThisDay(
  url: URL,
  env: Env,
  aliasMode: AliasRenderMode,
): Promise<Response> {
  const mdParam = url.searchParams.get("md");
  const monthDayParam = url.searchParams.get("monthDay");
  if (mdParam && monthDayParam && mdParam !== monthDayParam) {
    return errorJson("BAD_REQUEST", "Conflicting md and monthDay parameters", 400);
  }
  const monthDay = mdParam ?? monthDayParam ?? todayMonthDayUtc();
  if (!isValidMonthDay(monthDay)) {
    return errorJson("BAD_REQUEST", "Invalid monthDay / md (expected MM-DD)", 400);
  }

  const [peopleData, daysRes, activeCountsRes] = await Promise.all([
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
      `SELECT day_key, COUNT(*) AS cnt FROM photos
       WHERE month_day = ? AND asset_status != 'deleted'
       GROUP BY day_key`,
    )
      .bind(monthDay)
      .all<{ day_key: string; cnt: number }>(),
  ]);

  const activeCountByDay = new Map(activeCountsRes.results.map((r) => [r.day_key, r.cnt]));

  return Response.json({
    apiVersion: "v1",
    aliasMode,
    monthDay,
    days: daysRes.results.map((r) =>
      formatMemoryDay(r, peopleData.byId, aliasMode, activeCountByDay.get(r.day_key) ?? 0),
    ),
  });
}

interface MemorySearchRow {
  local_id: string;
  day_key: string;
  creation_ts: number;
  place_label: string | null;
  effective_category: string | null;
  caption_zh: string | null;
  scene_tags_json: string | null;
  day_story_title: string | null;
}

async function handleMemorySearch(
  url: URL,
  env: Env,
  aliasMode: AliasRenderMode,
): Promise<Response> {
  const rawQuery = (url.searchParams.get("q") ?? "").trim();
  const rawPerson = (url.searchParams.get("person") ?? "").trim();
  const rawCity = (url.searchParams.get("city") ?? "").trim();
  const rawCategory = (url.searchParams.get("category") ?? "").trim();
  const rawFrom = (url.searchParams.get("from") ?? "").trim();
  const rawTo = (url.searchParams.get("to") ?? "").trim();

  if (rawQuery.length > MAX_SEARCH_QUERY_LEN) {
    return errorJson("BAD_REQUEST", `Search query exceeds ${MAX_SEARCH_QUERY_LEN} characters`, 400);
  }
  if (rawCity.length > MAX_FILTER_LEN || rawCategory.length > MAX_FILTER_LEN) {
    return errorJson("BAD_REQUEST", "Filter value exceeds maximum length", 400);
  }

  let personId: number | null = null;
  if (rawPerson) {
    if (!POSITIVE_INT_RE.test(rawPerson)) {
      return errorJson("BAD_REQUEST", "person must be a positive integer ID", 400);
    }
    const parsedPerson = Number(rawPerson);
    if (!Number.isSafeInteger(parsedPerson) || parsedPerson <= 0) {
      return errorJson("BAD_REQUEST", "person must be a positive integer ID", 400);
    }
    personId = parsedPerson;
  }

  if (rawFrom && !isValidCalendarDate(rawFrom)) {
    return errorJson("BAD_REQUEST", "Invalid from date (expected YYYY-MM-DD)", 400);
  }
  if (rawTo && !isValidCalendarDate(rawTo)) {
    return errorJson("BAD_REQUEST", "Invalid to date (expected YYYY-MM-DD)", 400);
  }
  if (rawFrom && rawTo && rawFrom > rawTo) {
    return errorJson("BAD_REQUEST", "from date must be <= to date", 400);
  }

  const hasStructuredFilter = Boolean(
    personId !== null || rawCity || rawCategory || rawFrom || rawTo,
  );
  if (!rawQuery && !hasStructuredFilter) {
    return errorJson(
      "BAD_REQUEST",
      "At least one of q, person, city, category, from, or to is required",
      400,
    );
  }

  const rawLimit = url.searchParams.get("limit");
  let limit = 20;
  if (rawLimit !== null && rawLimit !== "") {
    if (!/^\d+$/.test(rawLimit)) {
      return errorJson("BAD_REQUEST", "Invalid limit parameter", 400);
    }
    const parsed = Number(rawLimit);
    if (!Number.isSafeInteger(parsed) || parsed < 1 || parsed > 100) {
      return errorJson("BAD_REQUEST", "limit must be between 1 and 100", 400);
    }
    limit = parsed;
  }

  const matchQuery = rawQuery ? buildFtsMatchQuery(rawQuery) : null;
  if (rawQuery && !matchQuery) {
    return Response.json({ apiVersion: "v1", aliasMode, query: rawQuery, matches: [] });
  }

  // External mode queries `memory_fts_external` so private `display_name` values can never match.
  // Strictly read-only: never mutates FTS tables during GET/HEAD search requests.
  const ftsTable = aliasMode === "external" ? "memory_fts_external" : "memory_fts";

  const whereClauses: string[] = ["p.asset_status != 'deleted'"];
  const binds: unknown[] = [];

  if (matchQuery) {
    whereClauses.push(`${ftsTable} MATCH ?`);
    binds.push(matchQuery);
  }
  if (personId !== null) {
    const placeholder = `{{p:${personId}}}`;
    whereClauses.push(
      `(
         EXISTS (SELECT 1 FROM photo_faces pf WHERE pf.photo_id = p.local_id AND pf.person_id = ?)
         OR INSTR(COALESCE(ai.caption_zh, ''), ?) > 0
         OR INSTR(COALESCE(ai.scene_tags_json, ''), ?) > 0
         OR INSTR(COALESCE(d.story_title, ''), ?) > 0
         OR INSTR(COALESCE(d.story_body, ''), ?) > 0
         OR EXISTS (
           SELECT 1 FROM scene_photos sp JOIN scenes s ON s.id = sp.scene_id
           WHERE sp.photo_id = p.local_id
             AND s.day_key = p.day_key
             AND (INSTR(COALESCE(s.scene_title, ''), ?) > 0 OR INSTR(COALESCE(s.story_snippet, ''), ?) > 0)
         )
       )`,
    );
    binds.push(
      personId,
      placeholder,
      placeholder,
      placeholder,
      placeholder,
      placeholder,
      placeholder,
    );
  }
  if (rawCity) {
    whereClauses.push(
      `(INSTR(COALESCE(p.place_label, ''), ?) > 0 OR INSTR(COALESCE(d.place_summary, ''), ?) > 0 OR INSTR(COALESCE(d.cities_json, ''), ?) > 0)`,
    );
    binds.push(rawCity, rawCity, rawCity);
  }
  if (rawCategory) {
    whereClauses.push("ai.effective_category = ?");
    binds.push(rawCategory);
  }
  if (rawFrom) {
    whereClauses.push("p.day_key >= ?");
    binds.push(rawFrom);
  }
  if (rawTo) {
    whereClauses.push("p.day_key <= ?");
    binds.push(rawTo);
  }
  binds.push(limit);

  const fromSql = matchQuery
    ? `FROM ${ftsTable}
       JOIN photos p ON p.local_id = ${ftsTable}.photo_id
       LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
       LEFT JOIN days d ON d.day_key = p.day_key`
    : `FROM photos p
       LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
       LEFT JOIN days d ON d.day_key = p.day_key`;

  const orderSql = matchQuery ? `ORDER BY bm25(${ftsTable})` : "ORDER BY p.creation_ts DESC";

  const [peopleData, rowsRes] = await Promise.all([
    loadAllPeople(env.DB),
    env.DB.prepare(
      `SELECT
         p.local_id,
         p.day_key,
         p.creation_ts,
         p.place_label,
         ai.effective_category,
         ai.caption_zh,
         ai.scene_tags_json,
         d.story_title AS day_story_title
       ${fromSql}
       WHERE ${whereClauses.join(" AND ")}
       ${orderSql}
       LIMIT ?`,
    )
      .bind(...binds)
      .all<MemorySearchRow>(),
  ]);

  const matches = rowsRes.results.map((row) => ({
    photoId: row.local_id,
    dayKey: row.day_key,
    creationTs: row.creation_ts,
    placeLabel: row.place_label,
    effectiveCategory: row.effective_category,
    captionZh: renderOptionalText(row.caption_zh, peopleData.byId, aliasMode),
    sceneTags: renderStringArray(row.scene_tags_json, peopleData.byId, aliasMode),
    dayStoryTitle: renderOptionalText(row.day_story_title, peopleData.byId, aliasMode),
  }));

  return Response.json({
    apiVersion: "v1",
    aliasMode,
    query: rawQuery,
    matches,
  });
}
