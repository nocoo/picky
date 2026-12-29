import { afterAll, beforeEach, describe, expect, it } from "bun:test";
import type { Miniflare } from "miniflare";
import * as v from "valibot";
import { signBridgeCompletionProof, signBridgeReconcileProof } from "../src/crypto.ts";
import worker from "../src/index.ts";

const TEST_DEVICE_ID = "mac-r4";
const TEST_LIBRARY_ID = "LIB-TEST-UUID/L0/040";
const TEST_BRIDGE_SECRET = "0123456789abcdef0123456789abcdef01234567";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare } from "./create-miniflare.ts";

let mf: Miniflare | null = null;
let db: D1Database;
let media: R2Bucket;

function makeEnv(overrideDb?: D1Database): Env {
  return {
    ENVIRONMENT: "test",
    CF_ACCESS_TEAM_DOMAIN: "nocoo",
    CF_ACCESS_AUD: "test-aud",
    LOCAL_USER_EMAIL: "test@example.test",
    BRIDGE_KEY: "test-bridge-key",
    MEMORY_API_KEY: "test-memory-api-key",
    BRIDGE_SECRET_ENC_KEY: "0123456789abcdef0123456789abcdef",
    DB: overrideDb ?? db,
    MEDIA: media,
    ASSETS: {
      fetch: () => Promise.resolve(new Response("spa", { status: 200 })),
    } as unknown as Fetcher,
  };
}

function userReq(method: string, path: string, body?: unknown): Request {
  const headers: Record<string, string> = { "cf-connecting-ip": "127.0.0.1" };
  if (method !== "GET" && method !== "HEAD") {
    headers.origin = "https://picky.dev.hexly.ai";
  }
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return new Request(`https://picky.dev.hexly.ai${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function bridgeReq(method: string, path: string, body?: unknown): Request {
  const headers: Record<string, string> = { "x-picky-bridge-key": "test-bridge-key" };
  if (body !== undefined) {
    headers["content-type"] = "application/json";
  }
  return new Request(`https://picky.dev.hexly.ai${path}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

const SEED_PAYLOAD = {
  library_id: TEST_LIBRARY_ID,
  snapshot_at: 1735341000,
  people: [
    {
      id: 1,
      role_hint: "孩子",
      display_name: "小团子",
      external_alias: "小朋友",
      relationship: "child",
      photo_count: 3,
      source: "role_placeholder",
      created_at: 1735340000,
    },
  ],
  days: [
    {
      day_key: "2026-12-20",
      month_day: "12-20",
      photo_count: 9,
      pending_quiz_count: 2,
      sync_policy: "hd_preview",
      place_summary: "朝阳区亲子公园",
      story_title: "和 {{p:1}} 在公园连拍与午饭",
      story_body: "上午连拍合影，中午打卡美食，还拍了一张重要票据。",
      key_activities_json: JSON.stringify(["公园", "午饭"]),
      mood_tags_json: JSON.stringify(["轻松"]),
      highlight_ids_json: JSON.stringify(["B1/L0/001"]),
      story_model: "auto/gemini-4-neon",
      story_tier: "deep",
      story_generated_at: 1735341000,
      triage_status: "unstarted",
    },
    {
      day_key: "2026-12-19",
      month_day: "12-19",
      photo_count: 1,
      pending_quiz_count: 0,
      sync_policy: "hd_preview",
      place_summary: "海淀书店",
      story_title: "书店随拍",
      story_body: "安静看书。",
      key_activities_json: JSON.stringify(["看书"]),
      mood_tags_json: JSON.stringify(["平静"]),
      highlight_ids_json: JSON.stringify(["OTHERDAY/L0/001"]),
      story_model: "auto/gemini-4-neon",
      story_tier: "deep",
      story_generated_at: 1735340000,
      triage_status: "done",
    },
  ],
  photos: [
    {
      local_id: "B1/L0/001",
      asset_hash: "hash-m5-b1",
      filename: "IMG_5001.HEIC",
      uti: "public.heic",
      orig_bytes: 3_500_000,
      creation_ts: 1797730000,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 4032,
      pixel_height: 3024,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      burst_id: "cluster-m5-1",
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/m5-b1.jpg",
      r2_preview_key: "previews/1024/m5-b1.jpg",
      synced_at: 1735341000,
    },
    {
      local_id: "B2/L0/001",
      asset_hash: "hash-m5-b2",
      filename: "IMG_5002.HEIC",
      uti: "public.heic",
      orig_bytes: 3_200_000,
      creation_ts: 1797730002,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 4032,
      pixel_height: 3024,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      burst_id: "cluster-m5-1",
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/m5-b2.jpg",
      r2_preview_key: "previews/1024/m5-b2.jpg",
      synced_at: 1735341000,
    },
    {
      local_id: "B3/L0/001",
      asset_hash: "hash-m5-b3",
      filename: "IMG_5003.HEIC",
      uti: "public.heic",
      orig_bytes: 3_100_000,
      creation_ts: 1797730004,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 4032,
      pixel_height: 3024,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      burst_id: "cluster-m5-1",
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/m5-b3.jpg",
      r2_preview_key: "previews/1024/m5-b3.jpg",
      synced_at: 1735341000,
    },
    {
      local_id: "FOOD/L0/001",
      asset_hash: "hash-m5-food",
      filename: "IMG_5010.JPG",
      uti: "public.jpeg",
      orig_bytes: 2_000_000,
      creation_ts: 1797734000,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 3024,
      pixel_height: 4032,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/m5-food.jpg",
      r2_preview_key: "previews/1024/m5-food.jpg",
      synced_at: 1735341000,
    },
    // Isolated single-attribute protection fixtures (P3-19):
    {
      local_id: "ONLY_DOC/L0/001",
      asset_hash: "hash-m5-doc",
      filename: "IMG_5020.JPG",
      uti: "public.jpeg",
      orig_bytes: 1_500_000,
      creation_ts: 1797736000,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 2000,
      pixel_height: 3000,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      cloud_sync_tier: "none",
      r2_thumb_key: null,
      r2_preview_key: null,
      synced_at: 1735341000,
    },
    {
      local_id: "ONLY_FAV/L0/001",
      asset_hash: "hash-m5-fav",
      filename: "IMG_5030.HEIC",
      uti: "public.heic",
      orig_bytes: 4_000_000,
      creation_ts: 1797738000,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 4032,
      pixel_height: 3024,
      is_favorite: 1,
      adjustments_state: 0,
      can_delete: 1,
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/512/m5-fav.jpg",
      r2_preview_key: "previews/1024/m5-fav.jpg",
      synced_at: 1735341000,
    },
    {
      local_id: "ONLY_EDITED/L0/001",
      asset_hash: "hash-m5-edited",
      filename: "IMG_5031.HEIC",
      uti: "public.heic",
      orig_bytes: 2_800_000,
      creation_ts: 1797738100,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 4032,
      pixel_height: 3024,
      is_favorite: 0,
      adjustments_state: 1,
      can_delete: 1,
      cloud_sync_tier: "none",
      r2_thumb_key: null,
      r2_preview_key: null,
      synced_at: 1735341000,
    },
    {
      local_id: "ONLY_NODELETE/L0/001",
      asset_hash: "hash-m5-nodelete",
      filename: "IMG_5032.HEIC",
      uti: "public.heic",
      orig_bytes: 2_500_000,
      creation_ts: 1797738200,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 4032,
      pixel_height: 3024,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 0,
      cloud_sync_tier: "none",
      r2_thumb_key: null,
      r2_preview_key: null,
      synced_at: 1735341000,
    },
    {
      local_id: "ONLY_PROTECTED/L0/001",
      asset_hash: "hash-m5-protected",
      filename: "IMG_5033.HEIC",
      uti: "public.heic",
      orig_bytes: 2_200_000,
      creation_ts: 1797738300,
      day_key: "2026-12-20",
      month_day: "12-20",
      pixel_width: 4032,
      pixel_height: 3024,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      cloud_sync_tier: "none",
      r2_thumb_key: null,
      r2_preview_key: null,
      synced_at: 1735341000,
    },
    {
      local_id: "OTHERDAY/L0/001",
      asset_hash: "hash-m5-other",
      filename: "IMG_4900.JPG",
      uti: "public.jpeg",
      orig_bytes: 1_800_000,
      creation_ts: 1797640000,
      day_key: "2026-12-19",
      month_day: "12-19",
      pixel_width: 3024,
      pixel_height: 4032,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      cloud_sync_tier: "none",
      r2_thumb_key: null,
      r2_preview_key: null,
      synced_at: 1735340000,
    },
  ],
  photo_ai_analysis: [
    {
      photo_id: "B1/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "people",
      category_probs_json: JSON.stringify({ people: 0.99 }),
      blur_prob: 0.01,
      qual_score: 3.5,
      triage_at: 1735341000,
      caption_zh: "{{p:1}} 公园开心大笑第一张",
      scene_tags_json: JSON.stringify(["公园"]),
    },
    {
      photo_id: "B2/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "people",
      category_probs_json: JSON.stringify({ people: 0.98 }),
      blur_prob: 0.03,
      qual_score: 3.1,
      triage_at: 1735341000,
      caption_zh: "{{p:1}} 公园侧脸微笑第二张",
      scene_tags_json: JSON.stringify(["公园"]),
    },
    {
      photo_id: "B3/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "people",
      category_probs_json: JSON.stringify({ people: 0.97 }),
      blur_prob: 0.72,
      qual_score: 1.2,
      triage_at: 1735341000,
      caption_zh: "连拍手抖糊片第三张独有词",
      scene_tags_json: JSON.stringify(["糊片"]),
    },
    {
      photo_id: "FOOD/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "food",
      category_probs_json: JSON.stringify({ food: 0.96 }),
      blur_prob: 0.02,
      qual_score: 2.5,
      triage_at: 1735341000,
      caption_zh: "拉面打卡照专属词",
      scene_tags_json: JSON.stringify(["美食"]),
    },
    {
      photo_id: "ONLY_DOC/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "document",
      category_probs_json: JSON.stringify({ document: 0.99 }),
      blur_prob: 0.01,
      qual_score: 2.8,
      triage_at: 1735341000,
      caption_zh: "医院检查报告",
      scene_tags_json: JSON.stringify(["文档"]),
    },
    {
      photo_id: "ONLY_FAV/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "people",
      category_probs_json: JSON.stringify({ people: 0.99 }),
      blur_prob: 0.01,
      qual_score: 3.8,
      triage_at: 1735341000,
      caption_zh: "红心收藏全家福",
      scene_tags_json: JSON.stringify(["全家福"]),
    },
    {
      photo_id: "ONLY_EDITED/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "scenery",
      category_probs_json: JSON.stringify({ scenery: 0.95 }),
      blur_prob: 0.01,
      qual_score: 3.4,
      triage_at: 1735341000,
      caption_zh: "已修图风景",
      scene_tags_json: JSON.stringify(["风景"]),
    },
    {
      photo_id: "ONLY_NODELETE/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "scenery",
      category_probs_json: JSON.stringify({ scenery: 0.95 }),
      blur_prob: 0.01,
      qual_score: 3.2,
      triage_at: 1735341000,
      caption_zh: "只读共享图",
      scene_tags_json: JSON.stringify(["共享"]),
    },
    {
      photo_id: "ONLY_PROTECTED/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "scenery",
      category_probs_json: JSON.stringify({ scenery: 0.95 }),
      blur_prob: 0.01,
      qual_score: 3.3,
      triage_at: 1735341000,
      caption_zh: "显式受保护照片",
      scene_tags_json: JSON.stringify(["纪念"]),
    },
    {
      photo_id: "OTHERDAY/L0/001",
      triage_model: "gemini-decision-2",
      triage_prompt_ver: "v3",
      effective_category: "food",
      category_probs_json: JSON.stringify({ food: 0.92 }),
      blur_prob: 0.02,
      qual_score: 2.7,
      triage_at: 1735340000,
      caption_zh: "前一天咖啡",
      scene_tags_json: JSON.stringify(["咖啡"]),
    },
  ],
  photo_faces: [
    {
      id: 101,
      photo_id: "B1/L0/001",
      person_id: 1,
      bbox_x: 0.35,
      bbox_y: 0.25,
      bbox_w: 0.18,
      bbox_h: 0.24,
      capture_quality: 0.92,
    },
  ],
  scenes: [
    {
      id: "scene-m5-0",
      day_key: "2026-12-20",
      seq_index: 0,
      start_ts: 1797730000,
      end_ts: 1797730004,
      place_label: "朝阳区亲子公园",
      scene_title: "{{p:1}} 公园连拍",
      story_snippet: "草坪边连续抓拍 3 张。",
      cover_photo_id: "B1/L0/001",
      photo_count: 3,
      photo_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
    },
  ],
  burst_clusters: [
    {
      id: "cluster-m5-1",
      day_key: "2026-12-20",
      scene_id: "scene-m5-0",
      kind: "people_burst",
      start_ts: 1797730000,
      span_sec: 4,
      photo_count: 3,
      distinct_multi: 0.72,
      recommended_keep_count: 2,
      winner_photo_id: "B1/L0/001",
      winner_confidence: 0.88,
      stage2_model: "gemini-decision-2",
      cluster_status: "pending",
      updated_at: 1735341000,
      members: [
        {
          photo_id: "B1/L0/001",
          rank_order: 1,
          choice_prob: 0.58,
          sharp_score: 0.95,
          expr_score: 0.92,
          recommended_keep: 1,
        },
        {
          photo_id: "B2/L0/001",
          rank_order: 2,
          choice_prob: 0.36,
          sharp_score: 0.89,
          expr_score: 0.85,
          recommended_keep: 1,
        },
        {
          photo_id: "B3/L0/001",
          rank_order: 3,
          choice_prob: 0.06,
          sharp_score: 0.21,
          expr_score: 0.4,
          recommended_keep: 0,
        },
      ],
    },
    {
      id: "cluster-all-protected",
      day_key: "2026-12-20",
      scene_id: null,
      kind: "people_burst",
      start_ts: 1797738000,
      span_sec: 2,
      photo_count: 2,
      distinct_multi: 0.5,
      recommended_keep_count: 2,
      winner_photo_id: "ONLY_FAV/L0/001",
      winner_confidence: 0.9,
      stage2_model: "gemini-decision-2",
      cluster_status: "pending",
      updated_at: 1735341000,
      members: [
        { photo_id: "ONLY_FAV/L0/001", rank_order: 1, recommended_keep: 1 },
        { photo_id: "ONLY_PROTECTED/L0/001", rank_order: 2, recommended_keep: 1 },
      ],
    },
  ],
  triage_decisions: [
    {
      photo_id: "ONLY_PROTECTED/L0/001",
      decision: "protected",
      decided_by: "ai",
      decided_at: 1735341000,
    },
    { photo_id: "B1/L0/001", decision: "keep", decided_by: "ai", decided_at: 1735341000 },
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

  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xd9]);
  for (const key of [
    "thumbs/512/m5-b3.jpg",
    "previews/1024/m5-b3.jpg",
    "thumbs/512/m5-food.jpg",
    "previews/1024/m5-food.jpg",
  ]) {
    await media.put(key, jpeg, { httpMetadata: { contentType: "image/jpeg" } });
  }

  const res = await worker.fetch(bridgeReq("POST", "/api/bridge/ingest", SEED_PAYLOAD), makeEnv());
  expect(res.status).toBe(200);

  const regRes = await worker.fetch(
    bridgeReq("PUT", "/api/bridge/register", {
      device_id: TEST_DEVICE_ID,
      bridge_url: "https://picky-bridge.dev.hexly.ai",
      bridge_secret: TEST_BRIDGE_SECRET,
      library_id: TEST_LIBRARY_ID,
    }),
    makeEnv(),
  );
  expect(regRes.status).toBe(200);
});

afterAll(async () => {
  if (mf) {
    await mf.dispose();
    mf = null;
  }
});

describe("M5 Darkroom Curation Queue, Fail-Closed Protection, and Cross-Device Delete Queue", () => {
  it("scopes curation summary by ?day=, exposes decisionVersion, orders pending topics first, and protects all 5 isolated protection attributes", async () => {
    const env = makeEnv();

    const day20Res = await worker.fetch(userReq("GET", "/api/curation/queue?day=2026-12-20"), env);
    expect(day20Res.status).toBe(200);
    const day20 = (await day20Res.json()) as {
      clusters: Array<{
        id: string;
        sceneTitle: string | null;
        members: Array<{ photo: { localId: string; decisionVersion: number; faces?: unknown[] } }>;
      }>;
      topics: {
        food: Array<{ localId: string; decisionVersion: number }>;
        protectedDocs: Array<{ localId: string }>;
      };
      summary: {
        pendingClusterCount: number;
        protectedCount: number;
        foodCount: number;
      };
    };
    expect(day20.summary.pendingClusterCount).toBe(2);
    expect(day20.summary.foodCount).toBe(1);
    expect(day20.summary.protectedCount).toBe(5);
    // B1 received an AI triage_decision during ingest -> version 2 (P1-5); B2 had none -> version 1!
    expect(day20.clusters[0]?.members[0]?.photo.decisionVersion).toBe(2);
    expect(day20.clusters[0]?.members[1]?.photo.decisionVersion).toBe(1);

    const day19Res = await worker.fetch(userReq("GET", "/api/curation/queue?day=2026-12-19"), env);
    const day19 = (await day19Res.json()) as {
      summary: { pendingClusterCount: number; protectedCount: number; foodCount: number };
    };
    expect(day19.summary.pendingClusterCount).toBe(0);
    expect(day19.summary.protectedCount).toBe(0);
    expect(day19.summary.foodCount).toBe(1);

    // P1-2: Omitting expected_version MUST fail validation (400) — zero server CAS bypass path!
    const missingVerRes = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        decisions: [{ photo_id: "B2/L0/001", decision: "keep" }],
      }),
      env,
    );
    expect(missingVerRes.status).toBe(400);

    // Every single isolated protection attribute individually rejects stage_delete with 409!
    for (const protectedId of [
      "ONLY_FAV/L0/001",
      "ONLY_EDITED/L0/001",
      "ONLY_NODELETE/L0/001",
      "ONLY_DOC/L0/001",
      "ONLY_PROTECTED/L0/001",
    ]) {
      const rejectRes = await worker.fetch(
        userReq("POST", "/api/triage/decisions", {
          decisions: [
            {
              photo_id: protectedId,
              decision: "stage_delete",
              expected_version: protectedId === "ONLY_PROTECTED/L0/001" ? 2 : 1,
            },
          ],
        }),
        env,
      );
      expect(rejectRes.status).toBe(409);
    }

    // P0-2: decision='protected' CANNOT be overwritten by keep OR pending either!
    for (const nextDec of ["keep", "pending"] as const) {
      const overwriteRes = await worker.fetch(
        userReq("POST", "/api/triage/decisions", {
          decisions: [
            { photo_id: "ONLY_PROTECTED/L0/001", decision: nextDec, expected_version: 2 },
          ],
        }),
        env,
      );
      expect(overwriteRes.status).toBe(409);
    }

    // All-protected cluster resolves cleanly via decisions: [] without mutating decision='protected'
    const allProtRes = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        cluster_id: "cluster-all-protected",
        cluster_status: "resolved",
        decisions: [],
      }),
      env,
    );
    expect(allProtRes.status).toBe(200);
    const protRow = await db
      .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'ONLY_PROTECTED/L0/001'")
      .first<{ decision: string }>();
    expect(protRow?.decision).toBe("protected");

    // Non-protected cluster CANNOT resolve via decisions: [] (rejected 400 INCOMPLETE_CLUSTER_DECISIONS)
    const nonProtEmptyRes = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        cluster_id: "cluster-m5-1",
        cluster_status: "resolved",
        decisions: [],
      }),
      env,
    );
    expect(nonProtEmptyRes.status).toBe(400);
  });

  it("enforces atomic all-or-nothing triage batches (P1-6) and CAS undo restoring original decided_by='ai' (P2-11)", async () => {
    // Inject a concurrent favorite right before db.batch() executes in POST /api/triage/decisions!
    let injectedRace = false;
    const racingDb = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!injectedRace) {
          injectedRace = true;
          await db.prepare("UPDATE photos SET is_favorite = 1 WHERE local_id = 'B3/L0/001'").run();
        }
        return db.batch(stmts);
      },
    } as unknown as D1Database;

    const raceRes = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        cluster_id: "cluster-m5-1",
        cluster_status: "resolved",
        decisions: [
          { photo_id: "B1/L0/001", decision: "keep", expected_version: 2 },
          { photo_id: "B2/L0/001", decision: "stage_delete", expected_version: 1 },
          { photo_id: "B3/L0/001", decision: "stage_delete", expected_version: 1 },
        ],
      }),
      makeEnv(racingDb),
    );
    expect(raceRes.status).toBe(409);

    // ZERO partial commits: B2 must NOT be staged, cluster stays pending, day stays unstarted!
    const b2Dec = await db
      .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'B2/L0/001'")
      .first<{ decision: string }>();
    const clusterRow = await db
      .prepare("SELECT cluster_status FROM burst_clusters WHERE id = 'cluster-m5-1'")
      .first<{ cluster_status: string }>();
    expect(b2Dec).toBeNull();
    expect(clusterRow?.cluster_status).toBe("pending");

    // Reset B3 favorite and perform clean resolve + CAS undo restoring decided_by='ai'
    await db.prepare("UPDATE photos SET is_favorite = 0 WHERE local_id = 'B3/L0/001'").run();
    const env = makeEnv();
    const resolveRes = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        cluster_id: "cluster-m5-1",
        cluster_status: "resolved",
        decisions: [
          { photo_id: "B1/L0/001", decision: "keep", expected_version: 2 },
          { photo_id: "B2/L0/001", decision: "keep", expected_version: 1 },
          { photo_id: "B3/L0/001", decision: "stage_delete", expected_version: 1 },
        ],
      }),
      env,
    );
    expect(resolveRes.status).toBe(200);
    const resolved = (await resolveRes.json()) as { versions: Record<string, number> };
    expect(resolved.versions["B1/L0/001"]).toBe(3);
    expect(resolved.versions["B2/L0/001"]).toBe(2);

    // Simulate cross-device edit on B2 -> bumps B2 version to 3
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [{ photo_id: "B2/L0/001", decision: "stage_delete", expected_version: 2 }],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Stale CAS undo expecting version 2 on B2 MUST reject 409 without reverting B1 or B3!
    const staleUndo = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        cluster_id: "cluster-m5-1",
        cluster_status: "pending",
        decisions: [
          {
            photo_id: "B1/L0/001",
            decision: "keep",
            expected_version: 3,
            restore_decided_by: "ai",
          },
          {
            photo_id: "B2/L0/001",
            decision: "pending",
            expected_version: 2,
            restore_decided_by: "ai",
          },
        ],
      }),
      env,
    );
    expect(staleUndo.status).toBe(409);

    // Valid CAS undo with fresh version 3 on B1 restores decided_by = 'ai'!
    const validUndo = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        decisions: [
          {
            photo_id: "B1/L0/001",
            decision: "keep",
            expected_version: 3,
            restore_decided_by: "ai",
          },
        ],
      }),
      env,
    );
    expect(validUndo.status).toBe(200);
    const b1AfterUndo = await db
      .prepare("SELECT decision, decided_by FROM triage_decisions WHERE photo_id = 'B1/L0/001'")
      .first<{ decision: string; decided_by: string }>();
    expect(b1AfterUndo).toEqual({ decision: "keep", decided_by: "ai" });
  });

  it("persists user favorite protection across future Bridge ingest (P1-9) and enforces atomic lock on unfavorite", async () => {
    const env = makeEnv();

    // Stage FOOD then favorite it in Picky
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [{ photo_id: "FOOD/L0/001", decision: "stage_delete", expected_version: 1 }],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // P2-4: Omitting expected_version on favorite toggle MUST fail 400; stale version MUST fail 409!
    expect(
      (
        await worker.fetch(
          userReq("PATCH", "/api/photos/FOOD%2FL0%2F001/favorite", { is_favorite: true }),
          env,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await worker.fetch(
          userReq("PATCH", "/api/photos/FOOD%2FL0%2F001/favorite", {
            is_favorite: true,
            expected_version: 1,
          }),
          env,
        )
      ).status,
    ).toBe(409);

    const favOn = await worker.fetch(
      userReq("PATCH", "/api/photos/FOOD%2FL0%2F001/favorite", {
        is_favorite: true,
        expected_version: 2,
      }),
      env,
    );
    expect(favOn.status).toBe(200);

    // Bridge re-ingests FOOD with is_favorite: 0 (Apple Photos didn't change) -> MUST remain protected!
    const reIngest = await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        library_id: TEST_LIBRARY_ID,
        photos: [
          {
            local_id: "FOOD/L0/001",
            asset_hash: "hash-m5-food",
            filename: "IMG_5010.JPG",
            uti: "public.jpeg",
            orig_bytes: 2_000_000,
            creation_ts: 1797734000,
            day_key: "2026-12-20",
            month_day: "12-20",
            pixel_width: 3024,
            pixel_height: 4032,
            adjustments_state: 0,
            can_delete: 1,
            is_favorite: 0,
            cloud_sync_tier: "hd_preview",
            r2_thumb_key: "thumbs/512/m5-food.jpg",
            r2_preview_key: "previews/1024/m5-food.jpg",
            synced_at: 1735349999,
          },
        ],
      }),
      env,
    );
    expect(reIngest.status).toBe(200);

    const foodRow = await db
      .prepare("SELECT is_favorite FROM photos WHERE local_id = 'FOOD/L0/001'")
      .first<{ is_favorite: number }>();
    expect(foodRow?.is_favorite).toBe(1);

    // Attempting to stage_delete FOOD still fails closed with 409!
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [{ photo_id: "FOOD/L0/001", decision: "stage_delete", expected_version: 3 }],
          }),
          env,
        )
      ).status,
    ).toBe(409);

    // Unfavorite removes override; locking in active delete job blocks BOTH favorite and unfavorite atomically
    expect(
      (
        await worker.fetch(
          userReq("PATCH", "/api/photos/FOOD%2FL0%2F001/favorite", {
            is_favorite: false,
            expected_version: 3,
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [{ photo_id: "FOOD/L0/001", decision: "stage_delete", expected_version: 4 }],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (await worker.fetch(userReq("POST", "/api/delete-jobs", { photo_ids: ["FOOD/L0/001"] }), env))
        .status,
    ).toBe(201);

    expect(
      (
        await worker.fetch(
          userReq("PATCH", "/api/photos/FOOD%2FL0%2F001/favorite", {
            is_favorite: false,
            expected_version: 5,
          }),
          env,
        )
      ).status,
    ).toBe(409);
  });

  it("requires explicit photo_ids (P1-4), leaves zero partial job on concurrent creation race (P1-5), enforces claim channels & execution_token (P0-1/P1-7), and prevents duplicate complete side effects (P0-3)", async () => {
    const env = makeEnv();

    // Stage B3 and FOOD
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "B3/L0/001", decision: "stage_delete", expected_version: 1 },
              { photo_id: "FOOD/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // P1-4: empty {} or photo_ids: [] MUST be rejected with 400!
    expect((await worker.fetch(userReq("POST", "/api/delete-jobs", {}), env)).status).toBe(400);
    expect(
      (await worker.fetch(userReq("POST", "/api/delete-jobs", { photo_ids: [] }), env)).status,
    ).toBe(400);

    // P1-5: concurrent protection right before create db.batch() -> 409 & ZERO rows in delete_jobs!
    let injectedCreateRace = false;
    const racingCreateDb = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!injectedCreateRace) {
          injectedCreateRace = true;
          await db
            .prepare("UPDATE photos SET adjustments_state = 1 WHERE local_id = 'FOOD/L0/001'")
            .run();
        }
        return db.batch(stmts);
      },
    } as unknown as D1Database;

    const raceCreateRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["B3/L0/001", "FOOD/L0/001"] }),
      makeEnv(racingCreateDb),
    );
    expect(raceCreateRes.status).toBe(409);
    const jobsAfterRace = await db
      .prepare("SELECT COUNT(*) AS cnt FROM delete_jobs")
      .first<{ cnt: number }>();
    const lockedAfterRace = await db
      .prepare("SELECT COUNT(*) AS cnt FROM triage_decisions WHERE delete_job_id IS NOT NULL")
      .first<{ cnt: number }>();
    expect(jobsAfterRace?.cnt).toBe(0);
    expect(lockedAfterRace?.cnt).toBe(0);

    // Reset FOOD adjustments and create clean explicit job
    await db
      .prepare("UPDATE photos SET adjustments_state = 0 WHERE local_id = 'FOOD/L0/001'")
      .run();
    const createRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["B3/L0/001", "FOOD/L0/001"] }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { job: { id: number; photoIds: string[] } };

    // P1-7: cannot complete a queued job before claiming it!
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
            execution_token: "12345678-1234-1234-1234-123456789012",
            execution_nonce: "12345678-nonce",
            device_id: TEST_DEVICE_ID,
            executed_at_ms: Date.now(),
            completion_proof: "0123456789abcdef0123456789abcdef",
            status: "completed",
            deleted_ids: ["B3/L0/001"],
            skipped_ids: ["FOOD/L0/001"],
          }),
          env,
        )
      ).status,
    ).toBe(409);

    // P0-1: User direct execution claims via /api/delete-jobs/:id/claim -> gets executionToken
    const claimRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${created.job.id}/claim`),
      env,
    );
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as {
      executionToken: string;
      photoIds: string[];
      protectedIds: string[];
    };
    expect(claimed.photoIds.sort()).toEqual(["B3/L0/001", "FOOD/L0/001"]);

    // P0-2: Calling /complete BEFORE Bridge consume-grant MUST reject with 409 NOT_EXECUTING!
    const preConsumeComplete = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
        execution_token: claimed.executionToken,
        execution_nonce: "fake-nonce-before-consume",
        device_id: TEST_DEVICE_ID,
        executed_at_ms: Date.now(),
        completion_proof: "0123456789abcdef0123456789abcdef",
        status: "completed",
        deleted_ids: ["B3/L0/001"],
        skipped_ids: ["FOOD/L0/001"],
      }),
      env,
    );
    expect(preConsumeComplete.status).toBe(409);
    expect(((await preConsumeComplete.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_EXECUTING",
    );

    // Consume grant online as Bridge -> binds device + library + executionNonce, flips phase='executing'
    const consumeRes = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${created.job.id}/consume-grant`, {
        protocol_version: 3,
        execution_token: claimed.executionToken,
        device_id: TEST_DEVICE_ID,
        library_id: TEST_LIBRARY_ID,
        local_ids: claimed.photoIds,
        protected_ids: claimed.protectedIds,
      }),
      env,
    );
    expect(consumeRes.status).toBe(200);
    const consumed = (await consumeRes.json()) as {
      approved: boolean;
      protocolVersion: number;
      executionNonce: string;
    };
    expect(consumed.approved).toBe(true);
    expect(consumed.protocolVersion).toBe(3);

    const execAtMs = Date.now();
    const winnerProof = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: created.job.id,
        executionToken: claimed.executionToken,
        executionNonce: consumed.executionNonce,
        status: "completed",
        executedAtMs: execAtMs,
        deletedIds: ["B3/L0/001"],
        skippedIds: ["FOOD/L0/001"],
      },
      TEST_BRIDGE_SECRET,
    );
    const loserProof = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: created.job.id,
        executionToken: claimed.executionToken,
        executionNonce: consumed.executionNonce,
        status: "completed",
        executedAtMs: execAtMs,
        deletedIds: ["FOOD/L0/001"],
        skippedIds: ["B3/L0/001"],
      },
      TEST_BRIDGE_SECRET,
    );

    // Bridge CANNOT complete a user_direct-claimed job (403 CHANNEL_MISMATCH)
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", `/api/bridge/delete-jobs/${created.job.id}/complete`, {
            execution_token: claimed.executionToken,
            execution_nonce: consumed.executionNonce,
            device_id: TEST_DEVICE_ID,
            executed_at_ms: execAtMs,
            completion_proof: winnerProof,
            status: "completed",
            deleted_ids: ["B3/L0/001"],
            skipped_ids: ["FOOD/L0/001"],
          }),
          env,
        )
      ).status,
    ).toBe(403);

    // Forged completion_proof -> 403 INVALID_COMPLETION_PROOF
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
            execution_token: claimed.executionToken,
            execution_nonce: consumed.executionNonce,
            device_id: TEST_DEVICE_ID,
            executed_at_ms: execAtMs,
            completion_proof: "forged-proof-signature-1234567890",
            status: "completed",
            deleted_ids: ["B3/L0/001"],
            skipped_ids: ["FOOD/L0/001"],
          }),
          env,
        )
      ).status,
    ).toBe(403);

    // Wrong execution_token -> 409
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
            execution_token: "wrong-token-value-123456",
            execution_nonce: consumed.executionNonce,
            device_id: TEST_DEVICE_ID,
            executed_at_ms: execAtMs,
            completion_proof: winnerProof,
            status: "completed",
            deleted_ids: ["B3/L0/001"],
            skipped_ids: ["FOOD/L0/001"],
          }),
          env,
        )
      ).status,
    ).toBe(409);

    // Missing skipped_ids or incomplete coverage -> 400
    const missingSkippedProof = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: created.job.id,
        executionToken: claimed.executionToken,
        executionNonce: consumed.executionNonce,
        status: "completed",
        executedAtMs: execAtMs,
        deletedIds: ["B3/L0/001"],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
            execution_token: claimed.executionToken,
            execution_nonce: consumed.executionNonce,
            device_id: TEST_DEVICE_ID,
            executed_at_ms: execAtMs,
            completion_proof: missingSkippedProof,
            status: "completed",
            deleted_ids: ["B3/L0/001"],
          }),
          env,
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
            execution_token: claimed.executionToken,
            execution_nonce: consumed.executionNonce,
            device_id: TEST_DEVICE_ID,
            executed_at_ms: execAtMs,
            completion_proof: missingSkippedProof,
            status: "completed",
            deleted_ids: ["B3/L0/001"],
            skipped_ids: [],
          }),
          env,
        )
      ).status,
    ).toBe(400);

    // P0-3 REGRESSION TEST: Concurrent duplicate completion receipts!
    let ranWinner = false;
    const racingCompleteDb = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!ranWinner) {
          ranWinner = true;
          const winnerRes = await worker.fetch(
            userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
              execution_token: claimed.executionToken,
              execution_nonce: consumed.executionNonce,
              device_id: TEST_DEVICE_ID,
              executed_at_ms: execAtMs,
              completion_proof: winnerProof,
              status: "completed",
              deleted_ids: ["B3/L0/001"],
              skipped_ids: ["FOOD/L0/001"],
            }),
            env,
          );
          expect(winnerRes.status).toBe(200);
        }
        return db.batch(stmts);
      },
    } as unknown as D1Database;

    const loserRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${created.job.id}/complete`, {
        execution_token: claimed.executionToken,
        execution_nonce: consumed.executionNonce,
        device_id: TEST_DEVICE_ID,
        executed_at_ms: execAtMs,
        completion_proof: loserProof,
        status: "completed",
        deleted_ids: ["FOOD/L0/001"],
        skipped_ids: ["B3/L0/001"],
      }),
      makeEnv(racingCompleteDb),
    );
    expect(loserRes.status).toBe(409);

    // Direct SQL & R2 assertions (P0-3 + P3-19):
    const b3Photo = await db
      .prepare("SELECT asset_status, r2_thumb_key FROM photos WHERE local_id = 'B3/L0/001'")
      .first<{ asset_status: string; r2_thumb_key: string | null }>();
    const foodPhoto = await db
      .prepare("SELECT asset_status, r2_thumb_key FROM photos WHERE local_id = 'FOOD/L0/001'")
      .first<{ asset_status: string; r2_thumb_key: string | null }>();
    expect(b3Photo).toEqual({ asset_status: "deleted", r2_thumb_key: null });
    expect(foodPhoto).toEqual({ asset_status: "active", r2_thumb_key: "thumbs/512/m5-food.jpg" });

    // B3 R2 objects purged; FOOD R2 objects untouched!
    expect(await media.head("thumbs/512/m5-b3.jpg")).toBeNull();
    expect(await media.head("previews/1024/m5-b3.jpg")).toBeNull();
    expect(await media.head("thumbs/512/m5-food.jpg")).not.toBeNull();
    expect(await media.head("previews/1024/m5-food.jpg")).not.toBeNull();

    // Direct SQL check on BOTH FTS tables, fts_dirty_photos, and r2_purge_queue!
    const b3Fts = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE photo_id = 'B3/L0/001'")
      .first();
    const b3ExtFts = await db
      .prepare("SELECT photo_id FROM memory_fts_external WHERE photo_id = 'B3/L0/001'")
      .first();
    const foodFts = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE photo_id = 'FOOD/L0/001'")
      .first<{ photo_id: string }>();
    const foodExtFts = await db
      .prepare("SELECT photo_id FROM memory_fts_external WHERE photo_id = 'FOOD/L0/001'")
      .first<{ photo_id: string }>();
    const dirtyRemaining = await db
      .prepare("SELECT COUNT(*) AS cnt FROM fts_dirty_photos")
      .first<{ cnt: number }>();
    const pendingPurge = await db
      .prepare("SELECT COUNT(*) AS cnt FROM r2_purge_queue WHERE purged_at IS NULL")
      .first<{ cnt: number }>();

    expect(b3Fts).toBeNull();
    expect(b3ExtFts).toBeNull();
    expect(foodFts?.photo_id).toBe("FOOD/L0/001");
    expect(foodExtFts?.photo_id).toBe("FOOD/L0/001");
    expect(dirtyRemaining?.cnt).toBe(0);
    expect(pendingPurge?.cnt).toBe(0);
  });

  it("handles >100 photo IDs without D1 parameter overflow, keeps all active jobs visible past 30 history rows, and detaches newly protected photos on claim", async () => {
    const env = makeEnv();
    const now = 1735350000;
    const bulkIds: string[] = [];

    // Seed 115 active staged photos directly via SQL for >100 param stress test (P3-19)
    const seedStmts: D1PreparedStatement[] = [];
    for (let i = 0; i < 115; i += 1) {
      const id = `BULK_${String(i).padStart(3, "0")}/L0/001`;
      bulkIds.push(id);
      seedStmts.push(
        db
          .prepare(
            `INSERT INTO photos (local_id, asset_hash, filename, orig_bytes, creation_ts, day_key, month_day, pixel_width, pixel_height, synced_at)
             VALUES (?, ?, ?, 1000000, ?, '2026-12-20', '12-20', 1000, 1000, ?)`,
          )
          .bind(id, `hash-bulk-${i}`, `IMG_B${i}.JPG`, now + i, now),
        db
          .prepare(
            "INSERT INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES (?, ?, ?)",
          )
          .bind(id, TEST_LIBRARY_ID, now),
        db
          .prepare(
            "INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at) VALUES (?, 'stage_delete', 'user', ?)",
          )
          .bind(id, now),
      );
    }
    for (let k = 0; k < seedStmts.length; k += 80) {
      await db.batch(seedStmts.slice(k, k + 80));
    }

    // Create 115-photo delete job FIRST (older ID), THEN insert 35 NEWER historical cancelled jobs
    // to prove older active jobs are never hidden past the 30-row history window!
    const createRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: bulkIds }),
      env,
    );
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { job: { id: number; photoCount: number } };
    expect(created.job.photoCount).toBe(115);

    const historyStmts: D1PreparedStatement[] = [];
    for (let j = 0; j < 35; j += 1) {
      historyStmts.push(
        db
          .prepare(
            "INSERT INTO delete_jobs (requested_at, requested_by, status, photo_count, estimated_bytes, executed_at) VALUES (?, 'test@example.test', 'cancelled', 1, 1000, ?)",
          )
          .bind(now + 100 + j, now + 100 + j),
      );
    }
    await db.batch(historyStmts);

    // Mark photo #0 favorite via direct DB (simulating Bridge sync before claim) -> claim must auto-detach it!
    await db.prepare("UPDATE photos SET is_favorite = 1 WHERE local_id = 'BULK_000/L0/001'").run();

    // GET /api/staging still lists our OLDER active job even with 35 NEWER history jobs,
    // and excludes the protected photo from executable/locked summary!
    const stagingRes = await worker.fetch(userReq("GET", "/api/staging"), env);
    expect(stagingRes.status).toBe(200);
    const staging = (await stagingRes.json()) as {
      deleteJobs: Array<{ id: number; status: string }>;
      summary: { lockedInJobCount: number; protectedStagedCount: number };
      pagination: { activeJobCount: number; hasMoreHistory: boolean };
    };
    expect(staging.deleteJobs[0]?.id).toBe(created.job.id);
    expect(staging.deleteJobs[0]?.status).toBe("queued");
    expect(staging.pagination.activeJobCount).toBe(1);
    expect(staging.pagination.hasMoreHistory).toBe(true);
    expect(staging.summary.protectedStagedCount).toBe(1);
    expect(staging.summary.lockedInJobCount).toBe(114);

    // Claim via Bridge -> BULK_000 is auto-detached & protected, returning 114 photoIds!
    // P3-3: protectedIds is scoped strictly to the claimed photoIds (does NOT dump whole library)!
    const claimRes = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${created.job.id}/claim`),
      env,
    );
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as {
      executionToken: string;
      photoIds: string[];
      protectedIds: string[];
    };
    expect(claimed.photoIds).toHaveLength(114);
    expect(claimed.photoIds).not.toContain("BULK_000/L0/001");
    expect(claimed.protectedIds).toEqual([]);
    expect(claimed.protectedIds).not.toContain("ONLY_DOC/L0/001");

    // Consume grant & complete all 114 photos cleanly under Protocol v3!
    const bulkConsume = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${created.job.id}/consume-grant`, {
          protocol_version: 3,
          execution_token: claimed.executionToken,
          device_id: TEST_DEVICE_ID,
          library_id: TEST_LIBRARY_ID,
          local_ids: claimed.photoIds,
          protected_ids: claimed.protectedIds,
        }),
        env,
      )
    ).json()) as { executionNonce: string };
    const bulkExecAtMs = Date.now();
    const bulkProof = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: created.job.id,
        executionToken: claimed.executionToken,
        executionNonce: bulkConsume.executionNonce,
        status: "completed",
        executedAtMs: bulkExecAtMs,
        deletedIds: claimed.photoIds,
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );

    const completeRes = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${created.job.id}/complete`, {
        execution_token: claimed.executionToken,
        execution_nonce: bulkConsume.executionNonce,
        device_id: TEST_DEVICE_ID,
        executed_at_ms: bulkExecAtMs,
        completion_proof: bulkProof,
        status: "completed",
        deleted_ids: claimed.photoIds,
        skipped_ids: [],
      }),
      env,
    );
    expect(completeRes.status).toBe(200);
    const completed = (await completeRes.json()) as { deletedCount: number };
    expect(completed.deletedCount).toBe(114);

    // Replaying exact same finalized receipt returns explicit ALREADY_FINALIZED (P1-3)
    const replayRes = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${created.job.id}/complete`, {
        execution_token: claimed.executionToken,
        execution_nonce: bulkConsume.executionNonce,
        device_id: TEST_DEVICE_ID,
        executed_at_ms: bulkExecAtMs,
        completion_proof: bulkProof,
        status: "completed",
        deleted_ids: claimed.photoIds,
        skipped_ids: [],
      }),
      env,
    );
    expect(replayRes.status).toBe(409);
    const replayJson = (await replayRes.json()) as { error: { code: string } };
    expect(replayJson.error.code).toBe("ALREADY_FINALIZED");
  });

  it("enforces Round 2/3/4 Protocol v2 invariants (device binding, library identity, phase-partitioned reconcile, stale R2 ingest, and cluster reconcile day recalc)", async () => {
    const env = makeEnv();

    // Register a second Bridge device mac-B to test P1-1 cross-device reconcile rejection!
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-b-other",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: "fedcba9876543210fedcba9876543210fedcba98",
            library_id: "LIB-OTHER-MAC/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);
    // Keep TEST_DEVICE_ID most recently seen for claim grants
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: TEST_DEVICE_ID,
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: TEST_LIBRARY_ID,
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // P2-2: Partial cluster decision (only 1 of 3 editable members) MUST be rejected with 400!
    const partialClusterRes = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        cluster_id: "cluster-m5-1",
        cluster_status: "resolved",
        decisions: [{ photo_id: "B1/L0/001", decision: "keep", expected_version: 2 }],
      }),
      env,
    );
    expect(partialClusterRes.status).toBe(400);

    // P0-1: User stages FOOD and creates queued delete job -> Bridge ingest sends decision='protected'
    // -> overrides user stage_delete, persists explicit_protected=1, detaches from queued job,
    // and claim auto-cancels when 0 unprotected photos remain!
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [{ photo_id: "FOOD/L0/001", decision: "stage_delete", expected_version: 1 }],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const jobFoodRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["FOOD/L0/001"] }),
      env,
    );
    expect(jobFoodRes.status).toBe(201);
    const jobFood = ((await jobFoodRes.json()) as { job: { id: number } }).job;

    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            triage_decisions: [
              {
                photo_id: "FOOD/L0/001",
                decision: "protected",
                decided_by: "ai",
                decided_at: 1735349000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    const claimAutoCancel = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobFood.id}/claim`, {
        claim_idempotency_key: "claim-key-autocancel-1",
      }),
      env,
    );
    expect(claimAutoCancel.status).toBe(409);
    const cancelledJobRow = await db
      .prepare("SELECT status FROM delete_jobs WHERE id = ?")
      .bind(jobFood.id)
      .first<{ status: string }>();
    expect(cancelledJobRow?.status).toBe("cancelled");

    // Subsequent ordinary AI decision cannot clear explicit protection!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            triage_decisions: [
              {
                photo_id: "FOOD/L0/001",
                decision: "stage_delete",
                decided_by: "ai",
                decided_at: 1735399999,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const foodDecAfterAi = await db
      .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'FOOD/L0/001'")
      .first<{ decision: string }>();
    expect(foodDecAfterAi?.decision).toBe("protected");

    // P0-2 monotonic triage_at: older AI analysis MUST NOT overwrite newer document classification!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            photo_ai_analysis: [
              {
                photo_id: "ONLY_DOC/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v2",
                effective_category: "scenery",
                category_probs_json: JSON.stringify({ scenery: 0.9 }),
                blur_prob: 0.01,
                qual_score: 3.0,
                triage_at: 1735340000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const docCat = await db
      .prepare(
        "SELECT effective_category FROM photo_ai_analysis WHERE photo_id = 'ONLY_DOC/L0/001'",
      )
      .first<{ effective_category: string }>();
    expect(docCat?.effective_category).toBe("document");

    // P1-5: Same triage_at conflict MUST preserve document protection (never let scenery overwrite document at equal timestamp)!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            photo_ai_analysis: [
              {
                photo_id: "ONLY_DOC/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3-tie",
                effective_category: "scenery",
                category_probs_json: JSON.stringify({ scenery: 0.91 }),
                blur_prob: 0.01,
                qual_score: 3.1,
                triage_at: 1735341000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const docCatTie = await db
      .prepare(
        "SELECT effective_category FROM photo_ai_analysis WHERE photo_id = 'ONLY_DOC/L0/001'",
      )
      .first<{ effective_category: string }>();
    expect(docCatTie?.effective_category).toBe("document");

    // P2-4: missing photo cannot be staged
    await db
      .prepare("UPDATE photos SET asset_status = 'missing' WHERE local_id = 'OTHERDAY/L0/001'")
      .run();
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "OTHERDAY/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(404);

    // Concurrent cancel vs claim + double claim + failed vs completed race tests:
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [{ photo_id: "B3/L0/001", decision: "stage_delete", expected_version: 1 }],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const jobRaceCreate = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["B3/L0/001"] }),
      env,
    );
    const jobRace = ((await jobRaceCreate.json()) as { job: { id: number } }).job;

    // Simulate cancel committing right before claim's db.batch() -> claim MUST return 409!
    let ranCancelFirst = false;
    const cancelBeatsClaimDb = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!ranCancelFirst) {
          ranCancelFirst = true;
          const cancelRes = await worker.fetch(
            userReq("POST", `/api/delete-jobs/${jobRace.id}/cancel`),
            env,
          );
          expect(cancelRes.status).toBe(200);
        }
        return db.batch(stmts);
      },
    } as unknown as D1Database;
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobRace.id}/claim`, {
            claim_idempotency_key: "race-cancel-vs-claim-1",
          }),
          makeEnv(cancelBeatsClaimDb),
        )
      ).status,
    ).toBe(409);

    // Recreate job -> test failed vs completed race (failed wins -> completed gets 409 & ZERO delete side effects!)
    const jobFailRaceCreate = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["B3/L0/001"] }),
      env,
    );
    const jobFailRace = ((await jobFailRaceCreate.json()) as { job: { id: number } }).job;
    const claimFailRace = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${jobFailRace.id}/claim`, {
          claim_idempotency_key: "race-fail-vs-complete-1",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const consumeFailRace = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${jobFailRace.id}/consume-grant`, {
          protocol_version: 3,
          execution_token: claimFailRace.executionToken,
          device_id: TEST_DEVICE_ID,
          library_id: TEST_LIBRARY_ID,
          local_ids: ["B3/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };
    const failRaceExecAtMs = Date.now();
    const failProof = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: jobFailRace.id,
        executionToken: claimFailRace.executionToken,
        executionNonce: consumeFailRace.executionNonce,
        status: "failed",
        executedAtMs: failRaceExecAtMs,
        deletedIds: [],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    const lateCompleteProof = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: jobFailRace.id,
        executionToken: claimFailRace.executionToken,
        executionNonce: consumeFailRace.executionNonce,
        status: "completed",
        executedAtMs: failRaceExecAtMs,
        deletedIds: ["B3/L0/001"],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );

    let ranFailFirst = false;
    const failBeatsCompleteDb = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!ranFailFirst) {
          ranFailFirst = true;
          const failRes = await worker.fetch(
            userReq("POST", `/api/delete-jobs/${jobFailRace.id}/complete`, {
              execution_token: claimFailRace.executionToken,
              execution_nonce: consumeFailRace.executionNonce,
              device_id: TEST_DEVICE_ID,
              executed_at_ms: failRaceExecAtMs,
              completion_proof: failProof,
              status: "failed",
              error_message: "用户取消了系统删除弹窗",
            }),
            env,
          );
          expect(failRes.status).toBe(200);
        }
        return db.batch(stmts);
      },
    } as unknown as D1Database;

    const lateCompleteRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobFailRace.id}/complete`, {
        execution_token: claimFailRace.executionToken,
        execution_nonce: consumeFailRace.executionNonce,
        device_id: TEST_DEVICE_ID,
        executed_at_ms: failRaceExecAtMs,
        completion_proof: lateCompleteProof,
        status: "completed",
        deleted_ids: ["B3/L0/001"],
        skipped_ids: [],
      }),
      makeEnv(failBeatsCompleteDb),
    );
    expect(lateCompleteRes.status).toBe(409);
    const b3StillActive = await db
      .prepare("SELECT asset_status FROM photos WHERE local_id = 'B3/L0/001'")
      .first<{ asset_status: string }>();
    expect(b3StillActive?.asset_status).toBe("active");

    // Stage B1, B2 (B3 already staged) + resolve all-protected cluster, then test idempotent claim,
    // online consume-grant P0-1, abort_claimed vs consume-grant mutual exclusion P0-2, signed
    // reconcile_proof + library sentinel P1-1, P1-4 deleted->missing->stale active, and P2-3 day recalc!
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "B1/L0/001", decision: "stage_delete", expected_version: 2 },
              { photo_id: "B2/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            cluster_id: "cluster-all-protected",
            cluster_status: "resolved",
            decisions: [],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // P0-2: abort_claimed while phase='claimed' wins -> subsequent consume-grant MUST reject 409!
    const jobAbortRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["B3/L0/001"] }),
      env,
    );
    const jobAbort = ((await jobAbortRes.json()) as { job: { id: number } }).job;
    const claimAbort = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${jobAbort.id}/claim`, {
          claim_idempotency_key: "abort-mutual-exclusion-key-1",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const abortOk = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobAbort.id}/reconcile`, {
        mode: "abort_claimed",
        confirmed_deleted_ids: [],
        remaining_ids: ["B3/L0/001"],
      }),
      env,
    );
    expect(abortOk.status).toBe(200);
    const lateConsumeAfterAbort = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${jobAbort.id}/consume-grant`, {
        protocol_version: 3,
        execution_token: claimAbort.executionToken,
        device_id: TEST_DEVICE_ID,
        library_id: TEST_LIBRARY_ID,
        local_ids: ["B3/L0/001"],
        protected_ids: [],
      }),
      env,
    );
    expect(lateConsumeAfterAbort.status).toBe(409);

    const jobBurstRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"] }),
      env,
    );
    expect(jobBurstRes.status).toBe(201);
    const jobBurst = ((await jobBurstRes.json()) as { job: { id: number } }).job;

    const claim1 = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/claim`, {
        claim_idempotency_key: "client-claim-key-burst-1",
      }),
      env,
    );
    expect(claim1.status).toBe(200);
    const claimed1 = (await claim1.json()) as {
      executionToken: string;
      bridgeGrant: { jobId: number; executionToken: string; exp: number; sig: string } | null;
      resumed: boolean;
    };
    expect(claimed1.resumed).toBe(false);
    expect(claimed1.bridgeGrant?.jobId).toBe(jobBurst.id);
    expect(claimed1.bridgeGrant?.sig.length).toBeGreaterThan(20);

    // Same idempotency key recovers exact executionToken (P1-1); different key rejected 409!
    const claimResume = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/claim`, {
        claim_idempotency_key: "client-claim-key-burst-1",
      }),
      env,
    );
    expect(claimResume.status).toBe(200);
    const resumed = (await claimResume.json()) as { executionToken: string; resumed: boolean };
    expect(resumed.executionToken).toBe(claimed1.executionToken);
    expect(resumed.resumed).toBe(true);

    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobBurst.id}/claim`, {
            claim_idempotency_key: "different-claimer-key-99",
          }),
          env,
        )
      ).status,
    ).toBe(409);

    // P1-5: AI ingest cannot overwrite a decision attached to a running delete job!
    await db
      .prepare("UPDATE triage_decisions SET decided_by = 'ai' WHERE photo_id = 'B3/L0/001'")
      .run();
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            triage_decisions: [
              {
                photo_id: "B3/L0/001",
                decision: "keep",
                decided_by: "ai",
                decided_at: 1735399999,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const b3Locked = await db
      .prepare("SELECT decision, delete_job_id FROM triage_decisions WHERE photo_id = 'B3/L0/001'")
      .first<{ decision: string; delete_job_id: number | null }>();
    expect(b3Locked).toEqual({ decision: "stage_delete", delete_job_id: jobBurst.id });

    // P0-1: Concurrent ingest marks B1 as document AFTER grant was minted ->
    // 1) online consume-grant rejects ALREADY-ISSUED grant with 409 PROTECTION_CHANGED!
    // 2) re-claim resume rejects with 409!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            photo_ai_analysis: [
              {
                photo_id: "B1/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v4",
                effective_category: "document",
                category_probs_json: JSON.stringify({ document: 0.99 }),
                blur_prob: 0.01,
                qual_score: 3.5,
                triage_at: 1735399999,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    const consumeBlocked = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${jobBurst.id}/consume-grant`, {
        protocol_version: 3,
        execution_token: claimed1.executionToken,
        device_id: TEST_DEVICE_ID,
        library_id: TEST_LIBRARY_ID,
        local_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        protected_ids: [],
      }),
      env,
    );
    expect(consumeBlocked.status).toBe(409);
    const consumeBlockedJson = (await consumeBlocked.json()) as { error: { code: string } };
    expect(consumeBlockedJson.error.code).toBe("PROTECTION_CHANGED");

    const invalidatedResume = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/claim`, {
        claim_idempotency_key: "client-claim-key-burst-1",
      }),
      env,
    );
    expect(invalidatedResume.status).toBe(409);

    // P0-1: bridge_verified reconcile MUST reject while job is still in phase='claimed' (409 NOT_EXECUTING)!
    const reconcileWhileClaimed = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: [],
        remaining_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
      }),
      env,
    );
    expect(reconcileWhileClaimed.status).toBe(409);
    expect(((await reconcileWhileClaimed.json()) as { error: { code: string } }).error.code).toBe(
      "NOT_EXECUTING",
    );

    // Simulate job entering phase='executing' with real delete_job_executions binding
    const execNonce = "nonce-burst-exec-001";
    await db.batch([
      db
        .prepare("UPDATE delete_job_recovery SET phase = 'executing' WHERE job_id = ?")
        .bind(jobBurst.id),
      db
        .prepare(
          "INSERT INTO delete_job_executions (job_id, device_id, execution_nonce, library_id, consumed_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(jobBurst.id, TEST_DEVICE_ID, execNonce, TEST_LIBRARY_ID, 1735400000),
    ]);

    // Normal /complete refuses deleting newly-document B1 even with valid completion_proof -> 409 PROTECTED_PHOTO
    const burstExecAtMs = Date.now();
    const burstCompleteProof = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: jobBurst.id,
        executionToken: claimed1.executionToken,
        executionNonce: execNonce,
        status: "completed",
        executedAtMs: burstExecAtMs,
        deletedIds: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobBurst.id}/complete`, {
            execution_token: claimed1.executionToken,
            execution_nonce: execNonce,
            device_id: TEST_DEVICE_ID,
            executed_at_ms: burstExecAtMs,
            completion_proof: burstCompleteProof,
            status: "completed",
            deleted_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
            skipped_ids: [],
          }),
          env,
        )
      ).status,
    ).toBe(409);

    // P0-2: While executing, abort_claimed MUST reject 409 EXECUTION_STARTED!
    const abortExecuting = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile`, {
        mode: "abort_claimed",
        confirmed_deleted_ids: [],
        remaining_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
      }),
      env,
    );
    expect(abortExecuting.status).toBe(409);
    expect(((await abortExecuting.json()) as { error: { code: string } }).error.code).toBe(
      "EXECUTION_STARTED",
    );

    const burstChallenge = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile-challenge`),
        env,
      )
    ).json()) as { reconcileToken: string };
    const burstCheckedAtMs = Date.now();
    const proofExp = Math.floor(burstCheckedAtMs / 1000) + 30;

    // P1-1: Reconcile proof signed by a DIFFERENT registered Mac (mac-b-other) MUST reject 403 DEVICE_MISMATCH!
    const otherMacSig = await signBridgeReconcileProof(
      {
        deviceId: "mac-b-other",
        jobId: jobBurst.id,
        executionNonce: execNonce,
        reconcileToken: burstChallenge.reconcileToken,
        libraryId: TEST_LIBRARY_ID,
        checkedAtMs: burstCheckedAtMs,
        confirmedDeletedIds: [],
        remainingIds: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        verifiedSentinelIds: ["ONLY_FAV/L0/001"],
        exp: proofExp,
      },
      "fedcba9876543210fedcba9876543210fedcba98",
    );
    const otherMacRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: [],
        remaining_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        reconcile_proof: {
          device_id: "mac-b-other",
          job_id: jobBurst.id,
          execution_nonce: execNonce,
          reconcile_token: burstChallenge.reconcileToken,
          library_id: TEST_LIBRARY_ID,
          checked_at_ms: burstCheckedAtMs,
          verified_sentinel_ids: ["ONLY_FAV/L0/001"],
          exp: proofExp,
          sig: otherMacSig,
        },
      }),
      env,
    );
    expect(otherMacRes.status).toBe(403);
    expect(((await otherMacRes.json()) as { error: { code: string } }).error.code).toBe(
      "DEVICE_MISMATCH",
    );

    // P1-2: Wrong persistent library_id MUST reject 409 LIBRARY_MISMATCH even if sentinels match!
    const wrongLibSig = await signBridgeReconcileProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: jobBurst.id,
        executionNonce: execNonce,
        reconcileToken: burstChallenge.reconcileToken,
        libraryId: "DIFFERENT-PHOTOS-LIBRARY/L0/040",
        checkedAtMs: burstCheckedAtMs,
        confirmedDeletedIds: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: ["ONLY_FAV/L0/001"],
        exp: proofExp,
      },
      TEST_BRIDGE_SECRET,
    );
    const wrongLibRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        remaining_ids: [],
        reconcile_proof: {
          device_id: TEST_DEVICE_ID,
          job_id: jobBurst.id,
          execution_nonce: execNonce,
          reconcile_token: burstChallenge.reconcileToken,
          library_id: "DIFFERENT-PHOTOS-LIBRARY/L0/040",
          checked_at_ms: burstCheckedAtMs,
          verified_sentinel_ids: ["ONLY_FAV/L0/001"],
          exp: proofExp,
          sig: wrongLibSig,
        },
      }),
      env,
    );
    expect(wrongLibRes.status).toBe(409);

    // Missing proof (403) and missing sentinel (409) also rejected!
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile`, {
            mode: "bridge_verified",
            confirmed_deleted_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
            remaining_ids: [],
          }),
          env,
        )
      ).status,
    ).toBe(403);

    const noSentinelSig = await signBridgeReconcileProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: jobBurst.id,
        executionNonce: execNonce,
        reconcileToken: burstChallenge.reconcileToken,
        libraryId: TEST_LIBRARY_ID,
        checkedAtMs: burstCheckedAtMs,
        confirmedDeletedIds: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: [],
        exp: proofExp,
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile`, {
            mode: "bridge_verified",
            confirmed_deleted_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
            remaining_ids: [],
            reconcile_proof: {
              device_id: TEST_DEVICE_ID,
              job_id: jobBurst.id,
              execution_nonce: execNonce,
              reconcile_token: burstChallenge.reconcileToken,
              library_id: TEST_LIBRARY_ID,
              checked_at_ms: burstCheckedAtMs,
              verified_sentinel_ids: [],
              exp: proofExp,
              sig: noSentinelSig,
            },
          }),
          env,
        )
      ).status,
    ).toBe(409);

    // Valid Bridge-signed reconcile-proof-v3 bound to server challenge succeeds!
    const validProofSig = await signBridgeReconcileProof(
      {
        deviceId: TEST_DEVICE_ID,
        jobId: jobBurst.id,
        executionNonce: execNonce,
        reconcileToken: burstChallenge.reconcileToken,
        libraryId: TEST_LIBRARY_ID,
        checkedAtMs: burstCheckedAtMs,
        confirmedDeletedIds: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: ["ONLY_FAV/L0/001"],
        exp: proofExp,
      },
      TEST_BRIDGE_SECRET,
    );
    const reconcileRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobBurst.id}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: ["B1/L0/001", "B2/L0/001", "B3/L0/001"],
        remaining_ids: [],
        reconcile_proof: {
          device_id: TEST_DEVICE_ID,
          job_id: jobBurst.id,
          execution_nonce: execNonce,
          reconcile_token: burstChallenge.reconcileToken,
          library_id: TEST_LIBRARY_ID,
          checked_at_ms: burstCheckedAtMs,
          verified_sentinel_ids: ["ONLY_FAV/L0/001"],
          exp: proofExp,
          sig: validProofSig,
        },
      }),
      env,
    );
    expect(reconcileRes.status).toBe(200);

    // P2-6: Deleting all members of cluster-m5-1 recalculated days.pending_quiz_count -> 0 & triage_status -> 'done'!
    const dayRecalc = await db
      .prepare(
        "SELECT photo_count, pending_quiz_count, triage_status FROM days WHERE day_key = '2026-12-20'",
      )
      .first<{ photo_count: number; pending_quiz_count: number; triage_status: string }>();
    expect(dayRecalc).toEqual({ photo_count: 6, pending_quiz_count: 0, triage_status: "done" });

    // P1-4 & P2-1: deleted -> newer 'missing' snapshot -> stale pre-delete 'active' snapshot WITH
    // NON-NULL R2 media keys MUST return 200 (NEVER 409 KEY_PENDING_PURGE batch rollback!), keep
    // B3 'deleted', and avoid touching active FOOD's R2 keys!
    const delState = await db
      .prepare("SELECT deleted_at FROM photo_safety_state WHERE photo_id = 'B3/L0/001'")
      .first<{ deleted_at: number }>();
    expect(delState?.deleted_at).toBeGreaterThan(0);
    const afterDelTs = (delState?.deleted_at ?? 0) + 10;

    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            photos: [
              {
                local_id: "B3/L0/001",
                asset_hash: "hash-m5-b3",
                filename: "IMG_5003.HEIC",
                uti: "public.heic",
                orig_bytes: 3_100_000,
                creation_ts: 1797730004,
                day_key: "2026-12-20",
                month_day: "12-20",
                pixel_width: 4032,
                pixel_height: 3024,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                r2_thumb_key: null,
                r2_preview_key: null,
                asset_status: "missing",
                synced_at: afterDelTs,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Stale pre-delete 'active' snapshot WITH NON-NULL R2 keys + stale days row (tests P1-4, P2-1, P2-3!)
    await media.put("thumbs/512/m5-b3-stale.jpg", new Uint8Array([1, 2]), {
      httpMetadata: { contentType: "image/jpeg" },
    });
    await media.put("previews/1024/m5-b3-stale.jpg", new Uint8Array([3, 4]), {
      httpMetadata: { contentType: "image/jpeg" },
    });
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            days: [
              {
                day_key: "2026-12-20",
                month_day: "12-20",
                photo_count: 99,
                pending_quiz_count: 7,
                sync_policy: "hd_preview",
                place_summary: "朝阳区亲子公园",
                story_title: "和 {{p:1}} 在公园连拍与午饭",
                story_body: "更新故事正文",
                key_activities_json: JSON.stringify(["公园"]),
                mood_tags_json: JSON.stringify(["轻松"]),
                highlight_ids_json: JSON.stringify([]),
                story_model: "auto/gemini-4-neon",
                story_tier: "deep",
                story_generated_at: 1735341000,
                triage_status: "unstarted",
              },
            ],
            photos: [
              {
                local_id: "B3/L0/001",
                asset_hash: "hash-m5-b3",
                filename: "IMG_5003_STALE.HEIC",
                uti: "public.heic",
                orig_bytes: 3_100_000,
                creation_ts: 1797730004,
                day_key: "2026-12-20",
                month_day: "12-20",
                pixel_width: 4032,
                pixel_height: 3024,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "hd_preview",
                r2_thumb_key: "thumbs/512/m5-b3-stale.jpg",
                r2_preview_key: "previews/1024/m5-b3-stale.jpg",
                asset_status: "active",
                synced_at: 1735341000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Orphaned stale R2 keys were drained cleanly while B3 stays deleted and active FOOD R2 stays intact!
    expect(await media.head("thumbs/512/m5-b3-stale.jpg")).toBeNull();
    expect(await media.head("previews/1024/m5-b3-stale.jpg")).toBeNull();
    expect(await media.head("thumbs/512/m5-food.jpg")).not.toBeNull();

    const b3AfterStale = await db
      .prepare("SELECT asset_status, filename FROM photos WHERE local_id = 'B3/L0/001'")
      .first<{ asset_status: string; filename: string }>();
    const b3DelFloor = await db
      .prepare("SELECT deleted_at FROM photo_safety_state WHERE photo_id = 'B3/L0/001'")
      .first<{ deleted_at: number | null }>();
    const b3FtsAfterStale = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE photo_id = 'B3/L0/001'")
      .first();
    expect(b3AfterStale?.asset_status).toBe("deleted");
    expect(b3AfterStale?.filename).toBe("IMG_5003.HEIC");
    expect(b3DelFloor?.deleted_at).toBe(delState?.deleted_at ?? null);
    expect(b3FtsAfterStale).toBeNull();

    // P2-3: Stale days snapshot with photo_count=99, pending_quiz_count=7 MUST NOT override live D1 counts!
    const dayAfterStaleIngest = await db
      .prepare(
        "SELECT photo_count, pending_quiz_count, triage_status FROM days WHERE day_key = '2026-12-20'",
      )
      .first<{ photo_count: number; pending_quiz_count: number; triage_status: string }>();
    expect(dayAfterStaleIngest).toEqual({
      photo_count: 6,
      pending_quiz_count: 0,
      triage_status: "done",
    });

    // P2-2: Reconcile-only ingest deleting the last pending cluster on a day MUST recalculate
    // days.pending_quiz_count -> 0 & triage_status -> 'done' AFTER cluster deletion!
    await db
      .prepare(
        "UPDATE burst_clusters SET cluster_status = 'pending' WHERE id = 'cluster-all-protected'",
      )
      .run();
    await db
      .prepare(
        "UPDATE days SET pending_quiz_count = 1, triage_status = 'unstarted' WHERE day_key = '2026-12-20'",
      )
      .run();
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: TEST_LIBRARY_ID,
            snapshot_at: 1735341000,
            reconcile: {
              active_face_ids_by_photo: {},
              active_scene_ids_by_day: {},
              active_cluster_ids_by_day: { "2026-12-20": [] },
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const dayAfterClusterReconcile = await db
      .prepare("SELECT pending_quiz_count, triage_status FROM days WHERE day_key = '2026-12-20'")
      .first<{ pending_quiz_count: number; triage_status: string }>();
    expect(dayAfterClusterReconcile).toEqual({ pending_quiz_count: 0, triage_status: "done" });
  });

  it("Round 5 P1-1..P2-6 regressions: source library ownership, 11-photo sentinel SQL, legacy pre-0006 recovery, ingest deleted restore, last-photo day move, 200/201 cluster limit, 500-stmt estimator, and outcome digest ALREADY_FINALIZED", async () => {
    const { estimateIngestStatements, IngestBatchSchema, MAX_ATOMIC_STATEMENTS } =
      await import("../src/schemas/ingest-schema.ts");
    const { LEGACY_PRE_0006_EXECUTION_NONCE } = await import("../src/routes/delete-jobs.ts");
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);

    // Register Device 1 on Library A
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-r5-1",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-A/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 1. P1-1: Ingest photo from Library A -> switch Mac Bridge to Library B -> consume-grant & reconcile MUST reject 409 LIBRARY_MISMATCH!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            device_id: "mac-r5-1",
            library_id: "LIB-A/L0/040",
            days: [
              {
                day_key: "2026-12-21",
                month_day: "12-21",
                photo_count: 1,
                pending_quiz_count: 0,
                sync_policy: "none",
              },
            ],
            photos: [
              {
                local_id: "LIBA-ONLY/L0/001",
                asset_hash: "h-liba-1",
                filename: "IMG_LIBA_1.HEIC",
                uti: "public.heic",
                orig_bytes: 1_000_000,
                creation_ts: 1797810000,
                day_key: "2026-12-21",
                month_day: "12-21",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: now - 50,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Stage LIBA-ONLY and create delete job
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "LIBA-ONLY/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const libAJobRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["LIBA-ONLY/L0/001"] }),
      env,
    );
    expect(libAJobRes.status).toBe(201);
    const libAJobId = ((await libAJobRes.json()) as { job: { id: number } }).job.id;
    const libAClaimRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${libAJobId}/claim`, {
        claim_idempotency_key: "claim-r5-liba-001",
      }),
      env,
    );
    expect(libAClaimRes.status).toBe(200);
    const libAClaim = (await libAClaimRes.json()) as { executionToken: string };

    // Now Mac switches to Library B and restarts Bridge -> bridge_device_libraries becomes LIB-B!
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-r5-1",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-B/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Library B attempts consume-grant for Library A job -> MUST reject 409 LIBRARY_MISMATCH!
    const consumeWrongLib = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${libAJobId}/consume-grant`, {
        protocol_version: 3,
        execution_token: libAClaim.executionToken,
        device_id: "mac-r5-1",
        library_id: "LIB-B/L0/040",
        local_ids: ["LIBA-ONLY/L0/001"],
        protected_ids: [],
      }),
      env,
    );
    expect(consumeWrongLib.status).toBe(409);
    expect(((await consumeWrongLib.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );

    // Abort claimed Library A job cleanly and restore device to LIB-A
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${libAJobId}/reconcile`, {
            mode: "abort_claimed",
            confirmed_deleted_ids: [],
            remaining_ids: ["LIBA-ONLY/L0/001"],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-r5-1",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-A/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 2. P1-2: 11-photo deterministic sentinel test (top 10 highest-synced active photos in job,
    // 11th photo outside job -> GET /api/staging MUST return 11th photo in job.reconcileSentinelIds!)
    const sentinelPhotos = Array.from({ length: 11 }, (_, idx) => ({
      local_id: `SEN11-${String(idx + 1).padStart(2, "0")}/L0/001`,
      asset_hash: `h-sen11-${idx + 1}`,
      filename: `IMG_SEN_${idx + 1}.HEIC`,
      uti: "public.heic",
      orig_bytes: 500_000,
      creation_ts: 1797820000 + idx,
      day_key: "2026-12-22",
      month_day: "12-22",
      pixel_width: 4000,
      pixel_height: 3000,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      cloud_sync_tier: "none" as const,
      asset_status: "active" as const,
      // Top 10 have highest synced_at so global LIMIT 10 would pick them first!
      synced_at: idx < 10 ? now + 5000 - idx : now - 5000,
    }));
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            device_id: "mac-r5-1",
            library_id: "LIB-A/L0/040",
            days: [
              {
                day_key: "2026-12-22",
                month_day: "12-22",
                photo_count: 11,
                pending_quiz_count: 0,
                sync_policy: "none",
              },
            ],
            photos: sentinelPhotos,
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const top10Ids = sentinelPhotos.slice(0, 10).map((p) => p.local_id);
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: top10Ids.map((id) => ({
              photo_id: id,
              decision: "stage_delete",
              expected_version: 1,
            })),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const senJobId = (
      (await (
        await worker.fetch(userReq("POST", "/api/delete-jobs", { photo_ids: top10Ids }), env)
      ).json()) as { job: { id: number } }
    ).job.id;
    const senClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${senJobId}/claim`, {
          claim_idempotency_key: "claim-r5-sen11",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const senConsume = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${senJobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: senClaim.executionToken,
          device_id: "mac-r5-1",
          library_id: "LIB-A/L0/040",
          local_ids: top10Ids,
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };

    const stagingForSen = (await (
      await worker.fetch(userReq("GET", "/api/staging"), env)
    ).json()) as {
      deleteJobs: Array<{
        id: number;
        reconcileSentinelIds?: string[];
      }>;
    };
    const senJobRecord = stagingForSen.deleteJobs.find((j) => j.id === senJobId);
    expect(senJobRecord?.reconcileSentinelIds).toBeDefined();
    expect((senJobRecord?.reconcileSentinelIds ?? []).length).toBeGreaterThan(0);
    for (const sid of senJobRecord?.reconcileSentinelIds ?? []) {
      expect(top10Ids).not.toContain(sid);
    }

    // Reconcile via server reconcile-challenge + per-job sentinelIds succeeds 200 AND persists final outcome digest (P2-6)!
    const senChallenge = (await (
      await worker.fetch(userReq("POST", `/api/delete-jobs/${senJobId}/reconcile-challenge`), env)
    ).json()) as { reconcileToken: string; sentinelIds: string[] };
    const senCheckedAtMs = Date.now();
    const senProofExp = Math.floor(senCheckedAtMs / 1000) + 30;
    const senConfirmedDeleted = top10Ids.slice(0, 9);
    const senRemaining = top10Ids.slice(9);
    const senSig = await signBridgeReconcileProof(
      {
        deviceId: "mac-r5-1",
        jobId: senJobId,
        executionNonce: senConsume.executionNonce,
        reconcileToken: senChallenge.reconcileToken,
        libraryId: "LIB-A/L0/040",
        checkedAtMs: senCheckedAtMs,
        confirmedDeletedIds: senConfirmedDeleted,
        remainingIds: senRemaining,
        verifiedSentinelIds: senChallenge.sentinelIds,
        exp: senProofExp,
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${senJobId}/reconcile`, {
            mode: "bridge_verified",
            confirmed_deleted_ids: senConfirmedDeleted,
            remaining_ids: senRemaining,
            reconcile_proof: {
              device_id: "mac-r5-1",
              job_id: senJobId,
              execution_nonce: senConsume.executionNonce,
              reconcile_token: senChallenge.reconcileToken,
              library_id: "LIB-A/L0/040",
              checked_at_ms: senCheckedAtMs,
              verified_sentinel_ids: senChallenge.sentinelIds,
              exp: senProofExp,
              sig: senSig,
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 3. P2-6: Late /complete with DIFFERENT deleted_ids -> 409 INVALID_JOB_STATE (NOT ALREADY_FINALIZED!),
    // while late /complete with IDENTICAL deleted_ids/skipped_ids -> 409 ALREADY_FINALIZED!
    const nowMs = Date.now();
    const diffProof = await signBridgeCompletionProof(
      {
        deviceId: "mac-r5-1",
        jobId: senJobId,
        executionToken: senClaim.executionToken,
        executionNonce: senConsume.executionNonce,
        status: "completed",
        executedAtMs: nowMs,
        deletedIds: top10Ids, // differs from reconciled 9!
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    const diffCompleteRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${senJobId}/complete`, {
        execution_token: senClaim.executionToken,
        execution_nonce: senConsume.executionNonce,
        device_id: "mac-r5-1",
        executed_at_ms: nowMs,
        completion_proof: diffProof,
        status: "completed",
        deleted_ids: top10Ids,
        skipped_ids: [],
      }),
      env,
    );
    expect(diffCompleteRes.status).toBe(409);
    expect(((await diffCompleteRes.json()) as { error: { code: string } }).error.code).toBe(
      "INVALID_JOB_STATE",
    );

    const sameProof = await signBridgeCompletionProof(
      {
        deviceId: "mac-r5-1",
        jobId: senJobId,
        executionToken: senClaim.executionToken,
        executionNonce: senConsume.executionNonce,
        status: "completed",
        executedAtMs: nowMs,
        deletedIds: senConfirmedDeleted,
        skippedIds: senRemaining,
      },
      TEST_BRIDGE_SECRET,
    );
    const sameCompleteRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${senJobId}/complete`, {
        execution_token: senClaim.executionToken,
        execution_nonce: senConsume.executionNonce,
        device_id: "mac-r5-1",
        executed_at_ms: nowMs,
        completion_proof: sameProof,
        status: "completed",
        deleted_ids: senConfirmedDeleted,
        skipped_ids: senRemaining,
      }),
      env,
    );
    expect(sameCompleteRes.status).toBe(409);
    expect(((await sameCompleteRes.json()) as { error: { code: string } }).error.code).toBe(
      "ALREADY_FINALIZED",
    );

    // 4. P1-3: Legacy pre-0006 executing job (phase='executing' with NO delete_job_executions row)
    // exposes LEGACY_PRE_0006_EXECUTION_NONCE and recovers via signed proof, while post-0006 rejects it!
    const legacyJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["LIBA-ONLY/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    await worker.fetch(
      userReq("POST", `/api/delete-jobs/${legacyJobId}/claim`, {
        claim_idempotency_key: "claim-r5-legacy",
      }),
      env,
    );
    // Simulate pre-0006 state: phase='executing' with NO delete_job_executions row
    await db
      .prepare("UPDATE delete_job_recovery SET phase = 'executing' WHERE job_id = ?")
      .bind(legacyJobId)
      .run();

    const stagingLegacy = (await (
      await worker.fetch(userReq("GET", "/api/staging"), env)
    ).json()) as {
      deleteJobs: Array<{
        id: number;
        executionNonce: string | null;
        reconcileSentinelIds?: string[];
      }>;
    };
    const legacyRow = stagingLegacy.deleteJobs.find((j) => j.id === legacyJobId);
    expect(legacyRow?.executionNonce).toBe(LEGACY_PRE_0006_EXECUTION_NONCE);

    const legacyChallenge = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${legacyJobId}/reconcile-challenge`),
        env,
      )
    ).json()) as { reconcileToken: string; executionNonce: string };
    expect(legacyChallenge.executionNonce).toBe(LEGACY_PRE_0006_EXECUTION_NONCE);
    const legacyCheckedAtMs = Date.now();
    const legacyExp = Math.floor(legacyCheckedAtMs / 1000) + 30;
    const legacySig = await signBridgeReconcileProof(
      {
        deviceId: "mac-r5-1",
        jobId: legacyJobId,
        executionNonce: LEGACY_PRE_0006_EXECUTION_NONCE,
        reconcileToken: legacyChallenge.reconcileToken,
        libraryId: "LIB-A/L0/040",
        checkedAtMs: legacyCheckedAtMs,
        confirmedDeletedIds: [],
        remainingIds: ["LIBA-ONLY/L0/001"],
        verifiedSentinelIds: [],
        exp: legacyExp,
      },
      TEST_BRIDGE_SECRET,
    );
    const legacyRecRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${legacyJobId}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: [],
        remaining_ids: ["LIBA-ONLY/L0/001"],
        reconcile_proof: {
          device_id: "mac-r5-1",
          job_id: legacyJobId,
          execution_nonce: LEGACY_PRE_0006_EXECUTION_NONCE,
          reconcile_token: legacyChallenge.reconcileToken,
          library_id: "LIB-A/L0/040",
          checked_at_ms: legacyCheckedAtMs,
          verified_sentinel_ids: [],
          exp: legacyExp,
          sig: legacySig,
        },
      }),
      env,
    );
    expect(legacyRecRes.status).toBe(200);

    // Post-0006 executing job MUST reject LEGACY_PRE_0006_EXECUTION_NONCE!
    const modernJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["LIBA-ONLY/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const modernClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${modernJobId}/claim`, {
          claim_idempotency_key: "claim-r5-modern",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", `/api/bridge/delete-jobs/${modernJobId}/consume-grant`, {
            protocol_version: 3,
            execution_token: modernClaim.executionToken,
            device_id: "mac-r5-1",
            library_id: "LIB-A/L0/040",
            local_ids: ["LIBA-ONLY/L0/001"],
            protected_ids: [],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const modernChallenge = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${modernJobId}/reconcile-challenge`),
        env,
      )
    ).json()) as { reconcileToken: string };
    const forgedLegacySig = await signBridgeReconcileProof(
      {
        deviceId: "mac-r5-1",
        jobId: modernJobId,
        executionNonce: LEGACY_PRE_0006_EXECUTION_NONCE,
        reconcileToken: modernChallenge.reconcileToken,
        libraryId: "LIB-A/L0/040",
        checkedAtMs: legacyCheckedAtMs,
        confirmedDeletedIds: [],
        remainingIds: ["LIBA-ONLY/L0/001"],
        verifiedSentinelIds: [],
        exp: legacyExp,
      },
      TEST_BRIDGE_SECRET,
    );
    const rejectLegacyOnModern = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${modernJobId}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: [],
        remaining_ids: ["LIBA-ONLY/L0/001"],
        reconcile_proof: {
          device_id: "mac-r5-1",
          job_id: modernJobId,
          execution_nonce: LEGACY_PRE_0006_EXECUTION_NONCE,
          reconcile_token: modernChallenge.reconcileToken,
          library_id: "LIB-A/L0/040",
          checked_at_ms: legacyCheckedAtMs,
          verified_sentinel_ids: [],
          exp: legacyExp,
          sig: forgedLegacySig,
        },
      }),
      env,
    );
    expect(rejectLegacyOnModern.status).toBe(403);

    // 5. P1-4: Ingest writing deleted -> rejects stale active snapshot AND allows newer active restore,
    // PLUS historical deleted_at IS NULL tombstone rejects stale <= synced_at and restores on newer > synced_at!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            days: [
              {
                day_key: "2026-12-23",
                month_day: "12-23",
                photo_count: 1,
                pending_quiz_count: 0,
                sync_policy: "none",
              },
            ],
            photos: [
              {
                local_id: "INGEST-DEL/L0/001",
                asset_hash: "h-ing-del",
                filename: "IMG_DEL.HEIC",
                uti: "public.heic",
                orig_bytes: 1_000_000,
                creation_ts: 1797900000,
                day_key: "2026-12-23",
                month_day: "12-23",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "deleted",
                synced_at: 100,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    // Stale active (synced_at=100 <= 100) MUST stay deleted
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            photos: [
              {
                local_id: "INGEST-DEL/L0/001",
                asset_hash: "h-ing-del",
                filename: "IMG_DEL_STALE.HEIC",
                uti: "public.heic",
                orig_bytes: 1_000_000,
                creation_ts: 1797900000,
                day_key: "2026-12-23",
                month_day: "12-23",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 100,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'INGEST-DEL/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("deleted");
    // Newer active (synced_at=200 > 100) MUST restore cleanly!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            photos: [
              {
                local_id: "INGEST-DEL/L0/001",
                asset_hash: "h-ing-del",
                filename: "IMG_DEL_RESTORED.HEIC",
                uti: "public.heic",
                orig_bytes: 1_000_000,
                creation_ts: 1797900000,
                day_key: "2026-12-23",
                month_day: "12-23",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 200,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'INGEST-DEL/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("active");

    // Historical deleted_at IS NULL tombstone (synced_at=300)
    await db
      .prepare(
        "UPDATE photos SET asset_status = 'deleted', synced_at = 300 WHERE local_id = 'INGEST-DEL/L0/001'",
      )
      .run();
    await db.prepare("DELETE FROM photo_safety_state WHERE photo_id = 'INGEST-DEL/L0/001'").run();
    // Stale active (300 <= 300) blocked; newer active (400 > 300) restores!
    await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        photos: [
          {
            local_id: "INGEST-DEL/L0/001",
            asset_hash: "h-ing-del",
            filename: "IMG_HIST_STALE.HEIC",
            uti: "public.heic",
            orig_bytes: 1_000_000,
            creation_ts: 1797900000,
            day_key: "2026-12-23",
            month_day: "12-23",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: 300,
          },
        ],
      }),
      env,
    );
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'INGEST-DEL/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("deleted");
    await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        photos: [
          {
            local_id: "INGEST-DEL/L0/001",
            asset_hash: "h-ing-del",
            filename: "IMG_HIST_RESTORED.HEIC",
            uti: "public.heic",
            orig_bytes: 1_000_000,
            creation_ts: 1797900000,
            day_key: "2026-12-23",
            month_day: "12-23",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: 400,
          },
        ],
      }),
      env,
    );
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'INGEST-DEL/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("active");

    // 6. P2-2: Moving a day's ONLY photo to another day without cluster reconcile MUST zero out old day's photo_count!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            days: [
              {
                day_key: "2026-12-24",
                month_day: "12-24",
                photo_count: 1,
                pending_quiz_count: 0,
                sync_policy: "none",
              },
            ],
            photos: [
              {
                local_id: "INGEST-DEL/L0/001",
                asset_hash: "h-ing-del",
                filename: "IMG_MOVED.HEIC",
                uti: "public.heic",
                orig_bytes: 1_000_000,
                creation_ts: 1797990000,
                day_key: "2026-12-24",
                month_day: "12-24",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 500,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT photo_count FROM days WHERE day_key = '2026-12-23'")
          .first<{ photo_count: number }>()
      )?.photo_count,
    ).toBe(0);
    expect(
      (
        await db
          .prepare("SELECT photo_count FROM days WHERE day_key = '2026-12-24'")
          .first<{ photo_count: number }>()
      )?.photo_count,
    ).toBe(1);

    // 7. P2-5 + P2-3: Near-500-statement batch estimator matches actual SQL (123 active photos = 497 <= 500 -> 200;
    // 125 active photos = 505 > 500 -> estimator catches it AND Worker returns 413!)
    // AND 200-member burst cluster succeeds & resolves atomically while 201st member append rejects 400!
    const makeBatchPhotos = (prefix: string, count: number, startIdx = 0) =>
      Array.from({ length: count }, (_, i) => ({
        local_id: `${prefix}-${startIdx + i}/L0/001`,
        asset_hash: `h-${prefix}-${startIdx + i}`,
        filename: `${prefix}_${startIdx + i}.HEIC`,
        uti: "public.heic",
        orig_bytes: 100_000,
        creation_ts: 1798000000 + startIdx + i,
        day_key: "2026-12-25",
        month_day: "12-25",
        pixel_width: 4000,
        pixel_height: 3000,
        is_favorite: 0,
        adjustments_state: 0,
        can_delete: 1,
        cloud_sync_tier: "none" as const,
        asset_status: "active" as const,
        synced_at: now,
      }));

    // Seed day 2026-12-25
    await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        days: [
          {
            day_key: "2026-12-25",
            month_day: "12-25",
            photo_count: 201,
            pending_quiz_count: 1,
            sync_policy: "none",
          },
        ],
      }),
      env,
    );

    // 162 active photos: estimator MUST report > 500 (501) AND Worker rejects 413!
    const batch162Raw = {
      library_id: "LIB-A/L0/040",
      photos: makeBatchPhotos("EST", 162, 0),
    };
    const batch162 = v.parse(IngestBatchSchema, batch162Raw);
    expect(estimateIngestStatements(batch162)).toBeGreaterThan(MAX_ATOMIC_STATEMENTS);
    expect(
      (await worker.fetch(bridgeReq("POST", "/api/bridge/ingest", batch162Raw), env)).status,
    ).toBe(413);

    // 161 active photos: estimator reports 498 <= 500 AND Worker commits 200!
    const batch161Raw = {
      library_id: "LIB-A/L0/040",
      photos: makeBatchPhotos("CAP", 161, 0),
    };
    const batch161 = v.parse(IngestBatchSchema, batch161Raw);
    expect(estimateIngestStatements(batch161)).toBeLessThanOrEqual(MAX_ATOMIC_STATEMENTS);
    expect(
      (await worker.fetch(bridgeReq("POST", "/api/bridge/ingest", batch161Raw), env)).status,
    ).toBe(200);

    // Add remaining 40 photos (total 201 photos on 2026-12-25)
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: makeBatchPhotos("CAP", 40, 161),
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Create 200-member cluster (100 replace + 100 append -> 200 members OK!)
    const makeMembers = (count: number, startIdx: number) =>
      Array.from({ length: count }, (_, i) => ({
        photo_id: `CAP-${startIdx + i}/L0/001`,
        rank_order: startIdx + i + 1,
        recommended_keep: startIdx + i === 0 ? 1 : 0,
      }));
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            burst_clusters: [
              {
                id: "cluster-cap-200",
                day_key: "2026-12-25",
                kind: "similar_burst",
                start_ts: 1798000000,
                span_sec: 30,
                photo_count: 200,
                recommended_keep_count: 1,
                winner_photo_id: "CAP-0/L0/001",
                updated_at: now,
                members_mode: "replace",
                members: makeMembers(100, 0),
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            burst_clusters: [
              {
                id: "cluster-cap-200",
                day_key: "2026-12-25",
                kind: "similar_burst",
                start_ts: 1798000000,
                span_sec: 30,
                photo_count: 200,
                recommended_keep_count: 1,
                winner_photo_id: "CAP-0/L0/001",
                updated_at: now,
                members_mode: "append",
                members: makeMembers(100, 100),
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 201st member append MUST reject 400 CLUSTER_MEMBER_LIMIT_EXCEEDED!
    const append201Res = await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        library_id: "LIB-A/L0/040",
        burst_clusters: [
          {
            id: "cluster-cap-200",
            day_key: "2026-12-25",
            kind: "similar_burst",
            start_ts: 1798000000,
            span_sec: 30,
            photo_count: 201,
            recommended_keep_count: 1,
            winner_photo_id: "CAP-0/L0/001",
            updated_at: now,
            members_mode: "append",
            members: makeMembers(1, 200),
          },
        ],
      }),
      env,
    );
    expect(append201Res.status).toBe(400);
    expect(((await append201Res.json()) as { error: { code: string } }).error.code).toBe(
      "CLUSTER_MEMBER_LIMIT_EXCEEDED",
    );

    // Full 200-member cluster resolves cleanly in one atomic POST /api/triage/decisions!
    const resolve200Res = await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        cluster_id: "cluster-cap-200",
        cluster_status: "resolved",
        decisions: Array.from({ length: 200 }, (_, i) => ({
          photo_id: `CAP-${i}/L0/001`,
          decision: i === 0 ? "keep" : "stage_delete",
          expected_version: 1,
        })),
      }),
      env,
    );
    expect(resolve200Res.status).toBe(200);
  });

  it("Round 6 P1-1..P2-5 regressions: fail-closed unowned library, dual-library empty sentinels, external delete->restore invalidation, delayed /complete vs post-execution restore, claim device_id binding, concurrent cross-day move, and resolved cluster re-open", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);

    // Register TWO devices on TWO distinct libraries (LIB-A and LIB-B; mac-b has NEWER last_seen_at!)
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-a",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-A/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-b",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-B/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);
    await db
      .prepare("UPDATE bridge_devices SET last_seen_at = ? WHERE device_id = 'mac-b'")
      .bind(now + 100)
      .run();

    // 1. P1-1: Ingest photo WITHOUT library_id or device_id when 2 distinct libraries exist ->
    // MUST stay unowned (NOT misattributed to mac-b!), and creating a delete job MUST reject 409 MISSING_SOURCE_LIBRARY!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            days: [
              {
                day_key: "2026-12-26",
                month_day: "12-26",
                photo_count: 1,
                pending_quiz_count: 0,
                sync_policy: "none",
              },
            ],
            photos: [
              {
                local_id: "UNOWNED/L0/001",
                asset_hash: "h-unowned-1",
                filename: "IMG_UNOWNED.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100000,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: now,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      await db
        .prepare("SELECT library_id FROM photo_source_libraries WHERE photo_id = 'UNOWNED/L0/001'")
        .first(),
    ).toBeNull();
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "UNOWNED/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const unownedJobRes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["UNOWNED/L0/001"] }),
      env,
    );
    expect(unownedJobRes.status).toBe(409);
    expect(((await unownedJobRes.json()) as { error: { code: string } }).error.code).toBe(
      "MISSING_SOURCE_LIBRARY",
    );

    // 2. P1-2 + P2-2: Dual-library DB where LIB-A has 1 photo (ALL LIB-A active photos in job),
    // while LIB-B has 1 active photo.
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "ONLY-LIBA/L0/001",
                asset_hash: "h-only-a",
                filename: "IMG_ONLY_A.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100001,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: now,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-B/L0/040",
            photos: [
              {
                local_id: "ONLY-LIBB/L0/001",
                asset_hash: "h-only-b",
                filename: "IMG_ONLY_B.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100002,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: now,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "ONLY-LIBA/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const jobARes = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["ONLY-LIBA/L0/001"] }),
      env,
    );
    expect(jobARes.status).toBe(201);
    const jobAId = ((await jobARes.json()) as { job: { id: number } }).job.id;

    // P2-2: Claiming LIB-A job with wrong-library mac-b rejects 409 LIBRARY_MISMATCH BEFORE mutating job!
    const claimWrongDev = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobAId}/claim`, {
        claim_idempotency_key: "claim-r6-wrong-dev",
        device_id: "mac-b",
      }),
      env,
    );
    expect(claimWrongDev.status).toBe(409);

    // Claiming with explicit device_id: "mac-a" mints grant strictly for "mac-a" EVEN THOUGH mac-b has newer last_seen_at!
    const claimARes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobAId}/claim`, {
        claim_idempotency_key: "claim-r6-mac-a",
        device_id: "mac-a",
      }),
      env,
    );
    expect(claimARes.status).toBe(200);
    const claimA = (await claimARes.json()) as {
      executionToken: string;
      bridgeGrant: { deviceId: string } | null;
    };
    expect(claimA.bridgeGrant?.deviceId).toBe("mac-a");

    // Consume grant on mac-a / LIB-A
    const consumeA = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${jobAId}/consume-grant`, {
          protocol_version: 3,
          execution_token: claimA.executionToken,
          device_id: "mac-a",
          library_id: "LIB-A/L0/040",
          local_ids: ["ONLY-LIBA/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };

    // P1-2: GET /api/staging MUST return reconcileSentinelIds: [] for Job A (since ONLY-LIBA is the
    // only LIB-A active photo, even though LIB-B has ONLY-LIBB!) AND reconcile with [] succeeds 200!
    const stagingDual = (await (
      await worker.fetch(userReq("GET", "/api/staging"), env)
    ).json()) as {
      deleteJobs: Array<{
        id: number;
        reconcileSentinelIds?: string[];
        sourceLibraryId?: string | null;
      }>;
    };
    const jobARecord = stagingDual.deleteJobs.find((j) => j.id === jobAId);
    expect(jobARecord?.sourceLibraryId).toBe("LIB-A/L0/040");
    expect(jobARecord?.reconcileSentinelIds).toEqual([]);

    const chalA = (await (
      await worker.fetch(userReq("POST", `/api/delete-jobs/${jobAId}/reconcile-challenge`), env)
    ).json()) as { reconcileToken: string; sentinelIds: string[] };
    expect(chalA.sentinelIds).toEqual([]);
    const checkedAtMsA = Date.now();
    const expA = Math.floor(checkedAtMsA / 1000) + 30;
    const sigA = await signBridgeReconcileProof(
      {
        deviceId: "mac-a",
        jobId: jobAId,
        executionNonce: consumeA.executionNonce,
        reconcileToken: chalA.reconcileToken,
        libraryId: "LIB-A/L0/040",
        checkedAtMs: checkedAtMsA,
        confirmedDeletedIds: ["ONLY-LIBA/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: [],
        exp: expA,
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobAId}/reconcile`, {
            mode: "bridge_verified",
            confirmed_deleted_ids: ["ONLY-LIBA/L0/001"],
            remaining_ids: [],
            reconcile_proof: {
              device_id: "mac-a",
              job_id: jobAId,
              execution_nonce: consumeA.executionNonce,
              reconcile_token: chalA.reconcileToken,
              library_id: "LIB-A/L0/040",
              checked_at_ms: checkedAtMsA,
              verified_sentinel_ids: [],
              exp: expA,
              sig: sigA,
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 3. P1-3: External delete -> restore invalidates queued AND claimed delete jobs + stage_delete intent!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "EXT-Q/L0/001",
                asset_hash: "h-ext-q",
                filename: "IMG_EXT_Q.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100010,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000,
              },
              {
                local_id: "EXT-C/L0/001",
                asset_hash: "h-ext-c",
                filename: "IMG_EXT_C.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100011,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "EXT-Q/L0/001", decision: "stage_delete", expected_version: 1 },
              { photo_id: "EXT-C/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const queuedJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["EXT-Q/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const claimedJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["EXT-C/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const extClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${claimedJobId}/claim`, {
          claim_idempotency_key: "claim-r6-ext-c",
          device_id: "mac-a",
        }),
        env,
      )
    ).json()) as { executionToken: string };

    // External delete in Apple Photos (synced_at=1100) -> then restore from Recently Deleted (synced_at=1200)
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "EXT-Q/L0/001",
                asset_hash: "h-ext-q",
                filename: "IMG_EXT_Q.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100010,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "deleted",
                synced_at: 1100,
              },
              {
                local_id: "EXT-C/L0/001",
                asset_hash: "h-ext-c",
                filename: "IMG_EXT_C.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100011,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "deleted",
                synced_at: 1100,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    // Queued job was auto-cancelled!
    expect(
      (
        await db.prepare("SELECT status FROM delete_jobs WHERE id = ?").bind(queuedJobId).first<{
          status: string;
        }>()
      )?.status,
    ).toBe("cancelled");

    // Restore both photos (synced_at=1200 > 1100)
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "EXT-Q/L0/001",
                asset_hash: "h-ext-q",
                filename: "IMG_EXT_Q.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100010,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1200,
              },
              {
                local_id: "EXT-C/L0/001",
                asset_hash: "h-ext-c",
                filename: "IMG_EXT_C.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100011,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1200,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Old claimed job MUST reject consume-grant with 409 PROTECTION_CHANGED AND both restored
    // photos MUST be 'pending' (NOT stage_delete)!
    const consumeRestoredRes = await worker.fetch(
      bridgeReq("POST", `/api/bridge/delete-jobs/${claimedJobId}/consume-grant`, {
        protocol_version: 3,
        execution_token: extClaim.executionToken,
        device_id: "mac-a",
        library_id: "LIB-A/L0/040",
        local_ids: ["EXT-C/L0/001"],
        protected_ids: [],
      }),
      env,
    );
    expect(consumeRestoredRes.status).toBe(409);
    expect(
      (
        await db
          .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'EXT-Q/L0/001'")
          .first<{ decision: string }>()
      )?.decision,
    ).toBe("pending");
    expect(
      (
        await db
          .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'EXT-C/L0/001'")
          .first<{ decision: string }>()
      )?.decision,
    ).toBe("pending");

    // 4. P1-4: Delayed /complete receipt MUST NOT overwrite a photo restored & re-synced AFTER consume-grant!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "LATE-REC/L0/001",
                asset_hash: "h-late-rec",
                filename: "IMG_LATE.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100020,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        decisions: [{ photo_id: "LATE-REC/L0/001", decision: "stage_delete", expected_version: 1 }],
      }),
      env,
    );
    const lateJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["LATE-REC/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const lateClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${lateJobId}/claim`, {
          claim_idempotency_key: "claim-r6-late",
          device_id: "mac-a",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const lateConsume = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${lateJobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: lateClaim.executionToken,
          device_id: "mac-a",
          library_id: "LIB-A/L0/040",
          local_ids: ["LATE-REC/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };

    // T3: User restored photo in Apple Photos and newer active snapshot synced (synced_at=2500 > 2000)!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "LATE-REC/L0/001",
                asset_hash: "h-late-rec",
                filename: "IMG_LATE_RESTORED.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798100020,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2500,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // T4: Delayed signed /complete receipt from T1 arrives -> MUST reject 409 CONFLICT!
    const lateExecMs = Date.now();
    const lateProof = await signBridgeCompletionProof(
      {
        deviceId: "mac-a",
        jobId: lateJobId,
        executionToken: lateClaim.executionToken,
        executionNonce: lateConsume.executionNonce,
        status: "completed",
        executedAtMs: lateExecMs,
        deletedIds: ["LATE-REC/L0/001"],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    const lateCompleteRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${lateJobId}/complete`, {
        execution_token: lateClaim.executionToken,
        execution_nonce: lateConsume.executionNonce,
        device_id: "mac-a",
        executed_at_ms: lateExecMs,
        completion_proof: lateProof,
        status: "completed",
        deleted_ids: ["LATE-REC/L0/001"],
        skipped_ids: [],
      }),
      env,
    );
    expect(lateCompleteRes.status).toBe(409);
    expect(((await lateCompleteRes.json()) as { error: { code: string } }).error.code).toBe(
      "CONFLICT",
    );
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'LATE-REC/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("active");

    // 5. P2-4: Concurrent cross-day move (A -> B -> C) atomically captures intermediate day B inside
    // db.batch() and zeroes B.photo_count even when Request 1 moved A -> B right before Request 2's batch!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            days: [
              { day_key: "2026-12-28", month_day: "12-28", photo_count: 1, sync_policy: "none" },
              { day_key: "2026-12-29", month_day: "12-29", photo_count: 0, sync_policy: "none" },
              { day_key: "2026-12-30", month_day: "12-30", photo_count: 0, sync_policy: "none" },
            ],
            photos: [
              {
                local_id: "MOVE-ABC/L0/001",
                asset_hash: "h-move-abc",
                filename: "IMG_MOVE.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798200000,
                day_key: "2026-12-28",
                month_day: "12-28",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    // Simulate Request 1 moving A (12-28) -> B (12-29) right BEFORE Request 2's db.batch() runs (moving -> C 12-30)!
    let injectedMoveAB = false;
    const racingMoveDb = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (stmts: D1PreparedStatement[]) => {
        if (!injectedMoveAB) {
          injectedMoveAB = true;
          await worker.fetch(
            bridgeReq("POST", "/api/bridge/ingest", {
              library_id: "LIB-A/L0/040",
              photos: [
                {
                  local_id: "MOVE-ABC/L0/001",
                  asset_hash: "h-move-abc",
                  filename: "IMG_MOVE.HEIC",
                  uti: "public.heic",
                  orig_bytes: 500_000,
                  creation_ts: 1798200000,
                  day_key: "2026-12-29",
                  month_day: "12-29",
                  pixel_width: 4000,
                  pixel_height: 3000,
                  is_favorite: 0,
                  adjustments_state: 0,
                  can_delete: 1,
                  cloud_sync_tier: "none",
                  asset_status: "active",
                  synced_at: 3100,
                },
              ],
            }),
            env,
          );
        }
        return db.batch(stmts);
      },
    } as unknown as D1Database;
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "MOVE-ABC/L0/001",
                asset_hash: "h-move-abc",
                filename: "IMG_MOVE.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798200000,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3200,
              },
            ],
          }),
          makeEnv(racingMoveDb),
        )
      ).status,
    ).toBe(200);
    const abcDays = await db
      .prepare(
        "SELECT day_key, photo_count FROM days WHERE day_key IN ('2026-12-28','2026-12-29','2026-12-30') ORDER BY day_key",
      )
      .all<{ day_key: string; photo_count: number }>();
    expect(abcDays.results).toEqual([
      { day_key: "2026-12-28", photo_count: 0 },
      { day_key: "2026-12-29", photo_count: 0 },
      { day_key: "2026-12-30", photo_count: 1 },
    ]);
    // Scratch table is cleanly emptied after commit!
    expect(
      (
        await db
          .prepare("SELECT COUNT(*) AS cnt FROM ingest_affected_days_scratch")
          .first<{ cnt: number }>()
      )?.cnt,
    ).toBe(0);

    // 6. P2-5: Adding a new uncovered editable member to a RESOLVED cluster re-opens it to 'pending'
    // and updates days.pending_quiz_count -> 1!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "REOPEN-1/L0/001",
                asset_hash: "h-ro-1",
                filename: "RO_1.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798210000,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 4000,
              },
              {
                local_id: "REOPEN-2/L0/001",
                asset_hash: "h-ro-2",
                filename: "RO_2.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798210001,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 4000,
              },
            ],
            burst_clusters: [
              {
                id: "cluster-reopen-test",
                day_key: "2026-12-30",
                kind: "similar_burst",
                start_ts: 1798210000,
                span_sec: 2,
                photo_count: 2,
                recommended_keep_count: 1,
                winner_photo_id: "REOPEN-1/L0/001",
                updated_at: 4000,
                members: [
                  { photo_id: "REOPEN-1/L0/001", rank_order: 1, recommended_keep: 1 },
                  { photo_id: "REOPEN-2/L0/001", rank_order: 2, recommended_keep: 0 },
                ],
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    // Resolve cluster
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            cluster_id: "cluster-reopen-test",
            cluster_status: "resolved",
            decisions: [
              { photo_id: "REOPEN-1/L0/001", decision: "keep", expected_version: 1 },
              { photo_id: "REOPEN-2/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT cluster_status FROM burst_clusters WHERE id = 'cluster-reopen-test'")
          .first<{ cluster_status: string }>()
      )?.cluster_status,
    ).toBe("resolved");

    // Append 3rd uncovered active photo -> cluster MUST re-open to 'pending' & day pending_quiz_count = 1!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-A/L0/040",
            photos: [
              {
                local_id: "REOPEN-3/L0/001",
                asset_hash: "h-ro-3",
                filename: "RO_3.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798210002,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 4100,
              },
            ],
            burst_clusters: [
              {
                id: "cluster-reopen-test",
                day_key: "2026-12-30",
                kind: "similar_burst",
                start_ts: 1798210000,
                span_sec: 3,
                photo_count: 3,
                recommended_keep_count: 1,
                winner_photo_id: "REOPEN-1/L0/001",
                updated_at: 4100,
                members_mode: "append",
                members: [{ photo_id: "REOPEN-3/L0/001", rank_order: 3, recommended_keep: 0 }],
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT cluster_status FROM burst_clusters WHERE id = 'cluster-reopen-test'")
          .first<{ cluster_status: string }>()
      )?.cluster_status,
    ).toBe("pending");
    expect(
      await db
        .prepare("SELECT pending_quiz_count, triage_status FROM days WHERE day_key = '2026-12-30'")
        .first<{ pending_quiz_count: number; triage_status: string }>(),
    ).toEqual({ pending_quiz_count: 1, triage_status: "in_progress" });
  });

  it("Round 7 P1-1..P2-5 regressions: signed executedAt dialog-window protection, cross-library ingest conflict rejection, reconcile post-proof restore baseline, dual executing jobs sentinel non-deadlock, missing pre-0008 baseline fail-closed, fractional synced_at, restored cluster member re-open, and explicit protection queued job recalculation", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);

    // Register device on dedicated LIB-R7
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-r7",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-R7/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 1. P1-1: Snapshot collected WHILE PhotoKit confirmation dialog was open (T_consume=now-30,
    // snapshot=now-15, user confirms PhotoKit at executed_at=now-5, /complete arrives, then delayed
    // snapshot=now-15 arrives) MUST NOT resurrect the deleted photo!
    const tConsume = now - 30;
    const tDialogSnap = now - 15;
    const tExecuted = now - 5;
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R7/L0/040",
            days: [
              { day_key: "2026-12-31", month_day: "12-31", photo_count: 4, sync_policy: "none" },
            ],
            photos: [
              {
                local_id: "R7-DLG/L0/001",
                asset_hash: "h-r7-dlg",
                filename: "IMG_R7_DLG.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798300000,
                day_key: "2026-12-31",
                month_day: "12-31",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: tConsume - 10,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        decisions: [{ photo_id: "R7-DLG/L0/001", decision: "stage_delete", expected_version: 1 }],
      }),
      env,
    );
    const dlgJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["R7-DLG/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const dlgClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${dlgJobId}/claim`, {
          claim_idempotency_key: "claim-r7-dlg",
          device_id: "mac-r7",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const dlgConsume = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${dlgJobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: dlgClaim.executionToken,
          device_id: "mac-r7",
          library_id: "LIB-R7/L0/040",
          local_ids: ["R7-DLG/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };
    // Force consumed_at back to tConsume to simulate dialog staying open 25s before confirmation
    await db
      .prepare("UPDATE delete_job_executions SET consumed_at = ? WHERE job_id = ?")
      .bind(tConsume, dlgJobId)
      .run();

    const tExecutedMs = tExecuted * 1000;
    const dlgProof = await signBridgeCompletionProof(
      {
        deviceId: "mac-r7",
        jobId: dlgJobId,
        executionToken: dlgClaim.executionToken,
        executionNonce: dlgConsume.executionNonce,
        status: "completed",
        executedAtMs: tExecutedMs,
        deletedIds: ["R7-DLG/L0/001"],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${dlgJobId}/complete`, {
            execution_token: dlgClaim.executionToken,
            execution_nonce: dlgConsume.executionNonce,
            device_id: "mac-r7",
            executed_at_ms: tExecutedMs,
            completion_proof: dlgProof,
            status: "completed",
            deleted_ids: ["R7-DLG/L0/001"],
            skipped_ids: [],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Delayed snapshot collected during dialog (tDialogSnap > tConsume, BUT tDialogSnap < tExecuted!) arrives:
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R7/L0/040",
            photos: [
              {
                local_id: "R7-DLG/L0/001",
                asset_hash: "h-r7-dlg",
                filename: "IMG_R7_DLG_STALE.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798300000,
                day_key: "2026-12-31",
                month_day: "12-31",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: tDialogSnap,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    // MUST remain deleted because tDialogSnap <= tExecuted!
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'R7-DLG/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("deleted");

    // 2. P1-3: Re-ingesting a LIB-R7 photo under a conflicting library_id ("LIB-ROGUE") MUST reject
    // the ENTIRE batch 409 LIBRARY_MISMATCH without modifying photos!
    const rogueRes = await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        library_id: "LIB-ROGUE/L0/040",
        photos: [
          {
            local_id: "R7-DLG/L0/001",
            asset_hash: "h-r7-dlg",
            filename: "HIJACKED.HEIC",
            uti: "public.heic",
            orig_bytes: 500_000,
            creation_ts: 1798300000,
            day_key: "2026-12-31",
            month_day: "12-31",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: now + 100,
          },
        ],
      }),
      env,
    );
    expect(rogueRes.status).toBe(409);
    expect(((await rogueRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );
    expect(
      (
        await db
          .prepare("SELECT filename FROM photos WHERE local_id = 'R7-DLG/L0/001'")
          .first<{ filename: string }>()
      )?.filename,
    ).toBe("IMG_R7_DLG.HEIC");

    // 3. P1-5 + P1-4 + P2-2: Two concurrent executing jobs covering the ONLY two active photos in
    // LIB-R7 MUST NOT deadlock each other's sentinels; missing baseline rejects /complete (P2-2);
    // post-proof restore snapshot rejects /reconcile 409 CONFLICT (P1-4)!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R7/L0/040",
            photos: [
              {
                local_id: "R7-EXA/L0/001",
                asset_hash: "h-r7-exa",
                filename: "EXA.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798300010,
                day_key: "2026-12-31",
                month_day: "12-31",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2000,
              },
              {
                local_id: "R7-EXB/L0/001",
                asset_hash: "h-r7-exb",
                filename: "EXB.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798300011,
                day_key: "2026-12-31",
                month_day: "12-31",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2000,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        decisions: [
          { photo_id: "R7-EXA/L0/001", decision: "stage_delete", expected_version: 1 },
          { photo_id: "R7-EXB/L0/001", decision: "stage_delete", expected_version: 1 },
        ],
      }),
      env,
    );
    const jobAId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["R7-EXA/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const jobBId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["R7-EXB/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const claimA = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${jobAId}/claim`, {
          claim_idempotency_key: "claim-r7-exa",
          device_id: "mac-r7",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const claimB = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${jobBId}/claim`, {
          claim_idempotency_key: "claim-r7-exb",
          device_id: "mac-r7",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const consumeA = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${jobAId}/consume-grant`, {
          protocol_version: 3,
          execution_token: claimA.executionToken,
          device_id: "mac-r7",
          library_id: "LIB-R7/L0/040",
          local_ids: ["R7-EXA/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };
    const consumeB = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${jobBId}/consume-grant`, {
          protocol_version: 3,
          execution_token: claimB.executionToken,
          device_id: "mac-r7",
          library_id: "LIB-R7/L0/040",
          local_ids: ["R7-EXB/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };

    // P2-2: Delete baseline row for jobA (simulating pre-0008 executing job) -> /complete MUST reject 409 CONFLICT!
    await db
      .prepare("DELETE FROM delete_job_execution_baselines WHERE job_id = ?")
      .bind(jobAId)
      .run();
    const missingBaseExecMs = Date.now();
    const missingBaseProof = await signBridgeCompletionProof(
      {
        deviceId: "mac-r7",
        jobId: jobAId,
        executionToken: claimA.executionToken,
        executionNonce: consumeA.executionNonce,
        status: "completed",
        executedAtMs: missingBaseExecMs,
        deletedIds: ["R7-EXA/L0/001"],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobAId}/complete`, {
            execution_token: claimA.executionToken,
            execution_nonce: consumeA.executionNonce,
            device_id: "mac-r7",
            executed_at_ms: missingBaseExecMs,
            completion_proof: missingBaseProof,
            status: "completed",
            deleted_ids: ["R7-EXA/L0/001"],
            skipped_ids: [],
          }),
          env,
        )
      ).status,
    ).toBe(409);

    // P1-5: Both executing jobs get reconcileSentinelIds: [] (neither picks the other's executing photo!)
    const dualStaging = (await (
      await worker.fetch(userReq("GET", "/api/staging"), env)
    ).json()) as {
      deleteJobs: Array<{
        id: number;
        reconcileSentinelIds?: string[];
      }>;
    };
    const recA = dualStaging.deleteJobs.find((j) => j.id === jobAId);
    const recB = dualStaging.deleteJobs.find((j) => j.id === jobBId);
    expect(recA?.reconcileSentinelIds).toEqual([]);
    expect(recB?.reconcileSentinelIds).toEqual([]);

    // P1-4 + R8 P1-3: Reconcile challenge issued for Job A against server baseline 2000; BEFORE
    // /reconcile arrives, R7-EXA receives a newer active sync snapshot (2500) -> /reconcile MUST reject 409 CONFLICT!
    const chalR7A = (await (
      await worker.fetch(userReq("POST", `/api/delete-jobs/${jobAId}/reconcile-challenge`), env)
    ).json()) as { reconcileToken: string };
    const checkedMsR7 = Date.now();
    const expR7 = Math.floor(checkedMsR7 / 1000) + 30;
    const sigR7A = await signBridgeReconcileProof(
      {
        deviceId: "mac-r7",
        jobId: jobAId,
        executionNonce: consumeA.executionNonce,
        reconcileToken: chalR7A.reconcileToken,
        libraryId: "LIB-R7/L0/040",
        checkedAtMs: checkedMsR7,
        confirmedDeletedIds: ["R7-EXA/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: [],
        exp: expR7,
      },
      TEST_BRIDGE_SECRET,
    );
    await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        library_id: "LIB-R7/L0/040",
        photos: [
          {
            local_id: "R7-EXA/L0/001",
            asset_hash: "h-r7-exa",
            filename: "EXA_RESTORED.HEIC",
            uti: "public.heic",
            orig_bytes: 500_000,
            creation_ts: 1798300010,
            day_key: "2026-12-31",
            month_day: "12-31",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: 2500,
          },
        ],
      }),
      env,
    );
    const staleReconcileA = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${jobAId}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: ["R7-EXA/L0/001"],
        remaining_ids: [],
        reconcile_proof: {
          device_id: "mac-r7",
          job_id: jobAId,
          execution_nonce: consumeA.executionNonce,
          reconcile_token: chalR7A.reconcileToken,
          library_id: "LIB-R7/L0/040",
          checked_at_ms: checkedMsR7,
          verified_sentinel_ids: [],
          exp: expR7,
          sig: sigR7A,
        },
      }),
      env,
    );
    expect(staleReconcileA.status).toBe(409);
    expect(((await staleReconcileA.json()) as { error: { code: string } }).error.code).toBe(
      "CONFLICT",
    );

    // Meanwhile Job B reconciles cleanly with server challenge + verified_sentinel_ids: [] (P1-5)!
    const chalR7B = (await (
      await worker.fetch(userReq("POST", `/api/delete-jobs/${jobBId}/reconcile-challenge`), env)
    ).json()) as { reconcileToken: string; sentinelIds: string[] };
    expect(chalR7B.sentinelIds).toEqual([]);
    const sigR7B = await signBridgeReconcileProof(
      {
        deviceId: "mac-r7",
        jobId: jobBId,
        executionNonce: consumeB.executionNonce,
        reconcileToken: chalR7B.reconcileToken,
        libraryId: "LIB-R7/L0/040",
        checkedAtMs: checkedMsR7,
        confirmedDeletedIds: ["R7-EXB/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: [],
        exp: expR7,
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${jobBId}/reconcile`, {
            mode: "bridge_verified",
            confirmed_deleted_ids: ["R7-EXB/L0/001"],
            remaining_ids: [],
            reconcile_proof: {
              device_id: "mac-r7",
              job_id: jobBId,
              execution_nonce: consumeB.executionNonce,
              reconcile_token: chalR7B.reconcileToken,
              library_id: "LIB-R7/L0/040",
              checked_at_ms: checkedMsR7,
              verified_sentinel_ids: [],
              exp: expR7,
              sig: sigR7B,
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 4. P2-3 + P2-4 + P2-5: Fractional synced_at (1100.75 -> 1200.25) on claimed job & resolved
    // cluster member restore re-opens resolved cluster + explicit protection recalculates & cancels queued jobs!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R7/L0/040",
            photos: [
              {
                local_id: "R7-FRAC/L0/001",
                asset_hash: "h-r7-frac",
                filename: "FRAC.HEIC",
                uti: "public.heic",
                orig_bytes: 600_000,
                creation_ts: 1798300020,
                day_key: "2026-12-31",
                month_day: "12-31",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000.25,
              },
              {
                local_id: "R7-PQ1/L0/001",
                asset_hash: "h-r7-pq1",
                filename: "PQ1.HEIC",
                uti: "public.heic",
                orig_bytes: 700_000,
                creation_ts: 1798300021,
                day_key: "2026-12-31",
                month_day: "12-31",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000,
              },
              {
                local_id: "R7-PQ2/L0/001",
                asset_hash: "h-r7-pq2",
                filename: "PQ2.HEIC",
                uti: "public.heic",
                orig_bytes: 800_000,
                creation_ts: 1798300022,
                day_key: "2026-12-31",
                month_day: "12-31",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000,
              },
            ],
            burst_clusters: [
              {
                id: "cluster-r7-restore",
                day_key: "2026-12-31",
                kind: "similar_burst",
                start_ts: 1798300020,
                span_sec: 5,
                photo_count: 2,
                recommended_keep_count: 1,
                winner_photo_id: "R7-PQ1/L0/001",
                updated_at: 1000,
                members: [
                  { photo_id: "R7-PQ1/L0/001", rank_order: 1, recommended_keep: 1 },
                  { photo_id: "R7-FRAC/L0/001", rank_order: 2, recommended_keep: 0 },
                ],
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Resolve cluster (PQ1 keep, FRAC stage_delete) and claim a job on FRAC
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            cluster_id: "cluster-r7-restore",
            cluster_status: "resolved",
            decisions: [
              { photo_id: "R7-PQ1/L0/001", decision: "keep", expected_version: 1 },
              { photo_id: "R7-FRAC/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const fracJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["R7-FRAC/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    await worker.fetch(
      userReq("POST", `/api/delete-jobs/${fracJobId}/claim`, {
        claim_idempotency_key: "claim-r7-frac",
        device_id: "mac-r7",
      }),
      env,
    );

    // P2-3: Fractional external delete (1100.75) -> writes REAL deleted_at=1100.75 -> restore at 1200.25!
    await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        library_id: "LIB-R7/L0/040",
        photos: [
          {
            local_id: "R7-FRAC/L0/001",
            asset_hash: "h-r7-frac",
            filename: "FRAC.HEIC",
            uti: "public.heic",
            orig_bytes: 600_000,
            creation_ts: 1798300020,
            day_key: "2026-12-31",
            month_day: "12-31",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "deleted",
            synced_at: 1100.75,
          },
        ],
      }),
      env,
    );
    expect(
      (
        await db
          .prepare("SELECT deleted_at FROM photo_safety_state WHERE photo_id = 'R7-FRAC/L0/001'")
          .first<{ deleted_at: number }>()
      )?.deleted_at,
    ).toBeCloseTo(1100.75, 5);

    // Photo-only restore (1200.25) -> resets stage_delete->pending AND re-opens resolved cluster-r7-restore (P2-4)!
    await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        library_id: "LIB-R7/L0/040",
        photos: [
          {
            local_id: "R7-FRAC/L0/001",
            asset_hash: "h-r7-frac",
            filename: "FRAC.HEIC",
            uti: "public.heic",
            orig_bytes: 600_000,
            creation_ts: 1798300020,
            day_key: "2026-12-31",
            month_day: "12-31",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: 1200.25,
          },
        ],
      }),
      env,
    );
    expect(
      (
        await db
          .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'R7-FRAC/L0/001'")
          .first<{ decision: string }>()
      )?.decision,
    ).toBe("pending");
    expect(
      (
        await db
          .prepare("SELECT cluster_status FROM burst_clusters WHERE id = 'cluster-r7-restore'")
          .first<{ cluster_status: string }>()
      )?.cluster_status,
    ).toBe("pending");
    expect(
      (
        await db
          .prepare("SELECT pending_quiz_count FROM days WHERE day_key = '2026-12-31'")
          .first<{ pending_quiz_count: number }>()
      )?.pending_quiz_count,
    ).toBe(1);

    // P2-5: Explicit protection on queued job with 2 photos -> photo_count drops 2->1 -> second protection auto-cancels!
    await worker.fetch(
      userReq("POST", "/api/triage/decisions", {
        decisions: [
          { photo_id: "R7-PQ1/L0/001", decision: "stage_delete", expected_version: 2 },
          { photo_id: "R7-PQ2/L0/001", decision: "stage_delete", expected_version: 1 },
        ],
      }),
      env,
    );
    const pqJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", {
            photo_ids: ["R7-PQ1/L0/001", "R7-PQ2/L0/001"],
          }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;

    // Protect PQ1 -> queued job photo_count updates 2 -> 1, estimated_bytes updates 1_500_000 -> 800_000!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R7/L0/040",
            triage_decisions: [
              {
                photo_id: "R7-PQ1/L0/001",
                decision: "protected",
                decided_by: "ai",
                decided_at: now,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      await db
        .prepare("SELECT status, photo_count, estimated_bytes FROM delete_jobs WHERE id = ?")
        .bind(pqJobId)
        .first<{ status: string; photo_count: number; estimated_bytes: number }>(),
    ).toEqual({ status: "queued", photo_count: 1, estimated_bytes: 800_000 });

    // Protect PQ2 -> queued job auto-cancels with photo_count = 0!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R7/L0/040",
            triage_decisions: [
              {
                photo_id: "R7-PQ2/L0/001",
                decision: "protected",
                decided_by: "ai",
                decided_at: now,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      await db
        .prepare("SELECT status, photo_count, estimated_bytes FROM delete_jobs WHERE id = ?")
        .bind(pqJobId)
        .first<{ status: string; photo_count: number; estimated_bytes: number }>(),
    ).toEqual({ status: "cancelled", photo_count: 0, estimated_bytes: 0 });
  });

  it("Round 8 P1-2, P1-3, P1-4, P2-4, P3-1 regressions: sub-second executedAtMs prevents same-second resurrection, server single-use reconcile-challenge blocks stale proof mixing & replay, unknown-origin & cross-library auxiliary-only ingests reject 409, v2 consume-grant rejects 409 BRIDGE_UPGRADE_REQUIRED, and delete_jobs.executed_at records signed execution timestamp", async () => {
    const env = makeEnv();
    const nowSec = Math.floor(Date.now() / 1000);

    // Register two distinct libraries (LIB-R8A and LIB-R8B) to guarantee multi-library environment!
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-r8a",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-R8A/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          bridgeReq("PUT", "/api/bridge/register", {
            device_id: "mac-r8b",
            bridge_url: "https://picky-bridge.dev.hexly.ai",
            bridge_secret: TEST_BRIDGE_SECRET,
            library_id: "LIB-R8B/L0/040",
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Seed photos in LIB-R8A:
    // - R8-SUBSEC/L0/001: for P1-2 same-second sub-second precision + P3-1 executed_at accuracy
    // - R8-CHAL/L0/001: for P1-3 server single-use reconcile-challenge binding & replay prevention
    // - R8-FAIL/L0/001: for P3-1 failed path signed executed_at + P2-4 v2 consume-grant rejection
    // - R8-GUARD/L0/001: document-protected photo for P1-4 unknown-origin & cross-library auxiliary-only rejection
    const baseSec = nowSec - 600;
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R8A/L0/040",
            days: [
              { day_key: "2026-12-30", month_day: "12-30", photo_count: 4, sync_policy: "none" },
            ],
            photos: [
              {
                local_id: "R8-SUBSEC/L0/001",
                asset_hash: "h-r8-subsec",
                filename: "SUBSEC.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798400001,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: baseSec,
              },
              {
                local_id: "R8-CHAL/L0/001",
                asset_hash: "h-r8-chal",
                filename: "CHAL.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798400002,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: baseSec,
              },
              {
                local_id: "R8-FAIL/L0/001",
                asset_hash: "h-r8-fail",
                filename: "FAIL.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798400003,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: baseSec,
              },
              {
                local_id: "R8-GUARD/L0/001",
                asset_hash: "h-r8-guard",
                filename: "GUARD.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798400004,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: baseSec,
              },
            ],
            photo_ai_analysis: [
              {
                photo_id: "R8-GUARD/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "document",
                category_probs_json: JSON.stringify({ document: 0.99 }),
                blur_prob: 0.01,
                qual_score: 3.1,
                triage_at: baseSec,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 1. P1-4: Unknown-origin batch (NO library_id, NO device_id in multi-library env) attempting to
    // update LIB-R8A's photo OR its auxiliary AI analysis/triage decision MUST reject 409 LIBRARY_MISMATCH!
    const unknownPhotoRes = await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        photos: [
          {
            local_id: "R8-GUARD/L0/001",
            asset_hash: "h-r8-guard",
            filename: "UNKNOWN_OVERWRITE.HEIC",
            uti: "public.heic",
            orig_bytes: 500_000,
            creation_ts: 1798400004,
            day_key: "2026-12-30",
            month_day: "12-30",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: nowSec,
          },
        ],
      }),
      env,
    );
    expect(unknownPhotoRes.status).toBe(409);
    expect(((await unknownPhotoRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );

    const unknownAuxRes = await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        photo_ai_analysis: [
          {
            photo_id: "R8-GUARD/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v4",
            effective_category: "scenery_life",
            category_probs_json: JSON.stringify({ scenery_life: 0.95 }),
            blur_prob: 0.9,
            qual_score: 0.2,
            triage_at: nowSec,
          },
        ],
      }),
      env,
    );
    expect(unknownAuxRes.status).toBe(409);
    expect(((await unknownAuxRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );

    // Explicit LIB-R8B batch with photos: [] attempting to strip LIB-R8A's document protection or
    // inject stage_delete decision MUST reject 409 LIBRARY_MISMATCH!
    const crossLibAuxRes = await worker.fetch(
      bridgeReq("POST", "/api/bridge/ingest", {
        library_id: "LIB-R8B/L0/040",
        photo_ai_analysis: [
          {
            photo_id: "R8-GUARD/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v4",
            effective_category: "scenery_life",
            category_probs_json: JSON.stringify({ scenery_life: 0.95 }),
            blur_prob: 0.9,
            qual_score: 0.2,
            triage_at: nowSec,
          },
        ],
        triage_decisions: [
          {
            photo_id: "R8-GUARD/L0/001",
            decision: "stage_delete",
            decided_by: "ai",
            decided_at: nowSec,
          },
        ],
      }),
      env,
    );
    expect(crossLibAuxRes.status).toBe(409);
    expect(((await crossLibAuxRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );
    expect(
      (
        await db
          .prepare(
            "SELECT effective_category FROM photo_ai_analysis WHERE photo_id = 'R8-GUARD/L0/001'",
          )
          .first<{ effective_category: string }>()
      )?.effective_category,
    ).toBe("document");

    // Stage the 3 deletable photos
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "R8-SUBSEC/L0/001", decision: "stage_delete", expected_version: 1 },
              { photo_id: "R8-CHAL/L0/001", decision: "stage_delete", expected_version: 1 },
              { photo_id: "R8-FAIL/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 2. P1-2 + P3-1: Same-second sub-second precision boundary & signed executed_at accuracy!
    // consumed_at = baseSec + 100 (e.g. T+100)
    // pre-delete snapshot captured at same second: (baseSec + 200).25
    // PhotoKit completes at same second: (baseSec + 200).80 -> executed_at_ms = (baseSec + 200) * 1000 + 800
    // Delayed receipt arrives at nowSec (~400s later!) ->
    //   a) delete_jobs.executed_at MUST equal (baseSec + 200).8 (signed time), distinct from finalized_at!
    //   b) Delayed pre-delete snapshot (baseSec + 200).25 MUST stay deleted!
    //   c) Post-delete restore snapshot (baseSec + 200).85 MUST restore to active!
    const subJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["R8-SUBSEC/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const subClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${subJobId}/claim`, {
          claim_idempotency_key: "claim-r8-subsec",
          device_id: "mac-r8a",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const subConsume = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${subJobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: subClaim.executionToken,
          device_id: "mac-r8a",
          library_id: "LIB-R8A/L0/040",
          local_ids: ["R8-SUBSEC/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };
    await db
      .prepare("UPDATE delete_job_executions SET consumed_at = ? WHERE job_id = ?")
      .bind(baseSec + 100, subJobId)
      .run();

    const sameSecBase = baseSec + 200;
    const subExecutedAtMs = sameSecBase * 1000 + 800; // .800s
    const subProof = await signBridgeCompletionProof(
      {
        deviceId: "mac-r8a",
        jobId: subJobId,
        executionToken: subClaim.executionToken,
        executionNonce: subConsume.executionNonce,
        status: "completed",
        executedAtMs: subExecutedAtMs,
        deletedIds: ["R8-SUBSEC/L0/001"],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${subJobId}/complete`, {
            execution_token: subClaim.executionToken,
            execution_nonce: subConsume.executionNonce,
            device_id: "mac-r8a",
            executed_at_ms: subExecutedAtMs,
            completion_proof: subProof,
            status: "completed",
            deleted_ids: ["R8-SUBSEC/L0/001"],
            skipped_ids: [],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // P3-1: delete_jobs.executed_at == signed time (sameSecBase + 0.8), NOT arrival time nowSec!
    const subJobRecord = await db
      .prepare(
        `SELECT dj.executed_at, fo.finalized_at
         FROM delete_jobs dj
         JOIN delete_job_final_outcomes fo ON fo.job_id = dj.id
         WHERE dj.id = ?`,
      )
      .bind(subJobId)
      .first<{ executed_at: number; finalized_at: number }>();
    expect(subJobRecord?.executed_at).toBeCloseTo(sameSecBase + 0.8, 5);
    expect(subJobRecord?.finalized_at).toBeGreaterThanOrEqual(nowSec);
    expect((subJobRecord?.finalized_at ?? 0) - (subJobRecord?.executed_at ?? 0)).toBeGreaterThan(
      300,
    );

    // Delayed same-second PRE-delete snapshot (.25s < .80s) MUST NOT resurrect!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R8A/L0/040",
            photos: [
              {
                local_id: "R8-SUBSEC/L0/001",
                asset_hash: "h-r8-subsec",
                filename: "SUBSEC_PRE_DELETE.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798400001,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: sameSecBase + 0.25,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'R8-SUBSEC/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("deleted");

    // Same-second POST-delete restore snapshot (.85s > .80s) restores cleanly!
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R8A/L0/040",
            photos: [
              {
                local_id: "R8-SUBSEC/L0/001",
                asset_hash: "h-r8-subsec",
                filename: "SUBSEC_RESTORED.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798400001,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: sameSecBase + 0.85,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT asset_status FROM photos WHERE local_id = 'R8-SUBSEC/L0/001'")
          .first<{ asset_status: string }>()
      )?.asset_status,
    ).toBe("active");

    // 3. P2-4 + P3-1 (failed path): Pre-v3 Bridge calling /consume-grant (missing protocol_version or
    // protocol_version=2) MUST reject 409 BRIDGE_UPGRADE_REQUIRED BEFORE PhotoKit! Then valid v3
    // failed completion MUST record signed executed_at on delete_jobs!
    const failJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["R8-FAIL/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const failClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${failJobId}/claim`, {
          claim_idempotency_key: "claim-r8-fail",
          device_id: "mac-r8a",
        }),
        env,
      )
    ).json()) as { executionToken: string };

    for (const legacyBody of [
      {
        execution_token: failClaim.executionToken,
        device_id: "mac-r8a",
        library_id: "LIB-R8A/L0/040",
        local_ids: ["R8-FAIL/L0/001"],
        protected_ids: [],
      },
      {
        protocol_version: 2,
        execution_token: failClaim.executionToken,
        device_id: "mac-r8a",
        library_id: "LIB-R8A/L0/040",
        local_ids: ["R8-FAIL/L0/001"],
        protected_ids: [],
      },
    ]) {
      const legacyConsumeRes = await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${failJobId}/consume-grant`, legacyBody),
        env,
      );
      expect(legacyConsumeRes.status).toBe(409);
      expect(((await legacyConsumeRes.json()) as { error: { code: string } }).error.code).toBe(
        "BRIDGE_UPGRADE_REQUIRED",
      );
    }

    const failConsume = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${failJobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: failClaim.executionToken,
          device_id: "mac-r8a",
          library_id: "LIB-R8A/L0/040",
          local_ids: ["R8-FAIL/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };
    const failSignedAtMs = (baseSec + 250) * 1000 + 400;
    const failSignedProof = await signBridgeCompletionProof(
      {
        deviceId: "mac-r8a",
        jobId: failJobId,
        executionToken: failClaim.executionToken,
        executionNonce: failConsume.executionNonce,
        status: "failed",
        executedAtMs: failSignedAtMs,
        deletedIds: [],
        skippedIds: [],
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${failJobId}/complete`, {
            execution_token: failClaim.executionToken,
            execution_nonce: failConsume.executionNonce,
            device_id: "mac-r8a",
            executed_at_ms: failSignedAtMs,
            completion_proof: failSignedProof,
            status: "failed",
            error_message: "User cancelled delete dialog",
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const failJobRecord = await db
      .prepare("SELECT executed_at FROM delete_jobs WHERE id = ?")
      .bind(failJobId)
      .first<{ executed_at: number }>();
    expect(failJobRecord?.executed_at).toBeCloseTo(baseSec + 250.4, 5);

    // 4. P1-3: Server single-use reconcile-challenge prevents stale-proof + fresh-baseline mixing!
    const chalJobId = (
      (await (
        await worker.fetch(
          userReq("POST", "/api/delete-jobs", { photo_ids: ["R8-CHAL/L0/001"] }),
          env,
        )
      ).json()) as { job: { id: number } }
    ).job.id;
    const chalClaim = (await (
      await worker.fetch(
        userReq("POST", `/api/delete-jobs/${chalJobId}/claim`, {
          claim_idempotency_key: "claim-r8-chal",
          device_id: "mac-r8a",
        }),
        env,
      )
    ).json()) as { executionToken: string };
    const chalConsume = (await (
      await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${chalJobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: chalClaim.executionToken,
          device_id: "mac-r8a",
          library_id: "LIB-R8A/L0/040",
          local_ids: ["R8-CHAL/L0/001"],
          protected_ids: [],
        }),
        env,
      )
    ).json()) as { executionNonce: string };

    // Unknown/fabricated reconcile_token -> 409 RECONCILE_CHALLENGE_INVALID!
    const nowMs = Date.now();
    const chalExp = Math.floor(nowMs / 1000) + 30;
    const bogusTokSig = await signBridgeReconcileProof(
      {
        deviceId: "mac-r8a",
        jobId: chalJobId,
        executionNonce: chalConsume.executionNonce,
        reconcileToken: "forged-unissued-token",
        libraryId: "LIB-R8A/L0/040",
        checkedAtMs: nowMs,
        confirmedDeletedIds: ["R8-CHAL/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: ["R8-GUARD/L0/001"],
        exp: chalExp,
      },
      TEST_BRIDGE_SECRET,
    );
    const bogusRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${chalJobId}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: ["R8-CHAL/L0/001"],
        remaining_ids: [],
        reconcile_proof: {
          device_id: "mac-r8a",
          job_id: chalJobId,
          execution_nonce: chalConsume.executionNonce,
          reconcile_token: "forged-unissued-token",
          library_id: "LIB-R8A/L0/040",
          checked_at_ms: nowMs,
          verified_sentinel_ids: ["R8-GUARD/L0/001"],
          exp: chalExp,
          sig: bogusTokSig,
        },
      }),
      env,
    );
    expect(bogusRes.status).toBe(409);
    expect(((await bogusRes.json()) as { error: { code: string } }).error.code).toBe(
      "RECONCILE_CHALLENGE_INVALID",
    );

    // Issue challenge1 (snapshots R8-CHAL synced_at = baseSec), Bridge signs proof1 bound to challenge1!
    const chal1 = (await (
      await worker.fetch(userReq("POST", `/api/delete-jobs/${chalJobId}/reconcile-challenge`), env)
    ).json()) as { reconcileToken: string; sentinelIds: string[] };
    const proof1Sig = await signBridgeReconcileProof(
      {
        deviceId: "mac-r8a",
        jobId: chalJobId,
        executionNonce: chalConsume.executionNonce,
        reconcileToken: chal1.reconcileToken,
        libraryId: "LIB-R8A/L0/040",
        checkedAtMs: nowMs,
        confirmedDeletedIds: ["R8-CHAL/L0/001"],
        remainingIds: [],
        verifiedSentinelIds: chal1.sentinelIds,
        exp: chalExp,
      },
      TEST_BRIDGE_SECRET,
    );

    // Photo restores & syncs at baseSec + 300; client requests fresh challenge2 (snapshot = baseSec + 300),
    // then tries to pair old proof1 with challenge2 token (HMAC fails 403!) OR submit old proof1
    // with challenge1 token (server sees synced_at baseSec+300 > challenge1 baseline baseSec -> 409 CONFLICT!).
    expect(
      (
        await worker.fetch(
          bridgeReq("POST", "/api/bridge/ingest", {
            library_id: "LIB-R8A/L0/040",
            photos: [
              {
                local_id: "R8-CHAL/L0/001",
                asset_hash: "h-r8-chal",
                filename: "CHAL_RESTORED.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798400002,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: baseSec + 300,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const chal2 = (await (
      await worker.fetch(userReq("POST", `/api/delete-jobs/${chalJobId}/reconcile-challenge`), env)
    ).json()) as { reconcileToken: string; sentinelIds: string[] };

    // Mixing old proof1 sig with fresh challenge2 token -> 403 INVALID_RECONCILE_PROOF!
    const mixedRes = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${chalJobId}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: ["R8-CHAL/L0/001"],
        remaining_ids: [],
        reconcile_proof: {
          device_id: "mac-r8a",
          job_id: chalJobId,
          execution_nonce: chalConsume.executionNonce,
          reconcile_token: chal2.reconcileToken,
          library_id: "LIB-R8A/L0/040",
          checked_at_ms: nowMs,
          verified_sentinel_ids: chal1.sentinelIds,
          exp: chalExp,
          sig: proof1Sig,
        },
      }),
      env,
    );
    expect(mixedRes.status).toBe(403);

    // Submitting stale proof1 with challenge1 token -> 409 CONFLICT against server baseline!
    const staleChal1Res = await worker.fetch(
      userReq("POST", `/api/delete-jobs/${chalJobId}/reconcile`, {
        mode: "bridge_verified",
        confirmed_deleted_ids: ["R8-CHAL/L0/001"],
        remaining_ids: [],
        reconcile_proof: {
          device_id: "mac-r8a",
          job_id: chalJobId,
          execution_nonce: chalConsume.executionNonce,
          reconcile_token: chal1.reconcileToken,
          library_id: "LIB-R8A/L0/040",
          checked_at_ms: nowMs,
          verified_sentinel_ids: chal1.sentinelIds,
          exp: chalExp,
          sig: proof1Sig,
        },
      }),
      env,
    );
    expect(staleChal1Res.status).toBe(409);
    expect(((await staleChal1Res.json()) as { error: { code: string } }).error.code).toBe(
      "CONFLICT",
    );

    // Fresh Bridge proof bound to chal2 confirming photo is STILL present (remaining) succeeds 200
    // AND marks chal2 consumed_at IS NOT NULL (single-use)!
    const freshProof2Sig = await signBridgeReconcileProof(
      {
        deviceId: "mac-r8a",
        jobId: chalJobId,
        executionNonce: chalConsume.executionNonce,
        reconcileToken: chal2.reconcileToken,
        libraryId: "LIB-R8A/L0/040",
        checkedAtMs: nowMs,
        confirmedDeletedIds: [],
        remainingIds: ["R8-CHAL/L0/001"],
        verifiedSentinelIds: chal2.sentinelIds,
        exp: chalExp,
      },
      TEST_BRIDGE_SECRET,
    );
    expect(
      (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${chalJobId}/reconcile`, {
            mode: "bridge_verified",
            confirmed_deleted_ids: [],
            remaining_ids: ["R8-CHAL/L0/001"],
            reconcile_proof: {
              device_id: "mac-r8a",
              job_id: chalJobId,
              execution_nonce: chalConsume.executionNonce,
              reconcile_token: chal2.reconcileToken,
              library_id: "LIB-R8A/L0/040",
              checked_at_ms: nowMs,
              verified_sentinel_ids: chal2.sentinelIds,
              exp: chalExp,
              sig: freshProof2Sig,
            },
          }),
          env,
        )
      ).status,
    ).toBe(200);
    const chal2Row = await db
      .prepare("SELECT consumed_at FROM delete_job_reconcile_sessions WHERE reconcile_token = ?")
      .bind(chal2.reconcileToken)
      .first<{ consumed_at: number | null }>();
    expect(chal2Row?.consumed_at).not.toBeNull();
  });

  it("Round 9 P1-1, P2-1, P2-2, P2-3, P3-1 regressions: restored photos block both historical & same-export AI stage_delete replay, single-library env rejects unknown-origin writes, vision/cluster metadata is monotonic, idempotent AI replays preserve CAS version, and reconcile sessions run bounded cleanup", async () => {
    const isoMf = createTestMiniflare();
    try {
      const isoDb = await isoMf.getD1Database("DB");
      const isoMedia = (await isoMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      await applyMigrations(isoDb);
      const isoEnv: Env = {
        ENVIRONMENT: "test",
        CF_ACCESS_TEAM_DOMAIN: "nocoo",
        CF_ACCESS_AUD: "test-aud",
        LOCAL_USER_EMAIL: "test@example.test",
        BRIDGE_KEY: "test-bridge-key",
        MEMORY_API_KEY: "test-memory-api-key",
        BRIDGE_SECRET_ENC_KEY: "0123456789abcdef0123456789abcdef",
        DB: isoDb,
        MEDIA: isoMedia,
        ASSETS: {
          fetch: () => Promise.resolve(new Response("spa", { status: 200 })),
        } as unknown as Fetcher,
      };
      const nowSec = Math.floor(Date.now() / 1000);

      // Register EXACTLY ONE library in this isolated DB to verify P2-1 single-library enforcement!
      expect(
        (
          await worker.fetch(
            bridgeReq("PUT", "/api/bridge/register", {
              device_id: "mac-r9-single",
              bridge_url: "https://picky-bridge.dev.hexly.ai",
              bridge_secret: TEST_BRIDGE_SECRET,
              library_id: "LIB-R9-SINGLE/L0/040",
            }),
            isoEnv,
          )
        ).status,
      ).toBe(200);

      // 1. P1-1: t=1000 AI dataset suggests stage_delete -> t=2000 deleted -> t=3000 user restores
      // (even when the restore dataset itself carries AI stage_delete!) -> MUST stay pending & user-owned!
      // Replaying BOTH the same t=3000 export AND the older t=1000 export MUST NEVER reactivate stage_delete!
      const ingestR9 = (body: unknown) =>
        worker.fetch(bridgeReq("POST", "/api/bridge/ingest", body), isoEnv);

      expect(
        (
          await ingestR9({
            library_id: "LIB-R9-SINGLE/L0/040",
            days: [
              { day_key: "2026-12-29", month_day: "12-29", photo_count: 3, sync_policy: "none" },
            ],
            photos: [
              {
                local_id: "R9-RES/L0/001",
                asset_hash: "h-r9-res",
                filename: "RES.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798550001,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000,
              },
              {
                local_id: "R9-MONO1/L0/001",
                asset_hash: "h-r9-m1",
                filename: "M1.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798550002,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2000,
              },
              {
                local_id: "R9-MONO2/L0/001",
                asset_hash: "h-r9-m2",
                filename: "M2.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798550003,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2000,
              },
            ],
            photo_vision_signals: [
              {
                photo_id: "R9-MONO1/L0/001",
                vision_version: 2,
                aesthetics_score: 0.91,
                is_utility: 0,
                laplacian_512: 888,
                face_count: 1,
                max_face_quality: 0.95,
                ocr_text: "NEWER OCR",
                computed_at: 2000,
              },
            ],
            burst_clusters: [
              {
                id: "cluster-r9-mono",
                day_key: "2026-12-29",
                kind: "people_burst",
                start_ts: 1798550002,
                span_sec: 1,
                photo_count: 2,
                recommended_keep_count: 1,
                winner_photo_id: "R9-MONO2/L0/001",
                winner_confidence: 0.94,
                updated_at: 2000,
                members_mode: "replace",
                members: [
                  {
                    photo_id: "R9-MONO2/L0/001",
                    rank_order: 1,
                    rank_score: 0.94,
                    recommended_keep: 1,
                  },
                  {
                    photo_id: "R9-MONO1/L0/001",
                    rank_order: 2,
                    rank_score: 0.4,
                    recommended_keep: 0,
                  },
                ],
              },
            ],
            triage_decisions: [
              {
                photo_id: "R9-RES/L0/001",
                decision: "stage_delete",
                decided_by: "ai",
                decided_at: 1000,
              },
              {
                photo_id: "R9-MONO1/L0/001",
                decision: "keep",
                decided_by: "ai",
                decided_at: 2000,
              },
              {
                photo_id: "R9-MONO2/L0/001",
                decision: "protected",
                decided_by: "ai",
                decided_at: 2000,
              },
            ],
          })
        ).status,
      ).toBe(200);

      // P2-3: Re-sending the EXACT SAME AI decisions (both normal & protected) MUST NOT bump CAS version!
      const verBeforeReplay = await isoDb
        .prepare(
          `SELECT photo_id, version FROM triage_decision_versions
           WHERE photo_id IN ('R9-RES/L0/001', 'R9-MONO1/L0/001', 'R9-MONO2/L0/001')
           ORDER BY photo_id ASC`,
        )
        .all<{ photo_id: string; version: number }>();
      for (let i = 0; i < 2; i += 1) {
        expect(
          (
            await ingestR9({
              library_id: "LIB-R9-SINGLE/L0/040",
              triage_decisions: [
                {
                  photo_id: "R9-RES/L0/001",
                  decision: "stage_delete",
                  decided_by: "ai",
                  decided_at: 1000,
                },
                {
                  photo_id: "R9-MONO1/L0/001",
                  decision: "keep",
                  decided_by: "ai",
                  decided_at: 2000,
                },
                {
                  photo_id: "R9-MONO2/L0/001",
                  decision: "protected",
                  decided_by: "ai",
                  decided_at: 2000,
                },
              ],
            })
          ).status,
        ).toBe(200);
      }
      const verAfterReplay = await isoDb
        .prepare(
          `SELECT photo_id, version FROM triage_decision_versions
           WHERE photo_id IN ('R9-RES/L0/001', 'R9-MONO1/L0/001', 'R9-MONO2/L0/001')
           ORDER BY photo_id ASC`,
        )
        .all<{ photo_id: string; version: number }>();
      expect(verAfterReplay.results).toEqual(verBeforeReplay.results);

      // 2. P2-1: Even with ONLY ONE library registered in bridge_device_libraries, an unknown-origin
      // ingest (no library_id, no device_id) touching an owned photo or auxiliary AI/triage data MUST reject 409!
      const singleLibUnknownPhoto = await ingestR9({
        photos: [
          {
            local_id: "R9-MONO1/L0/001",
            asset_hash: "h-r9-m1",
            filename: "UNKNOWN_SINGLE.HEIC",
            uti: "public.heic",
            orig_bytes: 500_000,
            creation_ts: 1798550002,
            day_key: "2026-12-29",
            month_day: "12-29",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: 2500,
          },
        ],
      });
      expect(singleLibUnknownPhoto.status).toBe(409);
      expect(((await singleLibUnknownPhoto.json()) as { error: { code: string } }).error.code).toBe(
        "LIBRARY_MISMATCH",
      );

      const singleLibUnknownAux = await ingestR9({
        photo_ai_analysis: [
          {
            photo_id: "R9-MONO1/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v4",
            effective_category: "scenery_life",
            category_probs_json: JSON.stringify({ scenery_life: 0.99 }),
            blur_prob: 0.9,
            qual_score: 0.1,
            triage_at: 2500,
          },
        ],
      });
      expect(singleLibUnknownAux.status).toBe(409);
      expect(((await singleLibUnknownAux.json()) as { error: { code: string } }).error.code).toBe(
        "LIBRARY_MISMATCH",
      );

      // 3. P2-2: Replaying older vision signals (computed_at=1000) & older cluster metadata + replace
      // members (updated_at=1000) MUST NOT overwrite newer 2000 values or member rankings!
      expect(
        (
          await ingestR9({
            library_id: "LIB-R9-SINGLE/L0/040",
            photo_vision_signals: [
              {
                photo_id: "R9-MONO1/L0/001",
                vision_version: 1,
                aesthetics_score: 0.11,
                is_utility: 1,
                laplacian_512: 111,
                face_count: 0,
                max_face_quality: 0.1,
                ocr_text: "STALE OCR",
                computed_at: 1000,
              },
            ],
            burst_clusters: [
              {
                id: "cluster-r9-mono",
                day_key: "2026-12-29",
                kind: "people_burst",
                start_ts: 1798550002,
                span_sec: 1,
                photo_count: 2,
                recommended_keep_count: 2,
                winner_photo_id: "R9-MONO1/L0/001",
                winner_confidence: 0.2,
                updated_at: 1000,
                members_mode: "replace",
                members: [
                  {
                    photo_id: "R9-MONO1/L0/001",
                    rank_order: 1,
                    rank_score: 0.2,
                    recommended_keep: 1,
                  },
                  {
                    photo_id: "R9-MONO2/L0/001",
                    rank_order: 2,
                    rank_score: 0.1,
                    recommended_keep: 1,
                  },
                ],
              },
            ],
          })
        ).status,
      ).toBe(200);

      const visionRow = await isoDb
        .prepare(
          "SELECT laplacian_512, ocr_text, computed_at FROM photo_vision_signals WHERE photo_id = 'R9-MONO1/L0/001'",
        )
        .first<{ laplacian_512: number; ocr_text: string; computed_at: number }>();
      expect(visionRow).toEqual({ laplacian_512: 888, ocr_text: "NEWER OCR", computed_at: 2000 });

      const clusterRow = await isoDb
        .prepare(
          "SELECT winner_photo_id, winner_confidence, updated_at FROM burst_clusters WHERE id = 'cluster-r9-mono'",
        )
        .first<{ winner_photo_id: string; winner_confidence: number; updated_at: number }>();
      expect(clusterRow).toEqual({
        winner_photo_id: "R9-MONO2/L0/001",
        winner_confidence: 0.94,
        updated_at: 2000,
      });
      const memberRows = await isoDb
        .prepare(
          "SELECT photo_id, rank_order, recommended_keep FROM burst_cluster_members WHERE cluster_id = 'cluster-r9-mono' ORDER BY rank_order ASC",
        )
        .all<{ photo_id: string; rank_order: number; recommended_keep: number }>();
      expect(memberRows.results).toEqual([
        { photo_id: "R9-MONO2/L0/001", rank_order: 1, recommended_keep: 1 },
        { photo_id: "R9-MONO1/L0/001", rank_order: 2, recommended_keep: 0 },
      ]);

      // 4. P1-1 complete replay sequence: t=2000 external delete -> t=3000 restore (with AI stage_delete!)
      // -> re-sync identical t=3000 export -> replay older t=1000 export -> MUST stay pending!
      expect(
        (
          await ingestR9({
            library_id: "LIB-R9-SINGLE/L0/040",
            photos: [
              {
                local_id: "R9-RES/L0/001",
                asset_hash: "h-r9-res",
                filename: "RES.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798550001,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "deleted",
                synced_at: 2000,
              },
            ],
          })
        ).status,
      ).toBe(200);

      const restorePayload = {
        library_id: "LIB-R9-SINGLE/L0/040",
        photos: [
          {
            local_id: "R9-RES/L0/001",
            asset_hash: "h-r9-res",
            filename: "RES.HEIC",
            uti: "public.heic",
            orig_bytes: 500_000,
            creation_ts: 1798550001,
            day_key: "2026-12-29",
            month_day: "12-29",
            pixel_width: 4000,
            pixel_height: 3000,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: 3000,
          },
        ],
        triage_decisions: [
          {
            photo_id: "R9-RES/L0/001",
            decision: "stage_delete",
            decided_by: "ai",
            decided_at: 3000,
          },
        ],
      };
      // Restore sync
      expect((await ingestR9(restorePayload)).status).toBe(200);
      const restoredDec = await isoDb
        .prepare(
          "SELECT decision, decided_by, decided_at FROM triage_decisions WHERE photo_id = 'R9-RES/L0/001'",
        )
        .first<{ decision: string; decided_by: string; decided_at: number }>();
      expect(restoredDec?.decision).toBe("pending");
      expect(restoredDec?.decided_by).toBe("user");
      expect(restoredDec?.decided_at).toBeGreaterThanOrEqual(3000);

      // Repeat identical restore export (t=3000 with stage_delete) -> MUST remain pending!
      expect((await ingestR9(restorePayload)).status).toBe(200);
      expect(
        (
          await isoDb
            .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'R9-RES/L0/001'")
            .first<{ decision: string }>()
        )?.decision,
      ).toBe("pending");

      // Replay older historical export (t=1000 with stage_delete) -> MUST remain pending!
      expect(
        (
          await ingestR9({
            library_id: "LIB-R9-SINGLE/L0/040",
            photos: [{ ...restorePayload.photos[0], synced_at: 1000 }],
            triage_decisions: [
              {
                photo_id: "R9-RES/L0/001",
                decision: "stage_delete",
                decided_by: "ai",
                decided_at: 1000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await isoDb
            .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'R9-RES/L0/001'")
            .first<{ decision: string }>()
        )?.decision,
      ).toBe("pending");

      // 5. P3-1: Bounded reconcile session cleanup purges expired sessions & superseded sessions
      // on finalize while preserving active concurrent challenges for other running jobs!
      const resVer = (
        await isoDb
          .prepare("SELECT version FROM triage_decision_versions WHERE photo_id = 'R9-RES/L0/001'")
          .first<{ version: number }>()
      )?.version;
      expect(
        (
          await worker.fetch(
            userReq("POST", "/api/triage/decisions", {
              decisions: [
                {
                  photo_id: "R9-RES/L0/001",
                  decision: "stage_delete",
                  expected_version: resVer ?? 1,
                },
              ],
            }),
            isoEnv,
          )
        ).status,
      ).toBe(200);
      const cleanupJobId = (
        (await (
          await worker.fetch(
            userReq("POST", "/api/delete-jobs", { photo_ids: ["R9-RES/L0/001"] }),
            isoEnv,
          )
        ).json()) as { job: { id: number } }
      ).job.id;
      const cleanupClaim = (await (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${cleanupJobId}/claim`, {
            claim_idempotency_key: "claim-r9-cleanup",
            device_id: "mac-r9-single",
          }),
          isoEnv,
        )
      ).json()) as { executionToken: string };
      const cleanupConsume = (await (
        await worker.fetch(
          bridgeReq("POST", `/api/bridge/delete-jobs/${cleanupJobId}/consume-grant`, {
            protocol_version: 3,
            execution_token: cleanupClaim.executionToken,
            device_id: "mac-r9-single",
            library_id: "LIB-R9-SINGLE/L0/040",
            local_ids: ["R9-RES/L0/001"],
            protected_ids: [],
          }),
          isoEnv,
        )
      ).json()) as { executionNonce: string };

      // Seed 1 expired session + 1 still-valid active session
      await isoDb.batch([
        isoDb
          .prepare(
            `INSERT INTO delete_job_reconcile_sessions (
               reconcile_token, job_id, execution_nonce, device_id, library_id,
               photo_baselines_json, created_at, expires_at, consumed_at
             ) VALUES ('tok-expired-1', ?, ?, 'mac-r9-single', 'LIB-R9-SINGLE/L0/040', '{}', ?, ?, NULL)`,
          )
          .bind(cleanupJobId, cleanupConsume.executionNonce, nowSec - 600, nowSec - 10),
        isoDb
          .prepare(
            `INSERT INTO delete_job_reconcile_sessions (
               reconcile_token, job_id, execution_nonce, device_id, library_id,
               photo_baselines_json, created_at, expires_at, consumed_at
             ) VALUES ('tok-still-valid-1', ?, ?, 'mac-r9-single', 'LIB-R9-SINGLE/L0/040', '{}', ?, ?, NULL)`,
          )
          .bind(cleanupJobId, cleanupConsume.executionNonce, nowSec, nowSec + 300),
      ]);

      // Requesting a new challenge purges expired 'tok-expired-1' while preserving active 'tok-still-valid-1'!
      const freshChalRes = await worker.fetch(
        userReq("POST", `/api/delete-jobs/${cleanupJobId}/reconcile-challenge`),
        isoEnv,
      );
      expect(freshChalRes.status).toBe(200);
      const freshChal = (await freshChalRes.json()) as { reconcileToken: string };
      expect(
        await isoDb
          .prepare(
            "SELECT reconcile_token FROM delete_job_reconcile_sessions WHERE reconcile_token = 'tok-expired-1'",
          )
          .first(),
      ).toBeNull();
      expect(
        await isoDb
          .prepare(
            "SELECT reconcile_token FROM delete_job_reconcile_sessions WHERE reconcile_token = 'tok-still-valid-1'",
          )
          .first(),
      ).not.toBeNull();

      // Completing the job purges ALL leftover sessions for that finalized job!
      const doneMs = Date.now();
      const doneProof = await signBridgeCompletionProof(
        {
          deviceId: "mac-r9-single",
          jobId: cleanupJobId,
          executionToken: cleanupClaim.executionToken,
          executionNonce: cleanupConsume.executionNonce,
          status: "failed",
          executedAtMs: doneMs,
          deletedIds: [],
          skippedIds: [],
        },
        TEST_BRIDGE_SECRET,
      );
      expect(
        (
          await worker.fetch(
            userReq("POST", `/api/delete-jobs/${cleanupJobId}/complete`, {
              execution_token: cleanupClaim.executionToken,
              execution_nonce: cleanupConsume.executionNonce,
              device_id: "mac-r9-single",
              executed_at_ms: doneMs,
              completion_proof: doneProof,
              status: "failed",
              error_message: "Cancelled",
            }),
            isoEnv,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await isoDb
            .prepare("SELECT COUNT(*) AS cnt FROM delete_job_reconcile_sessions WHERE job_id = ?")
            .bind(cleanupJobId)
            .first<{ cnt: number }>()
        )?.cnt,
      ).toBe(0);
      expect(freshChal.reconcileToken.length).toBeGreaterThan(8);
    } finally {
      await isoMf.dispose();
    }
  });

  it("Round 10 P1-2, P2-2, P2-3, P2-4 regressions: NULL deleted_at historical tombstone restore blocks same-batch AI stage_delete, undo to AI preserves durable AI timestamp watermark, cluster.scene_id enforces library ownership, and face ID conflict cannot reassign across photos or libraries", async () => {
    const env = makeEnv();
    const ingest = (body: unknown) =>
      worker.fetch(bridgeReq("POST", "/api/bridge/ingest", body), env);

    // Seed two libraries (LIB-R10A and LIB-R10B) on 2026-12-23
    expect(
      (
        await ingest({
          library_id: "LIB-R10A/L0/040",
          snapshot_at: 2000,
          days: [
            { day_key: "2026-12-23", month_day: "12-23", photo_count: 4, sync_policy: "none" },
          ],
          photos: [
            {
              local_id: "R10-HIST1/L0/001",
              asset_hash: "h-r10-hist1",
              filename: "HIST1.HEIC",
              uti: "public.heic",
              orig_bytes: 500_000,
              creation_ts: 1798700001,
              day_key: "2026-12-23",
              month_day: "12-23",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 1000,
            },
            {
              local_id: "R10-HIST2/L0/001",
              asset_hash: "h-r10-hist2",
              filename: "HIST2.HEIC",
              uti: "public.heic",
              orig_bytes: 500_000,
              creation_ts: 1798700002,
              day_key: "2026-12-23",
              month_day: "12-23",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 1000,
            },
            {
              local_id: "R10-UNDO/L0/001",
              asset_hash: "h-r10-undo",
              filename: "UNDO.HEIC",
              uti: "public.heic",
              orig_bytes: 500_000,
              creation_ts: 1798700003,
              day_key: "2026-12-23",
              month_day: "12-23",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 2000,
            },
            {
              local_id: "R10-FACEA/L0/001",
              asset_hash: "h-r10-facea",
              filename: "FACEA.HEIC",
              uti: "public.heic",
              orig_bytes: 500_000,
              creation_ts: 1798700004,
              day_key: "2026-12-23",
              month_day: "12-23",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 2000,
            },
          ],
          photo_faces: [
            {
              id: 900101,
              photo_id: "R10-FACEA/L0/001",
              person_id: null,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.9,
            },
          ],
          scenes: [
            {
              id: "scene-r10a-2026-12-23-0",
              day_key: "2026-12-23",
              seq_index: 0,
              start_ts: 1798700001,
              end_ts: 1798700004,
              scene_title: "Library A Private Scene",
              cover_photo_id: "R10-FACEA/L0/001",
              photo_count: 1,
              photo_ids: ["R10-FACEA/L0/001"],
            },
          ],
          triage_decisions: [
            {
              photo_id: "R10-HIST2/L0/001",
              decision: "stage_delete",
              decided_by: "ai",
              decided_at: 1000,
            },
            {
              photo_id: "R10-UNDO/L0/001",
              decision: "keep",
              decided_by: "ai",
              decided_at: 2000,
            },
          ],
        })
      ).status,
    ).toBe(200);

    expect(
      (
        await ingest({
          library_id: "LIB-R10B/L0/040",
          snapshot_at: 2000,
          photos: [
            {
              local_id: "R10-FACEB/L0/001",
              asset_hash: "h-r10-faceb",
              filename: "FACEB.HEIC",
              uti: "public.heic",
              orig_bytes: 500_000,
              creation_ts: 1798700010,
              day_key: "2026-12-23",
              month_day: "12-23",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 2000,
            },
          ],
        })
      ).status,
    ).toBe(200);

    // 1. P1-2: Simulate legacy historical tombstones (asset_status='deleted', synced_at=1000,
    // photo_safety_state.deleted_at IS NULL): HIST1 has NO triage row; HIST2 has pre-delete stage_delete!
    await db.batch([
      db.prepare(
        "UPDATE photos SET asset_status = 'deleted', synced_at = 1000 WHERE local_id IN ('R10-HIST1/L0/001', 'R10-HIST2/L0/001')",
      ),
      db.prepare(
        "DELETE FROM photo_safety_state WHERE photo_id IN ('R10-HIST1/L0/001', 'R10-HIST2/L0/001')",
      ),
    ]);

    // Restore sync arrives with active, synced_at=2000 AND AI stage_delete in the SAME batch!
    expect(
      (
        await ingest({
          library_id: "LIB-R10A/L0/040",
          snapshot_at: 2000,
          photos: [
            {
              local_id: "R10-HIST1/L0/001",
              asset_hash: "h-r10-hist1",
              filename: "HIST1.HEIC",
              uti: "public.heic",
              orig_bytes: 500_000,
              creation_ts: 1798700001,
              day_key: "2026-12-23",
              month_day: "12-23",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 2000,
            },
            {
              local_id: "R10-HIST2/L0/001",
              asset_hash: "h-r10-hist2",
              filename: "HIST2.HEIC",
              uti: "public.heic",
              orig_bytes: 500_000,
              creation_ts: 1798700002,
              day_key: "2026-12-23",
              month_day: "12-23",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 2000,
            },
          ],
          triage_decisions: [
            {
              photo_id: "R10-HIST1/L0/001",
              decision: "stage_delete",
              decided_by: "ai",
              decided_at: 2000,
            },
            {
              photo_id: "R10-HIST2/L0/001",
              decision: "stage_delete",
              decided_by: "ai",
              decided_at: 2000,
            },
          ],
        })
      ).status,
    ).toBe(200);

    for (const pid of ["R10-HIST1/L0/001", "R10-HIST2/L0/001"]) {
      const tdRow = await db
        .prepare("SELECT decision, decided_by, decided_at FROM triage_decisions WHERE photo_id = ?")
        .bind(pid)
        .first<{ decision: string; decided_by: string; decided_at: number }>();
      expect(tdRow).toEqual({ decision: "pending", decided_by: "user", decided_at: 2000 });
    }

    // 2. P2-2: Newer AI keep (T=2000) -> user stages delete -> user undoes back to AI keep ->
    // replaying older T=1000 AI stage_delete MUST NOT overwrite the restored newer AI keep!
    const undoStartVer =
      (
        await db
          .prepare(
            "SELECT version FROM triage_decision_versions WHERE photo_id = 'R10-UNDO/L0/001'",
          )
          .first<{ version: number }>()
      )?.version ?? 1;
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              {
                photo_id: "R10-UNDO/L0/001",
                decision: "stage_delete",
                expected_version: undoStartVer,
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              {
                photo_id: "R10-UNDO/L0/001",
                decision: "keep",
                expected_version: undoStartVer + 1,
                restore_decided_by: "ai",
              },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Replay older T=1000 AI stage_delete -> MUST be rejected by restored watermark decided_at=2000!
    expect(
      (
        await ingest({
          library_id: "LIB-R10A/L0/040",
          snapshot_at: 1000,
          triage_decisions: [
            {
              photo_id: "R10-UNDO/L0/001",
              decision: "stage_delete",
              decided_by: "ai",
              decided_at: 1000,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      await db
        .prepare(
          "SELECT decision, decided_by, decided_at FROM triage_decisions WHERE photo_id = 'R10-UNDO/L0/001'",
        )
        .first<{ decision: string; decided_by: string; decided_at: number }>(),
    ).toEqual({ decision: "keep", decided_by: "ai", decided_at: 2000 });

    // 3. P2-3: Library B cluster with Library B members referencing Library A's same-day scene_id
    // MUST reject 409 LIBRARY_MISMATCH!
    const crossSceneRefRes = await ingest({
      library_id: "LIB-R10B/L0/040",
      snapshot_at: 2000,
      burst_clusters: [
        {
          id: "cluster-r10b-cross-scene",
          day_key: "2026-12-23",
          scene_id: "scene-r10a-2026-12-23-0",
          kind: "people_burst",
          start_ts: 1798700010,
          span_sec: 1,
          photo_count: 1,
          recommended_keep_count: 1,
          winner_photo_id: "R10-FACEB/L0/001",
          updated_at: 2000,
          members: [{ photo_id: "R10-FACEB/L0/001", rank_order: 1, recommended_keep: 1 }],
        },
      ],
    });
    expect(crossSceneRefRes.status).toBe(409);
    expect(((await crossSceneRefRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );

    // 4. P2-4: Face ID collision from Library B (or another photo in Library A) MUST reject 409
    // and roll back without reassigning face #900101 away from R10-FACEA/L0/001!
    const crossLibFaceRes = await ingest({
      library_id: "LIB-R10B/L0/040",
      snapshot_at: 2000,
      photo_faces: [
        {
          id: 900101,
          photo_id: "R10-FACEB/L0/001",
          person_id: null,
          bbox_x: 0.2,
          bbox_y: 0.2,
          bbox_w: 0.3,
          bbox_h: 0.3,
          capture_quality: 0.8,
        },
      ],
    });
    expect(crossLibFaceRes.status).toBe(409);
    expect(((await crossLibFaceRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );

    const sameLibOtherPhotoFaceRes = await ingest({
      library_id: "LIB-R10A/L0/040",
      snapshot_at: 2000,
      photo_faces: [
        {
          id: 900101,
          photo_id: "R10-UNDO/L0/001",
          person_id: null,
          bbox_x: 0.2,
          bbox_y: 0.2,
          bbox_w: 0.3,
          bbox_h: 0.3,
          capture_quality: 0.8,
        },
      ],
    });
    expect(sameLibOtherPhotoFaceRes.status).toBe(409);
    expect(
      ((await sameLibOtherPhotoFaceRes.json()) as { error: { code: string } }).error.code,
    ).toBe("FACE_OWNER_CONFLICT");

    expect(
      (
        await db
          .prepare("SELECT photo_id FROM photo_faces WHERE id = 900101")
          .first<{ photo_id: string }>()
      )?.photo_id,
    ).toBe("R10-FACEA/L0/001");
  });

  it("Round 11 P1-2, P2-1, P2-4 regressions: real 0011->0013 upgrade immediately protects scenes/clusters/faces/AI-undo on first stale replay, and missing->active restore cancels single-member and recalculates multi-member queued delete jobs", async () => {
    // Part A: P2-4 on main test DB — missing -> active restore detaching from queued delete jobs!
    const env = makeEnv();
    const ingest = async (payload: Record<string, unknown>) =>
      worker.fetch(bridgeReq("POST", "/api/bridge/ingest", payload), env);

    const mkPhoto = (
      id: string,
      hash: string,
      bytes: number,
      status: "active" | "missing",
      at: number,
    ) => ({
      local_id: id,
      asset_hash: hash,
      filename: `${hash}.HEIC`,
      uti: "public.heic",
      orig_bytes: bytes,
      creation_ts: 1798710000,
      day_key: "2026-12-24",
      month_day: "12-24",
      pixel_width: 4000,
      pixel_height: 3000,
      is_favorite: 0,
      adjustments_state: 0,
      can_delete: 1,
      cloud_sync_tier: "none",
      asset_status: status,
      synced_at: at,
    });

    expect(
      (
        await ingest({
          library_id: TEST_LIBRARY_ID,
          snapshot_at: 2000,
          days: [
            {
              day_key: "2026-12-24",
              month_day: "12-24",
              photo_count: 3,
              story_generated_at: 2000,
            },
          ],
          photos: [
            mkPhoto("R11-SINGLE/L0/001", "h-r11-s", 500_000, "active", 2000),
            mkPhoto("R11-MULTI1/L0/001", "h-r11-m1", 600_000, "active", 2000),
            mkPhoto("R11-MULTI2/L0/001", "h-r11-m2", 300_000, "active", 2000),
          ],
        })
      ).status,
    ).toBe(200);

    // Stage all 3 photos by user
    expect(
      (
        await worker.fetch(
          userReq("POST", "/api/triage/decisions", {
            decisions: [
              { photo_id: "R11-SINGLE/L0/001", decision: "stage_delete", expected_version: 1 },
              { photo_id: "R11-MULTI1/L0/001", decision: "stage_delete", expected_version: 1 },
              { photo_id: "R11-MULTI2/L0/001", decision: "stage_delete", expected_version: 1 },
            ],
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // Queue J1 (single member) and J2 (two members)
    const j1Res = await worker.fetch(
      userReq("POST", "/api/delete-jobs", { photo_ids: ["R11-SINGLE/L0/001"] }),
      env,
    );
    expect(j1Res.status).toBe(201);
    const j1Id = ((await j1Res.json()) as { job: { id: number } }).job.id;

    const j2Res = await worker.fetch(
      userReq("POST", "/api/delete-jobs", {
        photo_ids: ["R11-MULTI1/L0/001", "R11-MULTI2/L0/001"],
      }),
      env,
    );
    expect(j2Res.status).toBe(201);
    const j2Id = ((await j2Res.json()) as { job: { id: number } }).job.id;

    // Sync SINGLE and MULTI1 as 'missing' at T=2100
    expect(
      (
        await ingest({
          library_id: TEST_LIBRARY_ID,
          snapshot_at: 2100,
          photos: [
            mkPhoto("R11-SINGLE/L0/001", "h-r11-s", 500_000, "missing", 2100),
            mkPhoto("R11-MULTI1/L0/001", "h-r11-m1", 600_000, "missing", 2100),
          ],
        })
      ).status,
    ).toBe(200);

    // Restore SINGLE and MULTI1 back to 'active' via normal photo batch at T=2200
    expect(
      (
        await ingest({
          library_id: TEST_LIBRARY_ID,
          snapshot_at: 2200,
          photos: [
            mkPhoto("R11-SINGLE/L0/001", "h-r11-s", 500_000, "active", 2200),
            mkPhoto("R11-MULTI1/L0/001", "h-r11-m1", 600_000, "active", 2200),
          ],
        })
      ).status,
    ).toBe(200);

    // J1 (single member) MUST be auto-cancelled with 0 count/bytes!
    const j1Row = await db
      .prepare("SELECT status, photo_count, estimated_bytes FROM delete_jobs WHERE id = ?")
      .bind(j1Id)
      .first<{ status: string; photo_count: number; estimated_bytes: number }>();
    expect(j1Row).toEqual({ status: "cancelled", photo_count: 0, estimated_bytes: 0 });

    // J2 (multi-member) MUST stay queued with recalculated photo_count=1, estimated_bytes=300000!
    const j2Row = await db
      .prepare("SELECT status, photo_count, estimated_bytes FROM delete_jobs WHERE id = ?")
      .bind(j2Id)
      .first<{ status: string; photo_count: number; estimated_bytes: number }>();
    expect(j2Row).toEqual({ status: "queued", photo_count: 1, estimated_bytes: 300_000 });

    // Part B: P1-2 + P2-1 — Real 0011 -> 0012 -> 0013 upgrade on an isolated fresh Miniflare DB!
    const upgMf = createTestMiniflare();
    try {
      const upgDb = (await upgMf.getD1Database("DB")) as unknown as D1Database;
      const upgMedia = (await upgMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      await applyMigrations(upgDb, { toPrefix: "0011" });

      // Seed authentic 0011 database rows BEFORE applying 0012 & 0013:
      // - Day 2026-12-24 (LIB-UPG): T=2000 photo, scene, resolved cluster, face + cover_face_id,
      //   AND an AI 'keep' decision at decided_at=2000 with NO photo_ai_analysis row!
      // - Day 2026-12-25 (LIB-UPG): orphan untimestamped scene (0 photos, NULL story_generated_at)
      // - Day 2026-12-26 (pre-0009 unowned): T=2000 photo + scene + resolved cluster with NO *_source_libraries rows
      await upgDb.batch([
        upgDb.prepare(
          `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, story_title, story_tier, story_generated_at, triage_status)
           VALUES
             ('2026-12-24', '12-24', 2, 0, '0011 现有故事', 'deep', 2000, 'done'),
             ('2026-12-25', '12-25', 0, 0, NULL, 'standard', NULL, 'unstarted'),
             ('2026-12-26', '12-26', 1, 0, 'Pre-0009 故事', 'standard', 2000, 'done')`,
        ),
        upgDb.prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, orig_bytes, creation_ts, day_key, month_day, pixel_width, pixel_height, asset_status, synced_at)
           VALUES
             ('UPG-P1/L0/001', 'h-upg-1', 'UPG1.HEIC', 400000, 1798720001, '2026-12-24', '12-24', 4000, 3000, 'active', 2000),
             ('UPG-P2/L0/001', 'h-upg-2', 'UPG2.HEIC', 400000, 1798720002, '2026-12-24', '12-24', 4000, 3000, 'active', 2000),
             ('UPG-LEG/L0/001', 'h-upg-leg', 'LEG.HEIC', 400000, 1798730001, '2026-12-26', '12-26', 4000, 3000, 'active', 2000)`,
        ),
        upgDb.prepare(
          `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
           VALUES ('UPG-P1/L0/001', 'LIB-UPG/L0/040', 2000), ('UPG-P2/L0/001', 'LIB-UPG/L0/040', 2000)`,
        ),
        upgDb.prepare(
          `INSERT INTO people (id, role_hint, display_name, created_at)
           VALUES (1, 'child', '升级测试', 2000)`,
        ),
        upgDb.prepare(
          `INSERT INTO photo_faces (id, photo_id, person_id, bbox_x, bbox_y, bbox_w, bbox_h, capture_quality)
           VALUES (8801, 'UPG-P1/L0/001', 1, 0.2, 0.2, 0.2, 0.2, 0.9)`,
        ),
        upgDb.prepare("UPDATE people SET cover_face_id = 8801 WHERE id = 1"),
        upgDb.prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, cover_photo_id, photo_count)
           VALUES
             ('scene-upg-2000', '2026-12-24', 0, 1798720001, 1798720002, 'T2000 升级前场景', 'UPG-P1/L0/001', 2),
             ('scene-orphan-legacy', '2026-12-25', 0, 1798725000, 1798725001, '无时间戳孤儿场景', NULL, 0),
             ('scene-pre0009', '2026-12-26', 0, 1798730001, 1798730001, 'Pre-0009 场景', 'UPG-LEG/L0/001', 1)`,
        ),
        upgDb.prepare(
          `INSERT INTO scene_photos (scene_id, photo_id)
           VALUES ('scene-upg-2000', 'UPG-P1/L0/001'), ('scene-upg-2000', 'UPG-P2/L0/001'), ('scene-pre0009', 'UPG-LEG/L0/001')`,
        ),
        upgDb.prepare(
          `INSERT INTO scene_source_libraries (scene_id, library_id, updated_at)
           VALUES ('scene-upg-2000', 'LIB-UPG/L0/040', 2000), ('scene-orphan-legacy', 'LIB-UPG/L0/040', 1798799999)`,
        ),
        upgDb.prepare(
          `INSERT INTO burst_clusters (id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count, winner_photo_id, cluster_status, updated_at)
           VALUES
             ('cluster-2026-12-24-upg2000', '2026-12-24', 'scene-upg-2000', 'people_burst', 1798720001, 1, 2, 1, 'UPG-P1/L0/001', 'resolved', 2000),
             ('cluster-2026-12-26-pre0009', '2026-12-26', 'scene-pre0009', 'people_burst', 1798730001, 0, 1, 1, 'UPG-LEG/L0/001', 'resolved', 2000)`,
        ),
        upgDb.prepare(
          `INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep)
           VALUES
             ('cluster-2026-12-24-upg2000', 'UPG-P1/L0/001', 1, 1),
             ('cluster-2026-12-24-upg2000', 'UPG-P2/L0/001', 2, 0),
             ('cluster-2026-12-26-pre0009', 'UPG-LEG/L0/001', 1, 1)`,
        ),
        upgDb.prepare(
          "INSERT INTO cluster_source_libraries (cluster_id, library_id, updated_at) VALUES ('cluster-2026-12-24-upg2000', 'LIB-UPG/L0/040', 2000)",
        ),
        // AI 'keep' at decided_at=2000 with NO photo_ai_analysis row!
        upgDb.prepare(
          "INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at) VALUES ('UPG-P1/L0/001', 'keep', 'ai', 2000)",
        ),
      ]);

      // Apply ONLY 0012 and 0013 on top of the live 0011 DB!
      await applyMigrations(upgDb, { fromPrefix: "0012" });

      const upgEnv: Env = {
        ...makeEnv(),
        DB: upgDb,
        MEDIA: upgMedia,
      };
      const upgIngest = async (payload: Record<string, unknown>) =>
        worker.fetch(bridgeReq("POST", "/api/bridge/ingest", payload), upgEnv);

      // P1-2: FIRST post-upgrade request is a stale T=1000 replay across ALL 3 days!
      expect(
        (
          await upgIngest({
            library_id: "LIB-UPG/L0/040",
            snapshot_at: 1000,
            scenes: [
              {
                id: "scene-upg-2000",
                day_key: "2026-12-24",
                seq_index: 0,
                start_ts: 1,
                end_ts: 2,
                scene_title: "T1000 倒退场景",
                photo_count: 1,
                photo_ids: ["UPG-P1/L0/001"],
              },
              {
                id: "scene-orphan-legacy",
                day_key: "2026-12-25",
                seq_index: 0,
                start_ts: 1,
                end_ts: 2,
                scene_title: "T1000 覆盖孤儿",
                photo_count: 0,
                photo_ids: [],
              },
              {
                id: "scene-pre0009",
                day_key: "2026-12-26",
                seq_index: 0,
                start_ts: 1,
                end_ts: 2,
                scene_title: "T1000 覆盖 Pre-0009",
                photo_count: 1,
                photo_ids: ["UPG-LEG/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-2026-12-24-obsolete1000",
                day_key: "2026-12-24",
                kind: "people_burst",
                start_ts: 1798720001,
                span_sec: 1,
                photo_count: 1,
                recommended_keep_count: 1,
                winner_photo_id: "UPG-P1/L0/001",
                updated_at: 1000,
                members: [{ photo_id: "UPG-P1/L0/001", rank_order: 1, recommended_keep: 1 }],
              },
            ],
            reconcile: {
              active_face_ids_by_photo: { "UPG-P1/L0/001": [] },
              active_scene_ids_by_day: {
                "2026-12-24": [],
                "2026-12-25": [],
                "2026-12-26": [],
              },
              active_cluster_ids_by_day: {
                "2026-12-24": ["cluster-2026-12-24-obsolete1000"],
                "2026-12-26": [],
              },
            },
          })
        ).status,
      ).toBe(200);

      // ALL 3 pre-upgrade scenes MUST survive untouched!
      const upgScenes = await upgDb
        .prepare("SELECT id, scene_title FROM scenes ORDER BY day_key ASC")
        .all<{ id: string; scene_title: string }>();
      expect(upgScenes.results).toEqual([
        { id: "scene-upg-2000", scene_title: "T2000 升级前场景" },
        { id: "scene-orphan-legacy", scene_title: "无时间戳孤儿场景" },
        { id: "scene-pre0009", scene_title: "Pre-0009 场景" },
      ]);
      // Both pre-upgrade resolved clusters MUST survive AND obsolete T=1000 cluster MUST NOT exist!
      const upgClusters = await upgDb
        .prepare("SELECT id, cluster_status FROM burst_clusters ORDER BY day_key ASC")
        .all<{ id: string; cluster_status: string }>();
      expect(upgClusters.results).toEqual([
        { id: "cluster-2026-12-24-upg2000", cluster_status: "resolved" },
        { id: "cluster-2026-12-26-pre0009", cluster_status: "resolved" },
      ]);
      // Pre-upgrade face & cover_face_id MUST survive stale empty reconcile!
      expect(
        await upgDb.prepare("SELECT id FROM photo_faces WHERE photo_id = 'UPG-P1/L0/001'").all(),
      ).toMatchObject({ results: [{ id: 8801 }] });
      expect(await upgDb.prepare("SELECT cover_face_id FROM people WHERE id = 1").first()).toEqual({
        cover_face_id: 8801,
      });

      // P2-1: BEFORE any new ingest of UPG-P1, user stages delete then immediately Undoes back to AI ->
      // 0013 backfill MUST have preserved last_ai_decided_at=2000 so stale T=1000 AI stage_delete is blocked!
      expect(
        (
          await worker.fetch(
            userReq("POST", "/api/triage/decisions", {
              decisions: [
                { photo_id: "UPG-P1/L0/001", decision: "stage_delete", expected_version: 1 },
              ],
            }),
            upgEnv,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await worker.fetch(
            userReq("POST", "/api/triage/decisions", {
              decisions: [
                {
                  photo_id: "UPG-P1/L0/001",
                  decision: "keep",
                  expected_version: 2,
                  restore_decided_by: "ai",
                },
              ],
            }),
            upgEnv,
          )
        ).status,
      ).toBe(200);
      expect(
        (
          await upgIngest({
            library_id: "LIB-UPG/L0/040",
            snapshot_at: 1000,
            triage_decisions: [
              {
                photo_id: "UPG-P1/L0/001",
                decision: "stage_delete",
                decided_by: "ai",
                decided_at: 1000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await upgDb
          .prepare(
            "SELECT decision, decided_by, decided_at FROM triage_decisions WHERE photo_id = 'UPG-P1/L0/001'",
          )
          .first<{ decision: string; decided_by: string; decided_at: number }>(),
      ).toEqual({ decision: "keep", decided_by: "ai", decided_at: 2000 });

      // Legitimate forward T=3000 sync succeeds cleanly after upgrade!
      expect(
        (
          await upgIngest({
            library_id: "LIB-UPG/L0/040",
            snapshot_at: 3000,
            scenes: [
              {
                id: "scene-upg-2000",
                day_key: "2026-12-24",
                seq_index: 0,
                start_ts: 1798720001,
                end_ts: 1798720002,
                scene_title: "T3000 升级后新场景",
                photo_count: 2,
                photo_ids: ["UPG-P1/L0/001", "UPG-P2/L0/001"],
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await upgDb
          .prepare("SELECT scene_title FROM scenes WHERE id = 'scene-upg-2000'")
          .first<{ scene_title: string }>(),
      ).toEqual({ scene_title: "T3000 升级后新场景" });
    } finally {
      await upgMf.dispose();
    }
  });

  it("Round 12 P1-1, P1-2, P2-1 regressions: same-day legacy=2000 vs owned=1000 blocks incoming T=1500, stale/auxiliary ingests never claim unowned photo/scene/cluster ownership, and 0014 folds single-library story_generated_at into scene watermark", async () => {
    const r12Mf = createTestMiniflare();
    try {
      const r12Db = (await r12Mf.getD1Database("DB")) as unknown as D1Database;
      const r12Media = (await r12Mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      await applyMigrations(r12Db, { toPrefix: "0011" });

      // Seed authentic 0011 database covering ALL THREE Round 12 scenarios:
      // 1. P1-1 (2026-12-27): same-day MIXED ownership — unowned legacy scene/cluster/photo at T=2000
      //    AND LIB-A owned photo at T=1000!
      // 2. P2-1 (2026-12-28): single-library LIB-A photo synced at T=1000, while day story & scene
      //    were regenerated later at T=2000 (story_generated_at=2000)!
      // 3. P1-2 (2026-12-29): completely unowned photo (synced_at=2000), unowned deleted tombstone
      //    (synced_at=2000, deleted_at=NULL), unowned scene (legacy T=2000), and unowned cluster (updated_at=2000).
      await r12Db.batch([
        r12Db.prepare(
          `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, story_title, story_tier, story_generated_at, triage_status)
           VALUES
             ('2026-12-27', '12-27', 2, 0, '混合日故事', 'standard', 2000, 'done'),
             ('2026-12-28', '12-28', 1, 0, '独立重生成 T2000 故事', 'deep', 2000, 'done'),
             ('2026-12-29', '12-29', 2, 0, '未归属测试日', 'standard', 2000, 'unstarted')`,
        ),
        r12Db.prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, orig_bytes, creation_ts, day_key, month_day, pixel_width, pixel_height, asset_status, synced_at)
           VALUES
             ('MIX-LEG/L0/001', 'h-mix-leg', 'MIX_LEG.HEIC', 400000, 1798800001, '2026-12-27', '12-27', 4000, 3000, 'active', 2000),
             ('MIX-A/L0/001', 'h-mix-a', 'MIX_A.HEIC', 400000, 1798800002, '2026-12-27', '12-27', 4000, 3000, 'active', 1000),
             ('STORY-A/L0/001', 'h-story-a', 'STORY_A.HEIC', 400000, 1798810001, '2026-12-28', '12-28', 4000, 3000, 'active', 1000),
             ('UNOWN-P/L0/001', 'h-unown-p', 'UNOWN_P.HEIC', 400000, 1798820001, '2026-12-29', '12-29', 4000, 3000, 'active', 2000),
             ('UNOWN-DEL/L0/001', 'h-unown-del', 'UNOWN_DEL.HEIC', 400000, 1798820002, '2026-12-29', '12-29', 4000, 3000, 'deleted', 2000)`,
        ),
        r12Db.prepare(
          `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
           VALUES ('MIX-A/L0/001', 'LIB-R12A/L0/040', 1000), ('STORY-A/L0/001', 'LIB-R12A/L0/040', 1000)`,
        ),
        r12Db.prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, cover_photo_id, photo_count)
           VALUES
             ('scene-mix-leg-2000', '2026-12-27', 0, 1798800001, 1798800001, 'T2000 未归属场景', 'MIX-LEG/L0/001', 1),
             ('scene-story-2000', '2026-12-28', 0, 1798810001, 1798810001, 'T2000 故事对应场景', 'STORY-A/L0/001', 1),
             ('scene-unown-2000', '2026-12-29', 0, 1798820001, 1798820001, 'T2000 未归属可认领场景', 'UNOWN-P/L0/001', 1)`,
        ),
        r12Db.prepare(
          `INSERT INTO scene_photos (scene_id, photo_id)
           VALUES
             ('scene-mix-leg-2000', 'MIX-LEG/L0/001'),
             ('scene-story-2000', 'STORY-A/L0/001'),
             ('scene-unown-2000', 'UNOWN-P/L0/001')`,
        ),
        r12Db.prepare(
          "INSERT INTO scene_source_libraries (scene_id, library_id, updated_at) VALUES ('scene-story-2000', 'LIB-R12A/L0/040', 2000)",
        ),
        r12Db.prepare(
          `INSERT INTO burst_clusters (id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count, winner_photo_id, cluster_status, updated_at)
           VALUES
             ('cluster-mix-leg-2000', '2026-12-27', 'scene-mix-leg-2000', 'people_burst', 1798800001, 0, 1, 1, 'MIX-LEG/L0/001', 'resolved', 2000),
             ('cluster-unown-2000', '2026-12-29', 'scene-unown-2000', 'people_burst', 1798820001, 0, 1, 1, 'UNOWN-P/L0/001', 'resolved', 2000)`,
        ),
        r12Db.prepare(
          `INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep)
           VALUES ('cluster-mix-leg-2000', 'MIX-LEG/L0/001', 1, 1), ('cluster-unown-2000', 'UNOWN-P/L0/001', 1, 1)`,
        ),
      ]);

      // Apply 0012 -> 0014 on top of live 0011 DB!
      await applyMigrations(r12Db, { fromPrefix: "0012" });

      // Verify initial watermarks:
      // - 2026-12-27 has BOTH ('', 2000) and ('LIB-R12A/L0/040', 1000)
      // - 2026-12-28 ('LIB-R12A/L0/040', 'scenes') folded story_generated_at=2000!
      const mixWms = await r12Db
        .prepare(
          "SELECT library_id, scope, snapshot_at FROM ingest_day_watermarks WHERE day_key = '2026-12-27' ORDER BY scope, library_id",
        )
        .all<{ library_id: string; scope: string; snapshot_at: number }>();
      expect(mixWms.results).toEqual([
        { library_id: "", scope: "clusters", snapshot_at: 2000 },
        { library_id: "LIB-R12A/L0/040", scope: "clusters", snapshot_at: 1000 },
        { library_id: "", scope: "scenes", snapshot_at: 2000 },
        { library_id: "LIB-R12A/L0/040", scope: "scenes", snapshot_at: 1000 },
      ]);
      expect(
        await r12Db
          .prepare(
            "SELECT snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R12A/L0/040' AND day_key = '2026-12-28' AND scope = 'scenes'",
          )
          .first<{ snapshot_at: number }>(),
      ).toEqual({ snapshot_at: 2000 });

      const r12Env: Env = { ...makeEnv(), DB: r12Db, MEDIA: r12Media };
      const r12Ingest = async (payload: Record<string, unknown>) =>
        worker.fetch(bridgeReq("POST", "/api/bridge/ingest", payload), r12Env);

      // 1. P1-1: LIB-R12A submits T=1500 scenes + clusters + reconcile on 2026-12-27 ->
      //    MUST be blocked by legacy ''=2000 (even though own=1000 exists!), AND own watermark MUST stay 1000!
      expect(
        (
          await r12Ingest({
            library_id: "LIB-R12A/L0/040",
            snapshot_at: 1500,
            scenes: [
              {
                id: "scene-mix-a-1500",
                day_key: "2026-12-27",
                seq_index: 0,
                start_ts: 1798800002,
                end_ts: 1798800002,
                scene_title: "T1500 过期场景",
                cover_photo_id: "MIX-A/L0/001",
                photo_count: 1,
                photo_ids: ["MIX-A/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-mix-a-1500",
                day_key: "2026-12-27",
                kind: "people_burst",
                start_ts: 1798800002,
                span_sec: 0,
                photo_count: 1,
                recommended_keep_count: 1,
                winner_photo_id: "MIX-A/L0/001",
                updated_at: 1500,
                members: [{ photo_id: "MIX-A/L0/001", rank_order: 1, recommended_keep: 1 }],
              },
            ],
            reconcile: {
              active_scene_ids_by_day: { "2026-12-27": ["scene-mix-a-1500"] },
              active_cluster_ids_by_day: { "2026-12-27": ["cluster-mix-a-1500"] },
            },
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await r12Db
            .prepare("SELECT id FROM scenes WHERE day_key = '2026-12-27'")
            .all<{ id: string }>()
        ).results,
      ).toEqual([{ id: "scene-mix-leg-2000" }]);
      expect(
        (
          await r12Db
            .prepare("SELECT id FROM burst_clusters WHERE day_key = '2026-12-27'")
            .all<{ id: string }>()
        ).results,
      ).toEqual([{ id: "cluster-mix-leg-2000" }]);
      expect(
        await r12Db
          .prepare(
            "SELECT snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R12A/L0/040' AND day_key = '2026-12-27' AND scope = 'scenes'",
          )
          .first<{ snapshot_at: number }>(),
      ).toEqual({ snapshot_at: 1000 });

      // 2. P2-1: LIB-R12A submits stale T=1500 scenes + reconcile on 2026-12-28 (photo was T=1000,
      //    story+scene were T=2000) -> 0014 folded story_generated_at=2000 so T=2000 scene stays intact!
      expect(
        (
          await r12Ingest({
            library_id: "LIB-R12A/L0/040",
            snapshot_at: 1500,
            scenes: [
              {
                id: "scene-story-2000",
                day_key: "2026-12-28",
                seq_index: 0,
                start_ts: 1798810001,
                end_ts: 1798810001,
                scene_title: "T1500 过期覆盖",
                cover_photo_id: "STORY-A/L0/001",
                photo_count: 1,
                photo_ids: ["STORY-A/L0/001"],
              },
            ],
            reconcile: { active_scene_ids_by_day: { "2026-12-28": [] } },
          })
        ).status,
      ).toBe(200);
      expect(
        await r12Db
          .prepare("SELECT scene_title FROM scenes WHERE id = 'scene-story-2000'")
          .first<{ scene_title: string }>(),
      ).toEqual({ scene_title: "T2000 故事对应场景" });

      // 3. P1-2: LIB-R12A attempts to claim unowned T=2000 photo, tombstone, scene, and cluster via:
      //    (a) stale T=1000 photo/scene/cluster snapshots,
      //    (b) duplicate 'deleted' snapshot on already-deleted tombstone at T=3000, and
      //    (c) auxiliary-only AI analysis batch at T=3000 -> ZERO ownership rows may be bound to LIB-R12A!
      expect(
        (
          await r12Ingest({
            library_id: "LIB-R12A/L0/040",
            snapshot_at: 1000,
            photos: [
              {
                local_id: "UNOWN-P/L0/001",
                asset_hash: "h-unown-p",
                filename: "UNOWN_P.HEIC",
                uti: "public.heic",
                orig_bytes: 400_000,
                creation_ts: 1798820001,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000,
              },
              {
                local_id: "UNOWN-DEL/L0/001",
                asset_hash: "h-unown-del",
                filename: "UNOWN_DEL.HEIC",
                uti: "public.heic",
                orig_bytes: 400_000,
                creation_ts: 1798820002,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "deleted",
                synced_at: 3000,
              },
            ],
            scenes: [
              {
                id: "scene-unown-2000",
                day_key: "2026-12-29",
                seq_index: 0,
                start_ts: 1798820001,
                end_ts: 1798820001,
                scene_title: "LIB-A Stale Hijack",
                cover_photo_id: "UNOWN-P/L0/001",
                photo_count: 1,
                photo_ids: ["UNOWN-P/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-unown-2000",
                day_key: "2026-12-29",
                scene_id: "scene-unown-2000",
                kind: "people_burst",
                start_ts: 1798820001,
                span_sec: 0,
                photo_count: 1,
                recommended_keep_count: 1,
                winner_photo_id: "UNOWN-P/L0/001",
                updated_at: 1000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await r12Ingest({
            library_id: "LIB-R12A/L0/040",
            snapshot_at: 3000,
            photo_ai_analysis: [
              {
                photo_id: "UNOWN-P/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "scenery",
                category_probs_json: JSON.stringify({ scenery: 0.9 }),
                blur_prob: 0.05,
                qual_score: 2.0,
                triage_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);

      expect(
        await r12Db
          .prepare(
            "SELECT photo_id FROM photo_source_libraries WHERE photo_id IN ('UNOWN-P/L0/001', 'UNOWN-DEL/L0/001')",
          )
          .all(),
      ).toMatchObject({ results: [] });
      expect(
        await r12Db
          .prepare(
            "SELECT scene_id FROM scene_source_libraries WHERE scene_id = 'scene-unown-2000'",
          )
          .first(),
      ).toBeNull();
      expect(
        await r12Db
          .prepare(
            "SELECT cluster_id FROM cluster_source_libraries WHERE cluster_id = 'cluster-unown-2000'",
          )
          .first(),
      ).toBeNull();

      // Now the REAL owner LIB-R12B submits accepted T=3000 snapshots -> succeeds 200 and binds all 3 cleanly!
      expect(
        (
          await r12Ingest({
            library_id: "LIB-R12B/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "UNOWN-P/L0/001",
                asset_hash: "h-unown-p",
                filename: "UNOWN_P.HEIC",
                uti: "public.heic",
                orig_bytes: 400_000,
                creation_ts: 1798820001,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
            scenes: [
              {
                id: "scene-unown-2000",
                day_key: "2026-12-29",
                seq_index: 0,
                start_ts: 1798820001,
                end_ts: 1798820001,
                scene_title: "LIB-B Authoritative Scene",
                cover_photo_id: "UNOWN-P/L0/001",
                photo_count: 1,
                photo_ids: ["UNOWN-P/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-unown-2000",
                day_key: "2026-12-29",
                scene_id: "scene-unown-2000",
                kind: "people_burst",
                start_ts: 1798820001,
                span_sec: 0,
                photo_count: 1,
                recommended_keep_count: 1,
                winner_photo_id: "UNOWN-P/L0/001",
                updated_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r12Db
          .prepare(
            "SELECT library_id FROM photo_source_libraries WHERE photo_id = 'UNOWN-P/L0/001'",
          )
          .first(),
      ).toEqual({ library_id: "LIB-R12B/L0/040" });
      expect(
        await r12Db
          .prepare(
            "SELECT library_id FROM scene_source_libraries WHERE scene_id = 'scene-unown-2000'",
          )
          .first(),
      ).toEqual({ library_id: "LIB-R12B/L0/040" });
      expect(
        await r12Db
          .prepare(
            "SELECT library_id FROM cluster_source_libraries WHERE cluster_id = 'cluster-unown-2000'",
          )
          .first(),
      ).toEqual({ library_id: "LIB-R12B/L0/040" });
    } finally {
      await r12Mf.dispose();
    }
  });

  it("Round 13 P1-1, P1-2, P2-1, P2-2, P2-3 regressions: blocks cross-library auxiliary downgrade on unowned photos, prevents known-library reconcile from deleting unowned historical entities, blocks cross-day claim & duplicate-deleted tombstone advancement, and backfills member-derived single-library scene watermarks in 0015", async () => {
    const r13Mf = createTestMiniflare();
    try {
      const r13Db = (await r13Mf.getD1Database("DB")) as unknown as D1Database;
      const r13Media = (await r13Mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      await applyMigrations(r13Db, { toPrefix: "0011" });

      // Seed 0011 DB covering all 5 Round 13 Worker/migration scenarios:
      // - 2026-12-27 (P1-1): unowned document photo UNOWN-DOC (T=2000, document + AI keep)
      // - 2026-12-28 (P1-2): unowned LIB-B historical photo/scene/resolved cluster (T=2000)
      // - 2026-12-29 & 2026-12-30 (P2-1): unowned scene & cluster on D1 (T=1000) vs D2 (T=3000)
      // - 2026-12-29 (P2-2): unowned historical tombstone UNOWN-DEL (synced_at=2000, deleted_at=NULL)
      // - 2026-12-31 (P2-3): single-library LIB-A photo (T=1000) + scene with ONLY LIB-A member and
      //   NO scene_source_libraries row + days.story_generated_at = 2000!
      await r13Db.batch([
        r13Db.prepare(
          `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, story_title, story_tier, story_generated_at, triage_status)
           VALUES
             ('2026-12-27', '12-27', 1, 0, '文档保护日', 'standard', 2000, 'unstarted'),
             ('2026-12-28', '12-28', 1, 0, '未归属历史日', 'standard', 2000, 'done'),
             ('2026-12-29', '12-29', 2, 0, '跨日 D1', 'standard', 1000, 'unstarted'),
             ('2026-12-30', '12-30', 1, 0, '跨日 D2', 'standard', 3000, 'unstarted'),
             ('2026-12-31', '12-31', 1, 0, '成员推导单图库故事 T2000', 'deep', 2000, 'done')`,
        ),
        r13Db.prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, orig_bytes, creation_ts, day_key, month_day, pixel_width, pixel_height, asset_status, synced_at)
           VALUES
             ('UNOWN-DOC/L0/001', 'h-r13-doc', 'DOC.HEIC', 500000, 1798830001, '2026-12-27', '12-27', 4000, 3000, 'active', 2000),
             ('UNOWN-B/L0/001', 'h-r13-b', 'B.HEIC', 500000, 1798840001, '2026-12-28', '12-28', 4000, 3000, 'active', 2000),
             ('UNOWN-X1/L0/001', 'h-r13-x1', 'X1.HEIC', 500000, 1798850001, '2026-12-29', '12-29', 4000, 3000, 'active', 1000),
             ('UNOWN-DEL/L0/001', 'h-r13-del', 'DEL.HEIC', 500000, 1798850002, '2026-12-29', '12-29', 4000, 3000, 'deleted', 2000),
             ('XDAY-D2/L0/001', 'h-r13-d2', 'D2.HEIC', 500000, 1798860001, '2026-12-30', '12-30', 4000, 3000, 'active', 3000),
             ('MEM-A/L0/001', 'h-r13-mema', 'MEMA.HEIC', 500000, 1798870001, '2026-12-31', '12-31', 4000, 3000, 'active', 1000)`,
        ),
        r13Db.prepare(
          `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
           VALUES ('XDAY-D2/L0/001', 'LIB-R13A/L0/040', 3000), ('MEM-A/L0/001', 'LIB-R13A/L0/040', 1000)`,
        ),
        r13Db.prepare(
          `INSERT INTO photo_ai_analysis (photo_id, triage_model, triage_prompt_ver, effective_category, category_probs_json, blur_prob, qual_score, triage_at)
           VALUES ('UNOWN-DOC/L0/001', 'gemini-decision-2', 'v3', 'document', '{"document":0.97}', 0.02, 2.8, 2000)`,
        ),
        r13Db.prepare(
          "INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at) VALUES ('UNOWN-DOC/L0/001', 'keep', 'ai', 2000)",
        ),
        r13Db.prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, cover_photo_id, photo_count)
           VALUES
             ('scene-unown-b-2000', '2026-12-28', 0, 1798840001, 1798840001, '未归属历史场景', 'UNOWN-B/L0/001', 1),
             ('scene-xday-d1', '2026-12-29', 0, 1798850001, 1798850001, '跨日 D1 场景', 'UNOWN-X1/L0/001', 1),
             ('scene-member-derived', '2026-12-31', 0, 1798870001, 1798870001, '成员推导 T2000 场景', 'MEM-A/L0/001', 1)`,
        ),
        r13Db.prepare(
          `INSERT INTO scene_photos (scene_id, photo_id)
           VALUES
             ('scene-unown-b-2000', 'UNOWN-B/L0/001'),
             ('scene-xday-d1', 'UNOWN-X1/L0/001'),
             ('scene-member-derived', 'MEM-A/L0/001')`,
        ),
        r13Db.prepare(
          `INSERT INTO burst_clusters (id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count, winner_photo_id, cluster_status, updated_at)
           VALUES
             ('cluster-unown-b-2000', '2026-12-28', 'scene-unown-b-2000', 'people_burst', 1798840001, 0, 1, 1, 'UNOWN-B/L0/001', 'resolved', 2000),
             ('cluster-xday-d1', '2026-12-29', 'scene-xday-d1', 'people_burst', 1798850001, 0, 1, 1, 'UNOWN-X1/L0/001', 'resolved', 1000)`,
        ),
        r13Db.prepare(
          `INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep)
           VALUES ('cluster-unown-b-2000', 'UNOWN-B/L0/001', 1, 1), ('cluster-xday-d1', 'UNOWN-X1/L0/001', 1, 1)`,
        ),
      ]);

      // Apply 0012 -> 0015 on top of live 0011 DB!
      await applyMigrations(r13Db, { fromPrefix: "0012" });

      // P2-3: 0015 MUST fold story_generated_at=2000 into ('LIB-R13A/L0/040', '2026-12-31', 'scenes')
      // even though scene-member-derived had NO scene_source_libraries row!
      expect(
        await r13Db
          .prepare(
            "SELECT snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R13A/L0/040' AND day_key = '2026-12-31' AND scope = 'scenes'",
          )
          .first<{ snapshot_at: number }>(),
      ).toEqual({ snapshot_at: 2000 });

      const r13Env: Env = { ...makeEnv(), DB: r13Db, MEDIA: r13Media };
      const r13Ingest = async (payload: Record<string, unknown>) =>
        worker.fetch(bridgeReq("POST", "/api/bridge/ingest", payload), r13Env);

      // P2-3 behavioral check: stale T=1500 replay on 2026-12-31 preserves scene-member-derived!
      expect(
        (
          await r13Ingest({
            library_id: "LIB-R13A/L0/040",
            snapshot_at: 1500,
            scenes: [
              {
                id: "scene-member-derived",
                day_key: "2026-12-31",
                seq_index: 0,
                start_ts: 1798870001,
                end_ts: 1798870001,
                scene_title: "T1500 过期覆盖",
                cover_photo_id: "MEM-A/L0/001",
                photo_count: 1,
                photo_ids: ["MEM-A/L0/001"],
              },
            ],
            reconcile: { active_scene_ids_by_day: { "2026-12-31": [] } },
          })
        ).status,
      ).toBe(200);
      expect(
        await r13Db
          .prepare("SELECT scene_title FROM scenes WHERE id = 'scene-member-derived'")
          .first<{ scene_title: string }>(),
      ).toEqual({ scene_title: "成员推导 T2000 场景" });

      // 1. P1-1: LIB-R13A submits auxiliary-only T=4000 trying to downgrade UNOWN-DOC from
      //    'document' + 'keep' to 'scenery' + 'stage_delete' -> MUST be completely blocked!
      expect(
        (
          await r13Ingest({
            library_id: "LIB-R13A/L0/040",
            snapshot_at: 4000,
            photo_ai_analysis: [
              {
                photo_id: "UNOWN-DOC/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "scenery",
                category_probs_json: JSON.stringify({ scenery: 0.99 }),
                blur_prob: 0.9,
                qual_score: 0.2,
                triage_at: 4000,
              },
            ],
            triage_decisions: [
              {
                photo_id: "UNOWN-DOC/L0/001",
                decision: "stage_delete",
                decided_by: "ai",
                decided_at: 4000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r13Db
          .prepare(
            "SELECT effective_category, triage_at FROM photo_ai_analysis WHERE photo_id = 'UNOWN-DOC/L0/001'",
          )
          .first(),
      ).toEqual({ effective_category: "document", triage_at: 2000 });
      expect(
        await r13Db
          .prepare(
            "SELECT decision, decided_by, decided_at FROM triage_decisions WHERE photo_id = 'UNOWN-DOC/L0/001'",
          )
          .first(),
      ).toEqual({ decision: "keep", decided_by: "ai", decided_at: 2000 });

      // Real owner LIB-R13B now takes over UNOWN-DOC at T=3000 with document + keep -> succeeds
      // AND remains protected (staging delete rejects 409 PROTECTED_PHOTO; delete-job rejects 409)!
      expect(
        (
          await r13Ingest({
            library_id: "LIB-R13B/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "UNOWN-DOC/L0/001",
                asset_hash: "h-r13-doc",
                filename: "DOC.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798830001,
                day_key: "2026-12-27",
                month_day: "12-27",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
            photo_ai_analysis: [
              {
                photo_id: "UNOWN-DOC/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "document",
                category_probs_json: JSON.stringify({ document: 0.98 }),
                blur_prob: 0.01,
                qual_score: 2.9,
                triage_at: 3000,
              },
            ],
            triage_decisions: [
              {
                photo_id: "UNOWN-DOC/L0/001",
                decision: "keep",
                decided_by: "ai",
                decided_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r13Db
          .prepare(
            "SELECT effective_category, triage_at FROM photo_ai_analysis WHERE photo_id = 'UNOWN-DOC/L0/001'",
          )
          .first(),
      ).toEqual({ effective_category: "document", triage_at: 3000 });
      const docVer =
        (
          await r13Db
            .prepare(
              "SELECT version FROM triage_decision_versions WHERE photo_id = 'UNOWN-DOC/L0/001'",
            )
            .first<{ version: number }>()
        )?.version ?? 1;
      const stageProtectedRes = await worker.fetch(
        userReq("POST", "/api/triage/decisions", {
          decisions: [
            { photo_id: "UNOWN-DOC/L0/001", decision: "stage_delete", expected_version: docVer },
          ],
        }),
        r13Env,
      );
      expect(stageProtectedRes.status).toBe(409);
      expect(((await stageProtectedRes.json()) as { error: { code: string } }).error.code).toBe(
        "PROTECTED_PHOTO",
      );
      const createProtectedJobRes = await worker.fetch(
        userReq("POST", "/api/delete-jobs", { photo_ids: ["UNOWN-DOC/L0/001"] }),
        r13Env,
      );
      expect(createProtectedJobRes.status).toBe(409);

      // 2. P1-2: LIB-R13A syncs its own photo/scene/cluster on 2026-12-28 at T=3000 + day-level
      //    reconcile -> MUST NOT delete completely unowned historical scene-unown-b-2000 or
      //    resolved cluster-unown-b-2000!
      expect(
        (
          await r13Ingest({
            library_id: "LIB-R13A/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "R13-OWN-A/L0/001",
                asset_hash: "h-r13-owna",
                filename: "OWNA.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798840100,
                day_key: "2026-12-28",
                month_day: "12-28",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
            scenes: [
              {
                id: "scene-r13a-2026-12-28",
                day_key: "2026-12-28",
                seq_index: 0,
                start_ts: 1798840100,
                end_ts: 1798840100,
                scene_title: "LIB-A 当日场景",
                cover_photo_id: "R13-OWN-A/L0/001",
                photo_count: 1,
                photo_ids: ["R13-OWN-A/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-r13a-2026-12-28",
                day_key: "2026-12-28",
                scene_id: "scene-r13a-2026-12-28",
                kind: "people_burst",
                start_ts: 1798840100,
                span_sec: 0,
                photo_count: 1,
                recommended_keep_count: 1,
                winner_photo_id: "R13-OWN-A/L0/001",
                updated_at: 3000,
                members: [{ photo_id: "R13-OWN-A/L0/001", rank_order: 1, recommended_keep: 1 }],
              },
            ],
            reconcile: {
              active_scene_ids_by_day: { "2026-12-28": ["scene-r13a-2026-12-28"] },
              active_cluster_ids_by_day: { "2026-12-28": ["cluster-r13a-2026-12-28"] },
            },
          })
        ).status,
      ).toBe(200);
      expect(
        await r13Db
          .prepare("SELECT id FROM scenes WHERE id = 'scene-unown-b-2000'")
          .first<{ id: string }>(),
      ).toEqual({ id: "scene-unown-b-2000" });
      expect(
        await r13Db
          .prepare(
            "SELECT id, cluster_status FROM burst_clusters WHERE id = 'cluster-unown-b-2000'",
          )
          .first<{ id: string; cluster_status: string }>(),
      ).toEqual({ id: "cluster-unown-b-2000", cluster_status: "resolved" });

      // 3. P2-1: Cross-day rejected scene & cluster writes (D1 wm=1000, D2 wm=3000, incoming target
      //    D2 at T=2000) MUST stay on D1 AND MUST NOT claim ownership for LIB-R13A!
      expect(
        (
          await r13Ingest({
            library_id: "LIB-R13A/L0/040",
            snapshot_at: 2000,
            scenes: [
              {
                id: "scene-xday-d1",
                day_key: "2026-12-30",
                seq_index: 0,
                start_ts: 1798860001,
                end_ts: 1798860001,
                scene_title: "Cross-Day Hijack",
                cover_photo_id: "XDAY-D2/L0/001",
                photo_count: 1,
                photo_ids: ["XDAY-D2/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-xday-d1",
                day_key: "2026-12-30",
                kind: "people_burst",
                start_ts: 1798860001,
                span_sec: 0,
                photo_count: 1,
                recommended_keep_count: 1,
                winner_photo_id: "XDAY-D2/L0/001",
                updated_at: 2000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r13Db.prepare("SELECT day_key FROM scenes WHERE id = 'scene-xday-d1'").first(),
      ).toEqual({ day_key: "2026-12-29" });
      expect(
        await r13Db
          .prepare("SELECT day_key FROM burst_clusters WHERE id = 'cluster-xday-d1'")
          .first(),
      ).toEqual({ day_key: "2026-12-29" });
      expect(
        await r13Db
          .prepare("SELECT scene_id FROM scene_source_libraries WHERE scene_id = 'scene-xday-d1'")
          .first(),
      ).toBeNull();
      expect(
        await r13Db
          .prepare(
            "SELECT cluster_id FROM cluster_source_libraries WHERE cluster_id = 'cluster-xday-d1'",
          )
          .first(),
      ).toBeNull();

      // 4. P2-2: Duplicate 'deleted' snapshot from LIB-R13A at T=3000 on unowned historical tombstone
      //    UNOWN-DEL (synced_at=2000, deleted_at=NULL) MUST NOT advance deleted_at to 3000, so real
      //    owner LIB-R13B can restore UNOWN-DEL to 'active' at T=2500!
      expect(
        (
          await r13Ingest({
            library_id: "LIB-R13A/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "UNOWN-DEL/L0/001",
                asset_hash: "h-r13-del",
                filename: "DEL.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798850002,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "deleted",
                synced_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r13Db
          .prepare("SELECT deleted_at FROM photo_safety_state WHERE photo_id = 'UNOWN-DEL/L0/001'")
          .first(),
      ).toBeNull();

      // Real owner LIB-R13B restores UNOWN-DEL at T=2500 (> 2000) -> succeeds and binds ownership!
      expect(
        (
          await r13Ingest({
            library_id: "LIB-R13B/L0/040",
            snapshot_at: 2500,
            photos: [
              {
                local_id: "UNOWN-DEL/L0/001",
                asset_hash: "h-r13-del",
                filename: "DEL.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798850002,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2500,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r13Db
          .prepare("SELECT asset_status, synced_at FROM photos WHERE local_id = 'UNOWN-DEL/L0/001'")
          .first(),
      ).toEqual({ asset_status: "active", synced_at: 2500 });
      expect(
        await r13Db
          .prepare(
            "SELECT library_id FROM photo_source_libraries WHERE photo_id = 'UNOWN-DEL/L0/001'",
          )
          .first(),
      ).toEqual({ library_id: "LIB-R13B/L0/040" });
    } finally {
      await r13Mf.dispose();
    }
  });

  it("Round 14 P1-1, P1-2, P2-1, P2-2 regressions: rejects unknown-origin auxiliary ingests, gates scene/cluster replace atomically on full member ownership, prevents stale protection snapshots from invalidating running jobs, and fails closed / preserves protection when safety attributes are omitted", async () => {
    const r14Mf = createTestMiniflare();
    try {
      const r14Db = (await r14Mf.getD1Database("DB")) as unknown as D1Database;
      const r14Media = (await r14Mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      await applyMigrations(r14Db);
      const r14Env: Env = { ...makeEnv(), DB: r14Db, MEDIA: r14Media };
      const r14Ingest = async (payload: Record<string, unknown>) =>
        worker.fetch(bridgeReq("POST", "/api/bridge/ingest", payload), r14Env);

      // Register Bridge device bound to LIB-R14B
      expect(
        (
          await worker.fetch(
            bridgeReq("PUT", "/api/bridge/register", {
              device_id: "mac-r14-b",
              bridge_url: "https://picky-bridge.dev.hexly.ai",
              bridge_secret: TEST_BRIDGE_SECRET,
              library_id: "LIB-R14B/L0/040",
            }),
            r14Env,
          )
        ).status,
      ).toBe(200);

      // Seed unowned historical entities (0011 pre-upgrade state):
      // - R14-UNOWN-DOC (T=2000, document + keep, unowned)
      // - R14-M1, R14-M2 (unowned historical resolved cluster & scene on 2026-12-27)
      // - R14-P1 (owned by LIB-R14A), R14-P2 (unowned) in resolved cluster & scene on 2026-12-28
      // - R14-C1, R14-C2 (unowned) in resolved cluster & scene on 2026-12-29 (for same-tx claim)
      await r14Db.batch([
        r14Db.prepare(
          `INSERT INTO days (day_key, month_day, photo_count, sync_policy, story_generated_at)
           VALUES
             ('2026-12-26', '12-26', 1, 'none', 2000),
             ('2026-12-27', '12-27', 2, 'none', 2000),
             ('2026-12-28', '12-28', 2, 'none', 2000),
             ('2026-12-29', '12-29', 2, 'none', 2000),
             ('2026-12-30', '12-30', 4, 'none', 2000)`,
        ),
        r14Db.prepare(
          `INSERT INTO photos (
             local_id, asset_hash, filename, uti, orig_bytes, creation_ts, day_key, month_day,
             pixel_width, pixel_height, is_favorite, adjustments_state, can_delete,
             cloud_sync_tier, asset_status, synced_at
           )
           VALUES
             ('R14-UNOWN-DOC/L0/001', 'h-r14-udoc', 'UDOC.HEIC', 'public.heic', 500000, 1798800001, '2026-12-26', '12-26', 4000, 3000, 0, 0, 1, 'none', 'active', 2000),
             ('R14-M1/L0/001', 'h-r14-m1', 'M1.HEIC', 'public.heic', 500000, 1798810001, '2026-12-27', '12-27', 4000, 3000, 0, 0, 1, 'none', 'active', 2000),
             ('R14-M2/L0/001', 'h-r14-m2', 'M2.HEIC', 'public.heic', 500000, 1798810002, '2026-12-27', '12-27', 4000, 3000, 0, 0, 1, 'none', 'active', 2000),
             ('R14-P1/L0/001', 'h-r14-p1', 'P1.HEIC', 'public.heic', 500000, 1798820001, '2026-12-28', '12-28', 4000, 3000, 0, 0, 1, 'none', 'active', 2000),
             ('R14-P2/L0/001', 'h-r14-p2', 'P2.HEIC', 'public.heic', 500000, 1798820002, '2026-12-28', '12-28', 4000, 3000, 0, 0, 1, 'none', 'active', 2000),
             ('R14-C1/L0/001', 'h-r14-c1', 'C1.HEIC', 'public.heic', 500000, 1798830001, '2026-12-29', '12-29', 4000, 3000, 0, 0, 1, 'none', 'active', 2000),
             ('R14-C2/L0/001', 'h-r14-c2', 'C2.HEIC', 'public.heic', 500000, 1798830002, '2026-12-29', '12-29', 4000, 3000, 0, 0, 1, 'none', 'active', 2000)`,
        ),
        r14Db.prepare(
          "INSERT INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES ('R14-P1/L0/001', 'LIB-R14A/L0/040', 2000)",
        ),
        r14Db.prepare(
          `INSERT INTO photo_ai_analysis (photo_id, triage_model, triage_prompt_ver, effective_category, category_probs_json, blur_prob, qual_score, triage_at)
           VALUES ('R14-UNOWN-DOC/L0/001', 'gemini-decision-2', 'v3', 'document', '{"document":0.99}', 0.01, 3.0, 2000)`,
        ),
        r14Db.prepare(
          "INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at) VALUES ('R14-UNOWN-DOC/L0/001', 'keep', 'ai', 2000)",
        ),
        r14Db.prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, cover_photo_id, photo_count)
           VALUES
             ('scene-r14-all-unown', '2026-12-27', 0, 1798810001, 1798810002, '全未归属场景', 'R14-M1/L0/001', 2),
             ('scene-r14-partial', '2026-12-28', 0, 1798820001, 1798820002, '半归属场景', 'R14-P1/L0/001', 2),
             ('scene-r14-sametx', '2026-12-29', 0, 1798830001, 1798830002, '同事务认领旧标题', 'R14-C1/L0/001', 2)`,
        ),
        r14Db.prepare(
          `INSERT INTO scene_photos (scene_id, photo_id)
           VALUES
             ('scene-r14-all-unown', 'R14-M1/L0/001'), ('scene-r14-all-unown', 'R14-M2/L0/001'),
             ('scene-r14-partial', 'R14-P1/L0/001'), ('scene-r14-partial', 'R14-P2/L0/001'),
             ('scene-r14-sametx', 'R14-C1/L0/001'), ('scene-r14-sametx', 'R14-C2/L0/001')`,
        ),
        r14Db.prepare(
          `INSERT INTO burst_clusters (id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count, winner_photo_id, cluster_status, updated_at)
           VALUES
             ('cluster-r14-all-unown', '2026-12-27', 'scene-r14-all-unown', 'people_burst', 1798810001, 1, 2, 1, 'R14-M1/L0/001', 'resolved', 2000),
             ('cluster-r14-partial', '2026-12-28', 'scene-r14-partial', 'people_burst', 1798820001, 1, 2, 1, 'R14-P1/L0/001', 'resolved', 2000),
             ('cluster-r14-sametx', '2026-12-29', 'scene-r14-sametx', 'people_burst', 1798830001, 1, 2, 1, 'R14-C1/L0/001', 'resolved', 2000)`,
        ),
        r14Db.prepare(
          `INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep)
           VALUES
             ('cluster-r14-all-unown', 'R14-M1/L0/001', 1, 1), ('cluster-r14-all-unown', 'R14-M2/L0/001', 2, 0),
             ('cluster-r14-partial', 'R14-P1/L0/001', 1, 1), ('cluster-r14-partial', 'R14-P2/L0/001', 2, 0),
             ('cluster-r14-sametx', 'R14-C1/L0/001', 1, 1), ('cluster-r14-sametx', 'R14-C2/L0/001', 2, 0)`,
        ),
      ]);

      // 1. P1-1: Unknown-origin (no library_id, no device_id) auxiliary-only T=4000 trying to
      //    downgrade unowned R14-UNOWN-DOC from document+keep to scenery+stage_delete -> 409 MISSING_SOURCE_LIBRARY!
      const unknownAuxRes = await r14Ingest({
        snapshot_at: 4000,
        photo_ai_analysis: [
          {
            photo_id: "R14-UNOWN-DOC/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v3",
            effective_category: "scenery",
            category_probs_json: JSON.stringify({ scenery: 0.99 }),
            blur_prob: 0.9,
            qual_score: 0.2,
            triage_at: 4000,
          },
        ],
        triage_decisions: [
          {
            photo_id: "R14-UNOWN-DOC/L0/001",
            decision: "stage_delete",
            decided_by: "ai",
            decided_at: 4000,
          },
        ],
      });
      expect(unknownAuxRes.status).toBe(409);
      expect(((await unknownAuxRes.json()) as { error: { code: string } }).error.code).toBe(
        "MISSING_SOURCE_LIBRARY",
      );
      expect(
        await r14Db
          .prepare(
            "SELECT effective_category, triage_at FROM photo_ai_analysis WHERE photo_id = 'R14-UNOWN-DOC/L0/001'",
          )
          .first(),
      ).toEqual({ effective_category: "document", triage_at: 2000 });
      expect(
        await r14Db
          .prepare(
            "SELECT decision, decided_at FROM triage_decisions WHERE photo_id = 'R14-UNOWN-DOC/L0/001'",
          )
          .first(),
      ).toEqual({ decision: "keep", decided_at: 2000 });

      // Unknown-origin touching an ALREADY-OWNED photo (R14-P1) still rejects 409 LIBRARY_MISMATCH!
      const unknownOwnedRes = await r14Ingest({
        snapshot_at: 4000,
        triage_decisions: [
          {
            photo_id: "R14-P1/L0/001",
            decision: "stage_delete",
            decided_by: "ai",
            decided_at: 4000,
          },
        ],
      });
      expect(unknownOwnedRes.status).toBe(409);
      expect(((await unknownOwnedRes.json()) as { error: { code: string } }).error.code).toBe(
        "LIBRARY_MISMATCH",
      );

      // Real owner LIB-R14B takes over R14-UNOWN-DOC at T=3000 with document+keep -> stays protected!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "R14-UNOWN-DOC/L0/001",
                asset_hash: "h-r14-udoc",
                filename: "UDOC.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798800001,
                day_key: "2026-12-26",
                month_day: "12-26",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
            photo_ai_analysis: [
              {
                photo_id: "R14-UNOWN-DOC/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "document",
                category_probs_json: JSON.stringify({ document: 0.99 }),
                blur_prob: 0.01,
                qual_score: 3.1,
                triage_at: 3000,
              },
            ],
            triage_decisions: [
              {
                photo_id: "R14-UNOWN-DOC/L0/001",
                decision: "keep",
                decided_by: "ai",
                decided_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      const udocVer =
        (
          await r14Db
            .prepare(
              "SELECT version FROM triage_decision_versions WHERE photo_id = 'R14-UNOWN-DOC/L0/001'",
            )
            .first<{ version: number }>()
        )?.version ?? 1;
      const stageUdocRes = await worker.fetch(
        userReq("POST", "/api/triage/decisions", {
          decisions: [
            {
              photo_id: "R14-UNOWN-DOC/L0/001",
              decision: "stage_delete",
              expected_version: udocVer,
            },
          ],
        }),
        r14Env,
      );
      expect(stageUdocRes.status).toBe(409);
      expect(((await stageUdocRes.json()) as { error: { code: string } }).error.code).toBe(
        "PROTECTED_PHOTO",
      );
      expect(
        (
          await worker.fetch(
            userReq("POST", "/api/delete-jobs", { photo_ids: ["R14-UNOWN-DOC/L0/001"] }),
            r14Env,
          )
        ).status,
      ).toBe(409);

      // 2. P1-2: Atomic ALL-OR-NOTHING scene & burst_cluster member ownership gate:
      // 2a) All members unowned -> LIB-R14A replace WITHOUT batch.photos MUST delete 0, insert 0,
      //     keep resolved & [R14-M1, R14-M2], claim 0 ownership, advance 0 watermark!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14A/L0/040",
            snapshot_at: 3000,
            scenes: [
              {
                id: "scene-r14-all-unown",
                day_key: "2026-12-27",
                seq_index: 0,
                start_ts: 1798810001,
                end_ts: 1798810002,
                scene_title: "劫持未归属场景",
                cover_photo_id: "R14-M1/L0/001",
                photo_count: 2,
                photo_ids: ["R14-M1/L0/001", "R14-M2/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-r14-all-unown",
                day_key: "2026-12-27",
                scene_id: "scene-r14-all-unown",
                kind: "people_burst",
                start_ts: 1798810001,
                span_sec: 1,
                photo_count: 2,
                recommended_keep_count: 1,
                winner_photo_id: "R14-M1/L0/001",
                updated_at: 3000,
                members_mode: "replace",
                members: [
                  { photo_id: "R14-M1/L0/001", rank_order: 1, recommended_keep: 1 },
                  { photo_id: "R14-M2/L0/001", rank_order: 2, recommended_keep: 0 },
                ],
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await r14Db
            .prepare(
              "SELECT photo_id FROM scene_photos WHERE scene_id = 'scene-r14-all-unown' ORDER BY photo_id",
            )
            .all<{ photo_id: string }>()
        ).results.map((r) => r.photo_id),
      ).toEqual(["R14-M1/L0/001", "R14-M2/L0/001"]);
      expect(
        (
          await r14Db
            .prepare(
              "SELECT photo_id FROM burst_cluster_members WHERE cluster_id = 'cluster-r14-all-unown' ORDER BY photo_id",
            )
            .all<{ photo_id: string }>()
        ).results.map((r) => r.photo_id),
      ).toEqual(["R14-M1/L0/001", "R14-M2/L0/001"]);
      expect(
        await r14Db
          .prepare("SELECT scene_title FROM scenes WHERE id = 'scene-r14-all-unown'")
          .first(),
      ).toEqual({ scene_title: "全未归属场景" });
      expect(
        await r14Db
          .prepare(
            "SELECT cluster_status, updated_at FROM burst_clusters WHERE id = 'cluster-r14-all-unown'",
          )
          .first(),
      ).toEqual({ cluster_status: "resolved", updated_at: 2000 });
      expect(
        await r14Db
          .prepare(
            "SELECT library_id FROM scene_source_libraries WHERE scene_id = 'scene-r14-all-unown'",
          )
          .first(),
      ).toBeNull();
      expect(
        await r14Db
          .prepare(
            "SELECT library_id FROM cluster_source_libraries WHERE cluster_id = 'cluster-r14-all-unown'",
          )
          .first(),
      ).toBeNull();
      expect(
        await r14Db
          .prepare(
            "SELECT snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R14A/L0/040' AND day_key = '2026-12-27'",
          )
          .first(),
      ).toBeNull();

      // 2b) Partially unowned (R14-P1 owned by LIB-R14A, R14-P2 unowned): BOTH replace([R14-P1, R14-P2])
      //     AND replace([R14-P1]) attempting to evict unowned R14-P2 MUST delete 0, insert 0, keep
      //     [R14-P1, R14-P2] & resolved, claim 0 ownership, advance 0 watermark!
      for (const targetIds of [["R14-P1/L0/001", "R14-P2/L0/001"], ["R14-P1/L0/001"]]) {
        expect(
          (
            await r14Ingest({
              library_id: "LIB-R14A/L0/040",
              snapshot_at: 3000,
              scenes: [
                {
                  id: "scene-r14-partial",
                  day_key: "2026-12-28",
                  seq_index: 0,
                  start_ts: 1798820001,
                  end_ts: 1798820002,
                  scene_title: "劫持半归属场景",
                  cover_photo_id: "R14-P1/L0/001",
                  photo_count: targetIds.length,
                  photo_ids: targetIds,
                },
              ],
              burst_clusters: [
                {
                  id: "cluster-r14-partial",
                  day_key: "2026-12-28",
                  scene_id: "scene-r14-partial",
                  kind: "people_burst",
                  start_ts: 1798820001,
                  span_sec: 1,
                  photo_count: targetIds.length,
                  recommended_keep_count: 1,
                  winner_photo_id: "R14-P1/L0/001",
                  updated_at: 3000,
                  members_mode: "replace",
                  members: targetIds.map((pid, idx) => ({
                    photo_id: pid,
                    rank_order: idx + 1,
                    recommended_keep: idx === 0 ? 1 : 0,
                  })),
                },
              ],
            })
          ).status,
        ).toBe(200);
      }
      expect(
        (
          await r14Db
            .prepare(
              "SELECT photo_id FROM scene_photos WHERE scene_id = 'scene-r14-partial' ORDER BY photo_id",
            )
            .all<{ photo_id: string }>()
        ).results.map((r) => r.photo_id),
      ).toEqual(["R14-P1/L0/001", "R14-P2/L0/001"]);
      expect(
        (
          await r14Db
            .prepare(
              "SELECT photo_id FROM burst_cluster_members WHERE cluster_id = 'cluster-r14-partial' ORDER BY photo_id",
            )
            .all<{ photo_id: string }>()
        ).results.map((r) => r.photo_id),
      ).toEqual(["R14-P1/L0/001", "R14-P2/L0/001"]);
      expect(
        await r14Db
          .prepare(
            "SELECT library_id FROM cluster_source_libraries WHERE cluster_id = 'cluster-r14-partial'",
          )
          .first(),
      ).toBeNull();
      expect(
        await r14Db
          .prepare(
            "SELECT snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R14A/L0/040' AND day_key = '2026-12-28'",
          )
          .first(),
      ).toBeNull();

      // 2b-ii) Round 15 P1-2 + Round 16 P1-1: Mixed-ownership day reconcile (day has BOTH
      //        a fully-owned LIB-R14A entity AND a partially-unowned entity, starting at wm=1000):
      //        - Omitting BOTH -> entire day+scope reconcile skips atomically (NEITHER owned NOR
      //          partial deleted, 0 FTS dirty, watermark stays 1000 — never delete without watermark!).
      //        - Keeping partial while omitting owned -> owned deleted AND watermark advances to 3000
      //          atomically, so replaying intermediate T=2000 cannot recreate the deleted owned entity!
      await r14Db.batch([
        r14Db.prepare(
          `INSERT INTO photos (
             local_id, asset_hash, filename, uti, orig_bytes, creation_ts, day_key, month_day,
             pixel_width, pixel_height, is_favorite, adjustments_state, can_delete,
             cloud_sync_tier, asset_status, synced_at
           )
           VALUES ('R16-OWN/L0/001', 'h-r16-own', 'R16OWN.HEIC', 'public.heic', 500000, 1798820100, '2026-12-28', '12-28', 4000, 3000, 0, 0, 1, 'none', 'active', 1000)`,
        ),
        r14Db.prepare(
          "INSERT INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES ('R16-OWN/L0/001', 'LIB-R14A/L0/040', 1000)",
        ),
        r14Db.prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, cover_photo_id, photo_count)
           VALUES ('scene-r16-owned', '2026-12-28', 1, 1798820100, 1798820100, '完整归属场景', 'R16-OWN/L0/001', 1)`,
        ),
        r14Db.prepare(
          "INSERT INTO scene_photos (scene_id, photo_id) VALUES ('scene-r16-owned', 'R16-OWN/L0/001')",
        ),
        r14Db.prepare(
          "INSERT INTO scene_source_libraries (scene_id, library_id, updated_at) VALUES ('scene-r16-owned', 'LIB-R14A/L0/040', 1000)",
        ),
        r14Db.prepare(
          `INSERT INTO burst_clusters (id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count, winner_photo_id, cluster_status, updated_at)
           VALUES ('cluster-r16-owned', '2026-12-28', 'scene-r16-owned', 'people_burst', 1798820100, 0, 1, 1, 'R16-OWN/L0/001', 'pending', 1000)`,
        ),
        r14Db.prepare(
          "INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep) VALUES ('cluster-r16-owned', 'R16-OWN/L0/001', 1, 1)",
        ),
        r14Db.prepare(
          "INSERT INTO cluster_source_libraries (cluster_id, library_id, updated_at) VALUES ('cluster-r16-owned', 'LIB-R14A/L0/040', 1000)",
        ),
        r14Db.prepare(
          `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
           VALUES
             ('LIB-R14A/L0/040', '2026-12-28', 'scenes', 1000, 1000),
             ('LIB-R14A/L0/040', '2026-12-28', 'clusters', 1000, 1000)`,
        ),
      ]);

      await r14Db.prepare("DELETE FROM fts_dirty_photos").run();
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14A/L0/040",
            snapshot_at: 3000,
            reconcile: {
              active_scene_ids_by_day: { "2026-12-28": [] },
              active_cluster_ids_by_day: { "2026-12-28": [] },
            },
          })
        ).status,
      ).toBe(200);
      // BOTH partial AND owned entities MUST stay intact, 0 FTS dirty, watermarks stay 1000!
      expect(
        await r14Db
          .prepare("SELECT id, scene_title FROM scenes WHERE id = 'scene-r14-partial'")
          .first(),
      ).toEqual({ id: "scene-r14-partial", scene_title: "半归属场景" });
      expect(
        await r14Db.prepare("SELECT id FROM scenes WHERE id = 'scene-r16-owned'").first(),
      ).toEqual({ id: "scene-r16-owned" });
      expect(
        (
          await r14Db
            .prepare(
              "SELECT photo_id FROM scene_photos WHERE scene_id = 'scene-r14-partial' ORDER BY photo_id",
            )
            .all<{ photo_id: string }>()
        ).results.map((r) => r.photo_id),
      ).toEqual(["R14-P1/L0/001", "R14-P2/L0/001"]);
      expect(
        await r14Db
          .prepare("SELECT id, cluster_status FROM burst_clusters WHERE id = 'cluster-r14-partial'")
          .first(),
      ).toEqual({ id: "cluster-r14-partial", cluster_status: "resolved" });
      expect(
        await r14Db.prepare("SELECT id FROM burst_clusters WHERE id = 'cluster-r16-owned'").first(),
      ).toEqual({ id: "cluster-r16-owned" });
      expect(
        (
          await r14Db
            .prepare(
              "SELECT photo_id FROM burst_cluster_members WHERE cluster_id = 'cluster-r14-partial' ORDER BY photo_id",
            )
            .all<{ photo_id: string }>()
        ).results.map((r) => r.photo_id),
      ).toEqual(["R14-P1/L0/001", "R14-P2/L0/001"]);
      expect(
        await r14Db
          .prepare(
            "SELECT COUNT(*) AS cnt FROM fts_dirty_photos WHERE photo_id IN ('R14-P1/L0/001', 'R14-P2/L0/001', 'R16-OWN/L0/001')",
          )
          .first<{ cnt: number }>(),
      ).toEqual({ cnt: 0 });
      expect(
        (
          await r14Db
            .prepare(
              "SELECT scope, snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R14A/L0/040' AND day_key = '2026-12-28' ORDER BY scope ASC",
            )
            .all<{ scope: string; snapshot_at: number }>()
        ).results,
      ).toEqual([
        { scope: "clusters", snapshot_at: 1000 },
        { scope: "scenes", snapshot_at: 1000 },
      ]);

      // Now keep the partial entities while omitting owned ones -> owned deleted AND watermarks
      // advance atomically to 3000, so intermediate T=2000 replay CANNOT recreate them!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14A/L0/040",
            snapshot_at: 3000,
            reconcile: {
              active_scene_ids_by_day: { "2026-12-28": ["scene-r14-partial"] },
              active_cluster_ids_by_day: { "2026-12-28": ["cluster-r14-partial"] },
            },
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db.prepare("SELECT id FROM scenes WHERE id = 'scene-r16-owned'").first(),
      ).toBeNull();
      expect(
        await r14Db.prepare("SELECT id FROM burst_clusters WHERE id = 'cluster-r16-owned'").first(),
      ).toBeNull();
      expect(
        (
          await r14Db
            .prepare(
              "SELECT scope, snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R14A/L0/040' AND day_key = '2026-12-28' ORDER BY scope ASC",
            )
            .all<{ scope: string; snapshot_at: number }>()
        ).results,
      ).toEqual([
        { scope: "clusters", snapshot_at: 3000 },
        { scope: "scenes", snapshot_at: 3000 },
      ]);

      // Replay intermediate T=2000 snapshot trying to resurrect deleted scene-r16-owned & cluster-r16-owned -> BLOCKED!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14A/L0/040",
            snapshot_at: 2000,
            scenes: [
              {
                id: "scene-r16-owned",
                day_key: "2026-12-28",
                seq_index: 1,
                start_ts: 1798820100,
                end_ts: 1798820100,
                scene_title: "T2000复活场景",
                cover_photo_id: "R16-OWN/L0/001",
                photo_count: 1,
                photo_ids: ["R16-OWN/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-r16-owned",
                day_key: "2026-12-28",
                kind: "people_burst",
                start_ts: 1798820100,
                span_sec: 0,
                photo_count: 1,
                recommended_keep_count: 1,
                winner_photo_id: "R16-OWN/L0/001",
                updated_at: 2000,
                members: [{ photo_id: "R16-OWN/L0/001", rank_order: 1, recommended_keep: 1 }],
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db.prepare("SELECT id FROM scenes WHERE id = 'scene-r16-owned'").first(),
      ).toBeNull();
      expect(
        await r14Db.prepare("SELECT id FROM burst_clusters WHERE id = 'cluster-r16-owned'").first(),
      ).toBeNull();

      // 2c) Same-transaction claim: LIB-R14B submits accepted batch.photos claiming [R14-C1, R14-C2]
      //     AND scenes/burst_clusters replace in the SAME batch -> succeeds atomically, preserves
      //     resolved, claims ownership, and advances watermarks!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "R14-C1/L0/001",
                asset_hash: "h-r14-c1",
                filename: "C1.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798830001,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
              {
                local_id: "R14-C2/L0/001",
                asset_hash: "h-r14-c2",
                filename: "C2.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798830002,
                day_key: "2026-12-29",
                month_day: "12-29",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
            scenes: [
              {
                id: "scene-r14-sametx",
                day_key: "2026-12-29",
                seq_index: 0,
                start_ts: 1798830001,
                end_ts: 1798830002,
                scene_title: "同事务认领新标题",
                cover_photo_id: "R14-C1/L0/001",
                photo_count: 2,
                photo_ids: ["R14-C1/L0/001", "R14-C2/L0/001"],
              },
            ],
            burst_clusters: [
              {
                id: "cluster-r14-sametx",
                day_key: "2026-12-29",
                scene_id: "scene-r14-sametx",
                kind: "people_burst",
                start_ts: 1798830001,
                span_sec: 1,
                photo_count: 2,
                recommended_keep_count: 1,
                winner_photo_id: "R14-C1/L0/001",
                updated_at: 3000,
                members_mode: "replace",
                members: [
                  { photo_id: "R14-C1/L0/001", rank_order: 1, recommended_keep: 1 },
                  { photo_id: "R14-C2/L0/001", rank_order: 2, recommended_keep: 0 },
                ],
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db.prepare("SELECT scene_title FROM scenes WHERE id = 'scene-r14-sametx'").first(),
      ).toEqual({ scene_title: "同事务认领新标题" });
      expect(
        await r14Db
          .prepare(
            "SELECT cluster_status, updated_at FROM burst_clusters WHERE id = 'cluster-r14-sametx'",
          )
          .first(),
      ).toEqual({ cluster_status: "resolved", updated_at: 3000 });
      expect(
        await r14Db
          .prepare(
            "SELECT library_id FROM scene_source_libraries WHERE scene_id = 'scene-r14-sametx'",
          )
          .first(),
      ).toEqual({ library_id: "LIB-R14B/L0/040" });
      expect(
        await r14Db
          .prepare(
            "SELECT library_id FROM cluster_source_libraries WHERE cluster_id = 'cluster-r14-sametx'",
          )
          .first(),
      ).toEqual({ library_id: "LIB-R14B/L0/040" });
      expect(
        (
          await r14Db
            .prepare(
              "SELECT scope, snapshot_at FROM ingest_day_watermarks WHERE library_id = 'LIB-R14B/L0/040' AND day_key = '2026-12-29' ORDER BY scope ASC",
            )
            .all<{ scope: string; snapshot_at: number }>()
        ).results,
      ).toEqual([
        { scope: "clusters", snapshot_at: 3000 },
        { scope: "scenes", snapshot_at: 3000 },
      ]);

      // 3. P2-1: Stale rejected protection snapshot MUST NOT spuriously invalidate an active
      //    running delete job, whereas a genuine newer protection snapshot MUST invalidate it!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "R14-RUN1/L0/001",
                asset_hash: "h-r14-run1",
                filename: "RUN1.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798840001,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
              {
                local_id: "R14-RUN2/L0/001",
                asset_hash: "h-r14-run2",
                filename: "RUN2.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798840002,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
            photo_ai_analysis: [
              {
                photo_id: "R14-RUN1/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "people",
                category_probs_json: JSON.stringify({ people: 0.99 }),
                blur_prob: 0.1,
                qual_score: 2.0,
                triage_at: 3000,
              },
              {
                photo_id: "R14-RUN2/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "people",
                category_probs_json: JSON.stringify({ people: 0.99 }),
                blur_prob: 0.1,
                qual_score: 2.0,
                triage_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await worker.fetch(
            userReq("POST", "/api/triage/decisions", {
              decisions: [
                { photo_id: "R14-RUN1/L0/001", decision: "stage_delete", expected_version: 1 },
                { photo_id: "R14-RUN2/L0/001", decision: "stage_delete", expected_version: 1 },
              ],
            }),
            r14Env,
          )
        ).status,
      ).toBe(200);
      const run1JobId = (
        (await (
          await worker.fetch(
            userReq("POST", "/api/delete-jobs", { photo_ids: ["R14-RUN1/L0/001"] }),
            r14Env,
          )
        ).json()) as { job: { id: number } }
      ).job.id;
      const run1Claim = (await (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${run1JobId}/claim`, {
            claim_idempotency_key: "claim-r14-run1",
            device_id: "mac-r14-b",
          }),
          r14Env,
        )
      ).json()) as { executionToken: string };

      // Replay stale T=1000 photo + AI protection snapshot on R14-RUN1 -> rejected by monotonicity,
      // so protection_invalidated MUST stay 0 and consume-grant MUST succeed (200)!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 1000,
            photos: [
              {
                local_id: "R14-RUN1/L0/001",
                asset_hash: "h-r14-run1",
                filename: "RUN1.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798840001,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 1,
                adjustments_state: 1,
                can_delete: 0,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 1000,
              },
            ],
            photo_ai_analysis: [
              {
                photo_id: "R14-RUN1/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "document",
                category_probs_json: JSON.stringify({ document: 0.99 }),
                blur_prob: 0.01,
                qual_score: 3.0,
                triage_at: 1000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db
          .prepare("SELECT protection_invalidated FROM delete_job_recovery WHERE job_id = ?")
          .bind(run1JobId)
          .first(),
      ).toEqual({ protection_invalidated: 0 });
      const run1ConsumeRes = await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${run1JobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: run1Claim.executionToken,
          device_id: "mac-r14-b",
          library_id: "LIB-R14B/L0/040",
          local_ids: ["R14-RUN1/L0/001"],
          protected_ids: [],
        }),
        r14Env,
      );
      expect(run1ConsumeRes.status).toBe(200);

      // Contrast: genuine newer T=4000 document protection on claimed R14-RUN2 sets
      // protection_invalidated = 1 and consume-grant rejects 409 PROTECTION_CHANGED!
      const run2JobId = (
        (await (
          await worker.fetch(
            userReq("POST", "/api/delete-jobs", { photo_ids: ["R14-RUN2/L0/001"] }),
            r14Env,
          )
        ).json()) as { job: { id: number } }
      ).job.id;
      const run2Claim = (await (
        await worker.fetch(
          userReq("POST", `/api/delete-jobs/${run2JobId}/claim`, {
            claim_idempotency_key: "claim-r14-run2",
            device_id: "mac-r14-b",
          }),
          r14Env,
        )
      ).json()) as { executionToken: string };
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 4000,
            photo_ai_analysis: [
              {
                photo_id: "R14-RUN2/L0/001",
                triage_model: "gemini-decision-2",
                triage_prompt_ver: "v3",
                effective_category: "document",
                category_probs_json: JSON.stringify({ document: 0.99 }),
                blur_prob: 0.01,
                qual_score: 3.0,
                triage_at: 4000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db
          .prepare("SELECT protection_invalidated FROM delete_job_recovery WHERE job_id = ?")
          .bind(run2JobId)
          .first(),
      ).toEqual({ protection_invalidated: 1 });
      const run2ConsumeRes = await worker.fetch(
        bridgeReq("POST", `/api/bridge/delete-jobs/${run2JobId}/consume-grant`, {
          protocol_version: 3,
          execution_token: run2Claim.executionToken,
          device_id: "mac-r14-b",
          library_id: "LIB-R14B/L0/040",
          local_ids: ["R14-RUN2/L0/001"],
          protected_ids: [],
        }),
        r14Env,
      );
      expect(run2ConsumeRes.status).toBe(409);
      expect(((await run2ConsumeRes.json()) as { error: { code: string } }).error.code).toBe(
        "PROTECTION_CHANGED",
      );

      // 4. P2-2: Omitted safety attributes fail closed (can_delete=0) on brand-new insert AND
      //    preserve existing favorite/edited/can_delete=0 protection on newer metadata update!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 2000,
            photos: [
              {
                local_id: "R14-OMIT-NEW/L0/001",
                asset_hash: "h-r14-omit-new",
                filename: "OMIT_NEW.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798840010,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2000,
              },
              {
                local_id: "R14-OMIT-PROT/L0/001",
                asset_hash: "h-r14-omit-prot",
                filename: "OMIT_PROT.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798840011,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                is_favorite: 1,
                adjustments_state: 1,
                can_delete: 0,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 2000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db
          .prepare(
            "SELECT is_favorite, adjustments_state, can_delete FROM photos WHERE local_id = 'R14-OMIT-NEW/L0/001'",
          )
          .first(),
      ).toEqual({ is_favorite: 0, adjustments_state: 0, can_delete: 0 });
      const stageOmitNew = await worker.fetch(
        userReq("POST", "/api/triage/decisions", {
          decisions: [
            { photo_id: "R14-OMIT-NEW/L0/001", decision: "stage_delete", expected_version: 1 },
          ],
        }),
        r14Env,
      );
      expect(stageOmitNew.status).toBe(409);
      expect(((await stageOmitNew.json()) as { error: { code: string } }).error.code).toBe(
        "PROTECTED_PHOTO",
      );

      // Newer T=3000 metadata update omitting safety fields MUST preserve all 3 protection flags!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                local_id: "R14-OMIT-PROT/L0/001",
                asset_hash: "h-r14-omit-prot",
                filename: "OMIT_PROT_RENAMED.HEIC",
                uti: "public.heic",
                orig_bytes: 500_000,
                creation_ts: 1798840011,
                day_key: "2026-12-30",
                month_day: "12-30",
                pixel_width: 4000,
                pixel_height: 3000,
                cloud_sync_tier: "none",
                asset_status: "active",
                synced_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db
          .prepare(
            "SELECT filename, is_favorite, adjustments_state, can_delete FROM photos WHERE local_id = 'R14-OMIT-PROT/L0/001'",
          )
          .first(),
      ).toEqual({
        filename: "OMIT_PROT_RENAMED.HEIC",
        is_favorite: 1,
        adjustments_state: 1,
        can_delete: 0,
      });
      const stageOmitProt = await worker.fetch(
        userReq("POST", "/api/triage/decisions", {
          decisions: [
            { photo_id: "R14-OMIT-PROT/L0/001", decision: "stage_delete", expected_version: 1 },
          ],
        }),
        r14Env,
      );
      expect(stageOmitProt.status).toBe(409);
      expect(((await stageOmitProt.json()) as { error: { code: string } }).error.code).toBe(
        "PROTECTED_PHOTO",
      );

      // 5. Round 15 P1-1: Retrying the EXACT SAME partial photo snapshot (explicit can_delete=1
      //    with omitted is_favorite/adjustments_state) MUST remain idempotently fail-closed
      //    (can_delete=0); partial update omitting adjustments_state MUST NOT promote can_delete;
      //    explicit can_delete=0 MUST downgrade immediately; complete safety snapshot restores 1!
      const partialCanDeletePayload = {
        library_id: "LIB-R14B/L0/040",
        snapshot_at: 2000,
        photos: [
          {
            local_id: "R15-RETRY/L0/001",
            asset_hash: "h-r15-retry",
            filename: "RETRY.HEIC",
            uti: "public.heic",
            orig_bytes: 500_000,
            creation_ts: 1798840020,
            day_key: "2026-12-30",
            month_day: "12-30",
            pixel_width: 4000,
            pixel_height: 3000,
            can_delete: 1,
            cloud_sync_tier: "none",
            asset_status: "active",
            synced_at: 2000,
          },
        ],
      };
      // First INSERT -> fail-closed can_delete=0
      expect((await r14Ingest(partialCanDeletePayload)).status).toBe(200);
      expect(
        await r14Db
          .prepare(
            "SELECT is_favorite, adjustments_state, can_delete FROM photos WHERE local_id = 'R15-RETRY/L0/001'",
          )
          .first(),
      ).toEqual({ is_favorite: 0, adjustments_state: 0, can_delete: 0 });
      // Identical same-timestamp retry -> MUST stay can_delete=0!
      expect((await r14Ingest(partialCanDeletePayload)).status).toBe(200);
      expect(
        await r14Db
          .prepare(
            "SELECT is_favorite, adjustments_state, can_delete FROM photos WHERE local_id = 'R15-RETRY/L0/001'",
          )
          .first(),
      ).toEqual({ is_favorite: 0, adjustments_state: 0, can_delete: 0 });
      // Partial newer update (is_favorite=0, can_delete=1, adjustments_state omitted) -> MUST stay 0!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 3000,
            photos: [
              {
                ...partialCanDeletePayload.photos[0],
                is_favorite: 0,
                can_delete: 1,
                synced_at: 3000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db
          .prepare("SELECT can_delete FROM photos WHERE local_id = 'R15-RETRY/L0/001'")
          .first(),
      ).toEqual({ can_delete: 0 });
      expect(
        (
          await worker.fetch(
            userReq("POST", "/api/triage/decisions", {
              decisions: [
                { photo_id: "R15-RETRY/L0/001", decision: "stage_delete", expected_version: 1 },
              ],
            }),
            r14Env,
          )
        ).status,
      ).toBe(409);

      // Complete explicit safety snapshot at T=4000 -> promotes cleanly to can_delete=1!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 4000,
            photos: [
              {
                ...partialCanDeletePayload.photos[0],
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                synced_at: 4000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db
          .prepare(
            "SELECT is_favorite, adjustments_state, can_delete FROM photos WHERE local_id = 'R15-RETRY/L0/001'",
          )
          .first(),
      ).toEqual({ is_favorite: 0, adjustments_state: 0, can_delete: 1 });
      // Explicit partial downgrade (can_delete=0, omitting is_favorite/adjustments_state) applies IMMEDIATELY!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 4500,
            photos: [
              {
                ...partialCanDeletePayload.photos[0],
                can_delete: 0,
                synced_at: 4500,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        await r14Db
          .prepare(
            "SELECT is_favorite, adjustments_state, can_delete FROM photos WHERE local_id = 'R15-RETRY/L0/001'",
          )
          .first(),
      ).toEqual({ is_favorite: 0, adjustments_state: 0, can_delete: 0 });
      // Complete explicit safety snapshot at T=5000 restores deletability cleanly!
      expect(
        (
          await r14Ingest({
            library_id: "LIB-R14B/L0/040",
            snapshot_at: 5000,
            photos: [
              {
                ...partialCanDeletePayload.photos[0],
                is_favorite: 0,
                adjustments_state: 0,
                can_delete: 1,
                synced_at: 5000,
              },
            ],
          })
        ).status,
      ).toBe(200);
      expect(
        (
          await worker.fetch(
            userReq("POST", "/api/triage/decisions", {
              decisions: [
                { photo_id: "R15-RETRY/L0/001", decision: "stage_delete", expected_version: 1 },
              ],
            }),
            r14Env,
          )
        ).status,
      ).toBe(200);
    } finally {
      await r14Mf.dispose();
    }
  });
});
