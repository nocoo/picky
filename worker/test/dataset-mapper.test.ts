import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Miniflare } from "miniflare";
import * as v from "valibot";
import {
  type RawPhotoItem,
  type RawV3Photo,
  mapDatasetToIngestPlan,
  resolveRequiredManifestSnapshotAt,
} from "../../scripts/dataset-mapper.ts";
import { buildFtsMatchQuery } from "../src/fts.ts";
import worker from "../src/index.ts";
import {
  IngestBatchSchema,
  MAX_ATOMIC_STATEMENTS,
  MAX_D1_PARAM_BYTES,
  estimateIngestStatements,
  estimateMaxIngestParamBytes,
} from "../src/schemas/ingest-schema.ts";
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

beforeAll(async () => {
  mf = createTestMiniflare();
  db = await mf.getD1Database("DB");
  media = (await mf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
  await applyMigrations(db);
});

afterAll(async () => {
  await mf.dispose();
});

describe("dataset-mapper integrity, multi-batch chunking, and /api/bridge/ingest e2e", () => {
  it("resolves cluster-0 without keep/delete conflict, keeps redundant_prob null, produces stable face IDs, and falls back models honestly", async () => {
    const photos: RawPhotoItem[] = [
      {
        index: 0,
        id: "P0/L0/001",
        filename: "IMG_0000.HEIC",
        day: "2026-11-28",
        creationDate: "2026-11-28T11:58:57+08:00",
        pixelWidth: 4032,
        pixelHeight: 3024,
        faces: [{ x: 0.3, y: 0.4, w: 0.15, h: 0.2, captureQuality: 0.7 }],
        thumb512Path: "thumbs512/000.jpg",
        thumb1024Path: "thumbs1024/000.jpg",
      },
      {
        index: 3,
        id: "P3/L0/001",
        filename: "IMG_0003.PNG",
        day: "2026-11-28",
        creationDate: "2026-11-28T11:59:10+08:00",
        pixelWidth: 1170,
        pixelHeight: 2532,
        thumb512Path: "thumbs512/003.jpg",
        thumb1024Path: "thumbs1024/003.jpg",
      },
      {
        index: 4,
        id: "P4/L0/001",
        filename: "IMG_0004.HEIC",
        day: "2026-11-28",
        creationDate: "2026-11-28T11:59:28+08:00",
        pixelWidth: 4032,
        pixelHeight: 3024,
        faces: [{ x: 0.31, y: 0.41, w: 0.16, h: 0.21, captureQuality: 0.9 }],
        thumb512Path: "thumbs512/004.jpg",
        thumb1024Path: "thumbs1024/004.jpg",
      },
    ];

    const v3Photos: RawV3Photo[] = [
      {
        index: 0,
        id: "P0/L0/001",
        day: "2026-11-28",
        effective_category: "people",
        category_probs: { people: 0.985 },
        action: "delete_high",
        cluster_index: 0,
        stage1: { blur: 0.01, pflaw: 0.01, qual_score: 2.5 },
      },
      {
        index: 3,
        id: "P3/L0/001",
        day: "2026-11-28",
        effective_category: "people",
        category_probs: { people: 0.98 },
        action: "delete_high",
        cluster_index: 0,
        stage1: { blur: 0.05, pflaw: 0.7, qual_score: 1.1 },
      },
      {
        index: 4,
        id: "P4/L0/001",
        day: "2026-11-28",
        effective_category: "people",
        category_probs: { people: 0.99 },
        action: "keep",
        cluster_index: 0,
        stage1: { blur: 0.01, pflaw: 0.01, qual_score: 3.5 },
      },
    ];

    const cluster0 = {
      cluster_index: 0,
      day: "2026-11-28",
      span_sec: 31,
      photo_indices: [0, 3, 4],
      winner_index: 4,
      winner_confidence: 0.844,
      distinct_multi: 0.503,
      is_people: true,
      members_ranked: [
        { photo_index: 4, choice_prob: 0.844, rank_score: 3.5, sharp_score: 1.8, expr_score: 1.8 },
        { photo_index: 0, choice_prob: 0.148, rank_score: 2.4, sharp_score: 1.8, expr_score: 1.7 },
        { photo_index: 3, choice_prob: 0.008, rank_score: 1.1, sharp_score: 1.5, expr_score: 0.4 },
      ],
    };

    // First model returns broken JSON -> mapper MUST fall back cleanly to gpt-6.1-terra and record that exact model!
    const exp4 = {
      task_b: {
        "auto/gemini-4-neon": { status: 200, content: "{malformed-json" },
        "auto/gpt-6.1-terra": {
          status: 200,
          content: JSON.stringify({
            day_title: "妈妈和宝宝的午餐",
            day_story: "中午记录了宝宝的笑容。",
            scenes: [
              {
                title: "合影",
                photo_ids: ["P00", "P03", "P04"],
                summary: "宝宝合影",
                decision_tip: "留 P04",
              },
            ],
          }),
        },
      },
    };

    const planA = mapDatasetToIngestPlan({
      nowSec: 1735344000,
      libraryId: "TEST-LIB-DM/L0/040",
      photos,
      v3: { photos: v3Photos, clusters: [cluster0] },
      exp4,
      mediaContentHashes: {
        "thumbs512/000.jpg": "aaaa1111bbbb",
        "thumbs1024/000.jpg": "cccc2222dddd",
      },
    });

    // Reversed input order MUST yield identical face IDs!
    const planB = mapDatasetToIngestPlan({
      nowSec: 1735344000,
      libraryId: "TEST-LIB-DM/L0/040",
      photos: [...photos].reverse(),
      v3: { photos: [...v3Photos].reverse(), clusters: [cluster0] },
      exp4,
    });

    const facesA = planA.batches.flatMap(
      (b) =>
        (b.photo_faces as Array<{ id: number; photo_id: string; person_id: number | null }>) ?? [],
    );
    const facesB = planB.batches.flatMap(
      (b) =>
        (b.photo_faces as Array<{ id: number; photo_id: string; person_id: number | null }>) ?? [],
    );
    expect(facesA).toEqual(facesB);
    expect(facesA.every((f) => f.person_id === null)).toBe(true);

    // Content-addressed key for 000.jpg
    expect(planA.mediaUploads.some((u) => u.key.includes("-aaaa1111bbbb.jpg"))).toBe(true);

    // Ingest every batch cleanly into D1
    for (const batch of planA.batches) {
      expect(v.safeParse(IngestBatchSchema, batch).success).toBe(true);
      const res = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(batch),
        }),
        makeEnv(),
      );
      expect(res.status).toBe(200);
    }

    // Verify ZERO conflict on cluster member P0 (delete_high -> recommended_keep=0 AND stage_delete)
    // and content-stable cluster ID (not unstable global cluster-0)
    const clusterRow = await db
      .prepare("SELECT id FROM burst_clusters WHERE day_key = '2026-11-28'")
      .first<{ id: string }>();
    expect(clusterRow?.id).toMatch(/^cluster-2026-11-28-[0-9a-f]{12}$/);
    const stableClusterId = clusterRow?.id ?? "";

    const p0Member = await db
      .prepare(
        "SELECT recommended_keep, redundant_prob FROM burst_cluster_members WHERE cluster_id = ? AND photo_id = 'P0/L0/001'",
      )
      .bind(stableClusterId)
      .first<{ recommended_keep: number; redundant_prob: number | null }>();
    expect(p0Member?.recommended_keep).toBe(0);
    expect(p0Member?.redundant_prob).toBeNull();

    const p0Decision = await db
      .prepare("SELECT decision FROM triage_decisions WHERE photo_id = 'P0/L0/001'")
      .first<{ decision: string }>();
    expect(p0Decision?.decision).toBe("stage_delete");

    const p4Member = await db
      .prepare(
        "SELECT recommended_keep FROM burst_cluster_members WHERE cluster_id = ? AND photo_id = 'P4/L0/001'",
      )
      .bind(stableClusterId)
      .first<{ recommended_keep: number }>();
    expect(p4Member?.recommended_keep).toBe(1);

    // Verify accurate PNG UTI and non-speculative nulls
    const p3Photo = await db
      .prepare("SELECT uti, orig_bytes, place_label FROM photos WHERE local_id = 'P3/L0/001'")
      .first<{ uti: string | null; orig_bytes: number | null; place_label: string | null }>();
    expect(p3Photo?.uti).toBe("public.png");
    expect(p3Photo?.orig_bytes).toBeNull();
    expect(p3Photo?.place_label).toBeNull();

    // Verify model fallback recorded actual winning model 'auto/gpt-6.1-terra'
    const dayRow = await db
      .prepare("SELECT story_model, story_title FROM days WHERE day_key = '2026-11-28'")
      .first<{ story_model: string; story_title: string }>();
    expect(dayRow?.story_model).toBe("auto/gpt-6.1-terra");
    expect(dayRow?.story_title).toBe("{{p:2}}和{{p:1}}的午餐");

    // Verify FTS5 indexes rendered role placeholder "孩子"
    const hits = await db
      .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
      .bind(buildFtsMatchQuery("孩子"))
      .all<{ photo_id: string }>();
    expect(hits.results.some((r) => r.photo_id === "P4/L0/001")).toBe(true);
  });

  it("chunks >200 photos and >500 faces into schema-valid FK-ordered atomic batches and rejects mismatched inputs", async () => {
    const photos: RawPhotoItem[] = Array.from({ length: 205 }, (_, i) => ({
      index: i,
      id: `BIG-${i}/L0/001`,
      filename: `BIG_${i}.JPG`,
      day: "2026-12-20",
      creationDate: `2026-12-20T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}+08:00`,
      pixelWidth: 2000,
      pixelHeight: 1500,
      faces: [
        { x: 0.1, y: 0.1, w: 0.1, h: 0.1 },
        { x: 0.4, y: 0.1, w: 0.1, h: 0.1 },
        { x: 0.7, y: 0.1, w: 0.1, h: 0.1 },
      ], // 205 * 3 = 615 faces (> 500!)
    }));
    const v3Photos: RawV3Photo[] = photos.map((p) => ({
      index: p.index,
      id: p.id,
      day: p.day,
      effective_category: "scenery_life",
      category_probs: { scenery_life: 0.9 },
      action: "keep",
      stage1: { blur: 0.02, qual_score: 2.5 },
    }));

    const plan = mapDatasetToIngestPlan({
      libraryId: "TEST-LIB-DM/L0/040",
      photos,
      v3: { photos: v3Photos, clusters: [] },
      defaultPolicy: "none",
    });
    expect(plan.batches.length).toBeGreaterThan(5);
    for (const batch of plan.batches) {
      expect(v.safeParse(IngestBatchSchema, batch).success).toBe(true);
      const res = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(batch),
        }),
        makeEnv(),
      );
      expect(res.status).toBe(200);
    }

    const totalBig = await db
      .prepare("SELECT COUNT(*) AS cnt FROM photos WHERE day_key = '2026-12-20'")
      .first<{ cnt: number }>();
    expect(totalBig?.cnt).toBe(205);

    const totalBigFaces = await db
      .prepare("SELECT COUNT(*) AS cnt FROM photo_faces WHERE photo_id LIKE 'BIG-%'")
      .first<{ cnt: number }>();
    expect(totalBigFaces?.cnt).toBe(615);

    // Missing V3 entry must throw loudly instead of silently skipping
    expect(() =>
      mapDatasetToIngestPlan({
        photos: photos.slice(0, 2),
        v3: { photos: v3Photos.slice(0, 1), clusters: [] },
      }),
    ).toThrow(/count mismatch|Missing v3 analysis/);

    // Extra V3 photo must throw loudly
    expect(() =>
      mapDatasetToIngestPlan({
        photos: photos.slice(0, 1),
        v3: { photos: v3Photos.slice(0, 2), clusters: [] },
      }),
    ).toThrow(/count mismatch/);

    // Duplicate local_id across two different indices must throw loudly
    const dupIdPhotos = [photos[0]!, { ...photos[1]!, id: photos[0]!.id }];
    const dupIdV3 = [v3Photos[0]!, { ...v3Photos[1]!, id: photos[0]!.id }];
    expect(() =>
      mapDatasetToIngestPlan({
        photos: dupIdPhotos,
        v3: { photos: dupIdV3, clusters: [] },
      }),
    ).toThrow(/Duplicate photo local_id/);

    // Invalid winner_index and mismatched members_ranked must throw loudly
    expect(() =>
      mapDatasetToIngestPlan({
        photos: photos.slice(0, 2),
        v3: {
          photos: v3Photos.slice(0, 2),
          clusters: [
            {
              cluster_index: 0,
              day: "2026-12-20",
              span_sec: 10,
              photo_indices: [0, 1],
              winner_index: 99,
              members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
            },
          ],
        },
      }),
    ).toThrow(/winner_index/);

    expect(() =>
      mapDatasetToIngestPlan({
        photos: photos.slice(0, 2),
        v3: {
          photos: v3Photos.slice(0, 2),
          clusters: [
            {
              cluster_index: 0,
              day: "2026-12-20",
              span_sec: 10,
              photo_indices: [0, 1],
              winner_index: 0,
              members_ranked: [{ photo_index: 0 }],
            },
          ],
        },
      }),
    ).toThrow(/members_ranked/);

    // Mismatched ID at same index must throw loudly
    const wrongV3Photo = { ...v3Photos[0]!, id: "WRONG-ID" };
    expect(() =>
      mapDatasetToIngestPlan({
        photos: [photos[0]!],
        v3: { photos: [wrongV3Photo], clusters: [] },
      }),
    ).toThrow(/Photo ID mismatch/);
  }, 30_000);

  it("packs a 499-photo single scene strictly within 500 SQL statements via replace+append and reconciles vanished scenes", async () => {
    const baseTs = Date.parse("2026-12-22T10:00:00+08:00");
    const photos: RawPhotoItem[] = Array.from({ length: 499 }, (_, i) => ({
      index: i,
      id: `MEGA-${i}/L0/001`,
      filename: `MEGA_${i}.JPG`,
      day: "2026-12-22",
      creationDate: new Date(baseTs + i * 1000).toISOString(),
      pixelWidth: 1000,
      pixelHeight: 1000,
    }));
    const v3Photos: RawV3Photo[] = photos.map((p) => ({
      index: p.index,
      id: p.id,
      day: p.day,
      effective_category: "scenery_life",
      category_probs: { scenery_life: 0.9 },
      action: "keep",
      stage1: { blur: 0.01, qual_score: 2.8 },
    }));

    // Empty Task A array in first model falls back to second model; tags-only entry stays rule-fallback for caption_model
    const plan = mapDatasetToIngestPlan({
      libraryId: "TEST-LIB-DM/L0/040",
      photos,
      v3: { photos: v3Photos, clusters: [] },
      exp4: {
        task_a: {
          "auto/gemini-4-neon": { status: 200, content: "[]" },
          "auto/gpt-6.1-terra": {
            status: 200,
            content: JSON.stringify([{ id: "P00", tags: ["海边"] }]),
          },
        },
      },
      defaultPolicy: "none",
    });

    for (const batch of plan.batches) {
      const check = v.safeParse(IngestBatchSchema, batch);
      expect(check.success).toBe(true);
      if (check.success) {
        expect(estimateIngestStatements(check.output)).toBeLessThanOrEqual(MAX_ATOMIC_STATEMENTS);
      }
      const res = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(batch),
        }),
        makeEnv(),
      );
      expect(res.status).toBe(200);
    }

    const sceneMemberCount = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM scene_photos sp JOIN scenes s ON s.id = sp.scene_id WHERE s.day_key = '2026-12-22'",
      )
      .first<{ cnt: number }>();
    expect(sceneMemberCount?.cnt).toBe(499);

    // Tags-only fallback entry must keep caption_model = 'rule-fallback'
    const ai0 = await db
      .prepare(
        "SELECT caption_model, scene_tags_json FROM photo_ai_analysis WHERE photo_id = 'MEGA-0/L0/001'",
      )
      .first<{ caption_model: string; scene_tags_json: string }>();
    expect(ai0?.caption_model).toBe("rule-fallback");
    expect(ai0?.scene_tags_json).toContain("海边");
  }, 30_000);

  it("handles 40/79/205 ALL-hd_preview photos under statement budget, reconciles 122->121 faces on 1 photo, and rejects duplicate/cross-day/overlapping clusters", async () => {
    for (const count of [40, 79, 205]) {
      const ps: RawPhotoItem[] = Array.from({ length: count }, (_, i) => ({
        index: i,
        id: `HD-${count}-${i}/L0/001`,
        filename: `HD_${i}.HEIC`,
        day: "2026-12-23",
        creationDate: `2026-12-23T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}+08:00`,
        pixelWidth: 4032,
        pixelHeight: 3024,
        thumb512Path: `thumbs512/${i}.jpg`,
        thumb1024Path: `thumbs1024/${i}.jpg`,
      }));
      const vs: RawV3Photo[] = ps.map((p) => ({
        index: p.index,
        id: p.id,
        day: p.day,
        effective_category: "people",
        category_probs: { people: 0.99 },
        action: "keep",
        stage1: { blur: 0.01, qual_score: 3.0 },
      }));
      const plan = mapDatasetToIngestPlan({
        libraryId: "TEST-LIB-DM/L0/040",
        photos: ps,
        v3: { photos: vs, clusters: [] },
        defaultPolicy: "hd_preview",
      });
      for (const batch of plan.batches) {
        const parsed = v.safeParse(IngestBatchSchema, batch);
        expect(parsed.success).toBe(true);
        if (parsed.success) {
          expect(estimateIngestStatements(parsed.output)).toBeLessThanOrEqual(
            MAX_ATOMIC_STATEMENTS,
          );
        }
        if (count === 79) {
          const res = await worker.fetch(
            new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
              method: "POST",
              headers: {
                "x-picky-bridge-key": "test-bridge-key",
                "content-type": "application/json",
              },
              body: JSON.stringify(batch),
            }),
            makeEnv(),
          );
          expect(res.status).toBe(200);
        }
      }
    }

    const makeFaces = (n: number) =>
      Array.from({ length: n }, (_, i) => ({
        x: (i % 10) * 0.08,
        y: Math.floor(i / 10) * 0.05,
        w: 0.04,
        h: 0.04,
      }));
    const baseV3: RawV3Photo = {
      index: 0,
      id: "CROWD/L0/001",
      day: "2026-12-24",
      effective_category: "people",
      category_probs: { people: 0.99 },
      action: "keep",
      stage1: { blur: 0.01, qual_score: 3.0 },
    };
    for (const faceCount of [122, 121]) {
      const plan = mapDatasetToIngestPlan({
        libraryId: "TEST-LIB-DM/L0/040",
        photos: [
          {
            index: 0,
            id: "CROWD/L0/001",
            filename: "CROWD.JPG",
            day: "2026-12-24",
            creationDate: "2026-12-24T12:00:00+08:00",
            pixelWidth: 4000,
            pixelHeight: 3000,
            faces: makeFaces(faceCount),
          },
        ],
        v3: { photos: [baseV3], clusters: [] },
        defaultPolicy: "none",
      });
      for (const batch of plan.batches) {
        const res = await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
            method: "POST",
            headers: {
              "x-picky-bridge-key": "test-bridge-key",
              "content-type": "application/json",
            },
            body: JSON.stringify(batch),
          }),
          makeEnv(),
        );
        expect(res.status).toBe(200);
      }
    }
    const remainingFaces = await db
      .prepare("SELECT COUNT(*) AS cnt FROM photo_faces WHERE photo_id = 'CROWD/L0/001'")
      .first<{ cnt: number }>();
    expect(remainingFaces?.cnt).toBe(121);

    const p0: RawPhotoItem = {
      index: 0,
      id: "C0/L0/001",
      filename: "C0.JPG",
      day: "2026-12-24",
      creationDate: "2026-12-24T12:00:00+08:00",
      pixelWidth: 1000,
      pixelHeight: 1000,
    };
    const p1: RawPhotoItem = {
      index: 1,
      id: "C1/L0/001",
      filename: "C1.JPG",
      day: "2026-12-25",
      creationDate: "2026-12-25T12:00:00+08:00",
      pixelWidth: 1000,
      pixelHeight: 1000,
    };
    const v0: RawV3Photo = {
      index: 0,
      id: p0.id,
      day: p0.day,
      effective_category: "people",
      category_probs: { people: 0.9 },
      action: "keep",
      stage1: { blur: 0.01, qual_score: 2.5 },
    };
    const v1: RawV3Photo = {
      index: 1,
      id: p1.id,
      day: p1.day,
      effective_category: "people",
      category_probs: { people: 0.9 },
      action: "keep",
      stage1: { blur: 0.01, qual_score: 2.5 },
    };

    expect(() =>
      mapDatasetToIngestPlan({
        photos: [p0, p1],
        v3: {
          photos: [v0, v1],
          clusters: [
            {
              cluster_index: 0,
              day: "2026-12-24",
              span_sec: 1,
              photo_indices: [0],
              winner_index: 0,
              members_ranked: [{ photo_index: 0 }],
            },
            {
              cluster_index: 0,
              day: "2026-12-25",
              span_sec: 1,
              photo_indices: [1],
              winner_index: 1,
              members_ranked: [{ photo_index: 1 }],
            },
          ],
        },
      }),
    ).toThrow(/Duplicate cluster_index/);

    expect(() =>
      mapDatasetToIngestPlan({
        photos: [p0, p1],
        v3: {
          photos: [v0, v1],
          clusters: [
            {
              cluster_index: 0,
              day: "2026-12-24",
              span_sec: 1,
              photo_indices: [0, 1],
              winner_index: 0,
              members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
            },
          ],
        },
      }),
    ).toThrow(/mismatches member/);

    expect(() =>
      mapDatasetToIngestPlan({
        photos: [p0, { ...p1, day: "2026-12-24" }],
        v3: {
          photos: [v0, { ...v1, day: "2026-12-24" }],
          clusters: [
            {
              cluster_index: 0,
              day: "2026-12-24",
              span_sec: 1,
              photo_indices: [0],
              winner_index: 0,
              members_ranked: [{ photo_index: 0 }],
            },
            {
              cluster_index: 1,
              day: "2026-12-24",
              span_sec: 1,
              photo_indices: [0, 1],
              winner_index: 1,
              members_ranked: [{ photo_index: 1 }, { photo_index: 0 }],
            },
          ],
        },
      }),
    ).toThrow(/assigned to multiple burst clusters/);
  }, 30_000);

  it("Round 6/7 P2-1 + P2-3 + P1-1 + P1-2: partitions >200-member cluster alongside normal cluster 1 without index collision, derives deterministic snapshotAt (never wall-clock Date.now), attaches library_id, and ingests 204 photos cleanly", async () => {
    const rawPhotos = Array.from({ length: 204 }, (_, i) => ({
      index: i,
      id: `MAP201-${String(i).padStart(3, "0")}/L0/001`,
      filename: `IMG_${i}.HEIC`,
      day: "2026-12-27",
      creationDate: `2026-12-27T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z`,
      pixelWidth: 4000,
      pixelHeight: 3000,
    }));
    const v3Photos = rawPhotos.map((p) => ({
      index: p.index,
      id: p.id,
      day: p.day,
      effective_category: "scenery_life",
      category_probs: { scenery_life: 0.9 },
      stage1: { blur: 0.02, qual_score: 2.5 },
      action: p.index === 0 || p.index === 201 ? "keep" : "review",
    }));
    const cluster0Indices = rawPhotos.slice(0, 201).map((p) => p.index);
    const cluster1Indices = rawPhotos.slice(201, 204).map((p) => p.index);
    const mapperInput = {
      photos: rawPhotos,
      v3: {
        photos: v3Photos,
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-27",
            span_sec: 201,
            photo_indices: cluster0Indices,
            winner_index: 0,
            members_ranked: cluster0Indices.map((idx) => ({ photo_index: idx })),
          },
          // P2-1: Normal cluster_index: 1 alongside oversized cluster_index: 0 (201 members)
          // previously collided on `0 * 1000 + 1 === 1`!
          {
            cluster_index: 1,
            day: "2026-12-27",
            span_sec: 3,
            photo_indices: cluster1Indices,
            winner_index: 201,
            members_ranked: cluster1Indices.map((idx) => ({ photo_index: idx })),
          },
        ],
      },
      defaultPolicy: "none" as const,
      deviceId: "mac-mapper-201",
      libraryId: "LIB-MAPPER-201/L0/040",
    };

    // P1-2: Without explicit nowSec, photos.synced_at MUST be deterministic (derived from photo
    // creationDate, NEVER changing wall-clock Date.now()!)
    const plan = mapDatasetToIngestPlan(mapperInput);
    const planRepeat = mapDatasetToIngestPlan(mapperInput);
    const firstPhotoSyncedAt = ((plan.batches.find((b) => Array.isArray(b.photos))
      ?.photos as Array<{ synced_at: number }>) ?? [])[0]?.synced_at;
    const repeatPhotoSyncedAt = ((planRepeat.batches.find((b) => Array.isArray(b.photos))
      ?.photos as Array<{
      synced_at: number;
    }>) ?? [])[0]?.synced_at;
    expect(firstPhotoSyncedAt).toBe(repeatPhotoSyncedAt);
    expect(firstPhotoSyncedAt).toBe(Math.floor(Date.parse("2026-12-27T10:03:23Z") / 1000));

    // Every photo batch carries explicit library_id, every batch fits within MAX_ATOMIC_STATEMENTS!
    const photoBatches = plan.batches.filter(
      (b) => Array.isArray(b.photos) && (b.photos as unknown[]).length > 0,
    );
    expect(photoBatches.length).toBeGreaterThan(0);
    for (const pb of photoBatches) {
      expect(pb.library_id).toBe("LIB-MAPPER-201/L0/040");
    }
    for (const batch of plan.batches) {
      const parsed = v.safeParse(IngestBatchSchema, batch);
      expect(parsed.success).toBe(true);
      if (parsed.success) {
        expect(estimateIngestStatements(parsed.output)).toBeLessThanOrEqual(MAX_ATOMIC_STATEMENTS);
      }
      const res = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(batch),
        }),
        makeEnv(),
      );
      expect(res.status).toBe(200);
    }

    const clustersRes = await db
      .prepare(
        `SELECT bc.id, COUNT(m.photo_id) AS cnt
         FROM burst_clusters bc
         JOIN burst_cluster_members m ON m.cluster_id = bc.id
         WHERE bc.day_key = '2026-12-27'
         GROUP BY bc.id
         ORDER BY cnt DESC`,
      )
      .all<{ id: string; cnt: number }>();
    // 3 distinct non-colliding clusters: [200, 3, 1] totaling all 204 photos!
    expect(clustersRes.results.map((r) => r.cnt)).toEqual([200, 3, 1]);
    const ownedRes = await db
      .prepare(
        "SELECT COUNT(*) AS cnt FROM photo_source_libraries WHERE library_id = 'LIB-MAPPER-201/L0/040'",
      )
      .first<{ cnt: number }>();
    expect(ownedRes?.cnt).toBe(204);
  }, 30_000);

  it("Round 8 P1-1 + P2-2: replaying an older static dataset never strips newer document protection or AI decision, and explicit snapshotAt cleanly restores/upgrades historical photos", async () => {
    const env = makeEnv();
    const ingestAll = async (batches: Record<string, unknown>[]) => {
      for (const batch of batches) {
        const res = await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
            method: "POST",
            headers: {
              "x-picky-bridge-key": "test-bridge-key",
              "content-type": "application/json",
            },
            body: JSON.stringify(batch),
          }),
          env,
        );
        expect(res.status).toBe(200);
      }
    };

    // P2-2: resolveRequiredManifestSnapshotAt fails closed when missing/invalid and accepts explicit env or manifest
    expect(() => resolveRequiredManifestSnapshotAt({ manifestPath: "/tmp/manifest.json" })).toThrow(
      /Missing persistent dataset snapshotAt/,
    );
    expect(() =>
      resolveRequiredManifestSnapshotAt({
        envSnapshotAt: "-10",
        manifestPath: "/tmp/manifest.json",
      }),
    ).toThrow(/Invalid PICKY_SNAPSHOT_AT/);
    expect(
      resolveRequiredManifestSnapshotAt({
        manifestSnapshotAt: 1797900000,
        manifestPath: "/tmp/manifest.json",
      }),
    ).toBe(1797900000);
    expect(
      resolveRequiredManifestSnapshotAt({
        envSnapshotAt: "1797900123",
        manifestSnapshotAt: 1797900000,
        manifestPath: "/tmp/manifest.json",
      }),
    ).toBe(1797900123);

    const historicalPhoto: RawPhotoItem = {
      index: 0,
      id: "R8-DOC/L0/001",
      filename: "IMG_CONTRACT.HEIC",
      day: "2024-03-10",
      creationDate: "2024-03-10T09:00:00Z",
      pixelWidth: 4032,
      pixelHeight: 3024,
    };

    // 1. Newer analysis (snapshotAt = 1798000000) classifies R8-DOC/L0/001 as 'document' (ONLY protection!)
    const newerDocPlan = mapDatasetToIngestPlan({
      photos: [historicalPhoto],
      v3: {
        photos: [
          {
            index: 0,
            id: historicalPhoto.id,
            day: historicalPhoto.day,
            effective_category: "document",
            category_probs: { document: 0.98 },
            stage1: { blur: 0.01, qual_score: 2.9 },
            action: "keep",
          },
        ],
        clusters: [],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R8-DOC/L0/040",
      snapshotAt: 1798000000,
    });
    await ingestAll(newerDocPlan.batches);

    // 2. Older historical dataset (snapshotAt = 1797000000) misclassified it as scenery_life + delete_high!
    // Replaying that older export MUST NOT stamp wall-clock triage_at/decided_at and MUST NOT strip
    // document protection or flip triage_decisions to stage_delete!
    const olderReplayPlan = mapDatasetToIngestPlan({
      photos: [historicalPhoto],
      v3: {
        photos: [
          {
            index: 0,
            id: historicalPhoto.id,
            day: historicalPhoto.day,
            effective_category: "scenery_life",
            category_probs: { scenery_life: 0.92 },
            stage1: { blur: 0.9, qual_score: 0.4 },
            action: "delete_high",
          },
        ],
        clusters: [],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R8-DOC/L0/040",
      snapshotAt: 1797000000,
    });
    // Verify dataset-mapper stamped historical snapshotAt onto BOTH ai_analysis.triage_at & decisions.decided_at!
    const replayPhotoBatch = olderReplayPlan.batches.find((b) => Array.isArray(b.photos)) as {
      photo_ai_analysis: Array<{ triage_at: number; captioned_at: number }>;
      triage_decisions: Array<{ decided_at: number }>;
    };
    expect(replayPhotoBatch.photo_ai_analysis[0]?.triage_at).toBe(1797000000);
    expect(replayPhotoBatch.photo_ai_analysis[0]?.captioned_at).toBe(1797000000);
    expect(replayPhotoBatch.triage_decisions[0]?.decided_at).toBe(1797000000);

    await ingestAll(olderReplayPlan.batches);

    const afterReplay = await db
      .prepare(
        `SELECT p.synced_at, ai.effective_category, ai.triage_at, td.decision
         FROM photos p
         JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
         JOIN triage_decisions td ON td.photo_id = p.local_id
         WHERE p.local_id = 'R8-DOC/L0/001'`,
      )
      .first<{
        synced_at: number;
        effective_category: string;
        triage_at: number;
        decision: string;
      }>();
    expect(afterReplay?.synced_at).toBe(1798000000);
    expect(afterReplay?.effective_category).toBe("document");
    expect(afterReplay?.triage_at).toBe(1798000000);
    expect(afterReplay?.decision).toBe("keep");
    // End-to-end proof: document protection remains enforced and blocks staging for deletion!
    const stageBlocked = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/triage/decisions", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          decisions: [{ photo_id: "R8-DOC/L0/001", decision: "stage_delete", expected_version: 2 }],
        }),
      }),
      env,
    );
    expect(stageBlocked.status).toBe(409);
    expect(((await stageBlocked.json()) as { error: { code: string } }).error.code).toBe(
      "PROTECTED_PHOTO",
    );

    // 3. P2-2 upgrade/restore scenario: historical 2024 photo previously synced at wall-clock 1798000000
    // and marked deleted at 1798000500 -> re-exported with explicit snapshotAt = 1798001000 & isFavorite=true
    // MUST restore active and persist updated favorite protection despite 2024 creationDate!
    await db
      .prepare("UPDATE photos SET asset_status = 'deleted' WHERE local_id = 'R8-DOC/L0/001'")
      .run();
    await db
      .prepare(
        `INSERT INTO photo_safety_state (photo_id, explicit_protected, deleted_at, updated_at)
         VALUES ('R8-DOC/L0/001', 0, 1798000500, 1798000500)
         ON CONFLICT(photo_id) DO UPDATE SET deleted_at = 1798000500, updated_at = 1798000500`,
      )
      .run();

    const restoreExportPlan = mapDatasetToIngestPlan({
      photos: [{ ...historicalPhoto, isFavorite: true }],
      v3: {
        photos: [
          {
            index: 0,
            id: historicalPhoto.id,
            day: historicalPhoto.day,
            effective_category: "document",
            category_probs: { document: 0.99 },
            stage1: { blur: 0.01, qual_score: 3.0 },
            action: "keep",
          },
        ],
        clusters: [],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R8-DOC/L0/040",
      snapshotAt: 1798001000,
    });
    await ingestAll(restoreExportPlan.batches);

    const afterRestore = await db
      .prepare(
        "SELECT asset_status, is_favorite, synced_at FROM photos WHERE local_id = 'R8-DOC/L0/001'",
      )
      .first<{ asset_status: string; is_favorite: number; synced_at: number }>();
    expect(afterRestore?.asset_status).toBe("active");
    expect(afterRestore?.is_favorite).toBe(1);
    expect(afterRestore?.synced_at).toBe(1798001000);
  }, 30_000);

  it("Round 9 P1-2: dual libraries syncing the same day preserve each other's scenes and resolved burst clusters across day-level reconcile and block cross-library scene/cluster overwrites", async () => {
    const env = makeEnv();
    const ingestAll = async (batches: Record<string, unknown>[]) => {
      for (const batch of batches) {
        const res = await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
            method: "POST",
            headers: {
              "x-picky-bridge-key": "test-bridge-key",
              "content-type": "application/json",
            },
            body: JSON.stringify(batch),
          }),
          env,
        );
        expect(res.status).toBe(200);
      }
    };

    const libAPhotos: RawPhotoItem[] = [
      {
        index: 0,
        id: "DUAL-A1/L0/001",
        filename: "IMG_A1.HEIC",
        day: "2026-12-28",
        creationDate: "2026-12-28T10:00:00Z",
        pixelWidth: 4000,
        pixelHeight: 3000,
        isFavorite: false,
        hasAdjustments: false,
      },
      {
        index: 1,
        id: "DUAL-A2/L0/001",
        filename: "IMG_A2.HEIC",
        day: "2026-12-28",
        creationDate: "2026-12-28T10:00:02Z",
        pixelWidth: 4000,
        pixelHeight: 3000,
        isFavorite: false,
        hasAdjustments: false,
      },
    ];
    const planA = mapDatasetToIngestPlan({
      photos: libAPhotos,
      v3: {
        photos: libAPhotos.map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "people",
          category_probs: { people: 0.95 },
          stage1: { blur: 0.01, qual_score: 3.0 - idx * 0.2 },
          action: idx === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-28",
            span_sec: 2,
            photo_indices: [0, 1],
            winner_index: 0,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-DUAL-A/L0/040",
      snapshotAt: 1798500000,
    });
    await ingestAll(planA.batches);

    const clusterARow = await db
      .prepare("SELECT id FROM burst_clusters WHERE day_key = '2026-12-28'")
      .first<{ id: string }>();
    const sceneARow = await db
      .prepare("SELECT id FROM scenes WHERE day_key = '2026-12-28'")
      .first<{ id: string }>();
    expect(clusterARow?.id).toBeTruthy();
    expect(sceneARow?.id).toBeTruthy();

    // User resolves Library A's burst cluster in the Darkroom!
    const resolveRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/triage/decisions", {
        method: "POST",
        headers: {
          "cf-connecting-ip": "127.0.0.1",
          origin: "https://picky.dev.hexly.ai",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          cluster_id: clusterARow?.id,
          cluster_status: "resolved",
          decisions: [
            { photo_id: "DUAL-A1/L0/001", decision: "keep", expected_version: 2 },
            { photo_id: "DUAL-A2/L0/001", decision: "stage_delete", expected_version: 2 },
          ],
        }),
      }),
      env,
    );
    expect(resolveRes.status).toBe(200);

    // Now Library B syncs its OWN dataset for the EXACT SAME DAY (2026-12-28), including its own
    // scene, burst cluster, and final day-level reconcile batch (listing ONLY Library B's IDs)!
    const libBPhotos: RawPhotoItem[] = [
      {
        index: 0,
        id: "DUAL-B1/L0/001",
        filename: "IMG_B1.HEIC",
        day: "2026-12-28",
        creationDate: "2026-12-28T11:00:00Z",
        pixelWidth: 4000,
        pixelHeight: 3000,
      },
      {
        index: 1,
        id: "DUAL-B2/L0/001",
        filename: "IMG_B2.HEIC",
        day: "2026-12-28",
        creationDate: "2026-12-28T11:00:02Z",
        pixelWidth: 4000,
        pixelHeight: 3000,
      },
    ];
    const planB = mapDatasetToIngestPlan({
      photos: libBPhotos,
      v3: {
        photos: libBPhotos.map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "food",
          category_probs: { food: 0.96 },
          stage1: { blur: 0.02, qual_score: 2.8 - idx * 0.2 },
          action: idx === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-28",
            span_sec: 2,
            photo_indices: [0, 1],
            winner_index: 0,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-DUAL-B/L0/040",
      snapshotAt: 1798500100,
    });
    await ingestAll(planB.batches);

    // BOTH libraries' scenes and burst clusters MUST coexist intact, and Library A's resolved cluster
    // and members MUST remain completely untouched!
    const allScenes = await db
      .prepare("SELECT id, photo_count FROM scenes WHERE day_key = '2026-12-28' ORDER BY id ASC")
      .all<{ id: string; photo_count: number }>();
    expect(allScenes.results.length).toBe(2);
    expect(allScenes.results.map((s) => s.id)).toContain(sceneARow?.id ?? "");

    const allClusters = await db
      .prepare(
        `SELECT bc.id, bc.cluster_status, COUNT(m.photo_id) AS member_cnt
         FROM burst_clusters bc
         JOIN burst_cluster_members m ON m.cluster_id = bc.id
         WHERE bc.day_key = '2026-12-28'
         GROUP BY bc.id`,
      )
      .all<{ id: string; cluster_status: string; member_cnt: number }>();
    expect(allClusters.results.length).toBe(2);
    const preservedA = allClusters.results.find((c) => c.id === clusterARow?.id);
    expect(preservedA).toEqual({
      id: clusterARow?.id ?? "",
      cluster_status: "resolved",
      member_cnt: 2,
    });

    // Direct cross-library overwrite of Library A's scene or cluster ID MUST reject 409 LIBRARY_MISMATCH!
    const hijackSceneRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          library_id: "LIB-DUAL-B/L0/040",
          snapshot_at: 2000,
          scenes: [
            {
              id: sceneARow?.id,
              day_key: "2026-12-28",
              seq_index: 0,
              start_ts: 1798500100,
              end_ts: 1798500102,
              scene_title: "Hijacked",
              cover_photo_id: "DUAL-B1/L0/001",
              photo_count: 1,
              photo_ids: ["DUAL-B1/L0/001"],
            },
          ],
        }),
      }),
      env,
    );
    expect(hijackSceneRes.status).toBe(409);
    expect(((await hijackSceneRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );

    const hijackClusterRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          library_id: "LIB-DUAL-B/L0/040",
          burst_clusters: [
            {
              id: clusterARow?.id,
              day_key: "2026-12-28",
              kind: "food_burst",
              start_ts: 1798500100,
              span_sec: 2,
              photo_count: 1,
              recommended_keep_count: 1,
              winner_photo_id: "DUAL-B1/L0/001",
              updated_at: 1798500200,
              members: [{ photo_id: "DUAL-B1/L0/001", rank_order: 1, recommended_keep: 1 }],
            },
          ],
        }),
      }),
      env,
    );
    expect(hijackClusterRes.status).toBe(409);
    expect(((await hijackClusterRes.json()) as { error: { code: string } }).error.code).toBe(
      "LIBRARY_MISMATCH",
    );
  }, 30_000);

  it("Round 10 P1-1 + P2-1: replaying an older historical dataset cannot delete newer scenes/resolved clusters or recreate obsolete clusters, and 0011-upgraded resync preserves prior resolved cluster IDs", async () => {
    const env = makeEnv();
    const ingestAll = async (batches: Record<string, unknown>[]) => {
      for (const batch of batches) {
        const res = await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
            method: "POST",
            headers: {
              "x-picky-bridge-key": "test-bridge-key",
              "content-type": "application/json",
            },
            body: JSON.stringify(batch),
          }),
          env,
        );
        expect(res.status).toBe(200);
      }
    };

    const p0: RawPhotoItem = {
      index: 0,
      id: "R10-A1/L0/001",
      filename: "A1.HEIC",
      day: "2026-12-21",
      creationDate: "2026-12-21T09:00:00Z",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const p1: RawPhotoItem = {
      index: 1,
      id: "R10-A2/L0/001",
      filename: "A2.HEIC",
      day: "2026-12-21",
      creationDate: "2026-12-21T09:00:02Z",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const p2: RawPhotoItem = {
      index: 2,
      id: "R10-B1/L0/001",
      filename: "B1.HEIC",
      day: "2026-12-21",
      creationDate: "2026-12-21T12:00:00Z",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const p3: RawPhotoItem = {
      index: 3,
      id: "R10-B2/L0/001",
      filename: "B2.HEIC",
      day: "2026-12-21",
      creationDate: "2026-12-21T12:00:02Z",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };

    // P2-1: Pre-0011 cluster ID created without libraryId (simulated via direct pre-upgrade DB seed)
    // and resolved -> upgraded resync WITH libraryId MUST keep exact same cluster ID & resolved status!
    const preUpgradePlan = mapDatasetToIngestPlan({
      photos: [p0, p1],
      v3: {
        photos: [p0, p1].map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "people",
          category_probs: { people: 0.95 },
          stage1: { blur: 0.01, qual_score: 3.0 - idx * 0.2 },
          action: idx === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-21",
            span_sec: 2,
            photo_indices: [0, 1],
            winner_index: 0,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R10/L0/040",
      snapshotAt: 1798600500,
    });
    await ingestAll(preUpgradePlan.batches);
    const clusterAId = (
      await db
        .prepare("SELECT id FROM burst_clusters WHERE day_key = '2026-12-21'")
        .first<{ id: string }>()
    )?.id;
    expect(clusterAId).toBeTruthy();

    // Resolve cluster A and simulate 0011 ownership backfill
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/triage/decisions", {
            method: "POST",
            headers: {
              "cf-connecting-ip": "127.0.0.1",
              origin: "https://picky.dev.hexly.ai",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              cluster_id: clusterAId,
              cluster_status: "resolved",
              decisions: [
                { photo_id: p0.id, decision: "keep", expected_version: 2 },
                { photo_id: p1.id, decision: "stage_delete", expected_version: 2 },
              ],
            }),
          }),
          env,
        )
      ).status,
    ).toBe(200);
    await db.batch([
      db.prepare(
        "INSERT OR IGNORE INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES ('R10-A1/L0/001', 'LIB-R10/L0/040', 1798600500), ('R10-A2/L0/001', 'LIB-R10/L0/040', 1798600500)",
      ),
      db
        .prepare(
          "INSERT OR IGNORE INTO cluster_source_libraries (cluster_id, library_id, updated_at) VALUES (?, 'LIB-R10/L0/040', 1798600500)",
        )
        .bind(clusterAId),
      db.prepare(
        "INSERT OR IGNORE INTO scene_source_libraries (scene_id, library_id, updated_at) SELECT id, 'LIB-R10/L0/040', 1798600500 FROM scenes WHERE day_key = '2026-12-21'",
      ),
    ]);

    // T=2000 newer export WITH libraryId has BOTH Cluster A (same members) and new Cluster B + 2 scenes!
    const newerPlan = mapDatasetToIngestPlan({
      photos: [p0, p1, p2, p3],
      v3: {
        photos: [p0, p1, p2, p3].map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: idx < 2 ? "people" : "food",
          category_probs: (idx < 2 ? { people: 0.96 } : { food: 0.97 }) as Record<string, number>,
          stage1: { blur: 0.01, qual_score: 3.1 - (idx % 2) * 0.2 },
          action: idx % 2 === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-21",
            span_sec: 2,
            photo_indices: [0, 1],
            winner_index: 0,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
          },
          {
            cluster_index: 1,
            day: "2026-12-21",
            span_sec: 2,
            photo_indices: [2, 3],
            winner_index: 2,
            members_ranked: [{ photo_index: 2 }, { photo_index: 3 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R10/L0/040",
      snapshotAt: 1798602000,
    });
    await ingestAll(newerPlan.batches);

    // P2-1 assertion: Cluster A kept its EXACT pre-upgrade ID and stayed 'resolved'!
    const clustersAfterNew = await db
      .prepare(
        "SELECT id, cluster_status FROM burst_clusters WHERE day_key = '2026-12-21' ORDER BY start_ts ASC",
      )
      .all<{ id: string; cluster_status: string }>();
    expect(clustersAfterNew.results.length).toBe(2);
    expect(clustersAfterNew.results[0]).toEqual({
      id: clusterAId ?? "",
      cluster_status: "resolved",
    });
    const clusterBId = clustersAfterNew.results[1]?.id ?? "";
    expect(clusterBId).toBeTruthy();

    // User resolves Cluster B too!
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/triage/decisions", {
            method: "POST",
            headers: {
              "cf-connecting-ip": "127.0.0.1",
              origin: "https://picky.dev.hexly.ai",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              cluster_id: clusterBId,
              cluster_status: "resolved",
              decisions: [
                { photo_id: p2.id, decision: "keep", expected_version: 2 },
                { photo_id: p3.id, decision: "stage_delete", expected_version: 2 },
              ],
            }),
          }),
          env,
        )
      ).status,
    ).toBe(200);

    const scenesBeforeStaleReplay = await db
      .prepare("SELECT id, scene_title FROM scenes WHERE day_key = '2026-12-21' ORDER BY id ASC")
      .all<{ id: string; scene_title: string }>();
    expect(scenesBeforeStaleReplay.results.length).toBe(2);

    // P1-1: Replay an OLDER T=1000 dataset (containing only p0, p1, p2 -> 1 obsolete cluster [p0,p1,p2]
    // and only 1 scene, omitting Cluster B and Scene 2!) including its final day-level reconcile batch!
    const staleHistoricalPlan = mapDatasetToIngestPlan({
      photos: [p0, p1, p2],
      v3: {
        photos: [p0, p1, p2].map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "scenery_life",
          category_probs: { scenery_life: 0.9 },
          stage1: { blur: 0.05, qual_score: 1.5 },
          action: idx === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-21",
            span_sec: 10800,
            photo_indices: [0, 1, 2],
            winner_index: 0,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }, { photo_index: 2 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R10/L0/040",
      snapshotAt: 1798601000,
    });
    await ingestAll(staleHistoricalPlan.batches);

    // BOTH newer resolved clusters (A & B) and BOTH newer scenes MUST remain 100% intact,
    // and the obsolete T=1000 3-photo cluster MUST NOT be recreated!
    const clustersAfterStale = await db
      .prepare(
        `SELECT bc.id, bc.cluster_status, COUNT(m.photo_id) AS member_cnt
         FROM burst_clusters bc
         JOIN burst_cluster_members m ON m.cluster_id = bc.id
         WHERE bc.day_key = '2026-12-21'
         GROUP BY bc.id
         ORDER BY bc.start_ts ASC`,
      )
      .all<{ id: string; cluster_status: string; member_cnt: number }>();
    expect(clustersAfterStale.results).toEqual([
      { id: clusterAId ?? "", cluster_status: "resolved", member_cnt: 2 },
      { id: clusterBId, cluster_status: "resolved", member_cnt: 2 },
    ]);

    const scenesAfterStale = await db
      .prepare("SELECT id, scene_title FROM scenes WHERE day_key = '2026-12-21' ORDER BY id ASC")
      .all<{ id: string; scene_title: string }>();
    expect(scenesAfterStale.results).toEqual(scenesBeforeStaleReplay.results);
  }, 30_000);

  it("Round 11 P1-1, P2-2, P2-3, P2-5: requires snapshot_at on scenes/faces/reconcile, preserves 0011 library-namespaced resolved cluster progress, guards faces & cover_face_id with photo_face_watermarks, and keeps days story metadata monotonic", async () => {
    const env = makeEnv();
    const ingestBatch = async (payload: Record<string, unknown>) =>
      worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        env,
      );

    const p0: RawPhotoItem = {
      index: 0,
      id: "R11-P0/L0/001",
      filename: "IMG_R11_0.HEIC",
      creationDate: "2026-12-29T10:00:00Z",
      day: "2026-12-29",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
      faceCount: 2,
      maxFaceQuality: 0.91,
    };
    const p1: RawPhotoItem = {
      index: 1,
      id: "R11-P1/L0/001",
      filename: "IMG_R11_1.HEIC",
      creationDate: "2026-12-29T10:00:02Z",
      day: "2026-12-29",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const p2: RawPhotoItem = {
      index: 2,
      id: "R11-P2/L0/001",
      filename: "IMG_R11_2.HEIC",
      creationDate: "2026-12-29T11:00:00Z",
      day: "2026-12-29",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };

    const planT2000 = mapDatasetToIngestPlan({
      photos: [p0, p1],
      v3: {
        photos: [p0, p1].map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "people",
          category_probs: { people: 0.96 },
          stage1: { blur: 0.04, qual_score: 2.8 },
          action: idx === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-29",
            span_sec: 2,
            photo_indices: [0, 1],
            winner_index: 0,
            is_people: true,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R11/L0/040",
      snapshotAt: 1798702000,
    });
    for (const batch of planT2000.batches) {
      expect((await ingestBatch(batch)).status).toBe(200);
    }

    // Upgrade the day to a T=2000 deep story + named scene so stale story & untimestamped tests assert exact metadata
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R11/L0/040",
          snapshot_at: 1798702000,
          days: [
            {
              day_key: "2026-12-29",
              month_day: "12-29",
              photo_count: 2,
              story_title: "T2000 深度故事标题",
              story_body: "T2000 深度故事正文",
              highlight_ids_json: JSON.stringify([p0.id]),
              story_model: "auto/gemini-4-neon",
              story_tier: "deep",
              story_generated_at: 1798702000,
            },
          ],
          scenes: [
            {
              id: "scene-r11-t2000",
              day_key: "2026-12-29",
              seq_index: 0,
              start_ts: 1798365600,
              end_ts: 1798365602,
              scene_title: "T2000 场景",
              cover_photo_id: p0.id,
              photo_count: 2,
              photo_ids: [p0.id, p1.id],
            },
          ],
          reconcile: {
            active_scene_ids_by_day: { "2026-12-29": ["scene-r11-t2000"] },
          },
        })
      ).status,
    ).toBe(200);

    const clusterRow = await db
      .prepare("SELECT id FROM burst_clusters WHERE day_key = '2026-12-29' LIMIT 1")
      .first<{ id: string }>();
    expect(clusterRow).not.toBeNull();
    const canonicalClusterId = clusterRow?.id ?? "";
    const sceneRow = await db
      .prepare("SELECT id, scene_title FROM scenes WHERE day_key = '2026-12-29' LIMIT 1")
      .first<{ id: string; scene_title: string }>();
    expect(sceneRow?.scene_title).toBe("T2000 场景");

    // Seed explicit 2 faces + people.cover_face_id at T=2000
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R11/L0/040",
          snapshot_at: 1798702000,
          people: [
            {
              id: 77,
              role_hint: "child",
              display_name: "七七",
              external_alias: "孩子",
              relationship: "child",
              cover_face_id: 7701,
              photo_count: 1,
              created_at: 1798702000,
            },
          ],
          photo_faces: [
            {
              id: 7701,
              photo_id: p0.id,
              person_id: 77,
              bbox_x: 0.2,
              bbox_y: 0.2,
              bbox_w: 0.15,
              bbox_h: 0.15,
              capture_quality: 0.91,
            },
            {
              id: 7702,
              photo_id: p0.id,
              person_id: null,
              bbox_x: 0.6,
              bbox_y: 0.2,
              bbox_w: 0.14,
              bbox_h: 0.14,
              capture_quality: 0.85,
            },
          ],
          reconcile: { active_face_ids_by_photo: { [p0.id]: [7701, 7702] } },
        })
      ).status,
    ).toBe(200);

    // Resolve cluster
    expect(
      (
        await worker.fetch(
          new Request("https://picky.dev.hexly.ai/api/triage/decisions", {
            method: "POST",
            headers: {
              "cf-connecting-ip": "127.0.0.1",
              origin: "https://picky.dev.hexly.ai",
              "content-type": "application/json",
            },
            body: JSON.stringify({
              cluster_id: canonicalClusterId,
              cluster_status: "resolved",
              decisions: [
                { photo_id: p0.id, decision: "keep", expected_version: 2 },
                { photo_id: p1.id, decision: "stage_delete", expected_version: 2 },
              ],
            }),
          }),
          env,
        )
      ).status,
    ).toBe(200);

    // 1. P1-1: Legacy untimestamped requests (missing snapshot_at) MUST reject 400 and mutate NOTHING!
    for (const badLegacy of [
      {
        library_id: "LIB-R11/L0/040",
        reconcile: { active_cluster_ids_by_day: { "2026-12-29": [] } },
      },
      {
        library_id: "LIB-R11/L0/040",
        reconcile: { active_scene_ids_by_day: { "2026-12-29": [] } },
      },
      {
        library_id: "LIB-R11/L0/040",
        reconcile: { active_face_ids_by_photo: { [p0.id]: [] } },
      },
      {
        library_id: "LIB-R11/L0/040",
        scenes: [
          {
            id: sceneRow?.id ?? "s",
            day_key: "2026-12-29",
            seq_index: 0,
            start_ts: 1,
            end_ts: 2,
            scene_title: "Untimestamped Overwrite",
            photo_count: 0,
            photo_ids: [],
          },
        ],
      },
      {
        library_id: "LIB-R11/L0/040",
        photo_faces: [
          {
            id: 7701,
            photo_id: p0.id,
            person_id: null,
            bbox_x: 0.9,
            bbox_y: 0.9,
            bbox_w: 0.05,
            bbox_h: 0.05,
          },
        ],
      },
    ]) {
      const badRes = await ingestBatch(badLegacy);
      expect(badRes.status).toBe(400);
    }
    expect(
      await db
        .prepare("SELECT cluster_status FROM burst_clusters WHERE id = ?")
        .bind(canonicalClusterId)
        .first<{ cluster_status: string }>(),
    ).toEqual({ cluster_status: "resolved" });

    // 2. P2-3: Stale T=1000 face overwrite + stale face insert (with cover_face_id pointing at it)
    // AND stale empty active_face_ids_by_photo MUST leave T=2000 faces & people.cover_face_id intact!
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R11/L0/040",
          snapshot_at: 1798701000,
          people: [
            {
              id: 78,
              role_hint: "adult",
              display_name: "七八",
              cover_face_id: 7799,
              photo_count: 1,
              created_at: 1798701000,
            },
          ],
          photo_faces: [
            {
              id: 7701,
              photo_id: p0.id,
              person_id: null,
              bbox_x: 0.99,
              bbox_y: 0.99,
              bbox_w: 0.01,
              bbox_h: 0.01,
            },
            {
              id: 7799,
              photo_id: p0.id,
              person_id: 78,
              bbox_x: 0.5,
              bbox_y: 0.5,
              bbox_w: 0.1,
              bbox_h: 0.1,
            },
          ],
          reconcile: { active_face_ids_by_photo: { [p0.id]: [] } },
        })
      ).status,
    ).toBe(200);
    const facesAfterStale = await db
      .prepare("SELECT id, person_id, bbox_x FROM photo_faces WHERE photo_id = ? ORDER BY id ASC")
      .bind(p0.id)
      .all<{ id: number; person_id: number | null; bbox_x: number }>();
    expect(facesAfterStale.results).toEqual([
      { id: 7701, person_id: 77, bbox_x: 0.2 },
      { id: 7702, person_id: null, bbox_x: 0.6 },
    ]);
    expect(
      await db.prepare("SELECT cover_face_id FROM people WHERE id = 77").first<{
        cover_face_id: number | null;
      }>(),
    ).toEqual({ cover_face_id: 7701 });

    // Newer T=3000 face update + reconcile succeeds cleanly
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R11/L0/040",
          snapshot_at: 1798703000,
          photo_faces: [
            {
              id: 7701,
              photo_id: p0.id,
              person_id: 77,
              bbox_x: 0.25,
              bbox_y: 0.2,
              bbox_w: 0.15,
              bbox_h: 0.15,
              capture_quality: 0.95,
            },
          ],
          reconcile: { active_face_ids_by_photo: { [p0.id]: [7701] } },
        })
      ).status,
    ).toBe(200);
    const facesAfterT3000 = await db
      .prepare("SELECT id, bbox_x FROM photo_faces WHERE photo_id = ? ORDER BY id ASC")
      .bind(p0.id)
      .all<{ id: number; bbox_x: number }>();
    expect(facesAfterT3000.results).toEqual([{ id: 7701, bbox_x: 0.25 }]);

    // 3. P2-5: Stale T=1000 AND NULL story_generated_at day metadata replays CANNOT roll back T=2000 story!
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R11/L0/040",
          snapshot_at: 1798701000,
          days: [
            {
              day_key: "2026-12-29",
              month_day: "12-29",
              photo_count: 99,
              pending_quiz_count: 99,
              place_summary: "旧地点",
              story_title: "T1000 旧故事",
              story_body: "T1000 旧正文",
              highlight_ids_json: JSON.stringify([p1.id]),
              story_model: "rule-fallback",
              story_tier: "standard",
              story_generated_at: 1798701000,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R11/L0/040",
          snapshot_at: 1798702500,
          days: [
            {
              day_key: "2026-12-29",
              month_day: "12-29",
              photo_count: 2,
              story_title: "NULL 时间不应覆盖",
              story_generated_at: null,
            },
          ],
        })
      ).status,
    ).toBe(200);
    const dayAfterStaleStory = await db
      .prepare(
        "SELECT story_title, story_body, story_tier, story_generated_at, photo_count FROM days WHERE day_key = '2026-12-29'",
      )
      .first<{
        story_title: string;
        story_body: string;
        story_tier: string;
        story_generated_at: number;
        photo_count: number;
      }>();
    expect(dayAfterStaleStory).toEqual({
      story_title: "T2000 深度故事标题",
      story_body: "T2000 深度故事正文",
      story_tier: "deep",
      story_generated_at: 1798702000,
      photo_count: 2,
    });

    // Newer T=3000 day story updates cleanly while keeping live photo_count recalc!
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R11/L0/040",
          snapshot_at: 1798703000,
          days: [
            {
              day_key: "2026-12-29",
              month_day: "12-29",
              photo_count: 999,
              story_title: "T3000 新故事",
              story_body: "T3000 新正文",
              highlight_ids_json: JSON.stringify([p0.id]),
              story_model: "auto/gemini-4-neon",
              story_tier: "deep",
              story_generated_at: 1798703000,
            },
          ],
        })
      ).status,
    ).toBe(200);
    const dayAfterT3000Story = await db
      .prepare(
        "SELECT story_title, story_generated_at, photo_count FROM days WHERE day_key = '2026-12-29'",
      )
      .first<{ story_title: string; story_generated_at: number; photo_count: number }>();
    expect(dayAfterT3000Story).toEqual({
      story_title: "T3000 新故事",
      story_generated_at: 1798703000,
      photo_count: 2,
    });

    // NULL-timestamped draft day preserves existing un-timestamped fields on skeleton NULL update
    expect(
      (
        await ingestBatch({
          days: [
            {
              day_key: "2026-12-30",
              month_day: "12-30",
              photo_count: 1,
              story_title: "草稿标题",
              story_generated_at: null,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await ingestBatch({
          days: [
            {
              day_key: "2026-12-30",
              month_day: "12-30",
              photo_count: 1,
              story_title: null,
              story_generated_at: null,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      await db
        .prepare("SELECT story_title, story_generated_at FROM days WHERE day_key = '2026-12-30'")
        .first(),
    ).toEqual({ story_title: "草稿标题", story_generated_at: null });

    // 4. P2-2: Simulate a 0011-era library-namespaced resolved cluster ID (`cluster-<8hex>-YYYY-MM-DD-<12hex>`)
    // on the same library/day/members; re-syncing canonical cluster ID + reconcile MUST preserve 'resolved'!
    const legacy0011ClusterId = "cluster-a1b2c3d4-2026-12-29-deadbeef1234";
    await db.batch([
      db.prepare("DELETE FROM burst_clusters WHERE id = ?").bind(canonicalClusterId),
      db
        .prepare(
          `INSERT INTO burst_clusters (
             id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count,
             winner_photo_id, stage2_model, cluster_status, updated_at
           ) VALUES (?, '2026-12-29', ?, 'people_burst', 1798365600, 2, 2, 1, ?, 'gemini-decision-2', 'resolved', 1798702000)`,
        )
        .bind(legacy0011ClusterId, sceneRow?.id ?? null, p0.id),
      db
        .prepare(
          "INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep) VALUES (?, ?, 1, 1), (?, ?, 2, 0)",
        )
        .bind(legacy0011ClusterId, p0.id, legacy0011ClusterId, p1.id),
      db
        .prepare(
          "INSERT INTO cluster_source_libraries (cluster_id, library_id, updated_at) VALUES (?, 'LIB-R11/L0/040', 1798702000)",
        )
        .bind(legacy0011ClusterId),
    ]);

    // Sync upgraded mapper output at T=3000 (produces canonical cluster ID + final reconcile deleting 0011 ID)
    const upgradedPlan = mapDatasetToIngestPlan({
      photos: [p0, p1],
      v3: {
        photos: [p0, p1].map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "people",
          category_probs: { people: 0.96 },
          stage1: { blur: 0.04, qual_score: 2.8 },
          action: idx === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-29",
            span_sec: 2,
            photo_indices: [0, 1],
            winner_index: 0,
            is_people: true,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R11/L0/040",
      snapshotAt: 1798703000,
    });
    for (const batch of upgradedPlan.batches) {
      expect((await ingestBatch(batch)).status).toBe(200);
    }

    const clustersAfter0011Upgrade = await db
      .prepare("SELECT id, cluster_status FROM burst_clusters WHERE day_key = '2026-12-29'")
      .all<{ id: string; cluster_status: string }>();
    expect(clustersAfter0011Upgrade.results).toEqual([
      { id: canonicalClusterId, cluster_status: "resolved" },
    ]);
    expect(
      await db
        .prepare("SELECT pending_quiz_count, triage_status FROM days WHERE day_key = '2026-12-29'")
        .first<{ pending_quiz_count: number; triage_status: string }>(),
    ).toEqual({ pending_quiz_count: 0, triage_status: "done" });

    // Expanding the cluster with a new 3rd member [p0, p1, p2] does NOT falsely inherit 'resolved'
    const expandedPlan = mapDatasetToIngestPlan({
      photos: [p0, p1, p2],
      v3: {
        photos: [p0, p1, p2].map((p, idx) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "people",
          category_probs: { people: 0.96 },
          stage1: { blur: 0.04, qual_score: 2.8 },
          action: idx === 0 ? "keep" : "review",
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-12-29",
            span_sec: 3600,
            photo_indices: [0, 1, 2],
            winner_index: 0,
            is_people: true,
            members_ranked: [{ photo_index: 0 }, { photo_index: 1 }, { photo_index: 2 }],
          },
        ],
      },
      defaultPolicy: "none",
      libraryId: "LIB-R11/L0/040",
      snapshotAt: 1798704000,
    });
    for (const batch of expandedPlan.batches) {
      expect((await ingestBatch(batch)).status).toBe(200);
    }
    const expandedClusters = await db
      .prepare(
        "SELECT cluster_status, photo_count FROM burst_clusters WHERE day_key = '2026-12-29'",
      )
      .all<{ cluster_status: string; photo_count: number }>();
    expect(expandedClusters.results).toEqual([{ cluster_status: "pending", photo_count: 3 }]);
  }, 30_000);

  it("Round 12 P2-2 & P2-3: preserves 0011 skipped cluster status across repeated syncs until new member joins, blocks cross-person stale cover_face_id pollution, and repairs cover_face_id on face reassignment", async () => {
    const env = makeEnv();
    const ingestBatch = async (payload: Record<string, unknown>) =>
      worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        env,
      );

    const p0: RawPhotoItem = {
      index: 0,
      id: "R12-P0/L0/001",
      filename: "IMG_R12_0.HEIC",
      creationDate: "2026-12-31T10:00:00Z",
      day: "2026-12-31",
      pixelWidth: 4000,
      pixelHeight: 3000,
    };
    const p1: RawPhotoItem = {
      index: 1,
      id: "R12-P1/L0/001",
      filename: "IMG_R12_1.HEIC",
      creationDate: "2026-12-31T10:00:02Z",
      day: "2026-12-31",
      pixelWidth: 4000,
      pixelHeight: 3000,
    };
    const p2: RawPhotoItem = {
      index: 2,
      id: "R12-P2/L0/001",
      filename: "IMG_R12_2.HEIC",
      creationDate: "2026-12-31T10:00:04Z",
      day: "2026-12-31",
      pixelWidth: 4000,
      pixelHeight: 3000,
    };

    const makeTwoPhotoPlan = (snapshotAt: number) =>
      mapDatasetToIngestPlan({
        photos: [p0, p1],
        v3: {
          photos: [p0, p1].map((p, idx) => ({
            index: p.index,
            id: p.id,
            day: p.day,
            effective_category: "people",
            category_probs: { people: 0.96 },
            stage1: { blur: 0.04, qual_score: 2.8 },
            action: idx === 0 ? "keep" : "review",
          })),
          clusters: [
            {
              cluster_index: 0,
              day: "2026-12-31",
              span_sec: 2,
              photo_indices: [0, 1],
              winner_index: 0,
              is_people: true,
              members_ranked: [{ photo_index: 0 }, { photo_index: 1 }],
            },
          ],
        },
        defaultPolicy: "none",
        libraryId: "LIB-R12/L0/040",
        snapshotAt,
      });

    // Seed initial photos + a 0011-era SKIPPED cluster (`cluster-<8hex>-YYYY-MM-DD-<12hex>`)
    const initialPlan = makeTwoPhotoPlan(2000);
    for (const batch of initialPlan.batches) {
      expect((await ingestBatch(batch)).status).toBe(200);
    }
    const canonicalRow = await db
      .prepare("SELECT id FROM burst_clusters WHERE day_key = '2026-12-31' LIMIT 1")
      .first<{ id: string }>();
    const canonicalClusterId = canonicalRow?.id ?? "";
    expect(canonicalClusterId).toMatch(/^cluster-2026-12-31-/);

    const legacy0011SkippedId = "cluster-cafebabe-2026-12-31-0123456789ab";
    await db.batch([
      db.prepare("DELETE FROM burst_clusters WHERE id = ?").bind(canonicalClusterId),
      db
        .prepare(
          `INSERT INTO burst_clusters (
             id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count,
             winner_photo_id, stage2_model, cluster_status, updated_at
           ) VALUES (?, '2026-12-31', NULL, 'people_burst', 1798711200, 2, 2, 1, ?, 'gemini-decision-2', 'skipped', 2000)`,
        )
        .bind(legacy0011SkippedId, p0.id),
      db
        .prepare(
          "INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep) VALUES (?, ?, 1, 1), (?, ?, 2, 0)",
        )
        .bind(legacy0011SkippedId, p0.id, legacy0011SkippedId, p1.id),
      db
        .prepare(
          "INSERT INTO cluster_source_libraries (cluster_id, library_id, updated_at) VALUES (?, 'LIB-R12/L0/040', 2000)",
        )
        .bind(legacy0011SkippedId),
    ]);

    // Sync #1 (T=3000): 0011 skipped -> canonical skipped + old ID reconciled away
    for (const batch of makeTwoPhotoPlan(3000).batches) {
      expect((await ingestBatch(batch)).status).toBe(200);
    }
    expect(
      (
        await db
          .prepare("SELECT id, cluster_status FROM burst_clusters WHERE day_key = '2026-12-31'")
          .all<{ id: string; cluster_status: string }>()
      ).results,
    ).toEqual([{ id: canonicalClusterId, cluster_status: "skipped" }]);
    expect(
      await db
        .prepare("SELECT pending_quiz_count FROM days WHERE day_key = '2026-12-31'")
        .first<{ pending_quiz_count: number }>(),
    ).toEqual({ pending_quiz_count: 0 });

    // Sync #2 (T=4000): repeated normal sync with identical members MUST STILL preserve 'skipped'!
    for (const batch of makeTwoPhotoPlan(4000).batches) {
      expect((await ingestBatch(batch)).status).toBe(200);
    }
    expect(
      (
        await db
          .prepare("SELECT id, cluster_status FROM burst_clusters WHERE day_key = '2026-12-31'")
          .all<{ id: string; cluster_status: string }>()
      ).results,
    ).toEqual([{ id: canonicalClusterId, cluster_status: "skipped" }]);
    expect(
      await db
        .prepare("SELECT pending_quiz_count FROM days WHERE day_key = '2026-12-31'")
        .first<{ pending_quiz_count: number }>(),
    ).toEqual({ pending_quiz_count: 0 });

    // Sync #3 (T=5000): adding a genuinely NEW active photo p2 to the same skipped cluster reopens it to 'pending'
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          snapshot_at: 5000,
          photos: [
            {
              local_id: p2.id,
              asset_hash: "h-r12-p2",
              filename: p2.filename,
              uti: "public.heic",
              orig_bytes: 400_000,
              creation_ts: 1798711204,
              day_key: "2026-12-31",
              month_day: "12-31",
              pixel_width: 4000,
              pixel_height: 3000,
              is_favorite: 0,
              adjustments_state: 0,
              can_delete: 1,
              cloud_sync_tier: "none",
              asset_status: "active",
              synced_at: 5000,
            },
          ],
          burst_clusters: [
            {
              id: canonicalClusterId,
              day_key: "2026-12-31",
              scene_id: null,
              kind: "people_burst",
              start_ts: 1798711200,
              span_sec: 4,
              photo_count: 3,
              recommended_keep_count: 1,
              winner_photo_id: p0.id,
              stage2_model: "gemini-decision-2",
              cluster_status: "pending",
              updated_at: 5000,
              members: [
                { photo_id: p0.id, rank_order: 1, recommended_keep: 1 },
                { photo_id: p1.id, rank_order: 2, recommended_keep: 0 },
                { photo_id: p2.id, rank_order: 3, recommended_keep: 0 },
              ],
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      await db
        .prepare("SELECT cluster_status FROM burst_clusters WHERE id = ?")
        .bind(canonicalClusterId)
        .first<{ cluster_status: string }>(),
    ).toEqual({ cluster_status: "pending" });

    // P2-3: At T=6000 (after T=4000 initial face reconcile) face 8101 belongs to Person B
    // (88, cover=8101, backup face 8102), Person C (89) has sole face 8103 (cover=8103),
    // and Person A (87) has NULL cover_face_id.
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          snapshot_at: 6000,
          people: [
            { id: 87, role_hint: "child", display_name: "甲", photo_count: 0, created_at: 6000 },
            {
              id: 88,
              role_hint: "adult",
              display_name: "乙",
              cover_face_id: 8101,
              photo_count: 2,
              created_at: 6000,
            },
            {
              id: 89,
              role_hint: "elder",
              display_name: "丙",
              cover_face_id: 8103,
              photo_count: 1,
              created_at: 6000,
            },
          ],
          photo_faces: [
            {
              id: 8101,
              photo_id: p0.id,
              person_id: 88,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.9,
            },
            {
              id: 8102,
              photo_id: p1.id,
              person_id: 88,
              bbox_x: 0.2,
              bbox_y: 0.2,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.85,
            },
            {
              id: 8103,
              photo_id: p0.id,
              person_id: 89,
              bbox_x: 0.5,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.8,
            },
          ],
        })
      ).status,
    ).toBe(200);

    // Untimestamped cover_face_id MUST reject 400
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          people: [
            {
              id: 87,
              role_hint: "child",
              display_name: "甲",
              cover_face_id: 8101,
              photo_count: 1,
              created_at: 5000,
            },
          ],
        })
      ).status,
    ).toBe(400);

    // Stale T=5500 replay claiming face 8101 belongs to Person A (87) MUST NOT pollute Person A's NULL cover!
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          snapshot_at: 5500,
          people: [
            {
              id: 87,
              role_hint: "child",
              display_name: "甲",
              cover_face_id: 8101,
              photo_count: 1,
              created_at: 5500,
            },
          ],
          photo_faces: [
            {
              id: 8101,
              photo_id: p0.id,
              person_id: 87,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.9,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(await db.prepare("SELECT cover_face_id FROM people WHERE id = 87").first()).toEqual({
      cover_face_id: null,
    });
    expect(await db.prepare("SELECT person_id FROM photo_faces WHERE id = 8101").first()).toEqual({
      person_id: 88,
    });

    // Newer T=7000 reassignment: face 8101 moves 88 -> 87, face 8103 moves 89 -> NULL!
    // Person 88 MUST re-pick backup face 8102, Person 89 MUST clear to NULL, and Person 87 claims 8101!
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          snapshot_at: 7000,
          people: [
            {
              id: 87,
              role_hint: "child",
              display_name: "甲",
              cover_face_id: 8101,
              photo_count: 1,
              created_at: 6000,
            },
          ],
          photo_faces: [
            {
              id: 8101,
              photo_id: p0.id,
              person_id: 87,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.9,
            },
            {
              id: 8103,
              photo_id: p0.id,
              person_id: null,
              bbox_x: 0.5,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.8,
            },
          ],
        })
      ).status,
    ).toBe(200);
    const peopleCoversAfterReassign = await db
      .prepare("SELECT id, cover_face_id FROM people WHERE id IN (87, 88, 89) ORDER BY id ASC")
      .all<{ id: number; cover_face_id: number | null }>();
    expect(peopleCoversAfterReassign.results).toEqual([
      { id: 87, cover_face_id: 8101 },
      { id: 88, cover_face_id: 8102 },
      { id: 89, cover_face_id: null },
    ]);

    // P2-4 (R13): Auto-repair AND explicit people.cover_face_id MUST require photos.asset_status = 'active'
    // (never picking a higher-quality 'missing' photo over a lower-quality 'active' photo!).
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          snapshot_at: 7500,
          photos: [
            {
              local_id: "R13-MISS/L0/001",
              asset_hash: "h-r13-miss",
              filename: "IMG_R13_MISS.HEIC",
              uti: "public.heic",
              orig_bytes: 300_000,
              creation_ts: 1798711300,
              day_key: "2026-12-31",
              month_day: "12-31",
              pixel_width: 4000,
              pixel_height: 3000,
              cloud_sync_tier: "none",
              asset_status: "missing",
              synced_at: 7500,
            },
          ],
          people: [
            { id: 90, role_hint: "adult", display_name: "丁", photo_count: 3, created_at: 7500 },
            { id: 91, role_hint: "adult", display_name: "戊", photo_count: 1, created_at: 7500 },
          ],
          photo_faces: [
            {
              id: 8201,
              photo_id: p0.id,
              person_id: 90,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.95,
            },
            {
              id: 8202,
              photo_id: "R13-MISS/L0/001",
              person_id: 90,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.99,
            },
            {
              id: 8203,
              photo_id: p1.id,
              person_id: 90,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.8,
            },
            {
              id: 8204,
              photo_id: "R13-MISS/L0/001",
              person_id: 91,
              bbox_x: 0.5,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.99,
            },
          ],
        })
      ).status,
    ).toBe(200);
    // Set explicit cover on 90 (active 8201 -> accepted) and 91 (missing 8204 -> rejected!)
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          snapshot_at: 7600,
          people: [
            {
              id: 90,
              role_hint: "adult",
              display_name: "丁",
              cover_face_id: 8201,
              photo_count: 3,
              created_at: 7500,
            },
            {
              id: 91,
              role_hint: "adult",
              display_name: "戊",
              cover_face_id: 8204,
              photo_count: 1,
              created_at: 7500,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT id, cover_face_id FROM people WHERE id IN (90, 91) ORDER BY id ASC")
          .all<{ id: number; cover_face_id: number | null }>()
      ).results,
    ).toEqual([
      { id: 90, cover_face_id: 8201 },
      { id: 91, cover_face_id: null },
    ]);

    // Reassign 8201 away from 90 at T=8000 -> auto-repair MUST skip missing 8202 (0.99) and pick active 8203 (0.80)!
    expect(
      (
        await ingestBatch({
          library_id: "LIB-R12/L0/040",
          snapshot_at: 8000,
          photo_faces: [
            {
              id: 8201,
              photo_id: p0.id,
              person_id: null,
              bbox_x: 0.1,
              bbox_y: 0.1,
              bbox_w: 0.2,
              bbox_h: 0.2,
              capture_quality: 0.95,
            },
          ],
        })
      ).status,
    ).toBe(200);
    expect(await db.prepare("SELECT cover_face_id FROM people WHERE id = 90").first()).toEqual({
      cover_face_id: 8203,
    });
  }, 30_000);

  it("Round 14 P2-2: dataset-mapper omits safety fields when absent on RawPhotoItem (fail-closed) and emits explicit deletable flags only when both isFavorite and hasAdjustments are known", () => {
    const partialPhoto: RawPhotoItem = {
      index: 0,
      id: "DM-PARTIAL/L0/001",
      filename: "PARTIAL.HEIC",
      day: "2026-12-30",
      creationDate: "2026-12-30T10:00:00+08:00",
      pixelWidth: 4000,
      pixelHeight: 3000,
    };
    const explicitDeletable: RawPhotoItem = {
      index: 1,
      id: "DM-DELETABLE/L0/001",
      filename: "DELETABLE.HEIC",
      day: "2026-12-30",
      creationDate: "2026-12-30T10:01:00+08:00",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const explicitFav: RawPhotoItem = {
      index: 2,
      id: "DM-FAV/L0/001",
      filename: "FAV.HEIC",
      day: "2026-12-30",
      creationDate: "2026-12-30T10:02:00+08:00",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: true,
    };

    const plan = mapDatasetToIngestPlan({
      libraryId: "LIB-R14-DM/L0/040",
      snapshotAt: 5000,
      photos: [partialPhoto, explicitDeletable, explicitFav],
      v3: {
        photos: [partialPhoto, explicitDeletable, explicitFav].map((p) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "people",
          category_probs: { people: 0.99 },
          action: "keep",
          stage1: { blur: 0.01, qual_score: 3.0 },
        })),
        clusters: [],
      },
      defaultPolicy: "none",
    });
    const photoBatch = plan.batches.find((b) => Array.isArray(b.photos) && b.photos.length === 3);
    expect(photoBatch).toBeDefined();
    const mapped = (photoBatch?.photos ?? []) as Array<Record<string, unknown>>;
    const mPartial = mapped.find((p) => p.local_id === "DM-PARTIAL/L0/001");
    const mDeletable = mapped.find((p) => p.local_id === "DM-DELETABLE/L0/001");
    const mFav = mapped.find((p) => p.local_id === "DM-FAV/L0/001");

    expect(mPartial?.is_favorite).toBeUndefined();
    expect(mPartial?.adjustments_state).toBeUndefined();
    expect(mPartial?.can_delete).toBeUndefined();

    expect(mDeletable?.is_favorite).toBe(0);
    expect(mDeletable?.adjustments_state).toBe(0);
    expect(mDeletable?.can_delete).toBe(1);

    expect(mFav?.is_favorite).toBe(1);
    expect(mFav?.adjustments_state).toBeUndefined();
    expect(mFav?.can_delete).toBe(0);
  });

  it("Round 15/16 P1-2, P2-1, P2-2: large scenes commit atomically in ONE single replace batch via bulk json_each (no partial cross-request split), enforce 256-char local_id parity, partition 5,001 continuous photos into 5,000+1 scenes, and preserve partially-unowned historical scenes/clusters across reconcile", async () => {
    const ingestBatch = async (payload: Record<string, unknown>) =>
      worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(payload),
        }),
        makeEnv(),
      );

    const libA = "LIB-R15-181/L0/040";
    const dayKey = "2026-12-30";

    // 1) 250-photo scene emits ONE single atomic scene entry inside ONE single HTTP batch!
    const scenePhotos: RawPhotoItem[] = Array.from({ length: 250 }, (_, i) => ({
      index: i,
      id: `R15S-${String(i).padStart(3, "0")}/L0/001`,
      filename: `R15S_${i}.JPG`,
      day: dayKey,
      creationDate: `2026-12-30T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}+08:00`,
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    }));
    const v3Photos: RawV3Photo[] = scenePhotos.map((p) => ({
      index: p.index,
      id: p.id,
      day: p.day,
      effective_category: "people",
      category_probs: { people: 0.99 },
      action: "keep",
      stage1: { blur: 0.01, qual_score: 3.0 },
    }));

    const plan = mapDatasetToIngestPlan({
      libraryId: libA,
      snapshotAt: 6000,
      photos: scenePhotos,
      v3: { photos: v3Photos, clusters: [] },
      defaultPolicy: "none",
    });

    const sceneBatches = plan.batches.filter(
      (b) => Array.isArray(b.scenes) && (b.scenes as unknown[]).length > 0,
    );
    expect(sceneBatches.length).toBe(1);
    const singleScene = (sceneBatches[0]?.scenes as Array<Record<string, unknown>>)[0];
    expect((singleScene?.photo_ids as string[]).length).toBe(250);
    const parsedSceneBatch = v.parse(IngestBatchSchema, sceneBatches[0]);
    expect(estimateIngestStatements(parsedSceneBatch)).toBeLessThanOrEqual(20);

    const targetSceneId = String(singleScene?.id);

    // Seed day, all 250 photos, plus 2 existing LIB-R15-owned members on targetSceneId,
    // leaving photo #249 UNOWNED!
    await db
      .prepare(
        "INSERT OR IGNORE INTO days (day_key, month_day, photo_count, sync_policy) VALUES (?, '12-30', 252, 'none')",
      )
      .bind(dayKey)
      .run();
    for (let i = 0; i < 250; i += 1) {
      const p = scenePhotos[i]!;
      await db
        .prepare(
          `INSERT INTO photos (
             local_id, asset_hash, filename, uti, orig_bytes, creation_ts, day_key, month_day,
             pixel_width, pixel_height, is_favorite, adjustments_state, can_delete,
             cloud_sync_tier, asset_status, synced_at
           )
           VALUES (?, ?, ?, 'public.jpeg', 100000, ?, ?, '12-30', 4000, 3000, 0, 0, 1, 'none', 'active', 5000)`,
        )
        .bind(p.id, `h-r15s-${i}`, p.filename, 1798800000 + i, dayKey)
        .run();
      if (i < 249) {
        await db
          .prepare(
            "INSERT INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES (?, ?, 5000)",
          )
          .bind(p.id, libA)
          .run();
      }
    }
    await db.batch([
      db
        .prepare(
          `INSERT INTO photos (
           local_id, asset_hash, filename, uti, orig_bytes, creation_ts, day_key, month_day,
           pixel_width, pixel_height, is_favorite, adjustments_state, can_delete,
           cloud_sync_tier, asset_status, synced_at
         )
         VALUES
           ('R15S-OLD0/L0/001', 'h-r15s-old0', 'OLD0.JPG', 'public.jpeg', 100000, 1798799000, ?, '12-30', 4000, 3000, 0, 0, 1, 'none', 'active', 5000),
           ('R15S-OLD1/L0/001', 'h-r15s-old1', 'OLD1.JPG', 'public.jpeg', 100000, 1798799001, ?, '12-30', 4000, 3000, 0, 0, 1, 'none', 'active', 5000)`,
        )
        .bind(dayKey, dayKey),
      db
        .prepare(
          "INSERT INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES ('R15S-OLD0/L0/001', ?, 5000), ('R15S-OLD1/L0/001', ?, 5000)",
        )
        .bind(libA, libA),
      db
        .prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, cover_photo_id, photo_count)
         VALUES (?, ?, 0, 1798799000, 1798799001, '既有2图场景', 'R15S-OLD0/L0/001', 2)`,
        )
        .bind(targetSceneId, dayKey),
      db
        .prepare(
          "INSERT INTO scene_photos (scene_id, photo_id) VALUES (?, 'R15S-OLD0/L0/001'), (?, 'R15S-OLD1/L0/001')",
        )
        .bind(targetSceneId, targetSceneId),
      db
        .prepare(
          "INSERT INTO scene_source_libraries (scene_id, library_id, updated_at) VALUES (?, ?, 5000)",
        )
        .bind(targetSceneId, libA),
    ]);

    // Single atomic scene batch while photo #249 is UNOWNED -> 0 deleted, 0 inserted, 0 watermark!
    expect((await ingestBatch(sceneBatches[0]!)).status).toBe(200);
    expect(
      (
        await db
          .prepare("SELECT photo_id FROM scene_photos WHERE scene_id = ? ORDER BY photo_id")
          .bind(targetSceneId)
          .all<{ photo_id: string }>()
      ).results.map((r) => r.photo_id),
    ).toEqual(["R15S-OLD0/L0/001", "R15S-OLD1/L0/001"]);
    expect(
      await db
        .prepare("SELECT scene_title, photo_count FROM scenes WHERE id = ?")
        .bind(targetSceneId)
        .first(),
    ).toEqual({ scene_title: "既有2图场景", photo_count: 2 });
    expect(
      await db
        .prepare(
          "SELECT snapshot_at FROM ingest_day_watermarks WHERE library_id = ? AND day_key = ? AND scope = 'scenes'",
        )
        .bind(libA, dayKey)
        .first(),
    ).toBeNull();

    // Now claim photo #249 under libA and replay the ONE atomic batch -> ALL 250 commit cleanly!
    await db
      .prepare(
        "INSERT INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES ('R15S-249/L0/001', ?, 6000)",
      )
      .bind(libA)
      .run();
    expect((await ingestBatch(sceneBatches[0]!)).status).toBe(200);
    expect(
      await db
        .prepare("SELECT COUNT(*) AS cnt FROM scene_photos WHERE scene_id = ?")
        .bind(targetSceneId)
        .first<{ cnt: number }>(),
    ).toEqual({ cnt: 250 });

    // 2) P2-2 boundaries: 129-char & 256-char local_id accepted across photo/scene/cluster schemas
    //    (257-char rejected), AND 5,000 vs 5,001 continuous photos on one day cleanly partition into
    //    1 scene (5,000) vs 2 scenes (5,000 + 1) passing schema & statement budget!
    const id129 = `${"A".repeat(121)}/L0/001`;
    const id256 = `${"B".repeat(249)}/L0/001`;
    const id257 = `${"C".repeat(250)}/L0/001`;
    expect(id129.length).toBe(128);
    const id129Exact = `${"A".repeat(122)}/L0/001`;
    expect(id129Exact.length).toBe(129);
    expect(id256.length).toBe(256);
    expect(id257.length).toBe(257);

    expect(
      v.safeParse(IngestBatchSchema, {
        library_id: libA,
        snapshot_at: 7000,
        scenes: [
          {
            id: "scene-long-id",
            day_key: "2026-12-30",
            seq_index: 5,
            start_ts: 1798800000,
            end_ts: 1798800010,
            cover_photo_id: id129Exact,
            photo_count: 2,
            photo_ids: [id129Exact, id256],
          },
        ],
        burst_clusters: [
          {
            id: "cluster-long-id",
            day_key: "2026-12-30",
            kind: "people_burst",
            start_ts: 1798800000,
            span_sec: 5,
            photo_count: 2,
            winner_photo_id: id129Exact,
            updated_at: 7000,
            required_photo_ids: [id129Exact, id256],
          },
        ],
      }).success,
    ).toBe(true);
    expect(
      v.safeParse(IngestBatchSchema, {
        library_id: libA,
        snapshot_at: 7000,
        scenes: [
          {
            id: "scene-too-long",
            day_key: "2026-12-30",
            seq_index: 6,
            start_ts: 1798800000,
            end_ts: 1798800010,
            cover_photo_id: id257,
            photo_count: 1,
            photo_ids: [id257],
          },
        ],
      }).success,
    ).toBe(false);

    const makeMegaContinuousDay = (n: number) => {
      const baseMs = Date.parse("2026-12-29T00:00:00+08:00");
      const ps: RawPhotoItem[] = Array.from({ length: n }, (_, i) => ({
        index: i,
        id: `M5K-${i}/L0/001`,
        filename: `M5K_${i}.JPG`,
        day: "2026-12-29",
        creationDate: new Date(baseMs + i * 1000).toISOString(),
        pixelWidth: 1000,
        pixelHeight: 1000,
        isFavorite: false,
        hasAdjustments: false,
      }));
      const vs: RawV3Photo[] = ps.map((p) => ({
        index: p.index,
        id: p.id,
        day: p.day,
        effective_category: "scenery_life",
        category_probs: { scenery_life: 0.9 },
        action: "keep",
        stage1: { blur: 0.01, qual_score: 2.5 },
      }));
      return mapDatasetToIngestPlan({
        libraryId: libA,
        snapshotAt: 7500,
        photos: ps,
        v3: { photos: vs, clusters: [] },
        defaultPolicy: "none",
      });
    };
    const plan5000 = makeMegaContinuousDay(5000);
    const scenes5000 = plan5000.batches.flatMap(
      (b) => (b.scenes as Array<Record<string, unknown>> | undefined) ?? [],
    );
    expect(scenes5000.length).toBe(1);
    expect((scenes5000[0]?.photo_ids as string[]).length).toBe(5000);

    const plan5001 = makeMegaContinuousDay(5001);
    const scenes5001 = plan5001.batches.flatMap(
      (b) => (b.scenes as Array<Record<string, unknown>> | undefined) ?? [],
    );
    expect(scenes5001.length).toBe(2);
    expect((scenes5001[0]?.photo_ids as string[]).length).toBe(5000);
    expect((scenes5001[1]?.photo_ids as string[]).length).toBe(1);

    // 3) Full mapper sync + final day reconcile on 2026-12-31 MUST preserve a partially-unowned
    //    historical scene & resolved cluster!
    const partialDay = "2026-12-31";
    const ownedP: RawPhotoItem = {
      index: 0,
      id: "R15P-OWN/L0/001",
      filename: "R15P_OWN.JPG",
      day: partialDay,
      creationDate: "2026-12-31T09:00:00+08:00",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    await db.batch([
      db
        .prepare(
          "INSERT OR IGNORE INTO days (day_key, month_day, photo_count, sync_policy) VALUES (?, '12-31', 2, 'none')",
        )
        .bind(partialDay),
      db
        .prepare(
          `INSERT INTO photos (
           local_id, asset_hash, filename, uti, orig_bytes, creation_ts, day_key, month_day,
           pixel_width, pixel_height, is_favorite, adjustments_state, can_delete,
           cloud_sync_tier, asset_status, synced_at
         )
         VALUES
           ('R15P-OWN/L0/001', 'h-r15p-own', 'R15P_OWN.JPG', 'public.jpeg', 100000, 1798880000, ?, '12-31', 4000, 3000, 0, 0, 1, 'none', 'active', 2000),
           ('R15P-UNOWN/L0/001', 'h-r15p-unown', 'R15P_UNOWN.JPG', 'public.jpeg', 100000, 1798880005, ?, '12-31', 4000, 3000, 0, 0, 1, 'none', 'active', 2000)`,
        )
        .bind(partialDay, partialDay),
      db
        .prepare(
          "INSERT INTO photo_source_libraries (photo_id, library_id, updated_at) VALUES ('R15P-OWN/L0/001', ?, 2000)",
        )
        .bind(libA),
      db
        .prepare(
          `INSERT INTO scenes (id, day_key, seq_index, start_ts, end_ts, scene_title, cover_photo_id, photo_count)
         VALUES ('scene-r15-partial-hist', ?, 0, 1798880000, 1798880005, '历史半归属场景', 'R15P-OWN/L0/001', 2)`,
        )
        .bind(partialDay),
      db.prepare(
        "INSERT INTO scene_photos (scene_id, photo_id) VALUES ('scene-r15-partial-hist', 'R15P-OWN/L0/001'), ('scene-r15-partial-hist', 'R15P-UNOWN/L0/001')",
      ),
      db
        .prepare(
          `INSERT INTO burst_clusters (id, day_key, scene_id, kind, start_ts, span_sec, photo_count, recommended_keep_count, winner_photo_id, cluster_status, updated_at)
         VALUES ('cluster-r15-partial-hist', ?, 'scene-r15-partial-hist', 'people_burst', 1798880000, 5, 2, 1, 'R15P-OWN/L0/001', 'resolved', 2000)`,
        )
        .bind(partialDay),
      db.prepare(
        "INSERT INTO burst_cluster_members (cluster_id, photo_id, rank_order, recommended_keep) VALUES ('cluster-r15-partial-hist', 'R15P-OWN/L0/001', 1, 1), ('cluster-r15-partial-hist', 'R15P-UNOWN/L0/001', 2, 0)",
      ),
    ]);

    const partialPlan = mapDatasetToIngestPlan({
      libraryId: libA,
      snapshotAt: 7000,
      photos: [ownedP],
      v3: {
        photos: [
          {
            index: 0,
            id: ownedP.id,
            day: ownedP.day,
            effective_category: "people",
            category_probs: { people: 0.99 },
            action: "keep",
            stage1: { blur: 0.01, qual_score: 3.0 },
          },
        ],
        clusters: [],
      },
      defaultPolicy: "none",
    });
    for (const batch of partialPlan.batches) {
      expect((await ingestBatch(batch)).status).toBe(200);
    }
    expect(
      await db
        .prepare("SELECT id, scene_title FROM scenes WHERE id = 'scene-r15-partial-hist'")
        .first(),
    ).toEqual({ id: "scene-r15-partial-hist", scene_title: "历史半归属场景" });
    expect(
      await db
        .prepare(
          "SELECT id, cluster_status FROM burst_clusters WHERE id = 'cluster-r15-partial-hist'",
        )
        .first(),
    ).toEqual({ id: "cluster-r15-partial-hist", cluster_status: "resolved" });

    // 4) Round 17 P1-1: Legacy chunked scene requests carrying deprecated `photo_ids_mode` or
    //    `required_photo_ids`, OR mismatched `photo_count` vs unique `photo_ids` count MUST reject
    //    with 400 and leave targetSceneId's 250 members completely untouched!
    const legacyAppendRes = await ingestBatch({
      library_id: libA,
      snapshot_at: 8000,
      scenes: [
        {
          id: targetSceneId,
          day_key: dayKey,
          seq_index: 0,
          start_ts: 1798800000,
          end_ts: 1798800249,
          scene_title: "旧版分片覆盖",
          cover_photo_id: "R15S-000/L0/001",
          photo_count: 1,
          photo_ids_mode: "append",
          photo_ids: ["R15S-000/L0/001"],
        },
      ],
    });
    expect(legacyAppendRes.status).toBe(400);

    const legacyReqIdsRes = await ingestBatch({
      library_id: libA,
      snapshot_at: 8000,
      scenes: [
        {
          id: targetSceneId,
          day_key: dayKey,
          seq_index: 0,
          start_ts: 1798800000,
          end_ts: 1798800249,
          scene_title: "旧版字段",
          cover_photo_id: "R15S-000/L0/001",
          photo_count: 1,
          required_photo_ids: ["R15S-000/L0/001"],
          photo_ids: ["R15S-000/L0/001"],
        },
      ],
    });
    expect(legacyReqIdsRes.status).toBe(400);

    const mismatchCountRes = await ingestBatch({
      library_id: libA,
      snapshot_at: 8000,
      scenes: [
        {
          id: targetSceneId,
          day_key: dayKey,
          seq_index: 0,
          start_ts: 1798800000,
          end_ts: 1798800249,
          scene_title: "残缺替换",
          cover_photo_id: "R15S-000/L0/001",
          photo_count: 250,
          photo_ids: ["R15S-000/L0/001"],
        },
      ],
    });
    expect(mismatchCountRes.status).toBe(400);

    const dupIdsCountRes = await ingestBatch({
      library_id: libA,
      snapshot_at: 8000,
      scenes: [
        {
          id: targetSceneId,
          day_key: dayKey,
          seq_index: 0,
          start_ts: 1798800000,
          end_ts: 1798800249,
          scene_title: "重复ID膨胀计数",
          cover_photo_id: "R15S-000/L0/001",
          photo_count: 2,
          photo_ids: ["R15S-000/L0/001", "R15S-000/L0/001"],
        },
      ],
    });
    expect(dupIdsCountRes.status).toBe(400);

    // Existing 250 members on targetSceneId remain completely untouched!
    expect(
      await db
        .prepare("SELECT COUNT(*) AS cnt FROM scene_photos WHERE scene_id = ?")
        .bind(targetSceneId)
        .first<{ cnt: number }>(),
    ).toEqual({ cnt: 250 });

    // 5) Round 17 P2-1 & P3-1: Deep-story branch (2026-11-28 with exp4.task_b) deduplicates
    //    repeated Pxx tags, partitions >5,000 members deterministically into 5,000+1 valid scenes,
    //    and normalizes whitespace-padded libraryId to produce identical scene IDs!
    const deepBaseMs = Date.parse("2026-11-28T08:00:00+08:00");
    const deepPhotos: RawPhotoItem[] = Array.from({ length: 5001 }, (_, i) => ({
      index: i,
      id: `DEEP5K-${i}/L0/001`,
      filename: `DEEP5K_${i}.JPG`,
      day: "2026-11-28",
      creationDate: new Date(deepBaseMs + i * 1000).toISOString(),
      pixelWidth: 1000,
      pixelHeight: 1000,
      isFavorite: false,
      hasAdjustments: false,
    }));
    const deepV3: RawV3Photo[] = deepPhotos.map((p) => ({
      index: p.index,
      id: p.id,
      day: p.day,
      effective_category: "people",
      category_probs: { people: 0.99 },
      action: "keep",
      stage1: { blur: 0.01, qual_score: 3.0 },
    }));
    // Include repeated P0 & P1 tags alongside all 5,001 unique tags
    const deepTags = ["P0", "P1", ...deepPhotos.map((p) => `P${p.index}`)];
    const deepExp4 = {
      task_b: {
        "auto/gemini-4-neon": {
          status: 200,
          content: JSON.stringify({
            day_title: "深度超长一日",
            day_story: "完整故事",
            scenes: [
              {
                title: "超长深度场景",
                summary: "摘要",
                decision_tip: "建议",
                photo_ids: deepTags,
              },
            ],
          }),
        },
      },
    };
    const deepPlanTrimmed = mapDatasetToIngestPlan({
      libraryId: "LIB-DEEP/L0/040",
      snapshotAt: 9000,
      photos: deepPhotos,
      v3: { photos: deepV3, clusters: [] },
      exp4: deepExp4,
      defaultPolicy: "none",
    });
    const deepPlanPadded = mapDatasetToIngestPlan({
      libraryId: "  LIB-DEEP/L0/040  ",
      snapshotAt: 9000,
      photos: deepPhotos,
      v3: { photos: deepV3, clusters: [] },
      exp4: deepExp4,
      defaultPolicy: "none",
    });
    const deepScenesTrimmed = deepPlanTrimmed.batches.flatMap(
      (b) => (b.scenes as Array<Record<string, unknown>> | undefined) ?? [],
    );
    const deepScenesPadded = deepPlanPadded.batches.flatMap(
      (b) => (b.scenes as Array<Record<string, unknown>> | undefined) ?? [],
    );
    expect(deepScenesTrimmed.length).toBe(2);
    expect(deepScenesTrimmed[0]?.seq_index).toBe(0);
    expect(deepScenesTrimmed[0]?.photo_count).toBe(5000);
    expect((deepScenesTrimmed[0]?.photo_ids as string[]).length).toBe(5000);
    expect(deepScenesTrimmed[1]?.seq_index).toBe(1);
    expect(deepScenesTrimmed[1]?.photo_count).toBe(1);
    expect((deepScenesTrimmed[1]?.photo_ids as string[]).length).toBe(1);
    expect(deepScenesTrimmed.map((s) => s.id)).toEqual(deepScenesPadded.map((s) => s.id));
  }, 30_000);

  it("Round 18 P2-1 & P2-2: enforces D1 single-parameter UTF-8 byte ceiling across mapper batch packing and direct Worker ingest (413 before D1), and filters cross-day Pxx references out of deep-story scenes", async () => {
    const libId = "LIB-R18/L0/040";

    // 1) P2-1: Two 5,000-photo scenes with 256-char local_ids (~1.30 MB each, ~2.59 MB combined > 2 MB D1 limit)
    const mkLongPhotos = (day: string, startIndex: number, prefix: string): RawPhotoItem[] => {
      const baseMs = Date.parse(`${day}T08:00:00+08:00`);
      return Array.from({ length: 5000 }, (_, i) => {
        const tag = `${prefix}-${String(i).padStart(4, "0")}`;
        const padLen = 256 - tag.length - "/L0/001".length;
        const id = `${tag}${"X".repeat(padLen)}/L0/001`;
        return {
          index: startIndex + i,
          id,
          filename: `${prefix}_${i}.JPG`,
          day,
          creationDate: new Date(baseMs + i * 1000).toISOString(),
          pixelWidth: 1000,
          pixelHeight: 1000,
          isFavorite: false,
          hasAdjustments: false,
        };
      });
    };
    const day1Photos = mkLongPhotos("2026-12-27", 0, "D1");
    const day2Photos = mkLongPhotos("2026-12-28", 5000, "D2");
    expect(day1Photos[0]?.id.length).toBe(256);
    expect(day2Photos[0]?.id.length).toBe(256);
    const all10kPhotos = [...day1Photos, ...day2Photos];
    const all10kV3: RawV3Photo[] = all10kPhotos.map((p) => ({
      index: p.index,
      id: p.id,
      day: p.day,
      effective_category: "scenery_life",
      category_probs: { scenery_life: 0.9 },
      action: "keep",
      stage1: { blur: 0.01, qual_score: 2.5 },
    }));

    const plan10k = mapDatasetToIngestPlan({
      libraryId: libId,
      snapshotAt: 9500,
      photos: all10kPhotos,
      v3: { photos: all10kV3, clusters: [] },
      defaultPolicy: "none",
    });

    const sceneBatches = plan10k.batches.filter(
      (b) => Array.isArray(b.scenes) && (b.scenes as unknown[]).length > 0,
    );
    expect(sceneBatches.length).toBe(2);
    for (const sb of sceneBatches) {
      const parsed = v.parse(IngestBatchSchema, sb);
      expect(estimateIngestStatements(parsed)).toBeLessThanOrEqual(MAX_ATOMIC_STATEMENTS);
      expect(estimateMaxIngestParamBytes(parsed)).toBeLessThanOrEqual(MAX_D1_PARAM_BYTES);
    }

    // Direct ingest combining BOTH 5,000x256-char scenes (~2.59 MB) MUST reject 413 BEFORE first D1 query!
    const combinedScenes = sceneBatches.flatMap(
      (b) => (b.scenes as Array<Record<string, unknown>> | undefined) ?? [],
    );
    expect(combinedScenes.length).toBe(2);
    let dbPrepareCalls = 0;
    const spyDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "prepare") {
          return (...args: unknown[]) => {
            dbPrepareCalls += 1;
            return (target.prepare as (...a: unknown[]) => unknown)(...args);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });
    const oversizedRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          library_id: libId,
          snapshot_at: 9500,
          scenes: combinedScenes,
        }),
      }),
      { ...makeEnv(), DB: spyDb },
    );
    expect(oversizedRes.status).toBe(413);
    expect(((await oversizedRes.json()) as { error: { code: string } }).error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );
    expect(dbPrepareCalls).toBe(0);

    // 2) P2-2: Multi-day dataset where 2026-11-28 deep story mistakenly references cross-day P1 (2026-11-27)
    //    MUST exclude P1 from 2026-11-28's scene (members, cover, start_ts/end_ts) AND preserve
    //    2026-11-27 burst cluster's scene_id pointing to 2026-11-27's own scene!
    const p28: RawPhotoItem = {
      index: 0,
      id: "R18-D28-0/L0/001",
      filename: "D28_0.JPG",
      day: "2026-11-28",
      creationDate: "2026-11-28T12:00:00+08:00",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const p27a: RawPhotoItem = {
      index: 1,
      id: "R18-D27-1/L0/001",
      filename: "D27_1.JPG",
      day: "2026-11-27",
      creationDate: "2026-11-27T09:00:00+08:00",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const p27b: RawPhotoItem = {
      index: 2,
      id: "R18-D27-2/L0/001",
      filename: "D27_2.JPG",
      day: "2026-11-27",
      creationDate: "2026-11-27T09:00:02+08:00",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isFavorite: false,
      hasAdjustments: false,
    };
    const multiDayPlan = mapDatasetToIngestPlan({
      libraryId: libId,
      snapshotAt: 9600,
      photos: [p28, p27a, p27b],
      v3: {
        photos: [p28, p27a, p27b].map((p) => ({
          index: p.index,
          id: p.id,
          day: p.day,
          effective_category: "people",
          category_probs: { people: 0.99 },
          action: "keep",
          stage1: { blur: 0.01, qual_score: 3.0 },
        })),
        clusters: [
          {
            cluster_index: 0,
            day: "2026-11-27",
            span_sec: 2,
            photo_indices: [1, 2],
            winner_index: 1,
            members_ranked: [{ photo_index: 1 }, { photo_index: 2 }],
          },
        ],
      },
      exp4: {
        task_b: {
          "auto/gemini-4-neon": {
            status: 200,
            content: JSON.stringify({
              day_title: "28号午间",
              day_story: "故事正文",
              scenes: [
                {
                  title: "误引用跨日照片的深度场景",
                  summary: "摘要",
                  decision_tip: "建议",
                  photo_ids: ["P1", "P0"],
                },
              ],
            }),
          },
        },
      },
      defaultPolicy: "none",
    });

    const multiScenes = multiDayPlan.batches.flatMap(
      (b) => (b.scenes as Array<Record<string, unknown>> | undefined) ?? [],
    );
    const scene28 = multiScenes.find((s) => s.day_key === "2026-11-28");
    const scene27 = multiScenes.find((s) => s.day_key === "2026-11-27");
    expect(scene28).toBeDefined();
    expect(scene27).toBeDefined();
    expect(scene28?.photo_ids).toEqual([p28.id]);
    expect(scene28?.photo_count).toBe(1);
    expect(scene28?.cover_photo_id).toBe(p28.id);
    const ts28 = Math.floor(Date.parse(p28.creationDate) / 1000);
    expect(scene28?.start_ts).toBe(ts28);
    expect(scene28?.end_ts).toBe(ts28);

    const multiClusters = multiDayPlan.batches.flatMap(
      (b) => (b.burst_clusters as Array<Record<string, unknown>> | undefined) ?? [],
    );
    expect(multiClusters.length).toBe(1);
    expect(multiClusters[0]?.day_key).toBe("2026-11-27");
    expect(multiClusters[0]?.scene_id).toBe(scene27?.id);

    // 3) Round 19 P2-1 & P2-2:
    //    3a) 100 same-cluster-id replace+append entries each carrying a distinct 256-char photo_id
    //        -> merged clusterClaimSpecsJson exceeds 2.59 MB (> MAX_D1_PARAM_BYTES) -> MUST reject
    //        413 PAYLOAD_TOO_LARGE with 0 D1 prepare() calls!
    const repeatedClusterEntries = Array.from({ length: 100 }, (_, i) => {
      const tag = `CL100-${String(i).padStart(3, "0")}`;
      const padLen = 256 - tag.length - "/L0/001".length;
      const pid = `${tag}${"Z".repeat(padLen)}/L0/001`;
      return {
        id: "cluster-r19-repeated",
        day_key: "2026-12-28",
        kind: "people_burst",
        start_ts: 1798800000,
        span_sec: 5,
        photo_count: 100,
        winner_photo_id: pid,
        updated_at: 9700,
        members_mode: i === 0 ? "replace" : "append",
        members: [{ photo_id: pid, rank_order: i + 1, recommended_keep: i === 0 ? 1 : 0 }],
      };
    });
    dbPrepareCalls = 0;
    const repeatedClusterRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          library_id: libId,
          snapshot_at: 9700,
          burst_clusters: repeatedClusterEntries,
        }),
      }),
      { ...makeEnv(), DB: spyDb },
    );
    expect(repeatedClusterRes.status).toBe(413);
    expect(((await repeatedClusterRes.json()) as { error: { code: string } }).error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );
    expect(dbPrepareCalls).toBe(0);

    //    3b) Oversized burst_clusters[].scene_id (>128 chars) rejects 400 schema error with 0 D1 calls!
    dbPrepareCalls = 0;
    const longSceneIdRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          library_id: libId,
          snapshot_at: 9700,
          burst_clusters: [
            {
              id: "cluster-long-scene-ref",
              day_key: "2026-12-28",
              scene_id: "S".repeat(129),
              kind: "people_burst",
              start_ts: 1798800000,
              span_sec: 1,
              photo_count: 1,
              winner_photo_id: "R18-D28-0/L0/001",
              updated_at: 9700,
            },
          ],
        }),
      }),
      { ...makeEnv(), DB: spyDb },
    );
    expect(longSceneIdRes.status).toBe(400);
    expect(dbPrepareCalls).toBe(0);

    //    3c) Pure days-only batch with oversized story_body (>65,536 chars) rejects 400 schema error
    //        (preventing arbitrary COALESCE row-growth across requests past D1's 2 MB row limit) with 0 D1 calls!
    dbPrepareCalls = 0;
    const giantStoryRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          library_id: libId,
          snapshot_at: 9700,
          days: [
            {
              day_key: "2026-12-28",
              month_day: "12-28",
              photo_count: 1,
              story_body: "故".repeat(70_000),
            },
          ],
        }),
      }),
      { ...makeEnv(), DB: spyDb },
    );
    expect(giantStoryRes.status).toBe(400);
    expect(dbPrepareCalls).toBe(0);

    // 4) Round 20 & Round 21 P2-1, P2-2, P2-3:
    //    4a) Oversized text columns on scenes, burst_clusters, days (COALESCE merge safe), and
    //        oversized winner_photo_id (>256 chars) or non-YYYY-MM-DD reconcile day keys ALL reject
    //        with 400 schema validation BEFORE any D1 prepare() call!
    for (const invalidPayload of [
      {
        library_id: libId,
        snapshot_at: 9800,
        scenes: [
          {
            id: "scene-r20-big-row",
            day_key: "2026-12-28",
            seq_index: 9,
            start_ts: 1798800000,
            end_ts: 1798800010,
            scene_title: "T".repeat(513),
            cover_photo_id: "R18-D28-0/L0/001",
            photo_count: 1,
            photo_ids: ["R18-D28-0/L0/001"],
          },
        ],
      },
      {
        library_id: libId,
        snapshot_at: 9800,
        burst_clusters: [
          {
            id: "cluster-r20-big-row",
            day_key: "2026-12-28",
            kind: "K".repeat(65),
            start_ts: 1798800000,
            span_sec: 1,
            photo_count: 1,
            winner_photo_id: "R18-D28-0/L0/001",
            updated_at: 9800,
          },
        ],
      },
      {
        library_id: libId,
        snapshot_at: 9800,
        burst_clusters: [
          {
            id: "cluster-r21-long-winner",
            day_key: "2026-12-28",
            kind: "people_burst",
            start_ts: 1798800000,
            span_sec: 1,
            photo_count: 1,
            winner_photo_id: `${"W".repeat(250)}/L0/001`, // 257 chars > 256
            updated_at: 9800,
          },
        ],
      },
      {
        library_id: libId,
        snapshot_at: 9800,
        reconcile: {
          active_scene_ids_by_day: { ["D".repeat(100)]: [] },
        },
      },
      {
        library_id: libId,
        snapshot_at: 9800,
        reconcile: {
          active_cluster_ids_by_day: { "not-a-day-key": [] },
        },
      },
    ]) {
      dbPrepareCalls = 0;
      const res = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify(invalidPayload),
        }),
        { ...makeEnv(), DB: spyDb },
      );
      expect(res.status).toBe(400);
      expect(dbPrepareCalls).toBe(0);
    }

    //    4b) OOM-safe bounded check: 200 entries sharing one cluster ID x 100 unique 40-char
    //        required_photo_ids each (20,000 unique IDs -> ~172 MB if naively expanded!) MUST
    //        short-circuit immediately in O(N) memory and return 413 with 0 D1 prepare() calls!
    const hugeRepeatedClusters = Array.from({ length: 200 }, (_, cIdx) => ({
      id: "cluster-r20-oom-bomb",
      day_key: "2026-12-28",
      kind: "people_burst",
      start_ts: 1798800000,
      span_sec: 5,
      photo_count: 1,
      winner_photo_id: null,
      updated_at: 9800,
      required_photo_ids: Array.from(
        { length: 100 },
        (_, pIdx) =>
          `OOM-${String(cIdx).padStart(3, "0")}-${String(pIdx).padStart(3, "0")}-${"Q".repeat(21)}/L0/001`,
      ),
    }));
    dbPrepareCalls = 0;
    const oomBombRes = await worker.fetch(
      new Request("https://picky.dev.hexly.ai/api/bridge/ingest", {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          library_id: libId,
          snapshot_at: 9800,
          burst_clusters: hugeRepeatedClusters,
        }),
      }),
      { ...makeEnv(), DB: spyDb },
    );
    expect(oomBombRes.status).toBe(413);
    expect(((await oomBombRes.json()) as { error: { code: string } }).error.code).toBe(
      "PAYLOAD_TOO_LARGE",
    );
    expect(dbPrepareCalls).toBe(0);
  }, 30_000);
});
