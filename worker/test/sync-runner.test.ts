import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve } from "node:path";
import type { Miniflare } from "miniflare";
import { BridgeCloudClient } from "../../scripts/bridge-client.ts";
import type { RawPhotoItem, RawV3Results } from "../../scripts/dataset-mapper.ts";
import { executeDatasetSync } from "../../scripts/sync-runner.ts";
import worker from "../src/index.ts";
import type { Env } from "../src/types.ts";
import { applyMigrations, createTestMiniflare } from "./create-miniflare.ts";

let mf: Miniflare;
let db: D1Database;
let media: R2Bucket;
let tempDatasetDir: string;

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

  tempDatasetDir = resolve(tmpdir(), `picky-sync-runner-test-${Date.now()}`);
  mkdirSync(resolve(tempDatasetDir, "thumbs512"), { recursive: true });
  mkdirSync(resolve(tempDatasetDir, "thumbs1024"), { recursive: true });
  writeFileSync(
    resolve(tempDatasetDir, "thumbs512/000.jpg"),
    new Uint8Array([0xff, 0xd8, 0x11, 0x22, 0xff, 0xd9]),
  );
  writeFileSync(
    resolve(tempDatasetDir, "thumbs1024/000.jpg"),
    new Uint8Array([0xff, 0xd8, 0x33, 0x44, 0x55, 0xff, 0xd9]),
  );
});

afterAll(async () => {
  rmSync(tempDatasetDir, { recursive: true, force: true });
  await mf.dispose();
});

describe("CLI executeDatasetSync full hd_preview -> none -> hd_preview -> resync lifecycle", () => {
  it("automatically generates fresh versioned keys when re-syncing previously purged days and keeps upload & ingest keys aligned", async () => {
    const env = makeEnv();
    const client = new BridgeCloudClient({
      cloudUrl: "https://picky.dev.hexly.ai",
      bridgeKey: "test-bridge-key",
      fetchImpl: (async (input: URL | RequestInfo, init?: RequestInit) =>
        worker.fetch(new Request(String(input), init), env)) as unknown as typeof fetch,
    });

    const photos: RawPhotoItem[] = [
      {
        index: 0,
        id: "CLI-0/L0/001",
        filename: "IMG_CLI.HEIC",
        day: "2026-11-28",
        creationDate: "2026-11-28T12:00:00+08:00",
        pixelWidth: 4032,
        pixelHeight: 3024,
        thumb512Path: "thumbs512/000.jpg",
        thumb1024Path: "thumbs1024/000.jpg",
      },
    ];
    const v3: RawV3Results = {
      photos: [
        {
          index: 0,
          id: "CLI-0/L0/001",
          day: "2026-11-28",
          effective_category: "people",
          category_probs: { people: 0.99 },
          action: "keep",
          stage1: { blur: 0.01, qual_score: 3.1 },
        },
      ],
      clusters: [],
    };

    // 1) Initial sync at hd_preview
    const first = await executeDatasetSync({
      client,
      datasetDir: tempDatasetDir,
      photos,
      v3,
      defaultPolicy: "hd_preview",
      libraryId: "TEST-LIB-SYNC/L0/040",
    });
    expect(first.uploadedMedia).toBe(2);
    expect(first.rekeyedTombstones).toBe(0);

    const row1 = await db
      .prepare("SELECT r2_thumb_key, r2_preview_key FROM photos WHERE local_id = 'CLI-0/L0/001'")
      .first<{ r2_thumb_key: string | null; r2_preview_key: string | null }>();
    expect(row1?.r2_thumb_key).toBeTruthy();
    expect(row1?.r2_preview_key).toBeTruthy();
    const scene1 = await db
      .prepare("SELECT id FROM scenes WHERE day_key = '2026-11-28'")
      .first<{ id: string }>();
    expect(scene1?.id).toBeTruthy();

    // 2) User downgrades day to none -> purges R2 and tombstones old keys
    const downRes = await worker.fetch(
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
    expect(downRes.status).toBe(200);
    expect(await media.get(row1?.r2_thumb_key ?? "")).toBeNull();
    expect(await media.get(row1?.r2_preview_key ?? "")).toBeNull();

    // 3) User re-upgrades day back to hd_preview
    const upRes = await worker.fetch(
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
    );
    expect(upRes.status).toBe(200);

    // 4) Re-running CLI with explicit snapshotAt AND whitespace-padded libraryId automatically
    // detects 409 tombstones, mints versioned keys, preserves explicit snapshotAt, AND keeps the
    // normalized scene ID identical across R2 rekey plan rebuild (Round 16 P3-1)!
    const explicitSnapshotAt = 2_000_000_000;
    const second = await executeDatasetSync({
      client,
      datasetDir: tempDatasetDir,
      photos,
      v3,
      defaultPolicy: "hd_preview",
      libraryId: "  TEST-LIB-SYNC/L0/040  ",
      snapshotAt: explicitSnapshotAt,
    });
    expect(second.uploadedMedia).toBe(2);
    expect(second.rekeyedTombstones).toBe(2);
    const scene2 = await db
      .prepare("SELECT id FROM scenes WHERE day_key = '2026-11-28'")
      .all<{ id: string }>();
    expect(scene2.results.map((r) => r.id)).toEqual([scene1!.id]);

    const row2 = await db
      .prepare(
        `SELECT p.cloud_sync_tier, p.r2_thumb_key, p.r2_preview_key, p.synced_at, ai.triage_at
         FROM photos p
         LEFT JOIN photo_ai_analysis ai ON ai.photo_id = p.local_id
         WHERE p.local_id = 'CLI-0/L0/001'`,
      )
      .first<{
        cloud_sync_tier: string;
        r2_thumb_key: string | null;
        r2_preview_key: string | null;
        synced_at: number;
        triage_at: number | null;
      }>();
    expect(row2?.cloud_sync_tier).toBe("hd_preview");
    expect(row2?.synced_at).toBe(explicitSnapshotAt);
    expect(row2?.triage_at).toBe(explicitSnapshotAt);
    expect(row2?.r2_thumb_key).toBeTruthy();
    expect(row2?.r2_preview_key).toBeTruthy();
    expect(row2?.r2_thumb_key).not.toBe(row1?.r2_thumb_key);
    expect(row2?.r2_preview_key).not.toBe(row1?.r2_preview_key);
    expect(await media.get(row2?.r2_thumb_key ?? "")).not.toBeNull();
    expect(await media.get(row2?.r2_preview_key ?? "")).not.toBeNull();
  });

  it("Round 15 P2-2: rejects missing/blank libraryId pre-flight (even when deviceId is provided) with zero uploads and zero ingest calls", async () => {
    let policyCalls = 0;
    let uploadCalls = 0;
    let ingestCalls = 0;
    const spyClient = {
      getSyncPolicies: async () => {
        policyCalls += 1;
        return {};
      },
      uploadMedia: async () => {
        uploadCalls += 1;
        return { ok: true, key: "never", bytes: 0 };
      },
      ingestBatch: async () => {
        ingestCalls += 1;
        return { ok: true, counts: {} };
      },
    } as unknown as BridgeCloudClient;

    await expect(
      executeDatasetSync({
        client: spyClient,
        datasetDir: tempDatasetDir,
        photos: [],
        v3: { photos: [], clusters: [] },
        deviceId: "mac-r15-only-device",
        libraryId: "   ",
      }),
    ).rejects.toThrow(/Missing required libraryId/);

    expect(policyCalls).toBe(0);
    expect(uploadCalls).toBe(0);
    expect(ingestCalls).toBe(0);
  });
});
