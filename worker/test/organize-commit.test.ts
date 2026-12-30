import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Miniflare } from "miniflare";
import {
  type BridgeOrganizePrepareSeedPhotoItem,
  type BridgeOrganizePrepareStagedItem,
  signBridgeCompletionProof,
  signBridgeOrganizePrepareProof,
} from "../src/crypto.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare } from "./create-miniflare.ts";

const TEST_DEVICE_A = "mac-org-a";
const TEST_LIBRARY_A = "LIB-ORG-A/L0/040";
const TEST_SECRET_A = "secret-org-a-0123456789abcdef0123456789";

const TEST_DEVICE_B = "mac-org-b";
const TEST_LIBRARY_B = "LIB-ORG-B/L0/040";
const TEST_SECRET_B = "secret-org-b-fedcba9876543210fedcba9876";

let mf: Miniflare;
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

function userPost(path: string, body: unknown): Request {
  return new Request(`http://127.0.0.1:7072${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "http://127.0.0.1:7072" },
    body: JSON.stringify(body),
  });
}

function bridgePost(path: string, body: unknown, method: "POST" | "PUT" = "POST"): Request {
  return new Request(`http://127.0.0.1:7072${path}`, {
    method,
    headers: {
      "x-picky-bridge-key": "test-bridge-key",
      "content-type": "application/json",
    },
    body: JSON.stringify(body),
  });
}

async function fetchWireDayCas(env: Env, dayKey: string) {
  const res = await worker.fetch(new Request(`http://127.0.0.1:7072/api/days/${dayKey}`), env);
  if (res.status === 404) {
    return { existed: false as const };
  }
  expect(res.status).toBe(200);
  const data = (await res.json()) as {
    day: {
      dayCas: {
        existed: true;
        syncPolicy: "inherit" | "none" | "thumb_only" | "hd_preview";
        triageStatus: "unstarted" | "in_progress" | "done";
        storyGeneratedAt: number | null;
        reviewedAt: number | null;
        storyTitle: string | null;
        storyBody: string | null;
        scenesVersion: string;
        clustersVersion: string;
        sceneCount: number;
        clusterCount: number;
      };
    };
  };
  const c = data.day.dayCas;
  return {
    existed: true as const,
    sync_policy: c.syncPolicy,
    triage_status: c.triageStatus,
    story_generated_at: c.storyGeneratedAt,
    reviewed_at: c.reviewedAt,
    story_title: c.storyTitle,
    story_body: c.storyBody,
    scenes_version: c.scenesVersion,
    clusters_version: c.clustersVersion,
    scene_count: c.sceneCount,
    cluster_count: c.clusterCount,
  };
}

async function buildPrepareProof(params: {
  deviceId?: string;
  libraryId?: string;
  secret?: string;
  dayKey: string;
  exp?: number;
  stagedMedia?: readonly BridgeOrganizePrepareStagedItem[];
  seedPhotos?: readonly BridgeOrganizePrepareSeedPhotoItem[];
}) {
  const prepareId = crypto.randomUUID();
  const deviceId = params.deviceId ?? TEST_DEVICE_A;
  const libraryId = params.libraryId ?? TEST_LIBRARY_A;
  const secret = params.secret ?? TEST_SECRET_A;
  const exp = params.exp ?? Math.floor(Date.now() / 1000) + 300;
  const sig = await signBridgeOrganizePrepareProof(
    {
      prepareId,
      deviceId,
      libraryId,
      dayKey: params.dayKey,
      exp,
      stagedMedia: params.stagedMedia ?? [],
      seedPhotos: params.seedPhotos ?? [],
    },
    secret,
  );
  return {
    prepare_id: prepareId,
    device_id: deviceId,
    library_id: libraryId,
    exp,
    sig,
  };
}

describe("Worker organize-commit, days/by-keys, privacy placeholders, CAS, and media abandon", () => {
  beforeAll(async () => {
    mf = createTestMiniflare();
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
    await applyMigrations(db);

    const env = makeEnv();
    expect(
      (
        await worker.fetch(
          bridgePost(
            "/api/bridge/register",
            {
              device_id: TEST_DEVICE_A,
              bridge_url: "https://picky-bridge.dev.hexly.ai",
              bridge_secret: TEST_SECRET_A,
              library_id: TEST_LIBRARY_A,
            },
            "PUT",
          ),
          env,
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await worker.fetch(
          bridgePost(
            "/api/bridge/register",
            {
              device_id: TEST_DEVICE_B,
              bridge_url: "https://picky-bridge.dev.hexly.ai",
              bridge_secret: TEST_SECRET_B,
              library_id: TEST_LIBRARY_B,
            },
            "PUT",
          ),
          env,
        )
      ).status,
    ).toBe(200);
  });

  afterAll(async () => {
    await mf.dispose();
  });

  test("POST /api/days/:dayKey/organize-commit enforces required expected_day_cas, CAS 409, exact applied/skipped IDs, protection, R2 purge, accurate cluster resolve, and FTS5", async () => {
    const env = makeEnv();

    await media.put("thumbs/2026-12-28/del.jpg", new Uint8Array([1, 2, 3]));
    await media.put("previews/2026-12-28/del.jpg", new Uint8Array([4, 5, 6]));
    await media.put("thumbs/2026-12-28/keep.jpg", new Uint8Array([7, 8, 9]));

    const now = 1_800_000_000;
    await db.batch([
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, sync_policy, story_title, story_body, triage_status)
         VALUES ('2026-12-28', '12-28', 3, 1, 'hd_preview', '旧标题', '旧故事', 'unstarted')`,
      ),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, asset_status, synced_at)
           VALUES ('P_KEEP/L0/001', 'h1', 'IMG_1.HEIC', ?, '2026-12-28', '12-28', 4032, 3024, 0, 0, 1, 'thumb_only', 'thumbs/2026-12-28/keep.jpg', 'active', ?)`,
        )
        .bind(now, now),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, r2_preview_key, asset_status, synced_at)
           VALUES ('P_DEL/L0/001', 'h2', 'IMG_2.HEIC', ?, '2026-12-28', '12-28', 4032, 3024, 0, 0, 1, 'hd_preview', 'thumbs/2026-12-28/del.jpg', 'previews/2026-12-28/del.jpg', 'active', ?)`,
        )
        .bind(now + 2, now),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, asset_status, synced_at)
           VALUES ('P_FAV/L0/001', 'h3', 'IMG_3.HEIC', ?, '2026-12-28', '12-28', 4032, 3024, 1, 0, 1, 'none', 'active', ?)`,
        )
        .bind(now + 5, now),
      db
        .prepare(
          `INSERT INTO burst_clusters (id, day_key, kind, start_ts, span_sec, photo_count, cluster_status, updated_at)
           VALUES ('2026-12-28-c1', '2026-12-28', 'manual_burst', ?, 2, 2, 'pending', ?)`,
        )
        .bind(now, now),
      db.prepare(
        `INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep)
           VALUES ('2026-12-28-c1', 'P_KEEP/L0/001', 1, 1), ('2026-12-28-c1', 'P_DEL/L0/001', 2, 0)`,
      ),
    ]);

    // 0. P1-4: Omitting expected_day_cas MUST fail validation with 400!
    const missingCasRes = await worker.fetch(
      userPost("/api/days/2026-12-28/organize-commit", {
        story_title: "无CAS",
        story_body: "应被拒绝",
        sync_policy: "hd_preview",
        decisions: [],
      }),
      env,
    );
    expect(missingCasRes.status).toBe(400);

    // 1. Partial submit (only P_KEEP decided, P_DEL still pending) -> burst cluster stays pending & day stays in_progress!
    const cas0 = await fetchWireDayCas(env, "2026-12-28");
    const partialRes = await worker.fetch(
      userPost("/api/days/2026-12-28/organize-commit", {
        story_title: "草稿标题",
        story_body: "草稿正文",
        sync_policy: "hd_preview",
        expected_day_cas: cas0,
        decisions: [{ photo_id: "P_KEEP/L0/001", decision: "keep", expected_version: 1 }],
      }),
      env,
    );
    expect(partialRes.status).toBe(200);
    const partialJson = (await partialRes.json()) as {
      triageStatus: string;
      pendingCurationCount: number;
      humanKeepCount: number;
      humanStagedDeleteCount: number;
      undecidedCount: number;
    };
    expect(partialJson.triageStatus).toBe("in_progress");
    expect(partialJson.pendingCurationCount).toBe(1);
    expect(partialJson.humanKeepCount).toBe(1);
    expect(partialJson.humanStagedDeleteCount).toBe(0);
    expect(partialJson.undecidedCount).toBe(1);

    // 2. Stale CAS expected_version: 1 for P_KEEP (now version 2!) -> MUST reject with 409 VERSION_CONFLICT!
    const cas1 = await fetchWireDayCas(env, "2026-12-28");
    const conflictRes = await worker.fetch(
      userPost("/api/days/2026-12-28/organize-commit", {
        story_title: "过期标签页覆盖",
        story_body: "不应写入",
        sync_policy: "hd_preview",
        expected_day_cas: cas1,
        decisions: [{ photo_id: "P_KEEP/L0/001", decision: "stage_delete", expected_version: 1 }],
      }),
      env,
    );
    expect(conflictRes.status).toBe(409);

    // 3. Complete submit with current dayCas & versions (P_KEEP v2, P_DEL v1, P_FAV v1)
    const res = await worker.fetch(
      userPost("/api/days/2026-12-28/organize-commit", {
        story_title: "雪后公园的午后散步",
        story_body: "阳光洒在积雪的银杏道上，留住了最清晰的瞬间。",
        place_summary: "朝阳公园",
        key_activities: ["散步", "赏雪"],
        mood_tags: ["明媚"],
        highlight_ids: ["P_KEEP/L0/001"],
        story_model: "auto/gpt-6.1-terra",
        story_tier: "standard",
        sync_policy: "hd_preview",
        expected_day_cas: cas1,
        decisions: [
          { photo_id: "P_KEEP/L0/001", decision: "keep", expected_version: 2 },
          { photo_id: "P_DEL/L0/001", decision: "stage_delete", expected_version: 1 },
          { photo_id: "P_FAV/L0/001", decision: "stage_delete", expected_version: 1 },
        ],
      }),
      env,
    );

    expect(res.status).toBe(200);
    const json = (await res.json()) as {
      keepCount: number;
      stagedDeleteCount: number;
      humanKeepCount: number;
      humanStagedDeleteCount: number;
      undecidedCount: number;
      appliedKeepIds: string[];
      appliedDeleteIds: string[];
      skippedProtectedIds: string[];
      skippedProtectedCount: number;
      triageStatus: string;
      pendingCurationCount: number;
      purgedR2Keys: number;
    };
    expect(json.keepCount).toBe(2);
    expect(json.stagedDeleteCount).toBe(1);
    expect(json.humanKeepCount).toBe(1);
    expect(json.humanStagedDeleteCount).toBe(1);
    expect(json.undecidedCount).toBe(0);
    expect(json.appliedKeepIds).toEqual(["P_KEEP/L0/001"]);
    expect(json.appliedDeleteIds).toEqual(["P_DEL/L0/001"]);
    expect(json.skippedProtectedIds).toEqual(["P_FAV/L0/001"]);
    expect(json.skippedProtectedCount).toBe(1);
    expect(json.triageStatus).toBe("done");
    expect(json.pendingCurationCount).toBe(0);
    expect(json.purgedR2Keys).toBe(2);

    expect(await media.get("thumbs/2026-12-28/del.jpg")).toBeNull();
    expect(await media.get("previews/2026-12-28/del.jpg")).toBeNull();
    expect(await media.get("thumbs/2026-12-28/keep.jpg")).not.toBeNull();

    const byKeysRes = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/days/by-keys?keys=2026-12-28,2026-12-27"),
      env,
    );
    expect(byKeysRes.status).toBe(200);
    const byKeysJson = (await byKeysRes.json()) as {
      days: Record<string, { storyTitle: string; triageStatus: string }>;
    };
    expect(byKeysJson.days["2026-12-28"]?.storyTitle).toBe("雪后公园的午后散步");
    expect(byKeysJson.days["2026-12-28"]?.triageStatus).toBe("done");

    const searchRes = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/search?q=银杏道"),
      env,
    );
    expect(searchRes.status).toBe(200);
    const searchJson = (await searchRes.json()) as { days: Array<{ dayKey: string }> };
    expect(searchJson.days.some((d) => d.dayKey === "2026-12-28")).toBe(true);
  });

  test("P0-1: editing an existing day story with {{p:42}} preserves raw placeholders so external Memory API never leaks private display_name", async () => {
    const env = makeEnv();
    const now = 1_800_000_500;

    await db.batch([
      db
        .prepare(
          `INSERT INTO people (id, role_hint, display_name, external_alias, relationship, photo_count, created_at)
           VALUES (42, 'child', '小明', '孩子', 'son', 1, ?)`,
        )
        .bind(now),
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, sync_policy, story_title, story_body, key_activities_json, mood_tags_json, highlight_ids_json, triage_status)
         VALUES ('2026-12-20', '12-20', 1, 'hd_preview', '和 {{p:42}} 去动物园', '上午带 {{p:42}} 看了大熊猫。', '["陪{{p:42}}玩"]', '["开心"]', '["PRIV1/L0/001"]', 'done')`,
      ),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, asset_status, synced_at)
           VALUES ('PRIV1/L0/001', 'hpriv', 'IMG_P.HEIC', ?, '2026-12-20', '12-20', 4032, 3024, 0, 0, 1, 'none', 'active', ?)`,
        )
        .bind(now, now),
    ]);

    const detailRes = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/days/2026-12-20"),
      env,
    );
    expect(detailRes.status).toBe(200);
    const detail = (await detailRes.json()) as {
      day: {
        storyTitle: string;
        rawStoryTitle: string;
        rawStoryBody: string;
        rawKeyActivities: string[];
        highlightIds: string[];
      };
      photos: Array<{ localId: string; decisionVersion: number }>;
    };
    expect(detail.day.storyTitle).toBe("和 小明 去动物园");
    expect(detail.day.rawStoryTitle).toBe("和 {{p:42}} 去动物园");
    expect(detail.day.rawStoryBody).toBe("上午带 {{p:42}} 看了大熊猫。");
    expect(detail.day.rawKeyActivities).toEqual(["陪{{p:42}}玩"]);
    expect(detail.day.highlightIds).toEqual(["PRIV1/L0/001"]);
    expect(detail.photos[0]?.decisionVersion).toBe(1);

    const cas = await fetchWireDayCas(env, "2026-12-20");
    const commitRes = await worker.fetch(
      userPost("/api/days/2026-12-20/organize-commit", {
        story_title: detail.day.rawStoryTitle,
        story_body: `${detail.day.rawStoryBody} 下午买了冰淇淋。`,
        key_activities: detail.day.rawKeyActivities,
        mood_tags: ["开心"],
        highlight_ids: detail.day.highlightIds,
        sync_policy: "hd_preview",
        expected_day_cas: cas,
        decisions: [{ photo_id: "PRIV1/L0/001", decision: "keep", expected_version: 1 }],
      }),
      env,
    );
    expect(commitRes.status).toBe(200);

    const extRes = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/v1/memories/day/2026-12-20", {
        headers: { authorization: "Bearer test-memory-api-key" },
      }),
      env,
    );
    expect(extRes.status).toBe(200);
    const extText = await extRes.text();
    expect(extText).toContain("孩子");
    expect(extText).not.toContain("小明");
  });

  test("Round 5 P1-2/P1-4/P1-5/P3-2: full positive two-phase publish on brand-new day (existed:false) with HMAC prepare_proof, seed_photos, ai_analysis, staged_media, scenes, clusters, members, and reject forged/expired proof without purging victim key", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const dayKey = "2026-12-25";

    await media.put("thumbs/2026-12-25/p1-n1.jpg", new Uint8Array([1, 2, 3]));
    await media.put("previews/2026-12-25/p1-n1.jpg", new Uint8Array([4, 5, 6]));
    await media.put("thumbs/2026-12-25/victim-in-flight.jpg", new Uint8Array([9, 9, 9]));

    const seedPhotos = [
      {
        local_id: "NEW1/L0/001",
        asset_hash: "h-new-1",
        filename: "IMG_N1.HEIC",
        uti: null,
        orig_bytes: null,
        creation_ts: 1_800_100_000,
        capture_tz_offset: 28800,
        day_key: dayKey,
        month_day: "12-25",
        pixel_width: 4032,
        pixel_height: 3024,
        is_live_photo: 0 as const,
        is_screenshot: 0 as const,
        is_favorite: 0 as const,
        adjustments_state: 0,
        burst_id: null,
        can_delete: 1 as const,
        lat: 39.9,
        lng: 116.4,
        synced_at: now,
      },
      {
        local_id: "NEW2/L0/001",
        asset_hash: "h-new-2",
        filename: "IMG_N2.HEIC",
        uti: null,
        orig_bytes: null,
        creation_ts: 1_800_100_002,
        capture_tz_offset: 28800,
        day_key: dayKey,
        month_day: "12-25",
        pixel_width: 4032,
        pixel_height: 3024,
        is_live_photo: 0 as const,
        is_screenshot: 0 as const,
        is_favorite: 0 as const,
        adjustments_state: 0,
        burst_id: null,
        can_delete: 1 as const,
        lat: 39.9,
        lng: 116.4,
        synced_at: now,
      },
    ];
    const stagedMedia = [
      {
        photo_id: "NEW1/L0/001",
        thumb_key: "thumbs/2026-12-25/p1-n1.jpg",
        preview_key: "previews/2026-12-25/p1-n1.jpg",
        preserve_thumb: false,
        preserve_preview: false,
      },
    ];

    // 1. P1-5C: Forged prepare_proof MUST return 403 AND MUST NOT purge unverified `victim-in-flight.jpg`!
    const forgedRes = await worker.fetch(
      userPost(`/api/days/${dayKey}/organize-commit`, {
        story_title: "伪造提交",
        story_body: "应拒绝",
        sync_policy: "hd_preview",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: { existed: false },
        prepare_proof: {
          prepare_id: "fake-prep",
          device_id: TEST_DEVICE_A,
          library_id: TEST_LIBRARY_A,
          exp: now + 300,
          sig: "bad-sig",
        },
        staged_media: [
          {
            photo_id: "NEW1/L0/001",
            thumb_key: "thumbs/2026-12-25/victim-in-flight.jpg",
            preview_key: null,
            preserve_thumb: false,
            preserve_preview: true,
          },
        ],
      }),
      env,
    );
    expect(forgedRes.status).toBe(403);
    expect(await media.get("thumbs/2026-12-25/victim-in-flight.jpg")).not.toBeNull();

    // 1b. P3-2: Validly signed but EXPIRED prepare_proof MUST return 403 WITHOUT purging victim key!
    const expiredProof = await buildPrepareProof({
      dayKey,
      exp: now - 10,
      stagedMedia: [
        {
          photoId: "NEW1/L0/001",
          thumbKey: "thumbs/2026-12-25/victim-in-flight.jpg",
          previewKey: null,
          preserveThumb: false,
          preservePreview: true,
        },
      ],
    });
    const expiredRes = await worker.fetch(
      userPost(`/api/days/${dayKey}/organize-commit`, {
        story_title: "过期 proof",
        story_body: "应拒绝",
        sync_policy: "hd_preview",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: { existed: false },
        prepare_proof: expiredProof,
        staged_media: [
          {
            photo_id: "NEW1/L0/001",
            thumb_key: "thumbs/2026-12-25/victim-in-flight.jpg",
            preview_key: null,
            preserve_thumb: false,
            preserve_preview: true,
          },
        ],
      }),
      env,
    );
    expect(expiredRes.status).toBe(403);
    expect(await media.get("thumbs/2026-12-25/victim-in-flight.jpg")).not.toBeNull();

    // 2. Positive full two-phase atomic publish on brand-new day (`existed: false`)!
    const proof = await buildPrepareProof({
      dayKey,
      stagedMedia: stagedMedia.map((m) => ({
        photoId: m.photo_id,
        thumbKey: m.thumb_key,
        previewKey: m.preview_key,
        preserveThumb: m.preserve_thumb,
        preservePreview: m.preserve_preview,
      })),
      seedPhotos: seedPhotos.map((p) => ({
        localId: p.local_id,
        assetHash: p.asset_hash,
        dayKey: p.day_key,
        isFavorite: p.is_favorite,
        adjustmentsState: p.adjustments_state,
        canDelete: p.can_delete,
        syncedAt: p.synced_at,
      })),
    });

    const fullRes = await worker.fetch(
      userPost(`/api/days/${dayKey}/organize-commit`, {
        story_title: "圣诞午后的咖啡与连拍",
        story_body: "在街角咖啡店连拍两张，留下最清晰的一张。",
        place_summary: "三里屯",
        key_activities: ["喝咖啡"],
        mood_tags: ["温暖"],
        highlight_ids: ["NEW1/L0/001"],
        story_model: "auto/gpt-6.1-terra",
        story_tier: "standard",
        sync_policy: "hd_preview",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: { existed: false },
        prepare_proof: proof,
        seed_photos: seedPhotos,
        ai_analysis: [
          {
            photo_id: "NEW1/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v3-live",
            effective_category: "food",
            category_probs_json: JSON.stringify({ food: 0.96 }),
            blur_prob: 0.04,
            pflaw_prob: null,
            qual_score: 3.7,
            triage_at: now - 60, // original analysis timestamp preserved!
          },
          {
            photo_id: "NEW2/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v3-live",
            effective_category: "food",
            category_probs_json: JSON.stringify({ food: 0.91 }),
            blur_prob: 0.85,
            pflaw_prob: null,
            qual_score: 0.8,
            triage_at: now - 60,
          },
        ],
        decisions: [
          { photo_id: "NEW1/L0/001", decision: "keep", expected_version: 1 },
          { photo_id: "NEW2/L0/001", decision: "stage_delete", expected_version: 1 },
        ],
        staged_media: stagedMedia,
        reconcile_scenes: true,
        scenes: [
          {
            id: "2026-12-25-liba-s1",
            seq_index: 0,
            start_ts: 1_800_100_000,
            end_ts: 1_800_100_002,
            center_lat: 39.9,
            center_lng: 116.4,
            place_label: null,
            scene_title: "午后咖啡",
            story_snippet: "连拍两张咖啡拉花。",
            decision_tip: "保留 NEW1",
            cover_photo_id: "NEW1/L0/001",
            photo_ids: ["NEW1/L0/001", "NEW2/L0/001"],
          },
        ],
        reconcile_clusters: true,
        clusters: [
          {
            id: "2026-12-25-liba-c1",
            kind: "manual_burst",
            start_ts: 1_800_100_000,
            span_sec: 2,
            distinct_multi: 0.12,
            recommended_keep_count: 1,
            winner_photo_id: "NEW1/L0/001",
            winner_confidence: 0.95,
            stage2_model: "gemini-decision-2",
            members: [
              { photo_id: "NEW1/L0/001", rank_order: 1, choice_prob: 0.95, recommended_keep: 1 },
              { photo_id: "NEW2/L0/001", rank_order: 2, choice_prob: 0.05, recommended_keep: 0 },
            ],
          },
        ],
      }),
      env,
    );
    expect(fullRes.status).toBe(200);
    const fullJson = (await fullRes.json()) as {
      triageStatus: string;
      humanKeepCount: number;
      humanStagedDeleteCount: number;
      undecidedCount: number;
      dayCas: {
        sceneCount: number;
        clusterCount: number;
        scenesVersion: string;
        clustersVersion: string;
      };
    };
    expect(fullJson.triageStatus).toBe("done");
    expect(fullJson.humanKeepCount).toBe(1);
    expect(fullJson.humanStagedDeleteCount).toBe(1);
    expect(fullJson.undecidedCount).toBe(0);
    expect(fullJson.dayCas.sceneCount).toBe(1);
    expect(fullJson.dayCas.clusterCount).toBe(1);
    expect(fullJson.dayCas.scenesVersion).toContain(TEST_LIBRARY_A);
    expect(fullJson.dayCas.clustersVersion).toContain(TEST_LIBRARY_A);

    // Assert every table was atomically populated
    const new1Row = await db
      .prepare(
        "SELECT cloud_sync_tier, r2_thumb_key, r2_preview_key FROM photos WHERE local_id = 'NEW1/L0/001'",
      )
      .first<{ cloud_sync_tier: string; r2_thumb_key: string; r2_preview_key: string }>();
    expect(new1Row).toEqual({
      cloud_sync_tier: "hd_preview",
      r2_thumb_key: "thumbs/2026-12-25/p1-n1.jpg",
      r2_preview_key: "previews/2026-12-25/p1-n1.jpg",
    });
    const aiRow = await db
      .prepare(
        "SELECT effective_category, triage_at FROM photo_ai_analysis WHERE photo_id = 'NEW1/L0/001'",
      )
      .first<{ effective_category: string; triage_at: number }>();
    expect(aiRow).toEqual({ effective_category: "food", triage_at: now - 60 });
    const sceneOwner = await db
      .prepare(
        "SELECT library_id FROM scene_source_libraries WHERE scene_id = '2026-12-25-liba-s1'",
      )
      .first<{ library_id: string }>();
    expect(sceneOwner?.library_id).toBe(TEST_LIBRARY_A);
    const clusterRow = await db
      .prepare("SELECT cluster_status FROM burst_clusters WHERE id = '2026-12-25-liba-c1'")
      .first<{ cluster_status: string }>();
    expect(clusterRow?.cluster_status).toBe("resolved");
    const memberCount = await db
      .prepare(
        "SELECT COUNT(*) AS c FROM burst_cluster_members WHERE cluster_id = '2026-12-25-liba-c1'",
      )
      .first<{ c: number }>();
    expect(memberCount?.c).toBe(2);

    // 3. P1-4: Stale duplicate submit with existed:false MUST return 409 & tombstone its staged key!
    await media.put("thumbs/2026-12-25/dup-orphan.jpg", new Uint8Array([7, 7]));
    const dupStaged = [
      {
        photo_id: "NEW1/L0/001",
        thumb_key: "thumbs/2026-12-25/dup-orphan.jpg",
        preview_key: null,
        preserve_thumb: false,
        preserve_preview: true,
      },
    ];
    const dupProof = await buildPrepareProof({
      dayKey,
      stagedMedia: dupStaged.map((m) => ({
        photoId: m.photo_id,
        thumbKey: m.thumb_key,
        previewKey: m.preview_key,
        preserveThumb: m.preserve_thumb,
        preservePreview: m.preserve_preview,
      })),
    });
    const dupRes = await worker.fetch(
      userPost(`/api/days/${dayKey}/organize-commit`, {
        story_title: "重复提交",
        story_body: "应 409",
        sync_policy: "hd_preview",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: { existed: false },
        prepare_proof: dupProof,
        staged_media: dupStaged,
      }),
      env,
    );
    expect(dupRes.status).toBe(409);
    expect(await media.get("thumbs/2026-12-25/dup-orphan.jpg")).toBeNull();
    expect(
      await db
        .prepare(
          "SELECT purged_at FROM r2_purge_queue WHERE object_key = 'thumbs/2026-12-25/dup-orphan.jpg'",
        )
        .first<{ purged_at: number | null }>(),
    ).not.toBeNull();
  });

  test("Round 5 P1-3/P1-4/P1-5/P2-1/P2-5/P3-2: post-preflight in-batch CAS sentinel rejection, same-batch all-replaced shared R2 key purge, cross-library scene/cluster collision, and delete-job keeps day in_progress when AI-only photo remains", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);

    // --- Part 1: Post-preflight in-batch CAS sentinel rejection (race AFTER preflight passes!) ---
    await media.put("thumbs/2026-12-16/race-staged.jpg", new Uint8Array([1, 2]));
    await media.put("thumbs/2026-12-16/shared-all.jpg", new Uint8Array([3, 4]));
    await media.put("thumbs/2026-12-16/sh1-new.jpg", new Uint8Array([5, 6]));
    await media.put("thumbs/2026-12-16/sh2-new.jpg", new Uint8Array([7, 8]));

    await db.batch([
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, sync_policy, story_title, story_body, story_generated_at, triage_status, reviewed_at)
         VALUES ('2026-12-16', '12-16', 2, 'hd_preview', '初始故事', '初始正文', ${now}, 'in_progress', NULL)`,
      ),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, asset_status, synced_at)
           VALUES ('SH1/L0/001', 'hsh1', 'SH1.HEIC', ?, '2026-12-16', '12-16', 4032, 3024, 0, 0, 1, 'thumb_only', 'thumbs/2026-12-16/shared-all.jpg', 'active', ?),
                  ('SH2/L0/001', 'hsh2', 'SH2.HEIC', ?, '2026-12-16', '12-16', 4032, 3024, 0, 0, 1, 'thumb_only', 'thumbs/2026-12-16/shared-all.jpg', 'active', ?)`,
        )
        .bind(now, now, now + 1, now),
      db
        .prepare(
          `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
           VALUES ('SH1/L0/001', ?, ?), ('SH2/L0/001', ?, ?)`,
        )
        .bind(TEST_LIBRARY_A, now, TEST_LIBRARY_A, now),
    ]);

    const raceCas = await fetchWireDayCas(env, "2026-12-16");
    const raceStaged = [
      {
        photo_id: "SH1/L0/001",
        thumb_key: "thumbs/2026-12-16/race-staged.jpg",
        preview_key: null,
        preserve_thumb: false,
        preserve_preview: true,
      },
    ];
    const raceProof = await buildPrepareProof({
      dayKey: "2026-12-16",
      stagedMedia: raceStaged.map((m) => ({
        photoId: m.photo_id,
        thumbKey: m.thumb_key,
        previewKey: m.preview_key,
        preserveThumb: m.preserve_thumb,
        preservePreview: m.preserve_preview,
      })),
    });

    // Inject a concurrent mutation AFTER preflight reads succeed, right before env.DB.batch runs!
    let injectedRace = false;
    const racingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!injectedRace) {
              injectedRace = true;
              await target
                .prepare("UPDATE days SET sync_policy = 'thumb_only' WHERE day_key = '2026-12-16'")
                .run();
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });

    const raceRes = await worker.fetch(
      userPost("/api/days/2026-12-16/organize-commit", {
        story_title: "竞争覆盖故事",
        story_body: "批内 sentinel 必须拦截",
        sync_policy: "hd_preview",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: raceCas,
        prepare_proof: raceProof,
        decisions: [{ photo_id: "SH1/L0/001", decision: "keep", expected_version: 1 }],
        staged_media: raceStaged,
      }),
      makeEnv(racingDb),
    );
    expect(injectedRace).toBe(true);
    expect(raceRes.status).toBe(409);

    // Zero D1 mutations applied by the aborted batch, and staged key tombstoned & deleted from R2!
    const dayAfterRace = await db
      .prepare("SELECT story_title, sync_policy FROM days WHERE day_key = '2026-12-16'")
      .first<{ story_title: string; sync_policy: string }>();
    expect(dayAfterRace).toEqual({ story_title: "初始故事", sync_policy: "thumb_only" });
    const sh1AfterRace = await db
      .prepare("SELECT r2_thumb_key FROM photos WHERE local_id = 'SH1/L0/001'")
      .first<{ r2_thumb_key: string }>();
    expect(sh1AfterRace?.r2_thumb_key).toBe("thumbs/2026-12-16/shared-all.jpg");
    expect(await media.get("thumbs/2026-12-16/race-staged.jpg")).toBeNull();
    expect(
      await db
        .prepare(
          "SELECT object_key FROM r2_purge_queue WHERE object_key = 'thumbs/2026-12-16/race-staged.jpg'",
        )
        .first(),
    ).not.toBeNull();

    // --- Part 2: P2-1 Same-batch replacement of ALL holders (SH1 & SH2) of shared-all.jpg -> MUST purge shared-all.jpg! ---
    const casAfterRace = await fetchWireDayCas(env, "2026-12-16");
    const replaceAllStaged = [
      {
        photo_id: "SH1/L0/001",
        thumb_key: "thumbs/2026-12-16/sh1-new.jpg",
        preview_key: null,
        preserve_thumb: false,
        preserve_preview: true,
      },
      {
        photo_id: "SH2/L0/001",
        thumb_key: "thumbs/2026-12-16/sh2-new.jpg",
        preview_key: null,
        preserve_thumb: false,
        preserve_preview: true,
      },
    ];
    const replaceAllProof = await buildPrepareProof({
      dayKey: "2026-12-16",
      stagedMedia: replaceAllStaged.map((m) => ({
        photoId: m.photo_id,
        thumbKey: m.thumb_key,
        previewKey: m.preview_key,
        preserveThumb: m.preserve_thumb,
        preservePreview: m.preserve_preview,
      })),
    });
    const replaceAllRes = await worker.fetch(
      userPost("/api/days/2026-12-16/organize-commit", {
        story_title: "全部替换共享图",
        story_body: "两张照片都换了独立新 key",
        sync_policy: "thumb_only",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: casAfterRace,
        prepare_proof: replaceAllProof,
        decisions: [
          { photo_id: "SH1/L0/001", decision: "keep", expected_version: 1 },
          { photo_id: "SH2/L0/001", decision: "keep", expected_version: 1 },
        ],
        staged_media: replaceAllStaged,
      }),
      env,
    );
    expect(replaceAllRes.status).toBe(200);
    expect(await media.get("thumbs/2026-12-16/shared-all.jpg")).toBeNull();
    expect(
      await db
        .prepare(
          "SELECT purged_at FROM r2_purge_queue WHERE object_key = 'thumbs/2026-12-16/shared-all.jpg'",
        )
        .first<{ purged_at: number | null }>(),
    ).not.toBeNull();
    expect(await media.get("thumbs/2026-12-16/sh1-new.jpg")).not.toBeNull();
    expect(await media.get("thumbs/2026-12-16/sh2-new.jpg")).not.toBeNull();

    // --- Part 3: P1-3 Cross-library scene & cluster ID collision -> LIB_B rejected 409 LIBRARY_MISMATCH, LIB_A untouched! ---
    await db.batch([
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, sync_policy, triage_status)
         VALUES ('2026-12-17', '12-17', 4, 'none', 'in_progress')`,
      ),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, asset_status, synced_at)
           VALUES ('LA1/L0/001', 'hla1', 'LA1.HEIC', ?, '2026-12-17', '12-17', 4032, 3024, 0, 0, 1, 'none', 'active', ?),
                  ('LA2/L0/001', 'hla2', 'LA2.HEIC', ?, '2026-12-17', '12-17', 4032, 3024, 0, 0, 1, 'none', 'active', ?),
                  ('LB1/L0/001', 'hlb1', 'LB1.HEIC', ?, '2026-12-17', '12-17', 4032, 3024, 0, 0, 1, 'none', 'active', ?),
                  ('LB2/L0/001', 'hlb2', 'LB2.HEIC', ?, '2026-12-17', '12-17', 4032, 3024, 0, 0, 1, 'none', 'active', ?)`,
        )
        .bind(now, now, now + 1, now, now + 2, now, now + 3, now),
      db
        .prepare(
          `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
           VALUES ('LA1/L0/001', ?, ?), ('LA2/L0/001', ?, ?), ('LB1/L0/001', ?, ?), ('LB2/L0/001', ?, ?)`,
        )
        .bind(TEST_LIBRARY_A, now, TEST_LIBRARY_A, now, TEST_LIBRARY_B, now, TEST_LIBRARY_B, now),
      db
        .prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, story_snippet, photo_count)
           VALUES ('2026-12-17-s1', '2026-12-17', 0, ?, ?, 'LIB_A 场景', 'LIB_A 原文', 2)`,
        )
        .bind(now, now + 1),
      db
        .prepare(
          "INSERT INTO scene_source_libraries (scene_id, library_id, updated_at) VALUES ('2026-12-17-s1', ?, ?)",
        )
        .bind(TEST_LIBRARY_A, now),
      db
        .prepare(
          `INSERT INTO burst_clusters (id, day_key, kind, start_ts, span_sec, photo_count, cluster_status, updated_at)
           VALUES ('2026-12-17-c1', '2026-12-17', 'manual_burst', ?, 1, 2, 'pending', ?)`,
        )
        .bind(now, now),
      db
        .prepare(
          "INSERT INTO cluster_source_libraries (cluster_id, library_id, updated_at) VALUES ('2026-12-17-c1', ?, ?)",
        )
        .bind(TEST_LIBRARY_A, now),
    ]);

    const colCas = await fetchWireDayCas(env, "2026-12-17");
    const libBCollisionRes = await worker.fetch(
      userPost("/api/days/2026-12-17/organize-commit", {
        story_title: "LIB_B 碰撞测试",
        story_body: "应被拒绝",
        sync_policy: "none",
        library_id: TEST_LIBRARY_B,
        expected_day_cas: colCas,
        reconcile_scenes: true,
        scenes: [
          {
            id: "2026-12-17-s1",
            seq_index: 0,
            start_ts: now + 2,
            end_ts: now + 3,
            scene_title: "LIB_B 篡改场景",
            story_snippet: "不应写入",
            photo_ids: ["LB1/L0/001", "LB2/L0/001"],
          },
        ],
        reconcile_clusters: true,
        clusters: [
          {
            id: "2026-12-17-c1",
            kind: "manual_burst",
            start_ts: now + 2,
            span_sec: 1,
            members: [
              { photo_id: "LB1/L0/001", rank_order: 1, recommended_keep: 1 },
              { photo_id: "LB2/L0/001", rank_order: 2, recommended_keep: 0 },
            ],
          },
        ],
      }),
      env,
    );
    expect(libBCollisionRes.status).toBe(409);
    const libAScene = await db
      .prepare("SELECT scene_title, story_snippet FROM scenes WHERE id = '2026-12-17-s1'")
      .first<{ scene_title: string; story_snippet: string }>();
    expect(libAScene).toEqual({ scene_title: "LIB_A 场景", story_snippet: "LIB_A 原文" });

    // --- Part 4: P2-5 Unified delete completion day status (X user stage_delete, Y AI-only keep -> MUST stay in_progress!) ---
    await db.batch([
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, sync_policy, triage_status)
         VALUES ('2026-12-18', '12-18', 2, 'none', 'in_progress')`,
      ),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, asset_status, synced_at)
           VALUES ('DX/L0/001', 'hdx', 'DX.HEIC', ?, '2026-12-18', '12-18', 4032, 3024, 0, 0, 1, 'none', 'active', ?),
                  ('DY/L0/001', 'hdy', 'DY.HEIC', ?, '2026-12-18', '12-18', 4032, 3024, 0, 0, 1, 'none', 'active', ?)`,
        )
        .bind(now, now, now + 1, now),
      db
        .prepare(
          `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
           VALUES ('DX/L0/001', ?, ?), ('DY/L0/001', ?, ?)`,
        )
        .bind(TEST_LIBRARY_A, now, TEST_LIBRARY_A, now),
      db
        .prepare(
          `INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at)
           VALUES ('DY/L0/001', 'keep', 'ai', ?)`,
        )
        .bind(now),
    ]);

    const day18Cas = await fetchWireDayCas(env, "2026-12-18");
    const day18Commit = await worker.fetch(
      userPost("/api/days/2026-12-18/organize-commit", {
        story_title: "只确认了 X",
        story_body: "Y 仍是 AI 建议",
        sync_policy: "none",
        expected_day_cas: day18Cas,
        decisions: [{ photo_id: "DX/L0/001", decision: "stage_delete", expected_version: 1 }],
      }),
      env,
    );
    expect(day18Commit.status).toBe(200);
    expect(((await day18Commit.json()) as { triageStatus: string }).triageStatus).toBe(
      "in_progress",
    );

    // Execute full Protocol v3 delete job on DX -> days.triage_status MUST remain 'in_progress' (NOT 'done'!)
    const createJobRes = await worker.fetch(
      userPost("/api/delete-jobs", { photo_ids: ["DX/L0/001"] }),
      env,
    );
    expect(createJobRes.status).toBe(201);
    const createdJob = (await createJobRes.json()) as { job: { id: number } };
    const jobId = createdJob.job.id;

    const claimRes = await worker.fetch(
      userPost(`/api/delete-jobs/${jobId}/claim`, {
        device_id: TEST_DEVICE_A,
        claim_idempotency_key: "p25-claim-0001",
      }),
      env,
    );
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as { executionToken: string };

    const consumeRes = await worker.fetch(
      bridgePost(`/api/bridge/delete-jobs/${jobId}/consume-grant`, {
        protocol_version: 3,
        execution_token: claimed.executionToken,
        device_id: TEST_DEVICE_A,
        library_id: TEST_LIBRARY_A,
        local_ids: ["DX/L0/001"],
        protected_ids: [],
      }),
      env,
    );
    expect(consumeRes.status).toBe(200);
    const consumed = (await consumeRes.json()) as { executionNonce: string };

    const execNonce = consumed.executionNonce;
    const executedAtMs = Date.now();
    const completionSig = await signBridgeCompletionProof(
      {
        deviceId: TEST_DEVICE_A,
        jobId,
        executionToken: claimed.executionToken,
        executionNonce: execNonce,
        status: "completed",
        executedAtMs,
        deletedIds: ["DX/L0/001"],
        skippedIds: [],
      },
      TEST_SECRET_A,
    );

    const completeRes = await worker.fetch(
      userPost(`/api/delete-jobs/${jobId}/complete`, {
        execution_token: claimed.executionToken,
        execution_nonce: execNonce,
        executed_at_ms: executedAtMs,
        device_id: TEST_DEVICE_A,
        completion_proof: completionSig,
        status: "completed",
        deleted_ids: ["DX/L0/001"],
        skipped_ids: [],
      }),
      env,
    );
    expect(completeRes.status).toBe(200);

    const day18AfterDelete = await db
      .prepare("SELECT triage_status, reviewed_at FROM days WHERE day_key = '2026-12-18'")
      .first<{ triage_status: string; reviewed_at: number | null }>();
    expect(day18AfterDelete).toEqual({ triage_status: "in_progress", reviewed_at: null });
  });

  test("Round 4/5 regressions: untouched AI stage_delete retains HD, single-delete preserves shared peer key, and /api/bridge/media/abandon purges only orphans", async () => {
    const env = makeEnv();
    const now = 1_800_010_000;

    await media.put("thumbs/2026-12-15/shared.jpg", new Uint8Array([2, 2, 2]));
    await media.put("previews/2026-12-15/y-ai-hd.jpg", new Uint8Array([3, 3, 3]));
    await media.put("thumbs/2026-12-15/y-ai-thumb.jpg", new Uint8Array([4, 4, 4]));
    await media.put("thumbs/2026-12-15/orphan-only.jpg", new Uint8Array([5, 5, 5]));

    await db.batch([
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, sync_policy, story_title, story_body, story_generated_at, triage_status, reviewed_at)
         VALUES ('2026-12-15', '12-15', 3, 'hd_preview', '现有故事', '现有正文', ${now}, 'done', ${now})`,
      ),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, r2_preview_key, asset_status, synced_at)
           VALUES ('Y_AI_HD/L0/001', 'hyaihd', 'YAI.HEIC', ?, 28800, '2026-12-15', '12-15', 4032, 3024, 0, 0, 1, 'hd_preview', 'thumbs/2026-12-15/y-ai-thumb.jpg', 'previews/2026-12-15/y-ai-hd.jpg', 'active', ?)`,
        )
        .bind(now + 1, now),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, asset_status, synced_at)
           VALUES ('S1/L0/001', 'hs1', 'S1.HEIC', ?, -25200, '2026-12-15', '12-15', 4032, 3024, 0, 0, 1, 'thumb_only', 'thumbs/2026-12-15/shared.jpg', 'active', ?),
                  ('S2/L0/001', 'hs2', 'S2.HEIC', ?, -25200, '2026-12-15', '12-15', 4032, 3024, 0, 0, 1, 'thumb_only', 'thumbs/2026-12-15/shared.jpg', 'active', ?)`,
        )
        .bind(now + 2, now, now + 3, now),
      db
        .prepare(
          `INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at)
           VALUES ('Y_AI_HD/L0/001', 'stage_delete', 'ai', ?)`,
        )
        .bind(now),
    ]);

    // 1. Stale dayCas (policy mismatch) with decisions=[] MUST return 409!
    const validCas = await fetchWireDayCas(env, "2026-12-15");
    expect(validCas.existed).toBe(true);
    if (!validCas.existed) throw new Error("unreachable");
    const staleCasRes = await worker.fetch(
      userPost("/api/days/2026-12-15/organize-commit", {
        story_title: "过期编辑",
        story_body: "不应写入",
        sync_policy: "hd_preview",
        expected_day_cas: { ...validCas, sync_policy: "none" },
        decisions: [],
      }),
      env,
    );
    expect(staleCasRes.status).toBe(409);

    // 2. Delete S1 (sharing shared.jpg with S2) while leaving AI-only Y_AI_HD untouched
    const deleteS1Res = await worker.fetch(
      userPost("/api/days/2026-12-15/organize-commit", {
        story_title: "更新故事",
        story_body: "更新正文",
        sync_policy: "hd_preview",
        expected_day_cas: validCas,
        decisions: [{ photo_id: "S1/L0/001", decision: "stage_delete", expected_version: 1 }],
      }),
      env,
    );
    expect(deleteS1Res.status).toBe(200);

    // Untouched AI stage_delete retains HD preview; shared.jpg stays live for S2!
    const yAiRow = await db
      .prepare(
        "SELECT cloud_sync_tier, r2_preview_key FROM photos WHERE local_id = 'Y_AI_HD/L0/001'",
      )
      .first<{ cloud_sync_tier: string; r2_preview_key: string | null }>();
    expect(yAiRow).toEqual({
      cloud_sync_tier: "hd_preview",
      r2_preview_key: "previews/2026-12-15/y-ai-hd.jpg",
    });
    expect(await media.get("previews/2026-12-15/y-ai-hd.jpg")).not.toBeNull();
    expect(await media.get("thumbs/2026-12-15/shared.jpg")).not.toBeNull();
    expect(
      await db
        .prepare(
          "SELECT object_key FROM r2_purge_queue WHERE object_key = 'thumbs/2026-12-15/shared.jpg'",
        )
        .first(),
    ).toBeNull();

    // 3. /api/bridge/media/abandon deletes orphan-only.jpg while never touching live shared.jpg!
    const abandonRes = await worker.fetch(
      bridgePost("/api/bridge/media/abandon", {
        keys: ["thumbs/2026-12-15/orphan-only.jpg", "thumbs/2026-12-15/shared.jpg"],
      }),
      env,
    );
    expect(abandonRes.status).toBe(200);
    expect(await media.get("thumbs/2026-12-15/orphan-only.jpg")).toBeNull();
    expect(await media.get("thumbs/2026-12-15/shared.jpg")).not.toBeNull();
  });

  test("Round 6 P1-3/P1-4/P2-1/P2-2/P2-3/P2-4/P3-2: non-decision photo gate, active-job baseline preserved, transient protection resets to pending + bumps version, cloud favorite & tz preserved, multi-lib Day-CAS, real delete-job lock isolation, and covering-index EXPLAIN QUERY PLAN", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);
    const dayKey = "2026-12-14";

    await db.batch([
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, sync_policy, story_title, story_body, story_generated_at, triage_status)
         VALUES ('2026-12-14', '12-14', 5, 'hd_preview', 'R6初始', 'R6正文', ${now}, 'in_progress')`,
      ),
      db
        .prepare(
          `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, burst_id, can_delete, cloud_sync_tier, asset_status, synced_at)
           VALUES ('R6_WEBFAV/L0/001', 'hr6wf', 'WF.HEIC', ?, -25200, '2026-12-14', '12-14', 4032, 3024, 1, 0, 'orig-burst', 1, 'none', 'active', ?),
                  ('R6_TRANSIENT/L0/001', 'hr6tr', 'TR.HEIC', ?, 28800, '2026-12-14', '12-14', 4032, 3024, 0, 0, NULL, 1, 'none', 'active', ?),
                  ('R6_LOCKED/L0/001', 'hr6lk', 'LK.HEIC', ?, 28800, '2026-12-14', '12-14', 4032, 3024, 0, 0, NULL, 1, 'none', 'active', ?),
                  ('R6_UNTRIED/L0/001', 'hr6un', 'UN.HEIC', ?, 28800, '2026-12-14', '12-14', 4032, 3024, 0, 0, NULL, 1, 'none', 'active', ?),
                  ('R6_MOVED/L0/001', 'hr6mv', 'MV.HEIC', ?, 28800, '2026-12-14', '12-14', 4032, 3024, 1, 0, NULL, 1, 'none', 'active', ?)`,
        )
        .bind(now, now, now + 1, now, now + 2, now, now + 3, now, now + 4, now),
      db
        .prepare(
          `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
           VALUES ('R6_WEBFAV/L0/001', ?, ?), ('R6_TRANSIENT/L0/001', ?, ?), ('R6_LOCKED/L0/001', ?, ?), ('R6_UNTRIED/L0/001', ?, ?), ('R6_MOVED/L0/001', ?, ?)`,
        )
        .bind(
          TEST_LIBRARY_A,
          now,
          TEST_LIBRARY_A,
          now,
          TEST_LIBRARY_A,
          now,
          TEST_LIBRARY_A,
          now,
          TEST_LIBRARY_A,
          now,
        ),
      db
        .prepare(
          "INSERT INTO photo_protection_overrides (photo_id, user_favorite, updated_at) VALUES ('R6_WEBFAV/L0/001', 1, ?)",
        )
        .bind(now),
      db
        .prepare(
          `INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at)
           VALUES ('R6_TRANSIENT/L0/001', 'stage_delete', 'user', ?),
                  ('R6_LOCKED/L0/001', 'stage_delete', 'user', ?),
                  ('R6_UNTRIED/L0/001', 'stage_delete', 'user', ?)`,
        )
        .bind(now, now, now),
      db
        .prepare(
          `INSERT INTO ingest_day_watermarks (library_id, day_key, scope, snapshot_at, updated_at)
           VALUES (?, '2026-12-14', 'scenes', 100, 100), (?, '2026-12-14', 'scenes', 200, 200)`,
        )
        .bind(TEST_LIBRARY_A, TEST_LIBRARY_B),
    ]);

    // 1. P2-4: Multi-library Day-CAS: Library A watermark advances 100->110 while Library B stays 200 (same count=0) ->
    // stale dayCas MUST reject with 409!
    const casBeforeMultiLib = await fetchWireDayCas(env, dayKey);
    await db
      .prepare(
        "UPDATE ingest_day_watermarks SET snapshot_at = 110, updated_at = 110 WHERE library_id = ? AND day_key = '2026-12-14' AND scope = 'scenes'",
      )
      .bind(TEST_LIBRARY_A)
      .run();
    const staleMultiLibRes = await worker.fetch(
      userPost(`/api/days/${dayKey}/organize-commit`, {
        story_title: "过期跨图库水线",
        story_body: "应409",
        sync_policy: "hd_preview",
        expected_day_cas: casBeforeMultiLib,
        decisions: [],
      }),
      env,
    );
    expect(staleMultiLibRes.status).toBe(409);

    // 2. P1-3: Non-decision protected photo R6_MOVED moves to another day AFTER preflight passes ->
    // Statement 0 MUST abort with 409!
    const casBeforeMove = await fetchWireDayCas(env, dayKey);
    let movedDuringRace = false;
    const moveRacingDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "batch") {
          return async (stmts: D1PreparedStatement[]) => {
            if (!movedDuringRace) {
              movedDuringRace = true;
              await target
                .prepare(
                  "UPDATE photos SET day_key = '2026-12-13', month_day = '12-13' WHERE local_id = 'R6_MOVED/L0/001'",
                )
                .run();
            }
            return target.batch(stmts);
          };
        }
        const val = Reflect.get(target, prop, receiver);
        return typeof val === "function" ? val.bind(target) : val;
      },
    });
    const movedSceneRes = await worker.fetch(
      userPost(`/api/days/${dayKey}/organize-commit`, {
        story_title: "非决策成员被移走",
        story_body: "批内 gate 必须拒绝",
        sync_policy: "hd_preview",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: casBeforeMove,
        decisions: [],
        reconcile_scenes: true,
        scenes: [
          {
            id: "2026-12-14-r6-s1",
            seq_index: 0,
            start_ts: now,
            end_ts: now + 4,
            scene_title: "含移走成员的场景",
            story_snippet: "不应写入",
            photo_ids: ["R6_MOVED/L0/001"],
          },
        ],
      }),
      makeEnv(moveRacingDb),
    );
    expect(movedDuringRace).toBe(true);
    expect(movedSceneRes.status).toBe(409);
    expect(
      await db.prepare("SELECT id FROM scenes WHERE id = '2026-12-14-r6-s1'").first(),
    ).toBeNull();

    // 3. P2-3 + P1-3: Put R6_LOCKED into an active running delete job #1 (uncompleted!).
    // Verify real Worker lock: creating job #2 with [R6_LOCKED, R6_UNTRIED] returns 409 DELETE_JOB_IN_FLIGHT,
    // while creating job #2 with ONLY untried [R6_UNTRIED] succeeds 201!
    const job1Create = await worker.fetch(
      userPost("/api/delete-jobs", { photo_ids: ["R6_LOCKED/L0/001"] }),
      env,
    );
    expect(job1Create.status).toBe(201);
    const job1Id = ((await job1Create.json()) as { job: { id: number } }).job.id;
    expect(
      (
        await worker.fetch(
          userPost(`/api/delete-jobs/${job1Id}/claim`, {
            device_id: TEST_DEVICE_A,
            claim_idempotency_key: "r6-claim-job-1",
          }),
          env,
        )
      ).status,
    ).toBe(200);

    const job2WithLocked = await worker.fetch(
      userPost("/api/delete-jobs", { photo_ids: ["R6_LOCKED/L0/001", "R6_UNTRIED/L0/001"] }),
      env,
    );
    expect(job2WithLocked.status).toBe(409);
    const job2UntriedOnly = await worker.fetch(
      userPost("/api/delete-jobs", { photo_ids: ["R6_UNTRIED/L0/001"] }),
      env,
    );
    expect(job2UntriedOnly.status).toBe(201);

    // 4. P1-3 + P1-4 + P2-1: Commit seed_photos containing:
    // - R6_WEBFAV with is_favorite=0, capture_tz_offset=28800, burst_id=null -> MUST keep is_favorite=1, tz=-25200, burst_id='orig-burst'!
    // - R6_LOCKED with plain metadata refresh (is_favorite=0, synced_at=now+50) -> MUST NOT bump synced_at!
    // - R6_TRANSIENT with is_favorite=1 (synced_at=now+50) -> MUST bump version 1->2 & reset stage_delete->pending (NOT sticky 'protected')!
    const r6Seeds = [
      {
        local_id: "R6_WEBFAV/L0/001",
        asset_hash: "hr6wf",
        filename: "WF.HEIC",
        uti: null,
        orig_bytes: null,
        creation_ts: now,
        capture_tz_offset: 28800,
        day_key: dayKey,
        month_day: "12-14",
        pixel_width: 4032,
        pixel_height: 3024,
        is_live_photo: 0 as const,
        is_screenshot: 0 as const,
        is_favorite: 0 as const,
        adjustments_state: 0,
        burst_id: null,
        can_delete: 1 as const,
        lat: null,
        lng: null,
        synced_at: now + 50,
      },
      {
        local_id: "R6_LOCKED/L0/001",
        asset_hash: "hr6lk",
        filename: "LK.HEIC",
        uti: null,
        orig_bytes: null,
        creation_ts: now + 2,
        capture_tz_offset: 28800,
        day_key: dayKey,
        month_day: "12-14",
        pixel_width: 4032,
        pixel_height: 3024,
        is_live_photo: 0 as const,
        is_screenshot: 0 as const,
        is_favorite: 0 as const,
        adjustments_state: 0,
        burst_id: null,
        can_delete: 1 as const,
        lat: null,
        lng: null,
        synced_at: now + 50,
      },
      {
        local_id: "R6_TRANSIENT/L0/001",
        asset_hash: "hr6tr",
        filename: "TR.HEIC",
        uti: null,
        orig_bytes: null,
        creation_ts: now + 1,
        capture_tz_offset: 28800,
        day_key: dayKey,
        month_day: "12-14",
        pixel_width: 4032,
        pixel_height: 3024,
        is_live_photo: 0 as const,
        is_screenshot: 0 as const,
        is_favorite: 1 as const,
        adjustments_state: 0,
        burst_id: null,
        can_delete: 1 as const,
        lat: null,
        lng: null,
        synced_at: now + 50,
      },
    ];
    const r6Proof = await buildPrepareProof({
      dayKey,
      seedPhotos: r6Seeds.map((p) => ({
        localId: p.local_id,
        assetHash: p.asset_hash,
        dayKey: p.day_key,
        isFavorite: p.is_favorite,
        adjustmentsState: p.adjustments_state,
        canDelete: p.can_delete,
        syncedAt: p.synced_at,
      })),
    });
    const casForSeed = await fetchWireDayCas(env, dayKey);
    const seedCommitRes = await worker.fetch(
      userPost(`/api/days/${dayKey}/organize-commit`, {
        story_title: "R6元数据与保护合并",
        story_body: "保留云端收藏与原时区",
        sync_policy: "hd_preview",
        library_id: TEST_LIBRARY_A,
        expected_day_cas: casForSeed,
        prepare_proof: r6Proof,
        seed_photos: r6Seeds,
        decisions: [],
      }),
      env,
    );
    expect(seedCommitRes.status).toBe(200);

    // P2-1 assertions via real GET /api/days/2026-12-14
    const dayDetailAfter = (await (
      await worker.fetch(new Request(`http://127.0.0.1:7072/api/days/${dayKey}`), env)
    ).json()) as {
      photos: Array<{
        localId: string;
        isFavorite: boolean;
        captureTzOffset: number;
        burstId: string | null;
      }>;
    };
    const webFavDto = dayDetailAfter.photos.find((p) => p.localId === "R6_WEBFAV/L0/001");
    expect(webFavDto?.isFavorite).toBe(true);
    expect(webFavDto?.captureTzOffset).toBe(-25200);
    expect(webFavDto?.burstId).toBe("orig-burst");

    // P1-3 assertion: R6_LOCKED.synced_at was NOT bumped while locked in active delete job #1!
    const lockedRow = await db
      .prepare("SELECT synced_at FROM photos WHERE local_id = 'R6_LOCKED/L0/001'")
      .first<{ synced_at: number }>();
    expect(lockedRow?.synced_at).toBe(now);

    // P1-4 assertions: R6_TRANSIENT reset stage_delete -> 'pending' (NOT sticky 'protected') AND bumped version 1->2!
    const transDec = await db
      .prepare(
        `SELECT td.decision, tv.version
         FROM triage_decisions td
         JOIN triage_decision_versions tv ON tv.photo_id = td.photo_id
         WHERE td.photo_id = 'R6_TRANSIENT/L0/001'`,
      )
      .first<{ decision: string; version: number }>();
    expect(transDec).toEqual({ decision: "pending", version: 2 });

    // 5. P2-2: Verify EXPLAIN QUERY PLAN uses BOTH partial covering indexes (ZERO full table scan on photos!)
    const { sqlKeyUnreferencedInPhotos } = await import("../src/r2-purge.ts");
    const planRes = await db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT j.value FROM json_each('["thumbs/a.jpg"]') j
         WHERE ${sqlKeyUnreferencedInPhotos("j.value")}`,
      )
      .all<{ detail: string }>();
    const planText = planRes.results.map((r) => r.detail).join("\n");
    expect(planText).toContain("idx_photos_r2_thumb_key");
    expect(planText).toContain("idx_photos_r2_preview_key");
    expect(planText).not.toContain("SCAN p_ref_t");
    expect(planText).not.toContain("SCAN p_ref_p");
  });

  test("Round 6 P2-1/P2-2/P2-4/P3-1: single version bump on transient protection + human keep, authoritative decisionVersions, same-second ingest watermark bump -> 409 Day-CAS, equal-triage_at document preservation, and day status init rules", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);

    async function seedBasicDay(dayKey: string, photoIds: readonly string[]) {
      const monthDay = dayKey.slice(5);
      await db
        .prepare(
          `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, sync_policy, triage_status)
           VALUES (?, ?, ?, 0, 'none', 'in_progress')`,
        )
        .bind(dayKey, monthDay, photoIds.length)
        .run();
      for (let i = 0; i < photoIds.length; i++) {
        const pid = photoIds[i]!;
        await db
          .prepare(
            `INSERT INTO photos (
               local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day,
               pixel_width, pixel_height, is_live_photo, is_screenshot, is_favorite,
               adjustments_state, can_delete, cloud_sync_tier, asset_status, synced_at
             ) VALUES (?, ?, ?, ?, 28800, ?, ?, 4032, 3024, 0, 0, 0, 0, 1, 'none', 'active', ?)`,
          )
          .bind(pid, `hash-${pid}`, `IMG_${i}.HEIC`, now - 200 + i, dayKey, monthDay, now - 100)
          .run();
        await db
          .prepare(
            `INSERT INTO photo_source_libraries (photo_id, library_id, updated_at)
             VALUES (?, ?, ?)`,
          )
          .bind(pid, TEST_LIBRARY_A, now - 100)
          .run();
      }
    }

    // 1. P2-1: Photo R6X starts as `stage_delete` (v1), user explicitly rescues it to `keep`
    // while Bridge also reports `is_favorite = 1`; Photo R6Y starts as `stage_delete` (v1) and
    // becomes `is_favorite = 1` without explicit `keep` (protection-reconciled -> `pending`).
    // BOTH MUST bump version ONCE (1 -> 2, NEVER 3!) and be returned in `decisionVersions`!
    const dayP21 = "2026-12-06";
    const xId = "R6X/L0/001";
    const yId = "R6Y/L0/001";
    await seedBasicDay(dayP21, [xId, yId]);
    await db
      .prepare(
        `INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at)
         VALUES (?, 'stage_delete', 'user', ?), (?, 'stage_delete', 'user', ?)`,
      )
      .bind(xId, now - 10, yId, now - 10)
      .run();
    await db
      .prepare(
        `INSERT INTO triage_decision_versions (photo_id, version, last_mutation_id, updated_at)
         VALUES (?, 1, 'init', ?), (?, 1, 'init', ?)`,
      )
      .bind(xId, now - 10, yId, now - 10)
      .run();

    const p21Cas = await fetchWireDayCas(env, dayP21);
    const p21WireSeeds = [
      {
        local_id: xId,
        asset_hash: `hash-${xId}`,
        filename: "X.HEIC",
        creation_ts: now - 100,
        capture_tz_offset: 28800,
        day_key: dayP21,
        month_day: "12-06",
        pixel_width: 4032,
        pixel_height: 3024,
        is_live_photo: 0,
        is_screenshot: 0,
        is_favorite: 1,
        adjustments_state: 0,
        can_delete: 1,
        synced_at: now + 10,
      },
      {
        local_id: yId,
        asset_hash: `hash-${yId}`,
        filename: "Y.HEIC",
        creation_ts: now - 90,
        capture_tz_offset: 28800,
        day_key: dayP21,
        month_day: "12-06",
        pixel_width: 4032,
        pixel_height: 3024,
        is_live_photo: 0,
        is_screenshot: 0,
        is_favorite: 1,
        adjustments_state: 0,
        can_delete: 1,
        synced_at: now + 10,
      },
    ];
    const p21ProofSeeds: BridgeOrganizePrepareSeedPhotoItem[] = p21WireSeeds.map((s) => ({
      localId: s.local_id,
      assetHash: s.asset_hash,
      dayKey: s.day_key,
      isFavorite: s.is_favorite,
      adjustmentsState: s.adjustments_state,
      canDelete: s.can_delete,
      syncedAt: s.synced_at,
    }));
    const p21Proof = await buildPrepareProof({
      dayKey: dayP21,
      stagedMedia: [],
      seedPhotos: p21ProofSeeds,
    });
    const resP21 = await worker.fetch(
      userPost(`/api/days/${dayP21}/organize-commit`, {
        library_id: TEST_LIBRARY_A,
        sync_policy: "none",
        story_title: "救回收藏照",
        story_body: "正文",
        expected_day_cas: p21Cas,
        prepare_proof: p21Proof,
        seed_photos: p21WireSeeds,
        decisions: [
          { photo_id: xId, decision: "keep", expected_version: 1 },
          { photo_id: yId, decision: "stage_delete", expected_version: 1 },
        ],
      }),
      env,
    );
    expect(resP21.status).toBe(200);
    const bodyP21 = (await resP21.json()) as {
      appliedKeepIds: string[];
      skippedProtectedIds: string[];
      decisionVersions: Record<string, number>;
      dayCas: Record<string, unknown>;
    };
    expect(bodyP21.appliedKeepIds).toEqual([xId]);
    expect(bodyP21.skippedProtectedIds).toEqual([yId]);
    // Exactly ONE bump each: 1 -> 2 (NOT 3!)
    expect(bodyP21.decisionVersions[xId]).toBe(2);
    expect(bodyP21.decisionVersions[yId]).toBe(2);

    const dbRowsP21 = await db
      .prepare(
        `SELECT td.photo_id, td.decision, tv.version
         FROM triage_decisions td
         JOIN triage_decision_versions tv ON tv.photo_id = td.photo_id
         WHERE td.photo_id IN (?, ?)`,
      )
      .bind(xId, yId)
      .all<{ photo_id: string; decision: string; version: number }>();
    const rowX = dbRowsP21.results.find((r) => r.photo_id === xId);
    const rowY = dbRowsP21.results.find((r) => r.photo_id === yId);
    expect(rowX).toEqual({ photo_id: xId, decision: "keep", version: 2 });
    expect(rowY).toEqual({ photo_id: yId, decision: "pending", version: 2 });

    // Immediate follow-up commit using returned `decisionVersions` succeeds with 200 OK (no 409!)
    const resP21Followup = await worker.fetch(
      userPost(`/api/days/${dayP21}/organize-commit`, {
        sync_policy: "none",
        story_title: "二次微调故事",
        story_body: "更新正文",
        expected_day_cas: {
          existed: true,
          sync_policy: bodyP21.dayCas.syncPolicy,
          triage_status: bodyP21.dayCas.triageStatus,
          story_generated_at: bodyP21.dayCas.storyGeneratedAt,
          reviewed_at: bodyP21.dayCas.reviewedAt,
          story_title: bodyP21.dayCas.storyTitle,
          story_body: bodyP21.dayCas.storyBody,
          scenes_version: bodyP21.dayCas.scenesVersion,
          clusters_version: bodyP21.dayCas.clustersVersion,
          scene_count: bodyP21.dayCas.sceneCount,
          cluster_count: bodyP21.dayCas.clusterCount,
        },
        decisions: [
          { photo_id: xId, decision: "keep", expected_version: bodyP21.decisionVersions[xId] },
        ],
      }),
      env,
    );
    expect(resP21Followup.status).toBe(200);
    const bodyP21Followup = (await resP21Followup.json()) as {
      decisionVersions: Record<string, number>;
    };
    expect(bodyP21Followup.decisionVersions[xId]).toBe(3);

    // 2. P2-2: Normal `POST /api/bridge/ingest` with identical `snapshot_at` in the SAME second
    // MUST still monotonically bump `updated_at` so `scenesVersion` changes and stale `dayCas` 409s!
    const dayP22 = "2026-12-05";
    const p22Id = "R6WM/L0/001";
    const snapTs = now - 500;
    const makeSceneIngest = (sceneTitle: string) =>
      bridgePost("/api/bridge/ingest", {
        library_id: TEST_LIBRARY_A,
        snapshot_at: snapTs,
        days: [
          {
            day_key: dayP22,
            month_day: "12-05",
            photo_count: 1,
            pending_quiz_count: 0,
            sync_policy: "none",
            triage_status: "unstarted",
          },
        ],
        photos: [
          {
            local_id: p22Id,
            asset_hash: `hash-${p22Id}`,
            filename: "WM.HEIC",
            uti: "public.heic",
            orig_bytes: 1200,
            creation_ts: snapTs - 10,
            capture_tz_offset: 28800,
            day_key: dayP22,
            month_day: "12-05",
            pixel_width: 4032,
            pixel_height: 3024,
            is_live_photo: 0,
            is_screenshot: 0,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            asset_status: "active",
            synced_at: snapTs,
          },
        ],
        scenes: [
          {
            id: "r6-scene-same-sec",
            day_key: dayP22,
            seq_index: 0,
            start_ts: snapTs - 10,
            end_ts: snapTs - 10,
            scene_title: sceneTitle,
            story_snippet: "场景摘要",
            cover_photo_id: p22Id,
            photo_count: 1,
            photo_ids: [p22Id],
          },
        ],
      });

    const ing1 = await worker.fetch(makeSceneIngest("场景版本一"), env);
    expect(ing1.status).toBe(200);
    const casBeforeSecondIngest = await fetchWireDayCas(env, dayP22);

    // Same snapshot_at, immediately in the same second, different scene content!
    const ing2 = await worker.fetch(makeSceneIngest("场景版本二"), env);
    expect(ing2.status).toBe(200);
    const casAfterSecondIngest = await fetchWireDayCas(env, dayP22);
    expect(casBeforeSecondIngest.existed).toBe(true);
    expect(casAfterSecondIngest.existed).toBe(true);
    if (casBeforeSecondIngest.existed && casAfterSecondIngest.existed) {
      expect(casAfterSecondIngest.scenes_version).not.toBe(casBeforeSecondIngest.scenes_version);
    }

    const staleCommitRes = await worker.fetch(
      userPost(`/api/days/${dayP22}/organize-commit`, {
        sync_policy: "none",
        story_title: "过期快照提交",
        story_body: "应冲突",
        expected_day_cas: casBeforeSecondIngest,
        decisions: [{ photo_id: p22Id, decision: "keep", expected_version: 1 }],
      }),
      env,
    );
    expect(staleCommitRes.status).toBe(409);

    // 3. P2-4: Equal `triage_at` AI upsert with `general` MUST NOT overwrite existing `document`!
    const dayP24 = "2026-12-04";
    const docId = "R6DOC/L0/001";
    await seedBasicDay(dayP24, [docId]);
    const eqTriageAt = now - 50;
    await db
      .prepare(
        `INSERT INTO photo_ai_analysis (
           photo_id, triage_model, triage_prompt_ver, effective_category,
           category_probs_json, blur_prob, pflaw_prob, qual_score, triage_at
         ) VALUES (?, 'gemini-decision-2', 'v1', 'document', '{"document":0.95}', 0.05, 0.05, 3.5, ?)`,
      )
      .bind(docId, eqTriageAt)
      .run();

    const p24Cas = await fetchWireDayCas(env, dayP24);
    const p24Proof = await buildPrepareProof({
      dayKey: dayP24,
      stagedMedia: [],
      seedPhotos: [],
    });
    const resP24 = await worker.fetch(
      userPost(`/api/days/${dayP24}/organize-commit`, {
        library_id: TEST_LIBRARY_A,
        sync_policy: "none",
        story_title: "同时间戳文档保护",
        story_body: "正文",
        expected_day_cas: p24Cas,
        prepare_proof: p24Proof,
        ai_analysis: [
          {
            photo_id: docId,
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v1",
            effective_category: "general",
            category_probs_json: '{"general":0.8}',
            blur_prob: 0.1,
            pflaw_prob: 0.1,
            qual_score: 3.0,
            triage_at: eqTriageAt,
          },
        ],
        decisions: [{ photo_id: docId, decision: "stage_delete", expected_version: 1 }],
      }),
      env,
    );
    expect(resP24.status).toBe(200);
    const bodyP24 = (await resP24.json()) as { skippedProtectedIds: string[] };
    expect(bodyP24.skippedProtectedIds).toEqual([docId]);
    const aiAfterP24 = await db
      .prepare("SELECT effective_category FROM photo_ai_analysis WHERE photo_id = ?")
      .bind(docId)
      .first<{ effective_category: string }>();
    expect(aiAfterP24?.effective_category).toBe("document");

    // 4. P3-1: Explicit entry initialization rules for an all-protected burst-less day:
    // passive `ingest` keeps `triage_status = 'unstarted'`, while active `organize-commit` marks `'done'`!
    const dayP31 = "2026-12-03";
    const protOnlyId = "R6PROT/L0/001";
    const ingProt = await worker.fetch(
      bridgePost("/api/bridge/ingest", {
        library_id: TEST_LIBRARY_A,
        snapshot_at: now - 300,
        days: [
          {
            day_key: dayP31,
            month_day: "12-03",
            photo_count: 1,
            pending_quiz_count: 0,
            sync_policy: "none",
            triage_status: "unstarted",
          },
        ],
        photos: [
          {
            local_id: protOnlyId,
            asset_hash: `hash-${protOnlyId}`,
            filename: "FAV.HEIC",
            uti: "public.heic",
            orig_bytes: 1200,
            creation_ts: now - 310,
            capture_tz_offset: 28800,
            day_key: dayP31,
            month_day: "12-03",
            pixel_width: 4032,
            pixel_height: 3024,
            is_live_photo: 0,
            is_screenshot: 0,
            is_favorite: 1,
            adjustments_state: 0,
            can_delete: 1,
            asset_status: "active",
            synced_at: now - 300,
          },
        ],
      }),
      env,
    );
    expect(ingProt.status).toBe(200);
    const statusAfterIngest = await db
      .prepare("SELECT triage_status FROM days WHERE day_key = ?")
      .bind(dayP31)
      .first<{ triage_status: string }>();
    expect(statusAfterIngest?.triage_status).toBe("unstarted");

    const p31Cas = await fetchWireDayCas(env, dayP31);
    const resP31 = await worker.fetch(
      userPost(`/api/days/${dayP31}/organize-commit`, {
        sync_policy: "none",
        story_title: "全收藏日主动整理",
        story_body: "正文",
        expected_day_cas: p31Cas,
        decisions: [],
      }),
      env,
    );
    expect(resP31.status).toBe(200);
    const bodyP31 = (await resP31.json()) as { triageStatus: string };
    expect(bodyP31.triageStatus).toBe("done");
  });

  test("GET /api/calendar supports month/year scopes + availableYears and GET /api/days supports until_day", async () => {
    const env = makeEnv();
    const now = Math.floor(Date.now() / 1000);

    // Seed two distinct years: 2025-07-10 and 2026-10-05
    for (const [dayKey, pid] of [
      ["2025-07-10", "CAL25/L0/001"],
      ["2026-10-05", "CAL26/L0/001"],
    ] as const) {
      await db
        .prepare(
          `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, sync_policy, triage_status, story_title)
           VALUES (?, ?, 1, 0, 'hd_preview', 'done', ?)`,
        )
        .bind(dayKey, dayKey.slice(5), `${dayKey} 故事`)
        .run();
      await db
        .prepare(
          `INSERT INTO photos (
             local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day,
             pixel_width, pixel_height, is_live_photo, is_screenshot, is_favorite,
             adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, asset_status, synced_at
           ) VALUES (?, ?, 'CAL.HEIC', ?, 28800, ?, ?, 4032, 3024, 0, 0, 0, 0, 1, 'hd_preview', ?, 'active', ?)`,
        )
        .bind(pid, `hash-${pid}`, now, dayKey, dayKey.slice(5), `thumbs/${dayKey}/cal.jpg`, now)
        .run();
    }

    // Also seed a deleted-only historical day (2024-03-01) with story -> MUST be excluded from calendar & availableYears (P2-3)!
    await db
      .prepare(
        `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, sync_policy, triage_status, story_title, story_body)
         VALUES ('2024-03-01', '03-01', 0, 0, 'none', 'done', '已删空的一天', '故事残留')`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO photos (
           local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day,
           pixel_width, pixel_height, is_live_photo, is_screenshot, is_favorite,
           adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, asset_status, synced_at
         ) VALUES ('DEL24/L0/001', 'hash-del24', 'DEL.HEIC', ?, 28800, '2024-03-01', '03-01', 4032, 3024, 0, 0, 0, 0, 1, 'none', NULL, 'deleted', ?)`,
      )
      .bind(now, now)
      .run();

    // Also seed a missing-only year (2023-08-15) AND a mixed active+high-score-missing day (2026-10-05)
    // to verify strict active-only parity across availableYears, counts, and cover selection (R2-P2-2)!
    await db
      .prepare(
        `INSERT INTO days (day_key, month_day, photo_count, pending_quiz_count, sync_policy, triage_status, story_title, highlight_ids_json)
         VALUES ('2023-08-15', '08-15', 1, 0, 'none', 'done', '仅缺失资产日', '["MISS23/L0/001"]')`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO photos (
           local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day,
           pixel_width, pixel_height, is_live_photo, is_screenshot, is_favorite,
           adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, asset_status, synced_at
         ) VALUES
           ('MISS23/L0/001', 'hash-miss23', 'MISS23.HEIC', ?, 28800, '2023-08-15', '08-15', 4032, 3024, 0, 0, 0, 0, 1, 'none', NULL, 'missing', ?),
           ('MISS26/L0/001', 'hash-miss26', 'MISS26.HEIC', ?, 28800, '2026-10-05', '10-05', 4032, 3024, 0, 0, 0, 0, 1, 'hd_preview', 'thumbs/2026-10-05/miss.jpg', 'missing', ?)`,
      )
      .bind(now, now, now + 1, now)
      .run();
    await db
      .prepare(
        `UPDATE days SET highlight_ids_json = '["MISS26/L0/001"]' WHERE day_key = '2026-10-05'`,
      )
      .run();
    await db
      .prepare(
        `INSERT INTO photo_ai_analysis (photo_id, triage_model, triage_prompt_ver, effective_category, category_probs_json, blur_prob, qual_score, triage_at)
         VALUES ('MISS26/L0/001', 'gemini-decision-2', 'v1', 'people', '{"people":0.95}', 0.05, 9.9, ?),
                ('CAL26/L0/001', 'gemini-decision-2', 'v1', 'people', '{"people":0.90}', 0.05, 2.0, ?)`,
      )
      .bind(now, now)
      .run();

    // Invalid params (including out-of-range years matching Bridge parity P3-1) -> 400
    expect(
      (await worker.fetch(new Request("http://127.0.0.1:7072/api/calendar?month=2026-99"), env))
        .status,
    ).toBe(400);
    expect(
      (await worker.fetch(new Request("http://127.0.0.1:7072/api/calendar?month=1899-12"), env))
        .status,
    ).toBe(400);
    expect(
      (await worker.fetch(new Request("http://127.0.0.1:7072/api/calendar?month=2201-01"), env))
        .status,
    ).toBe(400);
    expect(
      (
        await worker.fetch(
          new Request("http://127.0.0.1:7072/api/calendar?year=2025&month=2026-10"),
          env,
        )
      ).status,
    ).toBe(400);
    expect(
      (await worker.fetch(new Request("http://127.0.0.1:7072/api/days?until_day=2026-02-30"), env))
        .status,
    ).toBe(400);
    expect(
      (await worker.fetch(new Request("http://127.0.0.1:7072/api/days?until_day=1899-12-31"), env))
        .status,
    ).toBe(400);

    // Month scope returns 2026-10 with active cover CAL26 (ignoring higher-score missing MISS26!) and active-only availableYears
    const octRes = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/calendar?month=2026-10"),
      env,
    );
    expect(octRes.status).toBe(200);
    const octBody = (await octRes.json()) as {
      scope: string;
      year: number;
      month: string;
      availableYears: number[];
      days: Array<{
        dayKey: string;
        photoCount: number;
        triageStatus: string;
        highlights: Array<{ localId: string }>;
      }>;
    };
    expect(octBody.scope).toBe("month");
    expect(octBody.year).toBe(2026);
    expect(octBody.month).toBe("2026-10");
    expect(octBody.availableYears).toContain(2026);
    expect(octBody.availableYears).toContain(2025);
    expect(octBody.availableYears).not.toContain(2024);
    expect(octBody.availableYears).not.toContain(2023);
    expect(octBody.days.map((d) => d.dayKey)).toEqual(["2026-10-05"]);
    expect(octBody.days[0]?.photoCount).toBe(1);
    expect(octBody.days[0]?.highlights.map((h) => h.localId)).toEqual(["CAL26/L0/001"]);

    // Deleted-only 2024 and missing-only 2023 return zero days in calendar (P2-3 & R2-P2-2)
    const y24Res = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/calendar?year=2024"),
      env,
    );
    expect(y24Res.status).toBe(200);
    expect(((await y24Res.json()) as { days: unknown[] }).days).toEqual([]);
    const y23Res = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/calendar?year=2023"),
      env,
    );
    expect(y23Res.status).toBe(200);
    expect(((await y23Res.json()) as { days: unknown[] }).days).toEqual([]);

    // Year scope returns 2025 days only
    const y25Res = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/calendar?year=2025"),
      env,
    );
    expect(y25Res.status).toBe(200);
    const y25Body = (await y25Res.json()) as {
      scope: string;
      days: Array<{ dayKey: string }>;
    };
    expect(y25Body.scope).toBe("year");
    expect(y25Body.days.map((d) => d.dayKey)).toEqual(["2025-07-10"]);

    // GET /api/days?until_day=2025-12-31 excludes all 2026 days
    const untilRes = await worker.fetch(
      new Request("http://127.0.0.1:7072/api/days?until_day=2025-12-31"),
      env,
    );
    expect(untilRes.status).toBe(200);
    const untilBody = (await untilRes.json()) as { days: Array<{ dayKey: string }> };
    expect(untilBody.days.map((d) => d.dayKey)).toEqual(["2025-07-10", "2024-03-01", "2023-08-15"]);

    // Month /api/calendar returns up to 4 active highlights per day for collages, while year returns 1
    await db.batch([
      db.prepare(
        `INSERT INTO days (day_key, month_day, photo_count, sync_policy, triage_status)
         VALUES ('2026-09-12', '09-12', 5, 'thumb_only', 'done')`,
      ),
      ...[1, 2, 3, 4, 5].map((i) =>
        db
          .prepare(
            `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, capture_tz_offset, day_key, month_day, pixel_width, pixel_height, is_favorite, adjustments_state, can_delete, cloud_sync_tier, r2_thumb_key, asset_status, synced_at)
             VALUES (?, ?, ?, ?, 28800, '2026-09-12', '09-12', 4000, 3000, 0, 0, 1, 'thumb_only', ?, 'active', ?)`,
          )
          .bind(
            `COL9_${i}/L0/001`,
            `hcol9_${i}`,
            `C9_${i}.HEIC`,
            now + i * 60,
            `thumbs/2026-09-12/c${i}.jpg`,
            now,
          ),
      ),
    ]);
    const sepMonth = (await (
      await worker.fetch(new Request("http://127.0.0.1:7072/api/calendar?month=2026-09"), env)
    ).json()) as { days: Array<{ dayKey: string; highlights: Array<{ localId: string }> }> };
    expect(sepMonth.days[0]?.dayKey).toBe("2026-09-12");
    expect(sepMonth.days[0]?.highlights.length).toBe(4);

    const sepYear = (await (
      await worker.fetch(new Request("http://127.0.0.1:7072/api/calendar?year=2026"), env)
    ).json()) as { days: Array<{ dayKey: string; highlights: Array<{ localId: string }> }> };
    const sepInYear = sepYear.days.find((d) => d.dayKey === "2026-09-12");
    expect(sepInYear?.highlights.length).toBe(1);
  });
});
