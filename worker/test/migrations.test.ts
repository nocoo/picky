import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Miniflare } from "miniflare";
import worker from "../src/index.ts";
import { buildFtsMatchQuery, tokenizeForFts } from "../src/fts.ts";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare, splitSqlStatements } from "./create-miniflare.ts";

describe("D1 0001_init.sql schema, constraints, indexes, and CJK FTS5", () => {
  let mf: Miniflare;
  let db: D1Database;

  beforeAll(async () => {
    mf = createTestMiniflare();
    db = (await mf.getD1Database("DB")) as unknown as D1Database;
    await applyMigrations(db);
  });

  afterAll(async () => {
    await mf.dispose();
  });

  test("migration is idempotent on repeated execution and creates all 17 tables", async () => {
    await applyMigrations(db);
    const res = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all<{ name: string }>();
    const names = res.results.map((r) => r.name);
    for (const expected of [
      "bridge_device_libraries",
      "bridge_devices",
      "burst_cluster_members",
      "burst_clusters",
      "cluster_source_libraries",
      "days",
      "delete_job_execution_baselines",
      "delete_job_executions",
      "delete_job_final_outcomes",
      "delete_job_leases",
      "delete_job_reconcile_sessions",
      "delete_job_recovery",
      "delete_jobs",
      "fts_dirty_photos",
      "geo_cache",
      "ingest_affected_days_scratch",
      "ingest_cluster_members_scratch",
      "ingest_day_watermarks",
      "ingest_restored_photos_scratch",
      "ingest_triage_changed_scratch",
      "memory_fts",
      "memory_fts_external",
      "people",
      "photo_ai_analysis",
      "photo_ai_decision_watermarks",
      "photo_face_watermarks",
      "photo_faces",
      "photo_protection_overrides",
      "photo_safety_state",
      "photo_source_libraries",
      "photo_vision_signals",
      "photos",
      "r2_purge_queue",
      "scene_photos",
      "scene_source_libraries",
      "scenes",
      "shared_album_photos",
      "shared_albums",
      "triage_decision_versions",
      "triage_decisions",
    ]) {
      expect(names).toContain(expected);
    }
  });

  test("rejects NULL on TEXT PRIMARY KEY tables", async () => {
    const now = 1735344000;
    await expect(
      db
        .prepare(
          `INSERT INTO photos (
            local_id, asset_hash, filename, creation_ts, day_key, month_day,
            pixel_width, pixel_height, synced_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(null, "hash-null", "IMG.JPG", now, "2026-11-28", "11-28", 100, 100, now)
        .run(),
    ).rejects.toThrow();

    await expect(
      db
        .prepare(
          "INSERT INTO bridge_devices (device_id, bridge_url, secret_ciphertext, last_seen_at, rotated_at) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(null, "https://picky-bridge.dev.hexly.ai", "v1.x.y", now, now)
        .run(),
    ).rejects.toThrow();
  });

  test("supports exact CJK + Latin FTS5 phrase matching without false positives or punctuation misses", async () => {
    await db
      .prepare(
        "INSERT INTO memory_fts (photo_id, day_key, place_label, people_names, caption_zh, scene_tags, story_text, ocr_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        "P04",
        "2026-11-28",
        tokenizeForFts("北京朝阳区餐厅"),
        tokenizeForFts("小团子 妈妈"),
        tokenizeForFts("中午一家人在朝阳区餐厅亲子合影，右侧有右脚X光片记录"),
        tokenizeForFts("聚餐"),
        tokenizeForFts("餐厅里的温馨午间时光"),
        "",
      )
      .run();

    await db
      .prepare(
        "INSERT INTO memory_fts (photo_id, day_key, place_label, people_names, caption_zh, scene_tags, story_text, ocr_text) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        "P99",
        "2026-11-29",
        tokenizeForFts("北京和京东"),
        "",
        tokenizeForFts("哈哈"),
        "",
        "",
        "",
      )
      .run();

    for (const q of ["餐厅", "餐厅!", "亲子合影", "小团子", "X光", "朝阳区 午间"]) {
      const matchExpr = buildFtsMatchQuery(q);
      expect(matchExpr).not.toBeNull();
      const hit = await db
        .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
        .bind(matchExpr)
        .first<{ photo_id: string }>();
      expect(hit?.photo_id).toBe("P04");
    }

    // Negative cases: order, continuity, and repeat counts must be preserved
    for (const neg of ["北京东", "哈哈哈"]) {
      const matchExpr = buildFtsMatchQuery(neg);
      expect(matchExpr).not.toBeNull();
      const hit = await db
        .prepare("SELECT photo_id FROM memory_fts WHERE memory_fts MATCH ?")
        .bind(matchExpr)
        .first<{ photo_id: string }>();
      expect(hit).toBeNull();
    }

    expect(buildFtsMatchQuery("   ")).toBeNull();
    expect(buildFtsMatchQuery("...!!!")).toBeNull();
  });

  test("splitSqlStatements preserves comment spacing and BEGIN..END trigger blocks", () => {
    const stmts = splitSqlStatements(
      "SELECT/* gap */1; CREATE TRIGGER trg AFTER INSERT ON photos BEGIN SELECT 1; END;",
    );
    expect(stmts).toHaveLength(2);
    expect(stmts[0]).toBe("SELECT 1");
    expect(stmts[1]).toContain("BEGIN SELECT 1; END");
  });

  test("enforces FK CASCADE, SET NULL on people.cover_face_id, and rejects invalid FKs", async () => {
    const now = 1735344000;
    // Reject dangling photo_id
    await expect(
      db
        .prepare(
          "INSERT INTO photo_vision_signals (photo_id, vision_version, computed_at) VALUES (?, ?, ?)",
        )
        .bind("missing-photo", 2, now)
        .run(),
    ).rejects.toThrow();

    await db
      .prepare(
        `INSERT INTO photos (
          local_id, asset_hash, filename, creation_ts, day_key, month_day,
          pixel_width, pixel_height, synced_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind("asset-fk", "hash-fk", "IMG_0001.HEIC", now, "2026-11-28", "11-28", 4032, 3024, now)
      .run();

    await db
      .prepare(
        "INSERT INTO people (role_hint, display_name, external_alias, relationship, created_at) VALUES (?, ?, ?, ?, ?)",
      )
      .bind("child", "小团子", "宝宝", "家人", now)
      .run();
    const person = await db
      .prepare("SELECT id FROM people WHERE display_name = ?")
      .bind("小团子")
      .first<{ id: number }>();
    expect(person).not.toBeNull();

    await db
      .prepare(
        "INSERT INTO photo_faces (photo_id, person_id, bbox_x, bbox_y, bbox_w, bbox_h) VALUES (?, ?, ?, ?, ?, ?)",
      )
      .bind("asset-fk", person!.id, 0.1, 0.2, 0.3, 0.3)
      .run();
    const face = await db
      .prepare("SELECT id FROM photo_faces WHERE photo_id = ?")
      .bind("asset-fk")
      .first<{ id: number }>();
    expect(face).not.toBeNull();

    await db
      .prepare(
        "INSERT INTO photo_vision_signals (photo_id, vision_version, aesthetics_score, computed_at) VALUES (?, ?, ?, ?)",
      )
      .bind("asset-fk", 2, 0.55, now)
      .run();
    await db
      .prepare(
        "INSERT INTO triage_decisions (photo_id, decision, decided_by, decided_at) VALUES (?, ?, ?, ?)",
      )
      .bind("asset-fk", "keep", "user", now)
      .run();

    await db
      .prepare("UPDATE people SET cover_face_id = ? WHERE id = ?")
      .bind(face!.id, person!.id)
      .run();

    // Deleting photo cascades to photo_vision_signals, triage_decisions, photo_faces and SET NULLs people.cover_face_id
    await db.prepare("DELETE FROM photos WHERE local_id = ?").bind("asset-fk").run();
    const afterVis = await db
      .prepare("SELECT photo_id FROM photo_vision_signals WHERE photo_id = ?")
      .bind("asset-fk")
      .first();
    const afterDec = await db
      .prepare("SELECT photo_id FROM triage_decisions WHERE photo_id = ?")
      .bind("asset-fk")
      .first();
    const afterFace = await db
      .prepare("SELECT id FROM photo_faces WHERE photo_id = ?")
      .bind("asset-fk")
      .first();
    const afterPerson = await db
      .prepare("SELECT cover_face_id FROM people WHERE id = ?")
      .bind(person!.id)
      .first<{ cover_face_id: number | null }>();
    expect(afterVis).toBeNull();
    expect(afterDec).toBeNull();
    expect(afterFace).toBeNull();
    expect(afterPerson?.cover_face_id).toBeNull();
  });

  test("creates reverse foreign-key indexes to avoid full scans on photo deletion", async () => {
    const res = await db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all<{ name: string }>();
    const names = res.results.map((r) => r.name);
    for (const idx of [
      "idx_people_cover_face",
      "idx_scenes_cover_photo",
      "idx_scene_photos_photo",
      "idx_burst_clusters_scene",
      "idx_burst_clusters_winner",
      "idx_burst_members_photo",
      "idx_decisions_delete_job",
      "idx_shared_album_photos_photo",
    ]) {
      expect(names).toContain(idx);
    }
  });

  test("0002 -> 0003 upgrade backfills existing photos into memory_fts_external via /api/bridge/fts/drain and self-heals external search without leaking display_name", async () => {
    const upgradeMf = createTestMiniflare();
    try {
      const upgradeDb = (await upgradeMf.getD1Database("DB")) as unknown as D1Database;
      const upgradeMedia = (await upgradeMf.getR2Bucket("MEDIA")) as unknown as R2Bucket;
      const migDir = resolve(import.meta.dir, "../migrations");

      // Apply only 0001 and 0002 (simulating pre-M4 production DB)
      for (const file of ["0001_init.sql", "0002_sync_outbox.sql"]) {
        const sql = readFileSync(resolve(migDir, file), "utf8");
        for (const stmt of splitSqlStatements(sql)) {
          await upgradeDb.prepare(stmt).run();
        }
      }

      // Seed an existing pre-0003 photo, day, and person with private display_name
      const now = 1735344000;
      await upgradeDb.batch([
        upgradeDb
          .prepare(
            "INSERT INTO people (id, role_hint, display_name, external_alias, created_at) VALUES (1, '孩子', '绝密小名', '小朋友', ?)",
          )
          .bind(now),
        upgradeDb.prepare(
          "INSERT INTO days (day_key, month_day, photo_count, place_summary, story_title) VALUES ('2026-10-01', '10-01', 1, '杭州西湖', '和 {{p:1}} 游杭州')",
        ),
        upgradeDb
          .prepare(
            `INSERT INTO photos (local_id, asset_hash, filename, creation_ts, day_key, month_day, pixel_width, pixel_height, place_label, synced_at)
             VALUES ('OLD/L0/001', 'hash-old-1', 'IMG_OLD.HEIC', ?, '2026-10-01', '10-01', 4032, 3024, '杭州西湖', ?)`,
          )
          .bind(now, now),
        upgradeDb
          .prepare(
            `INSERT INTO photo_ai_analysis (photo_id, triage_model, triage_prompt_ver, effective_category, category_probs_json, blur_prob, qual_score, triage_at, caption_zh)
             VALUES ('OLD/L0/001', 'gemini-decision-2', 'v3', 'scenery', '{}', 0.01, 3.0, ?, '{{p:1}} 在杭州湖边')`,
          )
          .bind(now),
      ]);

      // Apply 0003_external_fts.sql upgrade migration
      const sql0003 = readFileSync(resolve(migDir, "0003_external_fts.sql"), "utf8");
      for (const stmt of splitSqlStatements(sql0003)) {
        await upgradeDb.prepare(stmt).run();
      }

      const env: Env = {
        ENVIRONMENT: "test",
        CF_ACCESS_TEAM_DOMAIN: "nocoo",
        CF_ACCESS_AUD: "test-aud",
        LOCAL_USER_EMAIL: "test@example.test",
        BRIDGE_KEY: "test-bridge-key",
        MEMORY_API_KEY: "test-memory-api-key",
        BRIDGE_SECRET_ENC_KEY: "0123456789abcdef0123456789abcdef",
        DB: upgradeDb,
        MEDIA: upgradeMedia,
        ASSETS: {
          fetch: () => Promise.resolve(new Response("spa", { status: 200 })),
        } as unknown as Fetcher,
      };

      // BEFORE backfill: GET and HEAD on Day-Memory API MUST remain strictly read-only
      // and leave fts_dirty_photos, memory_fts, and memory_fts_external completely untouched (R3-01)!
      for (const method of ["GET", "HEAD"] as const) {
        const roRes = await worker.fetch(
          new Request(
            `https://picky.hexly.ai/api/v1/memories/search?q=${encodeURIComponent("杭州")}`,
            { method, headers: { authorization: "Bearer test-memory-api-key" } },
          ),
          env,
        );
        expect(roRes.status).toBe(200);
        const dirtyAfterRo = await upgradeDb
          .prepare("SELECT COUNT(*) AS cnt FROM fts_dirty_photos")
          .first<{ cnt: number }>();
        const extAfterRo = await upgradeDb
          .prepare("SELECT COUNT(*) AS cnt FROM memory_fts_external")
          .first<{ cnt: number }>();
        expect(dirtyAfterRo?.cnt).toBe(1);
        expect(extAfterRo?.cnt).toBe(0);
      }

      // Explicit operator backfill endpoint drains existing rows to remaining === 0
      const drainRes = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/fts/drain", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ max_passes: 5 }),
        }),
        env,
      );
      expect(drainRes.status).toBe(200);
      expect(await drainRes.json()).toEqual({ indexed: 1, remaining: 0, done: true });

      // Concurrent write during a 1-pass short-batch drain MUST NOT falsely report done: true (R3-04)
      await upgradeDb
        .prepare(
          "INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at) VALUES ('OLD/L0/001', 'mut-a', ?)",
        )
        .bind(now)
        .run();
      let injectedConcurrent = false;
      const racingDb = {
        prepare: (sql: string) => upgradeDb.prepare(sql),
        batch: async (stmts: D1PreparedStatement[]) => {
          const out = await upgradeDb.batch(stmts);
          if (!injectedConcurrent) {
            injectedConcurrent = true;
            await upgradeDb
              .prepare(
                "INSERT INTO fts_dirty_photos (photo_id, mutation_id, updated_at) VALUES ('OLD/L0/001', 'mut-concurrent', ?)",
              )
              .bind(now + 1)
              .run();
          }
          return out;
        },
      } as unknown as D1Database;
      const raceDrainRes = await worker.fetch(
        new Request("https://picky.dev.hexly.ai/api/bridge/fts/drain", {
          method: "POST",
          headers: {
            "x-picky-bridge-key": "test-bridge-key",
            "content-type": "application/json",
          },
          body: JSON.stringify({ max_passes: 1 }),
        }),
        { ...env, DB: racingDb },
      );
      expect(raceDrainRes.status).toBe(200);
      expect(await raceDrainRes.json()).toEqual({ indexed: 1, remaining: 1, done: false });

      // External search now matches existing photo by place ("杭州") and external_alias ("小朋友"),
      // while NEVER matching private display_name ("绝密小名")!
      const hitRes = await worker.fetch(
        new Request(
          `https://picky.hexly.ai/api/v1/memories/search?q=${encodeURIComponent("杭州")}`,
          { headers: { authorization: "Bearer test-memory-api-key" } },
        ),
        env,
      );
      expect(hitRes.status).toBe(200);
      const hitJson = (await hitRes.json()) as {
        matches: Array<{ photoId: string; captionZh: string }>;
      };
      expect(hitJson.matches.map((m) => m.photoId)).toEqual(["OLD/L0/001"]);
      expect(hitJson.matches[0]?.captionZh).toBe("小朋友 在杭州湖边");

      const leakRes = await worker.fetch(
        new Request(
          `https://picky.hexly.ai/api/v1/memories/search?q=${encodeURIComponent("绝密小名")}`,
          { headers: { authorization: "Bearer test-memory-api-key" } },
        ),
        env,
      );
      expect(leakRes.status).toBe(200);
      expect(((await leakRes.json()) as { matches: unknown[] }).matches).toEqual([]);
    } finally {
      await upgradeMf.dispose();
    }
  });
});
