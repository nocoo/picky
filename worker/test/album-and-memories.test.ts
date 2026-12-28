import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { Miniflare } from "miniflare";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare } from "./create-miniflare.ts";

let mf: Miniflare | null = null;
let db: D1Database;
let media: R2Bucket;

function makeEnv(): Env {
  return {
    ENVIRONMENT: "test",
    CF_ACCESS_TEAM_DOMAIN: "nocoo",
    CF_ACCESS_AUD: "test-aud",
    LOCAL_USER_EMAIL: "test@example.test",
    BRIDGE_KEY: "test-bridge-key",
    MEMORY_API_KEY: "test-memory-api-key",
    BRIDGE_SECRET_ENC_KEY: "0123456789abcdef0123456789abcdef",
    DB: db,
    MEDIA: media,
    ASSETS: {
      fetch: () => Promise.resolve(new Response("spa", { status: 200 })),
    } as unknown as Fetcher,
  };
}

function userGet(path: string): Request {
  return new Request(`https://picky.dev.hexly.ai${path}`, {
    method: "GET",
    headers: { "cf-connecting-ip": "127.0.0.1" },
  });
}

function userPatch(path: string, body: unknown): Request {
  return new Request(`https://picky.dev.hexly.ai${path}`, {
    method: "PATCH",
    headers: {
      "cf-connecting-ip": "127.0.0.1",
      origin: "https://picky.dev.hexly.ai",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

function memoryApiGet(path: string, key = "test-memory-api-key"): Request {
  return new Request(`https://picky.hexly.ai${path}`, {
    method: "GET",
    headers: { authorization: `Bearer ${key}` },
  });
}

const SEED_PAYLOAD = {
  library_id: "TEST-LIB-M4/L0/040",
  snapshot_at: 1735341000,
  people: [
    {
      id: 1,
      role_hint: "孩子",
      display_name: null,
      external_alias: "孩子",
      relationship: "child",
      photo_count: 2,
      source: "role_placeholder",
      created_at: 1735340000,
    },
    {
      id: 2,
      role_hint: "家人",
      display_name: "私密妈妈昵称",
      external_alias: null,
      relationship: "partner",
      photo_count: 1,
      source: "role_placeholder",
      created_at: 1735340000,
    },
  ],
  days: [
    {
      day_key: "2026-11-28",
      month_day: "11-28",
      photo_count: 2,
      pending_quiz_count: 1,
      sync_policy: "hd_preview",
      place_summary: "北京朝阳区亲子餐厅",
      cities_json: JSON.stringify(["北京"]),
      story_title: "和 {{p:1}}、{{p:2}} 在餐厅吃午饭",
      story_body: "中午带 {{p:1}} 一起看菜单吃午餐，留下了自然合影。",
      key_activities_json: JSON.stringify(["亲子午餐", "合影"]),
      mood_tags_json: JSON.stringify(["温馨"]),
      highlight_ids_json: JSON.stringify(["P1/L0/001"]),
      story_model: "auto/gemini-4-neon",
      story_tier: "deep",
      story_generated_at: 1735341000,
      triage_status: "unstarted",
    },
    {
      day_key: "2025-11-28",
      month_day: "11-28",
      photo_count: 1,
      pending_quiz_count: 0,
      sync_policy: "thumb_only",
      place_summary: "杭州西湖公园秋景",
      cities_json: JSON.stringify(["杭州"]),
      story_title: "去年今天带 {{p:1}} 踩落叶",
      story_body: "秋日银杏树下和 {{p:1}} 散步。",
      key_activities_json: JSON.stringify(["公园散步"]),
      mood_tags_json: JSON.stringify(["明媚"]),
      highlight_ids_json: JSON.stringify(["P3/L0/001"]),
      story_model: "auto/gpt-6-luna",
      story_tier: "standard",
      story_generated_at: 1735341000,
      triage_status: "done",
    },
  ],
  photos: [
    {
      local_id: "P1/L0/001",
      asset_hash: "hash-m4-p1",
      filename: "IMG_3272.HEIC",
      uti: "public.heic",
      creation_ts: 1795838337,
      day_key: "2026-11-28",
      month_day: "11-28",
      pixel_width: 4032,
      pixel_height: 3024,
      is_live_photo: 1,
      place_label: "北京朝阳区亲子餐厅",
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/hash-m4-p1.jpg",
      r2_preview_key: "previews/1024/hash-m4-p1.jpg",
      synced_at: 1735341000,
    },
    {
      local_id: "P2/L0/001",
      asset_hash: "hash-m4-p2",
      filename: "IMG_3273.HEIC",
      uti: "public.heic",
      creation_ts: 1795838342,
      day_key: "2026-11-28",
      month_day: "11-28",
      pixel_width: 4032,
      pixel_height: 3024,
      place_label: "北京朝阳区亲子餐厅",
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/hash-m4-p2.jpg",
      r2_preview_key: "previews/1024/hash-m4-p2.jpg",
      synced_at: 1735341000,
    },
    {
      local_id: "P3/L0/001",
      asset_hash: "hash-m4-p3",
      filename: "IMG_1001.HEIC",
      uti: "public.heic",
      creation_ts: 1764302337,
      day_key: "2025-11-28",
      month_day: "11-28",
      pixel_width: 4032,
      pixel_height: 3024,
      place_label: "杭州西湖公园",
      cloud_sync_tier: "thumb_only",
      r2_thumb_key: "thumbs/512/hash-m4-p3.jpg",
      r2_preview_key: null,
      synced_at: 1735341000,
    },
  ],
  photo_ai_analysis: [
    {
      photo_id: "P1/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "people",
      category_probs_json: JSON.stringify({ people: 0.99 }),
      blur_prob: 0.01,
      qual_score: 3.4,
      triage_at: 1735341000,
      caption_zh: "{{p:1}} 在餐桌旁开心微笑",
      scene_tags_json: JSON.stringify(["餐厅", "{{p:1}}合影"]),
      caption_model: "auto/gemini-4-neon",
      captioned_at: 1735341000,
    },
    {
      photo_id: "P2/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "food",
      category_probs_json: JSON.stringify({ food: 0.98 }),
      blur_prob: 0.12,
      qual_score: 2.1,
      triage_at: 1735341000,
      caption_zh: "餐厅桌上的午饭菜品",
      scene_tags_json: JSON.stringify(["餐厅"]),
      caption_model: "auto/gemini-4-neon",
      captioned_at: 1735341000,
    },
    {
      photo_id: "P3/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "scenery",
      category_probs_json: JSON.stringify({ scenery: 0.96 }),
      blur_prob: 0.02,
      qual_score: 3.2,
      triage_at: 1735341000,
      caption_zh: "{{p:1}} 站在金黄银杏树下",
      scene_tags_json: JSON.stringify(["银杏", "秋日"]),
      caption_model: "auto/gpt-6-luna",
      captioned_at: 1735341000,
    },
  ],
  photo_faces: [
    {
      id: 1,
      photo_id: "P1/L0/001",
      person_id: 1,
      bbox_x: 0.3,
      bbox_y: 0.4,
      bbox_w: 0.15,
      bbox_h: 0.2,
      capture_quality: 0.85,
    },
    {
      id: 2,
      photo_id: "P1/L0/001",
      person_id: 2,
      bbox_x: 0.6,
      bbox_y: 0.35,
      bbox_w: 0.14,
      bbox_h: 0.19,
      capture_quality: 0.8,
    },
  ],
  scenes: [
    {
      id: "scene-2026-11-28-0",
      day_key: "2026-11-28",
      seq_index: 0,
      start_ts: 1795838337,
      end_ts: 1795838342,
      place_label: "北京朝阳区亲子餐厅",
      scene_title: "{{p:1}} 餐桌合影",
      story_snippet: "点餐前和 {{p:1}} 的轻松互动。",
      decision_tip: "建议保留最清晰的一张",
      cover_photo_id: "P1/L0/001",
      photo_count: 2,
      photo_ids: ["P1/L0/001", "P2/L0/001"],
    },
  ],
  burst_clusters: [
    {
      id: "cluster-2026-11-28-abc",
      day_key: "2026-11-28",
      scene_id: "scene-2026-11-28-0",
      kind: "people_burst",
      start_ts: 1795838337,
      span_sec: 5,
      photo_count: 2,
      distinct_multi: 0.2,
      recommended_keep_count: 1,
      winner_photo_id: "P1/L0/001",
      winner_confidence: 0.92,
      stage2_model: "gemini-decision-2",
      cluster_status: "pending",
      updated_at: 1735341000,
      members: [
        { photo_id: "P1/L0/001", rank_order: 1, choice_prob: 0.92, recommended_keep: 1 },
        { photo_id: "P2/L0/001", rank_order: 2, choice_prob: 0.08, recommended_keep: 0 },
      ],
    },
  ],
  triage_decisions: [
    { photo_id: "P1/L0/001", decision: "keep", decided_by: "ai", decided_at: 1735341000 },
    { photo_id: "P2/L0/001", decision: "stage_delete", decided_by: "ai", decided_at: 1735341000 },
  ],
};

beforeEach(async () => {
  if (mf) {
    await mf.dispose();
  }
  mf = createTestMiniflare();
  db = await mf.getD1Database("DB");
  media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
  await applyMigrations(db);

  const res = await worker.fetch(
    new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
      method: "POST",
      headers: {
        "x-picky-bridge-key": "test-bridge-key",
        "content-type": "application/json",
      },
      body: JSON.stringify(SEED_PAYLOAD),
    }),
    makeEnv(),
  );
  expect(res.status).toBe(200);
});

afterAll(async () => {
  if (mf) {
    await mf.dispose();
    mf = null;
  }
});

describe("M4 Album read routes, People nickname mapping, CJK Search, and Day-Memory API", () => {
  it("lists days with pagination metadata, serves day detail with rendered {{p:id}}, on-this-day, photo detail, and people directory", async () => {
    const env = makeEnv();

    const daysRes = await worker.fetch(userGet("/api/days?limit=1&offset=0"), env);
    expect(daysRes.status).toBe(200);
    const daysJson = (await daysRes.json()) as {
      days: Array<{ dayKey: string; storyTitle: string; highlights: Array<{ localId: string }> }>;
      filteredTotalDays: number;
      hasMore: boolean;
      stats: { totalDays: number; totalPhotos: number };
    };
    expect(daysJson.stats.totalDays).toBe(2);
    expect(daysJson.stats.totalPhotos).toBe(3);
    expect(daysJson.filteredTotalDays).toBe(2);
    expect(daysJson.hasMore).toBe(true);
    expect(daysJson.days[0]?.dayKey).toBe("2026-11-28");
    expect(daysJson.days[0]?.storyTitle).toBe("和 孩子、私密妈妈昵称 在餐厅吃午饭");
    expect(daysJson.days[0]?.highlights[0]?.localId).toBe("P1/L0/001");

    const dayRes = await worker.fetch(userGet("/api/days/2026-11-28"), env);
    expect(dayRes.status).toBe(200);
    const dayDetail = (await dayRes.json()) as {
      day: { dayKey: string; storyTitle: string };
      scenes: Array<{ sceneTitle: string; photos: Array<{ localId: string; captionZh: string }> }>;
      burstClusters: Array<{
        id: string;
        photoCount: number;
        members: Array<{ photoId: string; recommendedKeep: boolean }>;
      }>;
    };
    expect(dayDetail.day.storyTitle).toBe("和 孩子、私密妈妈昵称 在餐厅吃午饭");
    expect(dayDetail.scenes[0]?.sceneTitle).toBe("孩子 餐桌合影");
    expect(dayDetail.scenes[0]?.photos[0]?.captionZh).toBe("孩子 在餐桌旁开心微笑");
    expect(dayDetail.burstClusters[0]?.photoCount).toBe(2);
    expect(dayDetail.burstClusters[0]?.members[0]?.recommendedKeep).toBe(true);

    expect((await worker.fetch(userGet("/api/days/2020-01-01"), env)).status).toBe(404);
    expect((await worker.fetch(userGet("/api/days/not-a-date"), env)).status).toBe(400);

    // On This Day supports both md and monthDay
    const otdRes = await worker.fetch(userGet("/api/on-this-day?md=11-28"), env);
    expect(otdRes.status).toBe(200);
    const otdJson = (await otdRes.json()) as {
      monthDay: string;
      exactMatches: Array<{ dayKey: string }>;
    };
    expect(otdJson.monthDay).toBe("11-28");
    expect(otdJson.exactMatches.map((d) => d.dayKey)).toEqual(["2026-11-28", "2025-11-28"]);

    const photoRes = await worker.fetch(userGet("/api/photos/P1%2FL0%2F001"), env);
    expect(photoRes.status).toBe(200);
    const photoJson = (await photoRes.json()) as { photo: { localId: string; captionZh: string } };
    expect(photoJson.photo.localId).toBe("P1/L0/001");
    expect(photoJson.photo.captionZh).toBe("孩子 在餐桌旁开心微笑");

    const peopleRes = await worker.fetch(userGet("/api/people"), env);
    expect(peopleRes.status).toBe(200);
    const peopleJson = (await peopleRes.json()) as {
      people: Array<{
        id: number;
        photoCount: number;
        effectiveDisplayLabel: string;
        effectiveExternalLabel: string;
        samplePhotos: Array<{ localId: string }>;
      }>;
    };
    const person1 = peopleJson.people.find((p) => p.id === 1);
    const person2 = peopleJson.people.find((p) => p.id === 2);
    expect(person1?.photoCount).toBe(3);
    expect(person1?.samplePhotos.length).toBeGreaterThanOrEqual(2);
    // Person 2 has external_alias=null -> external mode falls back to role_hint "家人", NEVER display_name!
    expect(person2?.effectiveDisplayLabel).toBe("私密妈妈昵称");
    expect(person2?.effectiveExternalLabel).toBe("家人");
  });

  it("isolates external mode from private display_name in both rendering and FTS5 search, and supports v1 structured filters", async () => {
    const env = makeEnv();

    // Give person #1 a unique private display_name ("小团子私名") and distinct external_alias ("小朋友")
    const patchRes = await worker.fetch(
      userPatch("/api/people/1", {
        display_name: "小团子私名",
        external_alias: "小朋友",
        relationship: "child",
      }),
      env,
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as {
      person: {
        id: number;
        displayName: string;
        externalAlias: string;
        photoCount: number;
      };
      ftsIndexed: number;
    };
    expect(patchJson.person.displayName).toBe("小团子私名");
    expect(patchJson.person.externalAlias).toBe("小朋友");
    // PATCH photoCount matches GET /api/people active aggregation
    expect(patchJson.person.photoCount).toBe(3);
    expect(patchJson.ftsIndexed).toBeGreaterThanOrEqual(2);

    // Album search finds private display_name ("小团子私名") and supports sync_policy filter
    const albumSearchAll = await worker.fetch(
      userGet(`/api/search?q=${encodeURIComponent("小团子私名")}`),
      env,
    );
    expect(albumSearchAll.status).toBe(200);
    const albumSearchJson = (await albumSearchAll.json()) as {
      photos: Array<{ localId: string }>;
      days: Array<{ dayKey: string }>;
    };
    expect(albumSearchJson.photos.some((p) => p.localId === "P1/L0/001")).toBe(true);
    expect(albumSearchJson.photos.some((p) => p.localId === "P3/L0/001")).toBe(true);

    const albumSearchFiltered = await worker.fetch(
      userGet(`/api/search?q=${encodeURIComponent("小团子私名")}&sync_policy=thumb_only`),
      env,
    );
    const filteredJson = (await albumSearchFiltered.json()) as {
      photos: Array<{ localId: string }>;
    };
    expect(filteredJson.photos.map((p) => p.localId)).toEqual(["P3/L0/001"]);

    // Day-Memory API v1 default external mode: person #2 (external_alias=null) renders role_hint "家人", NOT "私密妈妈昵称"!
    const memDayExtRes = await worker.fetch(memoryApiGet("/api/v1/memories/day/2026-11-28"), env);
    expect(memDayExtRes.status).toBe(200);
    const memDayExt = (await memDayExtRes.json()) as {
      aliasMode: string;
      day: { storyTitle: string };
      people: Array<{ id: number; label: string }>;
    };
    expect(memDayExt.aliasMode).toBe("external");
    expect(memDayExt.day.storyTitle).toBe("和 小朋友、家人 在餐厅吃午饭");
    expect(memDayExt.people.find((p) => p.id === 2)?.label).toBe("家人");

    // External search MUST NOT match unique private display_name ("小团子私名" or "私密妈妈昵称")!
    const leakTest1 = await worker.fetch(
      memoryApiGet(`/api/v1/memories/search?q=${encodeURIComponent("小团子私名")}`),
      env,
    );
    expect(leakTest1.status).toBe(200);
    expect(((await leakTest1.json()) as { matches: unknown[] }).matches).toEqual([]);

    const leakTest2 = await worker.fetch(
      memoryApiGet(`/api/v1/memories/search?q=${encodeURIComponent("私密妈妈昵称")}`),
      env,
    );
    expect(leakTest2.status).toBe(200);
    expect(((await leakTest2.json()) as { matches: unknown[] }).matches).toEqual([]);

    // External search DOES match external_alias ("小朋友") and renders external mode
    const extHit = await worker.fetch(
      memoryApiGet(`/api/v1/memories/search?q=${encodeURIComponent("小朋友")}`),
      env,
    );
    const extHitJson = (await extHit.json()) as {
      matches: Array<{ photoId: string; captionZh: string }>;
    };
    expect(extHitJson.matches.some((m) => m.photoId === "P1/L0/001")).toBe(true);
    expect(extHitJson.matches.find((m) => m.photoId === "P1/L0/001")?.captionZh).toBe(
      "小朋友 在餐桌旁开心微笑",
    );

    // Display mode explicitly requested CAN search private display_name
    const dispHit = await worker.fetch(
      memoryApiGet(
        `/api/v1/memories/search?q=${encodeURIComponent("小团子私名")}&alias_mode=display`,
      ),
      env,
    );
    const dispHitJson = (await dispHit.json()) as { matches: Array<{ photoId: string }> };
    expect(dispHitJson.matches.some((m) => m.photoId === "P1/L0/001")).toBe(true);

    // Structured filters on /api/v1/memories/search (city, category, person, from/to)
    const citySearch = await worker.fetch(
      memoryApiGet(`/api/v1/memories/search?city=${encodeURIComponent("杭州")}&category=scenery`),
      env,
    );
    expect(citySearch.status).toBe(200);
    expect(
      ((await citySearch.json()) as { matches: Array<{ photoId: string }> }).matches.map(
        (m) => m.photoId,
      ),
    ).toEqual(["P3/L0/001"]);

    const personSearch = await worker.fetch(
      memoryApiGet(
        "/api/v1/memories/search?person=1&from=2026-11-01&to=2026-11-30&category=people",
      ),
      env,
    );
    expect(personSearch.status).toBe(200);
    expect(
      ((await personSearch.json()) as { matches: Array<{ photoId: string }> }).matches.map(
        (m) => m.photoId,
      ),
    ).toEqual(["P1/L0/001"]);

    // Range boundary: inclusive 90 days (2026-01-01..2026-03-31 = 90 days) passes; 91 days (..2026-04-01) -> 400
    expect(
      (
        await worker.fetch(
          memoryApiGet("/api/v1/memories/range?from=2026-01-01&to=2026-03-31"),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          memoryApiGet("/api/v1/memories/range?from=2026-01-01&to=2026-04-01"),
          env,
        )
      ).status,
    ).toBe(400);

    // on-this-day accepts documented `md` parameter
    const otdV1 = await worker.fetch(memoryApiGet("/api/v1/memories/on-this-day?md=11-28"), env);
    expect(otdV1.status).toBe(200);
    expect(
      ((await otdV1.json()) as { days: Array<{ dayKey: string }> }).days.map((d) => d.dayKey),
    ).toEqual(["2026-11-28", "2025-11-28"]);

    // Read-only enforcement & user preview mirror
    expect(
      (
        await worker.fetch(
          new Request("https://picky.hexly.ai/api/v1/memories/day/2026-11-28", {
            method: "POST",
            headers: { authorization: "Bearer test-memory-api-key" },
          }),
          env,
        )
      ).status,
    ).toBe(403);

    const previewRes = await worker.fetch(
      userGet("/api/memories-preview/day/2026-11-28?alias_mode=external"),
      env,
    );
    expect(previewRes.status).toBe(200);
    expect(((await previewRes.json()) as { day: { storyTitle: string } }).day.storyTitle).toBe(
      "和 小朋友、家人 在餐厅吃午饭",
    );
  });

  it("filters deleted photos before search LIMIT and recomputes active scene/cluster counts and cover/winner IDs", async () => {
    const env = makeEnv();

    // Mark P1/L0/001 (the scene cover, cluster winner, and top BM25 hit for "餐厅") as deleted
    await db
      .prepare("UPDATE photos SET asset_status = 'deleted' WHERE local_id = 'P1/L0/001'")
      .run();

    // Search with limit=1 for "餐厅" must NOT return empty (must skip deleted P1 and return P2!)
    const albumSearch = await worker.fetch(
      userGet(`/api/search?q=${encodeURIComponent("餐厅")}&limit=1`),
      env,
    );
    expect(albumSearch.status).toBe(200);
    const albumJson = (await albumSearch.json()) as { photos: Array<{ localId: string }> };
    expect(albumJson.photos.map((p) => p.localId)).toEqual(["P2/L0/001"]);

    const memSearch = await worker.fetch(
      memoryApiGet(`/api/v1/memories/search?q=${encodeURIComponent("餐厅")}&limit=1`),
      env,
    );
    expect(memSearch.status).toBe(200);
    const memJson = (await memSearch.json()) as { matches: Array<{ photoId: string }> };
    expect(memJson.matches.map((m) => m.photoId)).toEqual(["P2/L0/001"]);

    // Day detail updates scene coverPhotoId, cluster photoCount, and cluster winnerPhotoId away from deleted P1
    const dayRes = await worker.fetch(userGet("/api/days/2026-11-28"), env);
    const dayJson = (await dayRes.json()) as {
      scenes: Array<{ coverPhotoId: string | null; photoCount: number }>;
      burstClusters: Array<{ photoCount: number; winnerPhotoId: string | null }>;
    };
    expect(dayJson.scenes[0]?.photoCount).toBe(1);
    expect(dayJson.scenes[0]?.coverPhotoId).toBe("P2/L0/001");
    expect(dayJson.burstClusters[0]?.photoCount).toBe(1);
    expect(dayJson.burstClusters[0]?.winnerPhotoId).toBe("P2/L0/001");

    // Memory day & range also report active scene photoCount=1 (not stale 2)
    const memDayRes = await worker.fetch(memoryApiGet("/api/v1/memories/day/2026-11-28"), env);
    const memDayJson = (await memDayRes.json()) as {
      day: { photoCount: number };
      scenes: Array<{ photoCount: number }>;
    };
    expect(memDayJson.day.photoCount).toBe(1);
    expect(memDayJson.scenes[0]?.photoCount).toBe(1);

    const memRangeRes = await worker.fetch(
      memoryApiGet("/api/v1/memories/range?from=2026-11-28&to=2026-11-28"),
      env,
    );
    const memRangeJson = (await memRangeRes.json()) as {
      days: Array<{ scenes: Array<{ photoCount: number }> }>;
    };
    expect(memRangeJson.days[0]?.scenes[0]?.photoCount).toBe(1);
  });

  it("handles nickname clearing, partial PATCH independently, HEAD on memories API, and malformed inputs cleanly", async () => {
    const env = makeEnv();

    // First set external_alias explicitly inside this isolated test so it never relies on prior test order
    const setupRes = await worker.fetch(
      userPatch("/api/people/1", { display_name: "临时昵称", external_alias: "小朋友" }),
      env,
    );
    expect(setupRes.status).toBe(200);

    // Partial PATCH only clearing display_name preserves external_alias ("小朋友")
    const clearRes = await worker.fetch(userPatch("/api/people/1", { display_name: "" }), env);
    expect(clearRes.status).toBe(200);
    const clearJson = (await clearRes.json()) as {
      person: {
        displayName: string | null;
        externalAlias: string | null;
        effectiveDisplayLabel: string;
        effectiveExternalLabel: string;
      };
    };
    expect(clearJson.person.displayName).toBeNull();
    expect(clearJson.person.externalAlias).toBe("小朋友");
    expect(clearJson.person.effectiveDisplayLabel).toBe("孩子");
    expect(clearJson.person.effectiveExternalLabel).toBe("小朋友");

    expect((await worker.fetch(userPatch("/api/people/1", {}), env)).status).toBe(400);
    expect(
      (await worker.fetch(userPatch("/api/people/99999", { display_name: "X" }), env)).status,
    ).toBe(404);
    expect(
      (await worker.fetch(userPatch("/api/people/abc", { display_name: "X" }), env)).status,
    ).toBe(400);

    expect((await worker.fetch(userGet("/api/photos/%E0%A4%A"), env)).status).toBe(400);
    expect((await worker.fetch(userGet("/api/days/%E0%A4%A"), env)).status).toBe(400);
    expect(
      (await worker.fetch(userGet("/api/on-this-day?md=11-28&monthDay=11-29"), env)).status,
    ).toBe(400);

    expect(
      (await worker.fetch(memoryApiGet("/api/v1/memories/day/2026-11-28?alias_mode=raw"), env))
        .status,
    ).toBe(400);
    expect((await worker.fetch(memoryApiGet("/api/v1/memories/search?q="), env)).status).toBe(400);

    const headRes = await worker.fetch(
      new Request("https://picky.hexly.ai/api/v1/memories/day/2026-11-28", {
        method: "HEAD",
        headers: { authorization: "Bearer test-memory-api-key" },
      }),
      env,
    );
    expect(headRes.status).toBe(200);
    expect(await headRes.text()).toBe("");
  });

  it("validates scene cover and cluster winner against strict membership, clears replaced winnerConfidence, and clamps recommendedKeepCount", async () => {
    const env = makeEnv();

    // Remove P1/L0/001 from scene_photos and burst_cluster_members while keeping P1 active on the same day,
    // and set recommended_keep_count=3 (higher than remaining 1 member).
    await db.batch([
      db.prepare(
        "DELETE FROM scene_photos WHERE scene_id = 'scene-2026-11-28-0' AND photo_id = 'P1/L0/001'",
      ),
      db.prepare(
        "DELETE FROM burst_cluster_members WHERE cluster_id = 'cluster-2026-11-28-abc' AND photo_id = 'P1/L0/001'",
      ),
      db.prepare(
        "UPDATE burst_clusters SET recommended_keep_count = 3 WHERE id = 'cluster-2026-11-28-abc'",
      ),
      // Also attach a cross-day photo P3 to scene-2026-11-28-0 to verify Memory API excludes cross-day rows
      db.prepare(
        "INSERT INTO scene_photos (scene_id, photo_id) VALUES ('scene-2026-11-28-0', 'P3/L0/001')",
      ),
    ]);

    const dayRes = await worker.fetch(userGet("/api/days/2026-11-28"), env);
    expect(dayRes.status).toBe(200);
    const dayJson = (await dayRes.json()) as {
      scenes: Array<{ coverPhotoId: string | null; photoCount: number }>;
      burstClusters: Array<{
        photoCount: number;
        winnerPhotoId: string | null;
        winnerConfidence: number | null;
        recommendedKeepCount: number;
      }>;
    };
    expect(dayJson.scenes[0]?.photoCount).toBe(1);
    expect(dayJson.scenes[0]?.coverPhotoId).toBe("P2/L0/001");
    expect(dayJson.burstClusters[0]?.photoCount).toBe(1);
    expect(dayJson.burstClusters[0]?.winnerPhotoId).toBe("P2/L0/001");
    expect(dayJson.burstClusters[0]?.winnerConfidence).toBeNull();
    expect(dayJson.burstClusters[0]?.recommendedKeepCount).toBe(1);

    const memDayRes = await worker.fetch(memoryApiGet("/api/v1/memories/day/2026-11-28"), env);
    const memDayJson = (await memDayRes.json()) as { scenes: Array<{ photoCount: number }> };
    expect(memDayJson.scenes[0]?.photoCount).toBe(1);
  });

  it("excludes cross-day scene_photos from FTS indexing and structured person search, and keeps PATCH 200 on post-commit count read failure (R3-03, R2-06)", async () => {
    const env = makeEnv();

    // Create a scene on 2026-11-28 with unique title referencing {{p:2}} and attach cross-day photo P3 (2025-11-28)
    await db.batch([
      db.prepare(
        `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, photo_count)
         VALUES ('scene-cross-day', '2026-11-28', 9, 1795838400, 1795838500, '跨日郊游{{p:2}}', 1)`,
      ),
      db.prepare(
        "INSERT INTO scene_photos (scene_id, photo_id) VALUES ('scene-cross-day', 'P3/L0/001')",
      ),
      db.prepare(
        "INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at) VALUES ('P3/L0/001', 'cross-day-check', 1735349000) ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id",
      ),
    ]);

    const drainRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/fts/drain", {
        method: "POST",
        headers: { "x-picky-bridge-key": "test-bridge-key" },
      }),
      env,
    );
    expect(drainRes.status).toBe(200);

    // Cross-day scene must NOT pollute P3 in FTS search or structured person=2 search
    const textSearch = await worker.fetch(
      memoryApiGet(`/api/v1/memories/search?q=${encodeURIComponent("跨日郊游")}`),
      env,
    );
    expect(((await textSearch.json()) as { matches: unknown[] }).matches).toEqual([]);

    const personSearch = await worker.fetch(memoryApiGet("/api/v1/memories/search?person=2"), env);
    const personIds = (
      (await personSearch.json()) as { matches: Array<{ photoId: string }> }
    ).matches.map((m) => m.photoId);
    expect(personIds).not.toContain("P3/L0/001");

    // Simulate post-commit active-count query failure after atomic PATCH batch commits -> must still return 200 (R2-06)
    const flakyDb = {
      batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
      prepare: (sql: string) => {
        if (sql.includes("FROM photo_faces f") && sql.includes("WHERE f.person_id = ?")) {
          return {
            bind: () => ({
              all: () => Promise.reject(new Error("simulated transient count query outage")),
            }),
          };
        }
        return db.prepare(sql);
      },
    } as unknown as D1Database;

    const patchRes = await worker.fetch(
      userPatch("/api/people/1", { display_name: "提交不丢昵称" }),
      { ...env, DB: flakyDb },
    );
    expect(patchRes.status).toBe(200);
    const patchJson = (await patchRes.json()) as { person: { displayName: string } };
    expect(patchJson.person.displayName).toBe("提交不丢昵称");
  });
});
