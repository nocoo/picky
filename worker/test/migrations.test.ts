import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { Miniflare } from "miniflare";
import { buildFtsMatchQuery, tokenizeForFts } from "../src/fts.ts";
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
      "bridge_devices",
      "burst_cluster_members",
      "burst_clusters",
      "days",
      "delete_jobs",
      "fts_dirty_photos",
      "geo_cache",
      "memory_fts",
      "people",
      "photo_ai_analysis",
      "photo_faces",
      "photo_vision_signals",
      "photos",
      "r2_purge_queue",
      "scene_photos",
      "scenes",
      "shared_album_photos",
      "shared_albums",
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
});
