import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Miniflare } from "miniflare";
import { buildFtsMatchQuery } from "../src/fts.ts";
import { FTS_DRAIN_SLICE_SIZE, drainDirtyMemoryFts } from "../src/fts-index.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare } from "./create-miniflare.ts";

let mf: Miniflare;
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

const TEST_M3_LIBRARY_ID = "TEST-LIB-M3/L0/040";

function ingestReq(payload: unknown): Request {
  const enriched =
    payload !== null &&
    typeof payload === "object" &&
    !Array.isArray(payload) &&
    !("library_id" in payload) &&
    !("device_id" in payload)
      ? { library_id: TEST_M3_LIBRARY_ID, ...(payload as Record<string, unknown>) }
      : payload;
  return new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
    method: "POST",
    headers: {
      "x-picky-bridge-key": "test-bridge-key",
      "content-type": "application/json",
    },
    body: JSON.stringify(enriched),
  });
}

beforeAll(async () => {
  mf = createTestMiniflare();
  db = await mf.getD1Database("DB");
  media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
  await applyMigrations(db);
});

afterAll(async () => {
  await mf.dispose();
});

const SAMPLE_INGEST_BATCH = {
  snapshot_at: 1735341000,
  geo_cache: [
    {
      geo_cell_key: "39.92_116.44",
      lat: 39.92,
      lng: 116.44,
      country: "中国",
      city: "北京市",
      district: "朝阳区",
      poi_name: "三里屯餐厅",
      display_label: "北京 · 朝阳区 · 三里屯餐厅",
      resolved_at: 1735340000,
    },
  ],
  people: [
    {
      id: 1,
      role_hint: "child",
      display_name: "小团子",
      external_alias: "孩子",
      relationship: "child",
      photo_count: 2,
      source: "local_cluster",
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
      place_summary: "北京 · 朝阳区",
      cities_json: JSON.stringify(["北京市"]),
      story_title: "周末和 {{p:1}} 在三里屯吃午饭",
      story_body: "中午带 {{p:1}} 去了三里屯餐厅吃法式简餐，拍了亲子合影。",
      key_activities_json: JSON.stringify(["亲子午餐", "餐厅合影"]),
      mood_tags_json: JSON.stringify(["温馨", "周末"]),
      highlight_ids_json: JSON.stringify(["P1/L0/001"]),
      story_model: "auto/gemini-4-neon",
      story_tier: "deep",
      story_generated_at: 1735341000,
      triage_status: "unstarted",
    },
  ],
  photos: [
    {
      local_id: "P1/L0/001",
      asset_hash: "sha256-p1",
      filename: "IMG_3272.HEIC",
      uti: "public.heic",
      orig_bytes: 3_200_000,
      creation_ts: 1732766337,
      capture_tz_offset: 28800,
      day_key: "2026-11-28",
      month_day: "11-28",
      pixel_width: 4032,
      pixel_height: 3024,
      is_live_photo: 1,
      is_screenshot: 0,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      lat: 39.92,
      lng: 116.44,
      geo_cell_key: "39.92_116.44",
      place_label: "北京 · 朝阳区 · 三里屯餐厅",
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/sha256-p1.jpg",
      r2_preview_key: "previews/1024/sha256-p1.jpg",
      asset_status: "active",
      synced_at: 1735341000,
    },
    {
      local_id: "P2/L0/001",
      asset_hash: "sha256-p2",
      filename: "IMG_3273.HEIC",
      uti: "public.heic",
      orig_bytes: 3_100_000,
      creation_ts: 1732766341,
      capture_tz_offset: 28800,
      day_key: "2026-11-28",
      month_day: "11-28",
      pixel_width: 4032,
      pixel_height: 3024,
      is_live_photo: 1,
      is_screenshot: 0,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      lat: 39.92,
      lng: 116.44,
      geo_cell_key: "39.92_116.44",
      place_label: "北京 · 朝阳区 · 三里屯餐厅",
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/sha256-p2.jpg",
      r2_preview_key: "previews/1024/sha256-p2.jpg",
      asset_status: "active",
      synced_at: 1735341000,
    },
  ],
  photo_vision_signals: [
    {
      photo_id: "P1/L0/001",
      vision_version: 1,
      aesthetics_score: 0.72,
      is_utility: 0,
      laplacian_512: 1216.3,
      face_count: 2,
      max_face_quality: 0.81,
      top_labels_json: JSON.stringify(["restaurant", "family"]),
      ocr_text: "MENU 法式餐馆",
      computed_at: 1735340500,
    },
  ],
  photo_ai_analysis: [
    {
      photo_id: "P1/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "people",
      category_probs_json: JSON.stringify({ people: 0.985 }),
      blur_prob: 0.04,
      pflaw_prob: 0.05,
      qual_score: 0.89,
      triage_at: 1735340600,
      caption_zh: "在餐厅桌旁和 {{p:1}} 一起微笑合影",
      scene_tags_json: JSON.stringify(["餐厅", "{{p:1}}亲子合影"]),
      caption_model: "auto/gpt-6-luna",
      captioned_at: 1735340700,
    },
  ],
  photo_faces: [
    {
      id: 101,
      photo_id: "P1/L0/001",
      person_id: 1,
      bbox_x: 0.36,
      bbox_y: 0.41,
      bbox_w: 0.14,
      bbox_h: 0.19,
      capture_quality: 0.81,
    },
  ],
  scenes: [
    {
      id: "scene-2026-11-28-0",
      day_key: "2026-11-28",
      seq_index: 0,
      start_ts: 1732766337,
      end_ts: 1732766341,
      center_lat: 39.92,
      center_lng: 116.44,
      place_label: "三里屯南街",
      scene_title: "阳光露台午餐",
      story_snippet: "带 {{p:1}} 在露台点了一份松露意面",
      decision_tip: "推荐保留表情最自然的第一张",
      cover_photo_id: "P1/L0/001",
      photo_count: 2,
      photo_ids: ["P1/L0/001", "P2/L0/001"],
    },
  ],
  burst_clusters: [
    {
      id: "cluster-2026-11-28-0",
      day_key: "2026-11-28",
      scene_id: "scene-2026-11-28-0",
      kind: "people_burst",
      start_ts: 1732766337,
      span_sec: 4,
      photo_count: 2,
      distinct_multi: 0.25,
      recommended_keep_count: 1,
      winner_photo_id: "P1/L0/001",
      winner_confidence: 0.88,
      stage2_model: "gemini-decision-2",
      cluster_status: "pending",
      updated_at: 1735340800,
      members: [
        {
          photo_id: "P1/L0/001",
          rank_order: 1,
          choice_prob: 0.88,
          rank_score: 3.5,
          sharp_score: 1.8,
          expr_score: 1.9,
          redundant_prob: null,
          recommended_keep: 1,
        },
        {
          photo_id: "P2/L0/001",
          rank_order: 2,
          choice_prob: 0.12,
          rank_score: 2.1,
          sharp_score: 1.5,
          expr_score: 1.1,
          redundant_prob: null,
          recommended_keep: 0,
        },
      ],
    },
  ],
  triage_decisions: [
    {
      photo_id: "P1/L0/001",
      decision: "keep",
      decided_by: "ai",
      source_quiz_id: "cluster-2026-11-28-0",
      decided_at: 1735340800,
    },
    {
      photo_id: "P2/L0/001",
      decision: "stage_delete",
      decided_by: "ai",
      source_quiz_id: "cluster-2026-11-28-0",
      decided_at: 1735340800,
    },
  ],
};

describe("M3 Bridge ingest, atomic transactions, FTS5, and per-day sync-policy", () => {
  it("ingests atomically, indexes scenes/tags/people in CJK FTS5, preserves user overrides, and rejects stale AI or spoofed user decisions", async () => {
    const env = makeEnv();

    const firstRes = await worker.fetch(ingestReq(SAMPLE_INGEST_BATCH), env);
    expect(firstRes.status).toBe(200);
    const summary = (await firstRes.json()) as {
      ok: boolean;
      counts: {
        photos: number;
        days: number;
        scenes: number;
        clusters: number;
        ftsIndexed: number;
      };
    };
    expect(summary.ok).toBe(true);
    expect(summary.counts.photos).toBe(2);
    expect(summary.counts.ftsIndexed).toBe(2);

    // Verify FTS5 indexes nickname, scene title/snippet/place, OCR, and rendered tag placeholders
    for (const q of [
      "小团子",
      "三里屯南街",
      "松露意面",
      "阳光露台",
      "法式餐馆",
      "小团子亲子合影",
    ]) {
      const ftsQ = buildFtsMatchQuery(q);
      expect(ftsQ).not.toBeNull();
      const rows = await db
        .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
        .bind(ftsQ)
        .all<{ photo_id: string }>();
      expect(rows.results.some((r) => r.photo_id === "P1/L0/001")).toBe(true);
    }

    // Bridge must be rejected if it tries to submit decided_by="user"
    const spoofUserDecision = await worker.fetch(
      ingestReq({
        triage_decisions: [
          {
            photo_id: "P2/L0/001",
            decision: "stage_delete",
            decided_by: "user",
            decided_at: 1735340999,
          },
        ],
      }),
      env,
    );
    expect(spoofUserDecision.status).toBe(400);

    // Older AI timestamp cannot overwrite newer AI decision
    const olderAiRes = await worker.fetch(
      ingestReq({
        triage_decisions: [
          {
            photo_id: "P1/L0/001",
            decision: "stage_delete",
            decided_by: "ai",
            decided_at: 1735340100, // older than 1735340800
          },
        ],
      }),
      env,
    );
    expect(olderAiRes.status).toBe(200);
    const p1Dec = await db
      .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'P1/L0/001'")
      .first<{ decision: string }>();
    expect(p1Dec?.decision).toBe("keep");

    // Simulate user customizing nickname, triage decision, cluster resolved, day done & sync_policy
    await db.prepare("UPDATE people SET display_name = ? WHERE id = 1").bind("糖糖").run();
    await db
      .prepare(
        "UPDATE triage_decisions SET decision = 'keep', decided_by = 'user', decided_at = 2000000000 WHERE photo_id IN ('P1/L0/001', 'P2/L0/001')",
      )
      .run();
    await db
      .prepare(
        "UPDATE burst_clusters SET cluster_status = 'resolved' WHERE id = 'cluster-2026-11-28-0'",
      )
      .run();
    await db
      .prepare(
        "UPDATE days SET sync_policy = 'thumb_only', triage_status = 'done' WHERE day_key = '2026-11-28'",
      )
      .run();

    // People-only ingest (e.g. adding display_name to a newly named person or refreshing photo_count) MUST trigger FTS rebuild!
    const peopleOnlyRes = await worker.fetch(
      ingestReq({
        people: [
          {
            id: 1,
            role_hint: "child",
            display_name: "会被忽略的旧值",
            external_alias: "孩子",
            photo_count: 5,
            created_at: 1735340000,
          },
        ],
      }),
      env,
    );
    expect(peopleOnlyRes.status).toBe(200);
    const peopleOnlyBody = (await peopleOnlyRes.json()) as { counts: { ftsIndexed: number } };
    expect(peopleOnlyBody.counts.ftsIndexed).toBeGreaterThanOrEqual(2);

    const tangMatches = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("糖糖"))
      .all<{ photo_id: string }>();
    expect(tangMatches.results.some((r) => r.photo_id === "P1/L0/001")).toBe(true);

    // Re-ingest full payload: user overrides (display_name, user decision, cluster_status, triage_status, sync_policy) stay intact
    const reIngestRes = await worker.fetch(ingestReq(SAMPLE_INGEST_BATCH), env);
    expect(reIngestRes.status).toBe(200);

    const dayRow = await db
      .prepare("SELECT sync_policy, triage_status FROM days WHERE day_key = '2026-11-28'")
      .first<{ sync_policy: string; triage_status: string }>();
    expect(dayRow?.sync_policy).toBe("thumb_only");
    expect(dayRow?.triage_status).toBe("done");

    const clusterRow = await db
      .prepare("SELECT cluster_status FROM burst_clusters WHERE id = 'cluster-2026-11-28-0'")
      .first<{ cluster_status: string }>();
    expect(clusterRow?.cluster_status).toBe("resolved");

    const userDec = await db
      .prepare("SELECT decision, decided_by FROM triage_decisions WHERE photo_id = 'P2/L0/001'")
      .first<{ decision: string; decided_by: string }>();
    expect(userDec?.decision).toBe("keep");
    expect(userDec?.decided_by).toBe("user");

    // Explicit empty photo_ids: [] and members: [] clear existing memberships and refresh FTS
    const clearMembersRes = await worker.fetch(
      ingestReq({
        snapshot_at: 1735341100,
        scenes: [
          {
            ...SAMPLE_INGEST_BATCH.scenes[0],
            photo_count: 0,
            photo_ids: [],
          },
        ],
        burst_clusters: [
          {
            ...SAMPLE_INGEST_BATCH.burst_clusters[0],
            members: [],
          },
        ],
      }),
      env,
    );
    expect(clearMembersRes.status).toBe(200);
    const spCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM scene_photos WHERE scene_id = 'scene-2026-11-28-0'")
      .first<{ cnt: number }>();
    expect(spCount?.cnt).toBe(0);
    const bmCount = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM burst_cluster_members WHERE cluster_id = 'cluster-2026-11-28-0'",
      )
      .first<{ cnt: number }>();
    expect(bmCount?.cnt).toBe(0);
    // Detached photo P1 no longer matches scene text "松露意面"
    const detachedHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("松露意面"))
      .all<{ photo_id: string }>();
    expect(detachedHits.results.length).toBe(0);
  });

  it("rolls back the ENTIRE request atomically when statement #56 hits UNIQUE(asset_hash)", async () => {
    const env = makeEnv();
    const beforeCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM photos")
      .first<{ cnt: number }>();

    // Generate 60 new photos; #56 collides with existing asset_hash 'sha256-p1'
    const batchPhotos = Array.from({ length: 60 }, (_, idx) => ({
      local_id: `ATOMIC-${idx}/L0/001`,
      asset_hash: idx === 55 ? "sha256-p1" : `sha256-atomic-${idx}`,
      filename: `ATOMIC_${idx}.JPG`,
      creation_ts: 1732800000 + idx,
      day_key: "2026-11-28",
      month_day: "11-28",
      pixel_width: 1000,
      pixel_height: 1000,
      cloud_sync_tier: "none",
      r2_thumb_key: null,
      r2_preview_key: null,
      synced_at: 1735341000,
    }));

    const res = await worker.fetch(ingestReq({ photos: batchPhotos }), env);
    expect(res.status).toBe(409);

    const afterCount = await db
      .prepare("SELECT COUNT(*) AS cnt FROM photos")
      .first<{ cnt: number }>();
    expect(afterCount?.cnt).toBe(beforeCount?.cnt);
  });

  it("rebuilds FTS atomically across >40 photos without gaps or duplicates", async () => {
    const env = makeEnv();
    const bulkPhotos = Array.from({ length: 45 }, (_, idx) => ({
      local_id: `BULK-${idx}/L0/001`,
      asset_hash: `sha256-bulk-${idx}`,
      filename: `BULK_${idx}.JPG`,
      creation_ts: 1732900000 + idx,
      day_key: "2026-12-02",
      month_day: "12-02",
      pixel_width: 1200,
      pixel_height: 900,
      place_label: "上海外滩夜景",
      cloud_sync_tier: "none",
      r2_thumb_key: null,
      r2_preview_key: null,
      synced_at: 1735341000,
    }));

    const res = await worker.fetch(
      ingestReq({
        days: [
          {
            day_key: "2026-12-02",
            month_day: "12-02",
            photo_count: 45,
            sync_policy: "none",
            story_title: "外滩散步",
          },
        ],
        photos: bulkPhotos,
      }),
      env,
    );
    expect(res.status).toBe(200);

    const ftsHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("外滩夜景"))
      .all<{ photo_id: string }>();
    expect(ftsHits.results.length).toBe(45);
    expect(new Set(ftsHits.results.map((r) => r.photo_id)).size).toBe(45);
  });

  it("enforces sync_policy on fresh days, strips & cleans R2 on downgraded re-sync, commits D1 before R2 purge, and exposes GET /api/bridge/sync-policies", async () => {
    const env = makeEnv();

    // 1. Fresh day created with sync_policy='none' in same batch -> photo keys stripped & R2 object cleaned
    await media.put("thumbs/512/fresh-none.jpg", new Uint8Array([1, 2, 3]), {
      httpMetadata: { contentType: "image/jpeg" },
    });
    const freshNoneRes = await worker.fetch(
      ingestReq({
        days: [
          {
            day_key: "2026-12-09",
            month_day: "12-09",
            photo_count: 1,
            sync_policy: "none",
          },
        ],
        photos: [
          {
            local_id: "FRESH-NONE/L0/001",
            asset_hash: "sha256-fresh-none",
            filename: "IMG_NONE.JPG",
            creation_ts: 1733700000,
            day_key: "2026-12-09",
            month_day: "12-09",
            pixel_width: 1000,
            pixel_height: 1000,
            cloud_sync_tier: "thumb_only",
            r2_thumb_key: "thumbs/512/fresh-none.jpg",
            r2_preview_key: null,
            synced_at: 1735341000,
          },
        ],
      }),
      env,
    );
    expect(freshNoneRes.status).toBe(200);
    const freshRow = await db
      .prepare(
        "SELECT cloud_sync_tier, r2_thumb_key FROM photos WHERE local_id = 'FRESH-NONE/L0/001'",
      )
      .first<{ cloud_sync_tier: string; r2_thumb_key: string | null }>();
    expect(freshRow?.cloud_sync_tier).toBe("none");
    expect(freshRow?.r2_thumb_key).toBeNull();
    expect(await media.get("thumbs/512/fresh-none.jpg")).toBeNull();

    // 2. GET /api/bridge/sync-policies returns live cloud policies
    const policiesRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/sync-policies", {
        method: "GET",
        headers: { "x-picky-bridge-key": "test-bridge-key" },
      }),
      env,
    );
    expect(policiesRes.status).toBe(200);
    const policiesJson = (await policiesRes.json()) as { policies: Record<string, string> };
    expect(policiesJson.policies["2026-12-09"]).toBe("none");

    // 3. Reset 2026-11-28 to hd_preview with fresh versioned keys, test CSRF block, thumb_only downgrade, and none downgrade
    await db
      .prepare("UPDATE days SET sync_policy = 'hd_preview' WHERE day_key = '2026-11-28'")
      .run();
    await db
      .prepare(
        `UPDATE photos
         SET cloud_sync_tier = 'hd_preview',
             r2_thumb_key = 'thumbs/512/policy-p1.jpg',
             r2_preview_key = 'previews/1024/policy-p1.jpg'
         WHERE local_id = 'P1/L0/001'`,
      )
      .run();
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
    await media.put("thumbs/512/policy-p1.jpg", bytes, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await media.put("previews/1024/policy-p1.jpg", bytes, {
      httpMetadata: { contentType: "image/jpeg" },
    });

    const csrfRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://evil.example",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "thumb_only" }),
      }),
      env,
    );
    expect(csrfRes.status).toBe(403);

    const thumbRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "thumb_only" }),
      }),
      env,
    );
    expect(thumbRes.status).toBe(200);
    expect(await media.get("previews/1024/policy-p1.jpg")).toBeNull();
    expect(await media.get("thumbs/512/policy-p1.jpg")).not.toBeNull();

    // 4. Simulated R2 delete outage on downgrade to 'none': D1 commits atomically, 502 returned,
    //    AND retrying the SAME PATCH after R2 recovers drains r2_purge_queue and deletes R2!
    const brokenR2Env: Env = {
      ...env,
      MEDIA: {
        delete: () => Promise.reject(new Error("R2 delete timeout")),
      } as unknown as R2Bucket,
    };
    const r2FailRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "none" }),
      }),
      brokenR2Env,
    );
    expect(r2FailRes.status).toBe(502);
    const r2FailBody = (await r2FailRes.json()) as {
      r2PurgeFailed: boolean;
      pendingPurgeKeys: string[];
    };
    expect(r2FailBody.r2PurgeFailed).toBe(true);
    expect(r2FailBody.pendingPurgeKeys).toContain("thumbs/512/policy-p1.jpg");
    expect(await media.get("thumbs/512/policy-p1.jpg")).not.toBeNull();

    // Retry the exact same PATCH after R2 recovers -> drains persisted queue and actually deletes object
    const retryRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "none" }),
      }),
      env,
    );
    expect(retryRes.status).toBe(200);
    const retryBody = (await retryRes.json()) as { purgedR2Keys: number };
    expect(retryBody.purgedR2Keys).toBe(2);
    expect(await media.get("thumbs/512/policy-p1.jpg")).toBeNull();

    // 5. Preview A -> Preview B replacement queues & purges old Preview A; then PATCH none clears Preview B + Thumb A!
    await db
      .prepare("UPDATE days SET sync_policy = 'hd_preview' WHERE day_key = '2026-11-28'")
      .run();
    await media.put("thumbs/512/rev-a.jpg", bytes, { httpMetadata: { contentType: "image/jpeg" } });
    await media.put("previews/1024/rev-a.jpg", bytes, {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await media.put("previews/1024/rev-b.jpg", bytes, {
      httpMetadata: { contentType: "image/jpeg" },
    });

    const revARes = await worker.fetch(
      ingestReq({
        photos: [
          {
            ...SAMPLE_INGEST_BATCH.photos[0],
            cloud_sync_tier: "hd_preview",
            r2_thumb_key: "thumbs/512/rev-a.jpg",
            r2_preview_key: "previews/1024/rev-a.jpg",
          },
        ],
      }),
      env,
    );
    expect(revARes.status).toBe(200);

    const revBRes = await worker.fetch(
      ingestReq({
        photos: [
          {
            ...SAMPLE_INGEST_BATCH.photos[0],
            cloud_sync_tier: "hd_preview",
            r2_thumb_key: "thumbs/512/rev-a.jpg",
            r2_preview_key: "previews/1024/rev-b.jpg",
          },
        ],
      }),
      env,
    );
    expect(revBRes.status).toBe(200);
    expect(await media.get("previews/1024/rev-a.jpg")).toBeNull();
    expect(await media.get("previews/1024/rev-b.jpg")).not.toBeNull();

    const clearAllRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "none" }),
      }),
      env,
    );
    expect(clearAllRes.status).toBe(200);
    expect(await media.get("thumbs/512/rev-a.jpg")).toBeNull();
    expect(await media.get("previews/1024/rev-b.jpg")).toBeNull();

    // 6. Strict tier/key consistency checks in schema
    for (const invalidPhoto of [
      {
        local_id: "BAD-NONE/L0/001",
        asset_hash: "sha256-bad-none",
        filename: "BAD.JPG",
        creation_ts: 1733700000,
        day_key: "2026-11-28",
        month_day: "11-28",
        pixel_width: 1000,
        pixel_height: 1000,
        cloud_sync_tier: "none",
        r2_thumb_key: "thumbs/512/bad.jpg",
        r2_preview_key: null,
        synced_at: 1735341000,
      },
      {
        local_id: "BAD-THUMB/L0/001",
        asset_hash: "sha256-bad-thumb",
        filename: "BAD.JPG",
        creation_ts: 1733700000,
        day_key: "2026-11-28",
        month_day: "11-28",
        pixel_width: 1000,
        pixel_height: 1000,
        cloud_sync_tier: "thumb_only",
        r2_thumb_key: null,
        r2_preview_key: null,
        synced_at: 1735341000,
      },
      {
        local_id: "BAD-HD/L0/001",
        asset_hash: "sha256-bad-hd",
        filename: "BAD.JPG",
        creation_ts: 1733700000,
        day_key: "2026-11-28",
        month_day: "11-28",
        pixel_width: 1000,
        pixel_height: 1000,
        cloud_sync_tier: "hd_preview",
        r2_thumb_key: "thumbs/512/ok.jpg",
        r2_preview_key: null,
        synced_at: 1735341000,
      },
      {
        local_id: "BAD-PREFIX/L0/001",
        asset_hash: "sha256-bad-prefix",
        filename: "BAD.JPG",
        creation_ts: 1733700000,
        day_key: "2026-11-28",
        month_day: "11-28",
        pixel_width: 1000,
        pixel_height: 1000,
        cloud_sync_tier: "thumb_only",
        r2_thumb_key: "previews/512/wrong-prefix.jpg",
        r2_preview_key: null,
        synced_at: 1735341000,
      },
    ]) {
      const badRes = await worker.fetch(ingestReq({ photos: [invalidPhoto] }), env);
      expect(badRes.status).toBe(400);
    }
  });

  it("recovers detached scene photos after FTS write failure and prevents stale concurrent FTS snapshot overwrite", async () => {
    const env = makeEnv();

    const setupRes = await worker.fetch(
      ingestReq({
        snapshot_at: 1735341200,
        scenes: [
          {
            ...SAMPLE_INGEST_BATCH.scenes[0],
            id: "scene-fts-recovery",
            scene_title: "独角兽蛋糕派对",
            photo_count: 2,
            photo_ids: ["P1/L0/001", "P2/L0/001"],
          },
        ],
      }),
      env,
    );
    expect(setupRes.status).toBe(200);
    const beforeHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("独角兽蛋糕"))
      .all<{ photo_id: string }>();
    expect(beforeHits.results.length).toBe(2);

    // Inject ONE failure specifically on the FTS batch (2nd db.batch call), while 1st business db.batch commits!
    let batchCalls = 0;
    const flakyDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return (stmts: D1PreparedStatement[]) => {
            batchCalls += 1;
            if (batchCalls === 2) {
              return Promise.reject(new Error("Injected FTS batch failure"));
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const detachPayload = {
      snapshot_at: 1735341201,
      scenes: [
        {
          ...SAMPLE_INGEST_BATCH.scenes[0],
          id: "scene-fts-recovery",
          scene_title: "独角兽蛋糕派对",
          photo_count: 0,
          photo_ids: [],
        },
      ],
    };

    const failDetach = await worker.fetch(ingestReq(detachPayload), { ...env, DB: flakyDb });
    expect(failDetach.status).toBe(500);

    // Retry the exact same detach payload -> persisted fts_dirty_photos drains both detached photos!
    const retryDetach = await worker.fetch(ingestReq(detachPayload), env);
    expect(retryDetach.status).toBe(200);
    const retryJson = (await retryDetach.json()) as { counts: { ftsIndexed: number } };
    expect(retryJson.counts.ftsIndexed).toBeGreaterThanOrEqual(2);

    const afterHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("独角兽蛋糕"))
      .all<{ photo_id: string }>();
    expect(afterHits.results.length).toBe(0);

    // Concurrent CAS test: Request A updates to "旧文案苹果", pauses right before its FTS batch;
    // Request B updates to "新文案樱桃" and finishes; Request A resumes -> FTS MUST keep "新文案樱桃"!
    let pauseFirstFts!: () => void;
    let firstFtsPaused!: () => void;
    const waitFirstPaused = new Promise<void>((r) => {
      firstFtsPaused = r;
    });
    const releaseFirstFts = new Promise<void>((r) => {
      pauseFirstFts = r;
    });

    let reqABatches = 0;
    const pausedDbA = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            reqABatches += 1;
            if (reqABatches === 2) {
              firstFtsPaused();
              await releaseFirstFts;
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const reqAPromise = worker.fetch(
      ingestReq({
        photo_ai_analysis: [
          {
            ...SAMPLE_INGEST_BATCH.photo_ai_analysis[0],
            caption_zh: "旧文案苹果",
          },
        ],
      }),
      { ...env, DB: pausedDbA },
    );

    await waitFirstPaused;

    const reqBRes = await worker.fetch(
      ingestReq({
        photo_ai_analysis: [
          {
            ...SAMPLE_INGEST_BATCH.photo_ai_analysis[0],
            caption_zh: "新文案樱桃",
          },
        ],
      }),
      env,
    );
    expect(reqBRes.status).toBe(200);

    pauseFirstFts();
    const reqARes = await reqAPromise;
    expect(reqARes.status).toBe(200);

    const newHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("新文案樱桃"))
      .all<{ photo_id: string }>();
    expect(newHits.results.some((r) => r.photo_id === "P1/L0/001")).toBe(true);

    const oldHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("旧文案苹果"))
      .all<{ photo_id: string }>();
    expect(oldHits.results.length).toBe(0);
  });

  it("prevents 3-request ABA FTS overwrite (A paused -> B done -> C paused -> A resumes -> C resumes => C wins)", async () => {
    const env = makeEnv();

    let releaseA!: () => void;
    let pausedA!: () => void;
    const waitA = new Promise<void>((r) => {
      pausedA = r;
    });
    const gateA = new Promise<void>((r) => {
      releaseA = r;
    });

    let releaseC!: () => void;
    let pausedC!: () => void;
    const waitC = new Promise<void>((r) => {
      pausedC = r;
    });
    const gateC = new Promise<void>((r) => {
      releaseC = r;
    });

    const wrapPauseSecondBatch = (onPause: () => void, gate: Promise<void>) => {
      let calls = 0;
      return new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async (stmts: D1PreparedStatement[]) => {
              calls += 1;
              if (calls === 2) {
                onPause();
                await gate;
              }
              return target.batch(stmts);
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === "function" ? val.bind(target) : val;
        },
      });
    };

    const reqA = worker.fetch(
      ingestReq({
        photo_ai_analysis: [
          { ...SAMPLE_INGEST_BATCH.photo_ai_analysis[0], caption_zh: "三请求首版葡萄" },
        ],
      }),
      { ...env, DB: wrapPauseSecondBatch(pausedA, gateA) },
    );
    await waitA;

    const resB = await worker.fetch(
      ingestReq({
        photo_ai_analysis: [
          { ...SAMPLE_INGEST_BATCH.photo_ai_analysis[0], caption_zh: "三请求次版芒果" },
        ],
      }),
      env,
    );
    expect(resB.status).toBe(200);

    const reqC = worker.fetch(
      ingestReq({
        photo_ai_analysis: [
          { ...SAMPLE_INGEST_BATCH.photo_ai_analysis[0], caption_zh: "三请求终版草莓" },
        ],
      }),
      { ...env, DB: wrapPauseSecondBatch(pausedC, gateC) },
    );
    await waitC;

    // A resumes BEFORE C -> A MUST NOT match C's UUID mutation_id!
    releaseA();
    expect((await reqA).status).toBe(200);

    // C resumes -> C writes "三请求终版草莓" and clears dirty marker
    releaseC();
    expect((await reqC).status).toBe(200);

    const finalHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("三请求终版草莓"))
      .all<{ photo_id: string }>();
    expect(finalHits.results.some((r) => r.photo_id === "P1/L0/001")).toBe(true);

    const staleHitsA = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("三请求首版葡萄"))
      .all<{ photo_id: string }>();
    expect(staleHitsA.results.length).toBe(0);

    const dirtyLeft = await db
      .prepare("SELECT COUNT(*) AS cnt FROM fts_dirty_photos WHERE photo_id = 'P1/L0/001'")
      .first<{ cnt: number }>();
    expect(dirtyLeft?.cnt).toBe(0);
  });

  it("blocks same-key re-publish while R2 purge is in flight (409 tombstone) so active versioned media survives async delete", async () => {
    const env = makeEnv();
    const bytesV1 = new Uint8Array([0xff, 0xd8, 0x01, 0xff, 0xd9]);
    const bytesV2 = new Uint8Array([0xff, 0xd8, 0x02, 0xff, 0xd9]);
    const keyV1 = "thumbs/512/race-v1.jpg";
    const keyV2 = "thumbs/512/race-v2.jpg";

    await db
      .prepare("UPDATE days SET sync_policy = 'thumb_only' WHERE day_key = '2026-11-28'")
      .run();
    await media.put(keyV1, bytesV1, { httpMetadata: { contentType: "image/jpeg" } });
    const seedRes = await worker.fetch(
      ingestReq({
        photos: [
          {
            ...SAMPLE_INGEST_BATCH.photos[0],
            cloud_sync_tier: "thumb_only",
            r2_thumb_key: keyV1,
            r2_preview_key: null,
          },
        ],
      }),
      env,
    );
    expect(seedRes.status).toBe(200);

    // Pause async R2 delete during PATCH none
    let resumeDelete!: () => void;
    let deleteStarted!: () => void;
    const waitDeleteStarted = new Promise<void>((r) => {
      deleteStarted = r;
    });
    const gateDelete = new Promise<void>((r) => {
      resumeDelete = r;
    });

    const pausedMedia = new Proxy(media, {
      get(target, prop, receiver) {
        if (prop === "delete") {
          return async (keys: string | string[]) => {
            deleteStarted();
            await gateDelete;
            return target.delete(keys);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const downgradePromise = worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "none" }),
      }),
      { ...env, MEDIA: pausedMedia },
    );
    await waitDeleteStarted;

    // While keyV1 purge is in-flight, user upgrades back to thumb_only:
    const upgradeRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "thumb_only" }),
      }),
      env,
    );
    expect(upgradeRes.status).toBe(200);

    // Reusing tombstoned keyV1 MUST be rejected with 409 KEY_PENDING_PURGE on BOTH upload and ingest!
    const dupUpload = await worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/bridge/media/${keyV1}`, {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: bytesV1,
      }),
      env,
    );
    expect(dupUpload.status).toBe(409);

    const dupIngest = await worker.fetch(
      ingestReq({
        photos: [
          {
            ...SAMPLE_INGEST_BATCH.photos[0],
            cloud_sync_tier: "thumb_only",
            r2_thumb_key: keyV1,
            r2_preview_key: null,
          },
        ],
      }),
      env,
    );
    expect(dupIngest.status).toBe(409);

    // Publishing under fresh versioned keyV2 succeeds and survives when paused keyV1 delete completes!
    const okUpload = await worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/bridge/media/${keyV2}`, {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: bytesV2,
      }),
      env,
    );
    expect(okUpload.status).toBe(200);

    const okIngest = await worker.fetch(
      ingestReq({
        photos: [
          {
            ...SAMPLE_INGEST_BATCH.photos[0],
            cloud_sync_tier: "thumb_only",
            r2_thumb_key: keyV2,
            r2_preview_key: null,
          },
        ],
      }),
      env,
    );
    expect(okIngest.status).toBe(200);

    // Release Request A's paused delete of keyV1
    resumeDelete();
    expect((await downgradePromise).status).toBe(200);

    // keyV1 is gone, keyV2 is alive in BOTH D1 and R2!
    expect(await media.get(keyV1)).toBeNull();
    expect(await media.get(keyV2)).not.toBeNull();
    const row = await db
      .prepare("SELECT r2_thumb_key FROM photos WHERE local_id = 'P1/L0/001'")
      .first<{ r2_thumb_key: string | null }>();
    expect(row?.r2_thumb_key).toBe(keyV2);
  });

  it("drains 202 R2 objects in one PATCH, reconciles 99 faces/99 scenes/100 clusters via json_each, and reports/continues FTS drain", async () => {
    const env = makeEnv();
    const bytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);

    // 1) 101 hd_preview photos -> 202 R2 objects on 2026-12-12
    await worker.fetch(
      ingestReq({
        days: [
          {
            day_key: "2026-12-12",
            month_day: "12-12",
            photo_count: 101,
            sync_policy: "hd_preview",
          },
        ],
      }),
      env,
    );
    for (let start = 0; start < 101; start += 30) {
      const slice = Array.from({ length: Math.min(30, 101 - start) }, (_, j) => {
        const idx = start + j;
        return {
          local_id: `PURGE-${idx}/L0/001`,
          asset_hash: `sha256-purge-${idx}`,
          filename: `PURGE_${idx}.JPG`,
          creation_ts: 1734000000 + idx,
          day_key: "2026-12-12",
          month_day: "12-12",
          pixel_width: 1000,
          pixel_height: 1000,
          cloud_sync_tier: "hd_preview" as const,
          r2_thumb_key: `thumbs/512/purge-${idx}.jpg`,
          r2_preview_key: `previews/1024/purge-${idx}.jpg`,
          synced_at: 1735341000,
        };
      });
      for (const p of slice) {
        await media.put(p.r2_thumb_key, bytes, { httpMetadata: { contentType: "image/jpeg" } });
        await media.put(p.r2_preview_key, bytes, { httpMetadata: { contentType: "image/jpeg" } });
      }
      const res = await worker.fetch(ingestReq({ photos: slice }), env);
      expect(res.status).toBe(200);
    }

    const purgeRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-12-12/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "none" }),
      }),
      env,
    );
    expect(purgeRes.status).toBe(200);
    const purgeBody = (await purgeRes.json()) as {
      purgedR2Keys: number;
      remainingR2PurgeKeys: number;
    };
    expect(purgeBody.purgedR2Keys).toBe(202);
    expect(purgeBody.remainingR2PurgeKeys).toBe(0);
    expect(await media.get("previews/1024/purge-100.jpg")).toBeNull();
    const qLeft = await db
      .prepare("SELECT COUNT(*) AS cnt FROM r2_purge_queue WHERE purged_at IS NULL")
      .first<{ cnt: number }>();
    expect(qLeft?.cnt).toBe(0);

    // 2) Reconcile 99 faces on 1 photo, 99 scenes, and 100 clusters via json_each(?) (zero 100-param D1 error!)
    const faces99 = Array.from({ length: 99 }, (_, i) => ({
      id: 5000 + i,
      photo_id: "PURGE-0/L0/001",
      person_id: null,
      bbox_x: 0.1,
      bbox_y: 0.1,
      bbox_w: 0.05,
      bbox_h: 0.05,
    }));
    const faceInsert = await worker.fetch(
      ingestReq({ snapshot_at: 1735345000, photo_faces: faces99 }),
      env,
    );
    expect(faceInsert.status).toBe(200);

    const reconcileRes = await worker.fetch(
      ingestReq({
        snapshot_at: 1735345000,
        reconcile: {
          active_face_ids_by_photo: { "PURGE-0/L0/001": faces99.map((f) => f.id) },
          active_scene_ids_by_day: {
            "2026-12-12": Array.from({ length: 99 }, (_, i) => `s-${i}`),
          },
          active_cluster_ids_by_day: {
            "2026-12-12": Array.from({ length: 100 }, (_, i) => `c-${i}`),
          },
        },
      }),
      env,
    );
    expect(reconcileRes.status).toBe(200);

    // 3) FTS drain cap reports remaining > 0 and follow-up pass completes cleanly to 0
    const mut = crypto.randomUUID();
    const markAll = Array.from({ length: 101 }, (_, idx) =>
      db
        .prepare(
          `INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at)
           VALUES (?, ?, ?)
           ON CONFLICT(photo_id) DO UPDATE SET mutation_id = excluded.mutation_id`,
        )
        .bind(`PURGE-${idx}/L0/001`, mut, 1735345000),
    );
    await db.batch(markAll);

    // 1 pass drains FTS_DRAIN_SLICE_SIZE (40), leaving 61 remaining explicitly reported
    const partialDrain = await drainDirtyMemoryFts(db, 1);
    expect(partialDrain.indexed).toBe(FTS_DRAIN_SLICE_SIZE);
    expect(partialDrain.remaining).toBe(101 - FTS_DRAIN_SLICE_SIZE);

    // Follow-up pass finishes the remaining rows to 0
    const finalDrain = await drainDirtyMemoryFts(db, 5);
    expect(finalDrain.indexed).toBe(101 - FTS_DRAIN_SLICE_SIZE);
    expect(finalDrain.remaining).toBe(0);
  }, 30_000);

  it("blocks transactional tombstone race on Ingest (409 trigger abort), purges delayed PUT after downgrade (0 R2 leak), and reads latest people inside FTS slice CAS", async () => {
    const env = makeEnv();
    const bytes = new Uint8Array([0xff, 0xd8, 0xaa, 0xff, 0xd9]);

    // --- Scenario A: Ingest passes pre-check, pauses before db.batch(); meanwhile PATCH none + PATCH hd_preview run ---
    const keyScenA = "previews/1024/scen-a-tomb.jpg";
    const thumbScenA = "thumbs/512/scen-a-tomb.jpg";
    await db
      .prepare("UPDATE days SET sync_policy = 'hd_preview' WHERE day_key = '2026-11-28'")
      .run();
    await media.put(thumbScenA, bytes, { httpMetadata: { contentType: "image/jpeg" } });
    await media.put(keyScenA, bytes, { httpMetadata: { contentType: "image/jpeg" } });
    expect(
      (
        await worker.fetch(
          ingestReq({
            photos: [
              {
                ...SAMPLE_INGEST_BATCH.photos[0],
                cloud_sync_tier: "hd_preview",
                r2_thumb_key: thumbScenA,
                r2_preview_key: keyScenA,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    let pauseIngest!: () => void;
    let ingestPaused!: () => void;
    const waitIngestPaused = new Promise<void>((r) => {
      ingestPaused = r;
    });
    const releaseIngest = new Promise<void>((r) => {
      pauseIngest = r;
    });

    let batchSeen = 0;
    const pausedIngestDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            batchSeen += 1;
            if (batchSeen === 1) {
              ingestPaused();
              await releaseIngest;
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const staleIngestPromise = worker.fetch(
      ingestReq({
        photos: [
          {
            ...SAMPLE_INGEST_BATCH.photos[0],
            cloud_sync_tier: "hd_preview",
            r2_thumb_key: thumbScenA,
            r2_preview_key: keyScenA,
          },
        ],
      }),
      { ...env, DB: pausedIngestDb },
    );
    await waitIngestPaused;

    // Concurrent downgrade -> purge -> restore to hd_preview
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
            method: "PATCH",
            headers: {
              "cf-connecting-ip": "127.0.0.1",
              origin: "https://picky.dev.hexly.ai",
              "content-type": "application/json",
            },
            body: JSON.stringify({ sync_policy: "none" }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
            method: "PATCH",
            headers: {
              "cf-connecting-ip": "127.0.0.1",
              origin: "https://picky.dev.hexly.ai",
              "content-type": "application/json",
            },
            body: JSON.stringify({ sync_policy: "hd_preview" }),
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Release stale Ingest -> SQLite BEFORE UPDATE trigger aborts transaction with 409 KEY_PENDING_PURGE!
    pauseIngest();
    const staleIngestRes = await staleIngestPromise;
    expect(staleIngestRes.status).toBe(409);
    const staleErr = (await staleIngestRes.json()) as { error: { code: string } };
    expect(staleErr.error.code).toBe("KEY_PENDING_PURGE");
    const p1AfterA = await db
      .prepare("SELECT r2_preview_key FROM photos WHERE local_id = 'P1/L0/001'")
      .first<{ r2_preview_key: string | null }>();
    expect(p1AfterA?.r2_preview_key).toBeNull();
    expect(await media.get(keyScenA)).toBeNull();

    // --- Scenario B: PUT passes tombstone pre-check, pauses before MEDIA.put(); downgrade finishes; PUT resumes -> purged + 409 ---
    const keyScenB = "thumbs/512/scen-b-late-put.jpg";
    await db
      .prepare(
        "UPDATE photos SET cloud_sync_tier = 'thumb_only', r2_thumb_key = ? WHERE local_id = 'P1/L0/001'",
      )
      .bind(keyScenB)
      .run();

    let releasePut!: () => void;
    let putPaused!: () => void;
    const waitPutPaused = new Promise<void>((r) => {
      putPaused = r;
    });
    const gatePut = new Promise<void>((r) => {
      releasePut = r;
    });
    const pausedPutMedia = new Proxy(media, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (...args: Parameters<R2Bucket["put"]>) => {
            putPaused();
            await gatePut;
            return target.put(...args);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const delayedPutPromise = worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/bridge/media/${keyScenB}`, {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: bytes,
      }),
      { ...env, MEDIA: pausedPutMedia },
    );
    await waitPutPaused;

    // Downgrade to none & mark keyScenB purged while delayed PUT is still paused!
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
            method: "PATCH",
            headers: {
              "cf-connecting-ip": "127.0.0.1",
              origin: "https://picky.dev.hexly.ai",
              "content-type": "application/json",
            },
            body: JSON.stringify({ sync_policy: "none" }),
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Release delayed PUT -> writes object, post-PUT tombstone check re-arms & immediately deletes it, returns 409!
    releasePut();
    const delayedPutRes = await delayedPutPromise;
    expect(delayedPutRes.status).toBe(409);
    expect(await media.get(keyScenB)).toBeNull();
    const pendingPurgeAfterB = await db
      .prepare("SELECT COUNT(*) AS cnt FROM r2_purge_queue WHERE purged_at IS NULL")
      .first<{ cnt: number }>();
    expect(pendingPurgeAfterB?.cnt).toBe(0);

    // --- Scenario C: Concurrent person rename during FTS drain -> final FTS uses latest name & 0 dirty left ---
    await db.prepare("UPDATE people SET display_name = '早先小名' WHERE id = 1").run();
    // Pause right after dirtyRes is fetched, before peopleRes is fetched in drainDirtyMemoryFts
    let releasePeopleRead!: () => void;
    let peoplePaused!: () => void;
    const waitPeoplePaused = new Promise<void>((r) => {
      peoplePaused = r;
    });
    const gatePeopleRead = new Promise<void>((r) => {
      releasePeopleRead = r;
    });
    let interceptedOnce = false;
    const pausedPeopleDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (!interceptedOnce && sql.includes("FROM people")) {
              interceptedOnce = true;
              return new Proxy(stmt, {
                get(sTarget, sProp, sRecv) {
                  if (sProp === "all") {
                    return async () => {
                      peoplePaused();
                      await gatePeopleRead;
                      return sTarget.all();
                    };
                  }
                  const sv = Reflect.get(sTarget, sProp, sRecv);
                  return typeof sv === "function" ? sv.bind(sTarget) : sv;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const reqA = worker.fetch(
      ingestReq({
        photo_ai_analysis: [
          { ...SAMPLE_INGEST_BATCH.photo_ai_analysis[0], caption_zh: "和 {{p:1}} 一起逛公园" },
        ],
      }),
      { ...env, DB: pausedPeopleDb },
    );
    await waitPeoplePaused;

    // Concurrent rename + people ingest marks photo dirty with new mutation_id and drains "最新大名"
    await db.prepare("UPDATE people SET display_name = '最新大名' WHERE id = 1").run();
    const reqB = await worker.fetch(
      ingestReq({
        people: [
          {
            id: 1,
            role_hint: "child",
            display_name: "最新大名",
            external_alias: "孩子",
            photo_count: 2,
            created_at: 1735340000,
          },
        ],
      }),
      env,
    );
    expect(reqB.status).toBe(200);

    releasePeopleRead();
    expect((await reqA).status).toBe(200);

    const latestNameHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("最新大名"))
      .all<{ photo_id: string }>();
    expect(latestNameHits.results.some((r) => r.photo_id === "P1/L0/001")).toBe(true);

    const oldNameHits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("早先小名"))
      .all<{ photo_id: string }>();
    expect(oldNameHits.results.length).toBe(0);

    const remainingDirty = await db
      .prepare("SELECT COUNT(*) AS cnt FROM fts_dirty_photos")
      .first<{ cnt: number }>();
    expect(remainingDirty?.cnt).toBe(0);
  });

  it("prevents stale R2 purge confirmation from clearing a re-armed delayed PUT (mutation_id CAS on r2_purge_queue)", async () => {
    const env = makeEnv();
    const bytes = new Uint8Array([0xff, 0xd8, 0xcc, 0xff, 0xd9]);
    const keyCas = "thumbs/512/scen-cas-confirm.jpg";

    await db
      .prepare("UPDATE days SET sync_policy = 'thumb_only' WHERE day_key = '2026-11-28'")
      .run();
    await db
      .prepare(
        "UPDATE photos SET cloud_sync_tier = 'thumb_only', r2_thumb_key = ? WHERE local_id = 'P1/L0/001'",
      )
      .bind(keyCas)
      .run();

    // Pause delayed PUT twice: (1) before MEDIA.put(), and (2) right after re-arm UPDATE before its drainR2PurgeQueue()!
    let releasePut!: () => void;
    let putPaused!: () => void;
    const waitPutPaused = new Promise<void>((r) => {
      putPaused = r;
    });
    const gatePut = new Promise<void>((r) => {
      releasePut = r;
    });
    let releasePutDrain!: () => void;
    let putRearmed!: () => void;
    const waitPutRearmed = new Promise<void>((r) => {
      putRearmed = r;
    });
    const gatePutDrain = new Promise<void>((r) => {
      releasePutDrain = r;
    });

    const pausedPutMedia = new Proxy(media, {
      get(target, prop, receiver) {
        if (prop === "put") {
          return async (...args: Parameters<R2Bucket["put"]>) => {
            putPaused();
            await gatePut;
            return target.put(...args);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const pausedPutDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (sql: string) => {
            const stmt = target.prepare(sql);
            if (sql.includes("SET mutation_id = ?, purged_at = NULL")) {
              return new Proxy(stmt, {
                get(sTarget, sProp, sRecv) {
                  if (sProp === "bind") {
                    return (...args: unknown[]) => {
                      const bound = sTarget.bind(...args);
                      return new Proxy(bound, {
                        get(bTarget, bProp, bRecv) {
                          if (bProp === "run") {
                            return async () => {
                              const r = await bTarget.run();
                              putRearmed();
                              await gatePutDrain;
                              return r;
                            };
                          }
                          const bv = Reflect.get(bTarget, bProp, bRecv);
                          return typeof bv === "function" ? bv.bind(bTarget) : bv;
                        },
                      });
                    };
                  }
                  const sv = Reflect.get(sTarget, sProp, sRecv);
                  return typeof sv === "function" ? sv.bind(sTarget) : sv;
                },
              });
            }
            return stmt;
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const delayedPutPromise = worker.fetch(
      new Request(`https://picky.dev.hexly.ai/api/bridge/media/${keyCas}`, {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: bytes,
      }),
      { ...env, DB: pausedPutDb, MEDIA: pausedPutMedia },
    );
    await waitPutPaused;

    // Pause PATCH none AFTER physical R2 delete completes, RIGHT BEFORE confirming purged_at via db.batch()!
    let releasePatchConfirm!: () => void;
    let patchConfirmPaused!: () => void;
    const waitPatchConfirmPaused = new Promise<void>((r) => {
      patchConfirmPaused = r;
    });
    const gatePatchConfirm = new Promise<void>((r) => {
      releasePatchConfirm = r;
    });
    let patchBatchCount = 0;
    const pausedPatchDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            patchBatchCount += 1;
            if (patchBatchCount === 2) {
              patchConfirmPaused();
              await gatePatchConfirm;
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const patchPromise = worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/days/2026-11-28/sync-policy", {
        method: "PATCH",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({ sync_policy: "none" }),
      }),
      { ...env, DB: pausedPatchDb },
    );
    await waitPatchConfirmPaused;

    // Step 4: Delayed PUT writes object and re-arms r2_purge_queue with fresh mutation_id_2, pausing before drain
    releasePut();
    await waitPutRearmed;

    // Step 5: PATCH resumes its stale confirmation (mutation_id_1) -> affects 0 rows & triggers follow-up delete OR leaves mutation_id_2 armed!
    releasePatchConfirm();
    const patchRes = await patchPromise;
    expect(patchRes.status).toBe(200);

    // Step 6: Delayed PUT resumes its drain -> finishes cleanly & returns 409; 0 R2 objects & 0 pending!
    releasePutDrain();
    const putRes = await delayedPutPromise;
    expect(putRes.status).toBe(409);

    expect(await media.get(keyCas)).toBeNull();
    const pendingAfter = await db
      .prepare("SELECT COUNT(*) AS cnt FROM r2_purge_queue WHERE purged_at IS NULL")
      .first<{ cnt: number }>();
    expect(pendingAfter?.cnt).toBe(0);
  });
});
