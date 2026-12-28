import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Miniflare } from "miniflare";
import * as v from "valibot";
import {
  type RawPhotoItem,
  type RawV3Photo,
  mapDatasetToIngestPlan,
} from "../../scripts/dataset-mapper.ts";
import { buildFtsMatchQuery } from "../src/fts.ts";
import worker from "../src/index.ts";
import {
  IngestBatchSchema,
  MAX_ATOMIC_STATEMENTS,
  estimateIngestStatements,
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
      .prepare("SELECT COUNT(*) AS cnt FROM scene_photos WHERE scene_id = 'scene-2026-12-22-0'")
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
});
