import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { signBridgeCompletionProof, signBridgeDeleteGrant } from "../../worker/src/crypto.ts";

const TEST_D1_ID = "00000000-0000-4000-8000-000000000002";

async function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      const { port } = addr;
      srv.close(() => resolve(port));
    });
  });
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    if (timer !== null) clearTimeout(timer);
  }
}

function drainStreamBounded(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  timeoutMs = 5_000,
): Promise<string> {
  if (!stream || typeof stream === "number") return Promise.resolve("");
  return withTimeout(
    new Response(stream).text().catch(() => ""),
    timeoutMs,
    "stream drain",
  ).catch(() => "");
}

async function terminateProcessTree(proc: ReturnType<typeof Bun.spawn> | null): Promise<void> {
  if (!proc) return;
  const isGroupAlive = (): boolean => {
    try {
      process.kill(-proc.pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const signalGroupOrPid = (sig: NodeJS.Signals) => {
    try {
      // Negative PID signals the entire detached process group (including vite/workerd children).
      process.kill(-proc.pid, sig);
    } catch {
      try {
        proc.kill(sig);
      } catch {
        // Already exited.
      }
    }
  };

  try {
    // Always signal the detached process group even if the leader exited first, so orphaned children die cleanly.
    if (proc.exitCode === null || isGroupAlive()) {
      signalGroupOrPid("SIGTERM");
      await withTimeout(proc.exited, 5_000, "SIGTERM wait").catch(() => {});
    }
    if (proc.exitCode === null || isGroupAlive()) {
      signalGroupOrPid("SIGKILL");
      await withTimeout(proc.exited, 5_000, "SIGKILL wait").catch(() => {});
    }
  } catch {
    // Process group already exited.
  }
}

async function waitForServerReady(
  baseUrl: string,
  serverProc: ReturnType<typeof Bun.spawn>,
  deadlineMs: number,
): Promise<void> {
  while (Date.now() < deadlineMs) {
    if (serverProc.exitCode !== null) {
      throw new Error(`Isolated test server exited early with code ${serverProc.exitCode}`);
    }
    const remaining = Math.max(250, Math.min(2_000, deadlineMs - Date.now()));
    try {
      const res = await fetch(`${baseUrl}/api/live`, { signal: AbortSignal.timeout(remaining) });
      if (res.status === 200) return;
    } catch {
      // Server still starting.
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(`Timed out waiting for isolated test server at ${baseUrl}`);
}

describe("Isolated Mock-DB E2E (cf dev --mode test, ZERO Prod touches)", () => {
  let stateDir: string | null = null;
  let baseUrl = "";
  let migProc: ReturnType<typeof Bun.spawn> | null = null;
  let serverProc: ReturnType<typeof Bun.spawn> | null = null;

  async function cleanupAll(): Promise<void> {
    try {
      await terminateProcessTree(migProc);
      migProc = null;
      await terminateProcessTree(serverProc);
      serverProc = null;
    } finally {
      if (stateDir) {
        rmSync(stateDir, { recursive: true, force: true });
        stateDir = null;
      }
    }
  }

  beforeAll(async () => {
    const startDeadline = Date.now() + 40_000;
    try {
      stateDir = mkdtempSync(join(tmpdir(), "picky-e2e-state-"));
      const port = await findFreePort();
      baseUrl = `http://127.0.0.1:${port}`;

      // 1. Apply D1 migrations strictly to isolated local temp persist dir with unified deadline
      migProc = Bun.spawn(
        [
          "node_modules/.bin/cf",
          "d1",
          "migrations",
          "apply",
          TEST_D1_ID,
          "--dir",
          "worker/migrations",
          "--local",
          "--persist-to",
          stateDir,
        ],
        {
          cwd: process.cwd(),
          env: { ...process.env, CI: "1" },
          detached: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      const migStdoutPromise = drainStreamBounded(migProc.stdout, 25_000);
      const migStderrPromise = drainStreamBounded(migProc.stderr, 25_000);

      const migBudget = Math.max(5_000, Math.min(20_000, startDeadline - Date.now()));
      const migExit = await withTimeout(migProc.exited, migBudget, "local test migration");
      const [, migStderr] = await Promise.all([migStdoutPromise, migStderrPromise]);
      // P3-2: Unconditionally reap any lingering child processes in the detached migration group
      // before clearing migProc!
      await terminateProcessTree(migProc);
      migProc = null;
      if (migExit !== 0) {
        throw new Error(`Local test migration failed (exit ${migExit}): ${migStderr}`);
      }

      // 2. Launch isolated Workers runtime (`--mode test`, remoteBindings: false)
      serverProc = Bun.spawn(
        [
          "node_modules/.bin/cf",
          "dev",
          "--mode",
          "test",
          "--",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--strictPort",
        ],
        {
          cwd: process.cwd(),
          env: {
            ...process.env,
            PICKY_MODE: "test",
            PICKY_PORT: String(port),
            PICKY_TEST_STATE: stateDir,
          },
          detached: true,
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        },
      );
      void drainStreamBounded(serverProc.stdout, 120_000);
      void drainStreamBounded(serverProc.stderr, 120_000);

      await waitForServerReady(baseUrl, serverProc, startDeadline);
    } catch (err) {
      await cleanupAll();
      throw err;
    }
  }, 60_000);

  afterAll(async () => {
    await cleanupAll();
  }, 15_000);

  it("runs complete Hybrid Album + Role Rename + External Memory API + Curation + Delete Queue lifecycle over real HTTP", async () => {
    // 1. Live health confirms strictly isolated `test` environment
    const liveRes = await fetch(`${baseUrl}/api/live`);
    expect(liveRes.status).toBe(200);
    const liveJson = (await liveRes.json()) as { status: string; environment: string };
    expect(liveJson.status).toBe("ok");
    expect(liveJson.environment).toBe("test");

    // 2. Register Bridge + verify session token minting
    const regRes = await fetch(`${baseUrl}/api/bridge/register`, {
      method: "PUT",
      headers: {
        "x-picky-bridge-key": "test-bridge-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        device_id: "e2e-mac-1",
        bridge_url: "https://picky-bridge.dev.hexly.ai",
        bridge_secret: "0123456789abcdef0123456789abcdef01234567",
        library_id: "E2E-LIB-UUID/L0/040",
      }),
    });
    expect(regRes.status).toBe(200);

    const sessionRes = await fetch(`${baseUrl}/api/session`);
    expect(sessionRes.status).toBe(200);
    const sessionJson = (await sessionRes.json()) as {
      environment: string;
      bridge: { available: boolean; sessionToken: string };
    };
    expect(sessionJson.environment).toBe("test");
    expect(sessionJson.bridge.available).toBe(true);
    expect(sessionJson.bridge.sessionToken.length).toBeGreaterThan(20);

    // 3. Upload R2 media via Bridge channel + ingest realistic dataset
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0xff, 0xd9]);
    for (const key of ["thumbs/512/e2e-1.jpg", "previews/1024/e2e-1.jpg", "thumbs/512/e2e-2.jpg"]) {
      const putRes = await fetch(`${baseUrl}/api/bridge/media/${key}`, {
        method: "PUT",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "image/jpeg",
        },
        body: jpegBytes,
      });
      expect(putRes.status).toBe(200);
    }

    const ingestRes = await fetch(`${baseUrl}/api/bridge/ingest`, {
      method: "POST",
      headers: {
        "x-picky-bridge-key": "test-bridge-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({
        device_id: "e2e-mac-1",
        library_id: "E2E-LIB-UUID/L0/040",
        snapshot_at: 1735341000,
        people: [
          {
            id: 1,
            role_hint: "孩子",
            display_name: null,
            external_alias: "小朋友",
            relationship: "child",
            photo_count: 2,
            source: "role_placeholder",
            created_at: 1735340000,
          },
        ],
        days: [
          {
            day_key: "2026-12-22",
            month_day: "12-22",
            photo_count: 3,
            pending_quiz_count: 1,
            sync_policy: "hd_preview",
            place_summary: "上海徐汇滨江",
            cities_json: JSON.stringify(["上海"]),
            story_title: "和 {{p:1}} 在滨江骑车",
            story_body: "冬日暖阳下和 {{p:1}} 沿江散步拍照。",
            key_activities_json: JSON.stringify(["骑车"]),
            mood_tags_json: JSON.stringify(["明媚"]),
            highlight_ids_json: JSON.stringify(["E1/L0/001"]),
            story_model: "auto/gemini-4-neon",
            story_tier: "deep",
            story_generated_at: 1735341000,
            triage_status: "unstarted",
          },
        ],
        photos: [
          {
            local_id: "E1/L0/001",
            asset_hash: "hash-e2e-1",
            filename: "IMG_E1.HEIC",
            uti: "public.heic",
            orig_bytes: 3_000_000,
            creation_ts: 1797900000,
            day_key: "2026-12-22",
            month_day: "12-22",
            pixel_width: 4032,
            pixel_height: 3024,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            burst_id: "cluster-e2e-1",
            cloud_sync_tier: "hd_preview",
            r2_thumb_key: "thumbs/512/e2e-1.jpg",
            r2_preview_key: "previews/1024/e2e-1.jpg",
            synced_at: 1735341000,
          },
          {
            local_id: "E2/L0/001",
            asset_hash: "hash-e2e-2",
            filename: "IMG_E2.HEIC",
            uti: "public.heic",
            orig_bytes: 2_800_000,
            creation_ts: 1797900003,
            day_key: "2026-12-22",
            month_day: "12-22",
            pixel_width: 4032,
            pixel_height: 3024,
            is_favorite: 0,
            adjustments_state: 0,
            can_delete: 1,
            burst_id: "cluster-e2e-1",
            cloud_sync_tier: "thumb_only",
            r2_thumb_key: "thumbs/512/e2e-2.jpg",
            r2_preview_key: null,
            synced_at: 1735341000,
          },
          {
            local_id: "EDOC/L0/001",
            asset_hash: "hash-e2e-doc",
            filename: "IMG_DOC.JPG",
            uti: "public.jpeg",
            orig_bytes: 1_200_000,
            creation_ts: 1797900500,
            day_key: "2026-12-22",
            month_day: "12-22",
            pixel_width: 2000,
            pixel_height: 3000,
            can_delete: 0,
            cloud_sync_tier: "none",
            r2_thumb_key: null,
            r2_preview_key: null,
            synced_at: 1735341000,
          },
        ],
        photo_ai_analysis: [
          {
            photo_id: "E1/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v3",
            effective_category: "people",
            category_probs_json: JSON.stringify({ people: 0.99 }),
            blur_prob: 0.01,
            qual_score: 3.6,
            triage_at: 1735341000,
            caption_zh: "{{p:1}} 滨江开心骑车",
            scene_tags_json: JSON.stringify(["滨江"]),
          },
          {
            photo_id: "E2/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v3",
            effective_category: "people",
            category_probs_json: JSON.stringify({ people: 0.98 }),
            blur_prob: 0.65,
            qual_score: 1.4,
            triage_at: 1735341000,
            caption_zh: "手抖连拍废片独特标签",
            scene_tags_json: JSON.stringify(["模糊"]),
          },
          {
            photo_id: "EDOC/L0/001",
            triage_model: "gemini-decision-2",
            triage_prompt_ver: "v3",
            effective_category: "document",
            category_probs_json: JSON.stringify({ document: 0.99 }),
            blur_prob: 0.01,
            qual_score: 2.8,
            triage_at: 1735341000,
            caption_zh: "重要疫苗本",
            scene_tags_json: JSON.stringify(["文档"]),
          },
        ],
        burst_clusters: [
          {
            id: "cluster-e2e-1",
            day_key: "2026-12-22",
            kind: "people_burst",
            start_ts: 1797900000,
            span_sec: 3,
            photo_count: 2,
            recommended_keep_count: 1,
            winner_photo_id: "E1/L0/001",
            winner_confidence: 0.94,
            cluster_status: "pending",
            updated_at: 1735341000,
            members: [
              { photo_id: "E1/L0/001", rank_order: 1, choice_prob: 0.94, recommended_keep: 1 },
              { photo_id: "E2/L0/001", rank_order: 2, choice_prob: 0.06, recommended_keep: 0 },
            ],
          },
        ],
      }),
    });
    expect(ingestRes.status).toBe(200);

    // 4. Rename person #1 -> album shows private nickname, external v1 API hides it
    const renameRes = await fetch(`${baseUrl}/api/people/1`, {
      method: "PATCH",
      headers: {
        origin: baseUrl,
        "content-type": "application/json",
      },
      body: JSON.stringify({ display_name: "私密小名E2E" }),
    });
    expect(renameRes.status).toBe(200);

    const albumDay = (await (await fetch(`${baseUrl}/api/days/2026-12-22`)).json()) as {
      day: { storyTitle: string };
    };
    expect(albumDay.day.storyTitle).toBe("和 私密小名E2E 在滨江骑车");

    const extMemDay = (await (
      await fetch(`${baseUrl}/api/v1/memories/day/2026-12-22`, {
        headers: { authorization: "Bearer test-memory-api-key" },
      })
    ).json()) as { day: { storyTitle: string } };
    expect(extMemDay.day.storyTitle).toBe("和 小朋友 在滨江骑车");

    const extLeakSearch = (await (
      await fetch(`${baseUrl}/api/v1/memories/search?q=${encodeURIComponent("私密小名E2E")}`, {
        headers: { authorization: "Bearer test-memory-api-key" },
      })
    ).json()) as { matches: unknown[] };
    expect(extLeakSearch.matches).toEqual([]);

    // 5. Curation: missing expected_version rejected (400); protected document blocked (409); burst resolved keeping E1 and staging E2
    const missingVerRes = await fetch(`${baseUrl}/api/triage/decisions`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ decisions: [{ photo_id: "E1/L0/001", decision: "keep" }] }),
    });
    expect(missingVerRes.status).toBe(400);

    const protRes = await fetch(`${baseUrl}/api/triage/decisions`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({
        decisions: [{ photo_id: "EDOC/L0/001", decision: "stage_delete", expected_version: 1 }],
      }),
    });
    expect(protRes.status).toBe(409);

    const triageRes = await fetch(`${baseUrl}/api/triage/decisions`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({
        cluster_id: "cluster-e2e-1",
        cluster_status: "resolved",
        decisions: [
          { photo_id: "E1/L0/001", decision: "keep", expected_version: 1 },
          { photo_id: "E2/L0/001", decision: "stage_delete", expected_version: 1 },
        ],
      }),
    });
    expect(triageRes.status).toBe(200);

    // 6. Cross-device Delete Queue with explicit photo_ids -> Bridge claim (execution_token + signed bridgeGrant) -> complete -> R2 & FTS purged
    const jobCreateRes = await fetch(`${baseUrl}/api/delete-jobs`, {
      method: "POST",
      headers: { origin: baseUrl, "content-type": "application/json" },
      body: JSON.stringify({ photo_ids: ["E2/L0/001"] }),
    });
    expect(jobCreateRes.status).toBe(201);
    const created = (await jobCreateRes.json()) as { job: { id: number; photoIds: string[] } };
    expect(created.job.photoIds).toEqual(["E2/L0/001"]);

    const claimRes = await fetch(`${baseUrl}/api/bridge/delete-jobs/${created.job.id}/claim`, {
      method: "POST",
      headers: {
        "x-picky-bridge-key": "test-bridge-key",
        "content-type": "application/json",
      },
      body: JSON.stringify({ claim_idempotency_key: "e2e-claim-key-1" }),
    });
    expect(claimRes.status).toBe(200);
    const claimed = (await claimRes.json()) as {
      executionToken: string;
      photoIds: string[];
      protectedIds: string[];
      bridgeGrant: {
        grantVersion: number;
        deviceId: string;
        jobId: number;
        executionToken: string;
        exp: number;
        sig: string;
      } | null;
    };
    expect(claimed.photoIds).toEqual(["E2/L0/001"]);
    expect(claimed.bridgeGrant?.grantVersion).toBe(3);
    expect(claimed.bridgeGrant?.deviceId).toBe("e2e-mac-1");
    // Verify exact Protocol v3 cryptographic signature match against registered bridge_secret
    const expectedGrantSig = await signBridgeDeleteGrant(
      {
        deviceId: "e2e-mac-1",
        jobId: created.job.id,
        executionToken: claimed.executionToken,
        localIds: claimed.photoIds,
        protectedIds: claimed.protectedIds,
        exp: claimed.bridgeGrant?.exp ?? 0,
      },
      "0123456789abcdef0123456789abcdef01234567",
    );
    expect(claimed.bridgeGrant?.sig).toBe(expectedGrantSig);

    // P0-1: Online consume-grant binds device + library + protocol_version=3 and transitions phase claimed -> executing
    const consumeRes = await fetch(
      `${baseUrl}/api/bridge/delete-jobs/${created.job.id}/consume-grant`,
      {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          protocol_version: 3,
          execution_token: claimed.executionToken,
          device_id: "e2e-mac-1",
          library_id: "E2E-LIB-UUID/L0/040",
          local_ids: claimed.photoIds,
          protected_ids: claimed.protectedIds,
        }),
      },
    );
    expect(consumeRes.status).toBe(200);
    const consumed = (await consumeRes.json()) as {
      approved: boolean;
      protocolVersion: number;
      executionNonce: string;
    };
    expect(consumed.approved).toBe(true);
    expect(consumed.protocolVersion).toBe(3);

    const executedAtMs = Date.now();
    const completionProof = await signBridgeCompletionProof(
      {
        deviceId: "e2e-mac-1",
        jobId: created.job.id,
        executionToken: claimed.executionToken,
        executionNonce: consumed.executionNonce,
        status: "completed",
        executedAtMs,
        deletedIds: ["E2/L0/001"],
        skippedIds: [],
      },
      "0123456789abcdef0123456789abcdef01234567",
    );

    const completeRes = await fetch(
      `${baseUrl}/api/bridge/delete-jobs/${created.job.id}/complete`,
      {
        method: "POST",
        headers: {
          "x-picky-bridge-key": "test-bridge-key",
          "content-type": "application/json",
        },
        body: JSON.stringify({
          execution_token: claimed.executionToken,
          execution_nonce: consumed.executionNonce,
          device_id: "e2e-mac-1",
          executed_at_ms: executedAtMs,
          completion_proof: completionProof,
          status: "completed",
          deleted_ids: ["E2/L0/001"],
          skipped_ids: [],
        }),
      },
    );
    expect(completeRes.status).toBe(200);

    // Confirm E2's R2 media returns 404 (purged) while E1's R2 preview still returns 200!
    expect((await fetch(`${baseUrl}/api/media/thumbs/512/e2e-2.jpg`)).status).toBe(404);
    expect((await fetch(`${baseUrl}/api/media/previews/1024/e2e-1.jpg`)).status).toBe(200);

    // Confirm E2 is gone from search AND from GET /api/days/2026-12-22 day detail!
    const searchGone = (await (
      await fetch(`${baseUrl}/api/search?q=${encodeURIComponent("废片独特标签")}`)
    ).json()) as { photos: unknown[] };
    expect(searchGone.photos).toEqual([]);

    const dayAfterDelete = (await (await fetch(`${baseUrl}/api/days/2026-12-22`)).json()) as {
      day: { photoCount: number };
      photos: Array<{ localId: string }>;
    };
    expect(dayAfterDelete.day.photoCount).toBe(2);
    expect(dayAfterDelete.photos.map((p) => p.localId).sort()).toEqual([
      "E1/L0/001",
      "EDOC/L0/001",
    ]);
  }, 30_000);
});
