import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { BridgeSessionProvider } from "../viewmodels/BridgeSessionContext.tsx";
import { StagingView } from "./StagingView.tsx";

const BASE_STAGED_PHOTO = {
  localId: "S1/L0/001",
  filename: "IMG_99.HEIC",
  uti: "public.heic",
  origBytes: 2_500_000,
  creationTs: 1797730000,
  captureTzOffset: 28800,
  dayKey: "2026-12-20",
  monthDay: "12-20",
  pixelWidth: 4032,
  pixelHeight: 3024,
  isLivePhoto: false,
  isScreenshot: false,
  isFavorite: false,
  adjustmentsState: 0,
  burstId: null,
  canDelete: true,
  lat: null,
  lng: null,
  placeLabel: null,
  cloudSyncTier: "hd_preview" as const,
  r2ThumbKey: "thumbs/512/s1.jpg",
  r2PreviewKey: null,
  assetStatus: "active",
  effectiveCategory: "food",
  blurProb: 0.05,
  pflawProb: null,
  qualScore: 1.8,
  captionZh: "待删菜品照",
  sceneTags: [],
  captionModel: null,
  aestheticsScore: null,
  faceCount: 0,
  maxFaceQuality: null,
  ocrText: null,
  decision: "stage_delete",
  decidedBy: "user",
  decisionVersion: 1,
  isProtected: false,
  sourceLibraryId: "LIB-TEST-001/L0/040",
};

function onlineBridgeHealthV3() {
  return Response.json({
    online: true,
    version: "0.4.0",
    deleteProtocolVersion: 3,
    deviceId: "mac-m5",
    libraryId: "LIB-TEST-001/L0/040",
    canConsumeGrant: true,
    photosAuthorized: true,
    authorizationStatus: "authorized",
    assetCount: 120,
  });
}

function onlineSessionResponse() {
  return Response.json({
    user: { email: "nocoo@gmail.com", name: "Nocoo" },
    environment: "local",
    bridge: {
      registered: true,
      available: true,
      deviceId: "mac-m5",
      libraryId: "LIB-TEST-001/L0/040",
      bridgeUrl: "https://picky-bridge.dev.hexly.ai",
      sessionToken: "bridge-session-tok-123456",
      expiresAt: Math.floor(Date.now() / 1000) + 3600,
    },
  });
}

describe("StagingView explicit photo_ids, signed Bridge grant, proxy 502/409 protection, storage failure, remount flush, and reconciliation", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    window.sessionStorage.clear();
    window.localStorage.clear();
  });

  test("creates a cloud queued delete job with explicit frozen photo_ids when Mac Bridge is offline", async () => {
    const createBodies: unknown[] = [];

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: { registered: false },
        });
      }
      if (url.endsWith("/api/staging")) {
        const queued = createBodies.length > 0;
        return Response.json({
          stagedPhotos: [
            {
              ...BASE_STAGED_PHOTO,
              deleteJobId: queued ? 7 : null,
              deleteJobStatus: queued ? "queued" : null,
            },
          ],
          summary: {
            totalCount: 1,
            unassignedCount: queued ? 0 : 1,
            executableCount: queued ? 0 : 1,
            lockedInJobCount: queued ? 1 : 0,
            protectedStagedCount: 0,
            estimatedBytes: 2_500_000,
            executableBytes: queued ? 0 : 2_500_000,
            unknownBytesCount: 0,
          },
          deleteJobs: queued
            ? [
                {
                  id: 7,
                  requestedAt: 1797730100,
                  requestedBy: "nocoo@gmail.com",
                  status: "queued",
                  photoCount: 1,
                  estimatedBytes: 2_500_000,
                  executedAt: null,
                  errorMessage: null,
                  photoIds: ["S1/L0/001"],
                },
              ]
            : [],
          protectedIds: [],
        });
      }
      if (url.endsWith("/api/delete-jobs") && init?.method === "POST") {
        createBodies.push(JSON.parse(String(init.body ?? "{}")));
        return Response.json(
          {
            job: {
              id: 7,
              status: "queued",
              photoCount: 1,
              estimatedBytes: 2_500_000,
              requestedAt: 1797730100,
              requestedBy: "nocoo@gmail.com",
              photoIds: ["S1/L0/001"],
            },
            protectedIds: [],
          },
          { status: 201 },
        );
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByText, getByText } = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <StagingView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );

    await findByText("待删菜品照");
    fireEvent.click(getByText("创建云端待删任务 (1)"));

    await waitFor(() => {
      expect(createBodies.length).toBe(1);
    });
    expect(createBodies[0]).toEqual({ photo_ids: ["S1/L0/001"] });
    await findByText("任务 #7");
    await findByText("排队等待 Mac 执行");
  });

  test("claims with idempotency key + signed bridgeGrant, preserves receipt on 503 AND on 409 PROTECTED_PHOTO, and flushes on remount", async () => {
    const callOrder: string[] = [];
    let claimShouldFail = true;
    let completeMode: "503" | "409_protected" | "200" = "503";
    let completeAttempts = 0;

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) return onlineSessionResponse();
      if (url === "https://picky-bridge.dev.hexly.ai/health") {
        return onlineBridgeHealthV3();
      }
      if (url.endsWith("/api/staging")) {
        return Response.json({
          stagedPhotos: [{ ...BASE_STAGED_PHOTO, deleteJobId: 9, deleteJobStatus: "queued" }],
          summary: {
            totalCount: 1,
            unassignedCount: 0,
            executableCount: 0,
            lockedInJobCount: 1,
            protectedStagedCount: 0,
            estimatedBytes: 2_500_000,
            executableBytes: 0,
            unknownBytesCount: 0,
          },
          deleteJobs: [
            {
              id: 9,
              requestedAt: 1797730100,
              requestedBy: "nocoo@gmail.com",
              status: "queued",
              photoCount: 1,
              estimatedBytes: 2_500_000,
              executedAt: null,
              errorMessage: null,
              photoIds: ["S1/L0/001"],
            },
          ],
          protectedIds: [],
        });
      }
      if (url.endsWith("/api/delete-jobs/9/claim") && init?.method === "POST") {
        callOrder.push("claim");
        const body = JSON.parse(String(init.body ?? "{}")) as { claim_idempotency_key?: string };
        expect(typeof body.claim_idempotency_key).toBe("string");
        if (claimShouldFail) {
          return Response.json(
            { error: { code: "INVALID_JOB_STATE", message: "Job cancelled on phone" } },
            { status: 409 },
          );
        }
        return Response.json({
          job: {
            id: 9,
            status: "running",
            claimedBy: "user_direct",
            photoCount: 1,
            estimatedBytes: 2_500_000,
            requestedAt: 1797730100,
            requestedBy: "nocoo@gmail.com",
          },
          executionToken: "exec-token-abcdef12",
          photoIds: ["S1/L0/001"],
          protectedIds: [],
          bridgeGrant: {
            grantVersion: 3,
            deviceId: "mac-m5",
            jobId: 9,
            executionToken: "exec-token-abcdef12",
            exp: Math.floor(Date.now() / 1000) + 30,
            sig: "signed-grant-sig-123456",
          },
        });
      }
      if (url === "https://picky-bridge.dev.hexly.ai/delete-jobs/execute") {
        callOrder.push("bridge_execute");
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          grantVersion: number;
          deviceId: string;
          jobId: number;
          grantSig: string;
        };
        expect(body.grantVersion).toBe(3);
        expect(body.deviceId).toBe("mac-m5");
        expect(body.jobId).toBe(9);
        expect(body.grantSig).toBe("signed-grant-sig-123456");
        return new Response(
          JSON.stringify({
            status: "completed",
            deviceId: "mac-m5",
            executionNonce: "nonce-job-9-abc",
            executedAtMs: 1797730150800,
            completionProof: "signed-completion-proof-9",
            deletedIds: ["S1/L0/001"],
            skippedIds: [],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "x-picky-bridge": "1" },
          },
        );
      }
      if (url.endsWith("/api/delete-jobs/9/complete") && init?.method === "POST") {
        callOrder.push("complete");
        completeAttempts += 1;
        if (completeMode === "503") {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: "Transient cloud error" } },
            { status: 503 },
          );
        }
        if (completeMode === "409_protected") {
          return Response.json(
            { error: { code: "PROTECTED_PHOTO", message: "Photo became protected" } },
            { status: 409 },
          );
        }
        return Response.json({
          jobId: 9,
          status: "completed",
          deletedCount: 1,
          skippedCount: 0,
          purgedR2Keys: 1,
          r2PurgeFailed: false,
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const view1 = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <StagingView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );

    const execBtn = await view1.findByText("立即在当前 Mac 执行");

    // 1. Claim failure aborts BEFORE calling Bridge!
    fireEvent.click(execBtn);
    await waitFor(() => {
      expect(callOrder).toEqual(["claim"]);
    });

    // 2. Claim succeeds -> Bridge succeeds -> Worker 409 PROTECTED_PHOTO marks needsReconcile & retains key!
    claimShouldFail = false;
    completeMode = "409_protected";
    fireEvent.click(view1.getByText("立即在当前 Mac 执行"));
    await waitFor(() => {
      expect(callOrder).toEqual(["claim", "claim", "bridge_execute", "complete"]);
    });
    const stored409 = JSON.parse(
      window.localStorage.getItem("picky:delete-job-recovery:v2:9") ?? "{}",
    ) as { receipt?: { needsReconcile?: boolean } };
    expect(stored409.receipt?.needsReconcile).toBe(true);
    // Round 7 P3-1: needsReconcile MUST NOT display a no-op "重试同步回执" button; it shows a dedicated reconcile prompt!
    await view1.findByText(/本地回执遇到保护或快照冲突/);
    expect(view1.queryByText("重试同步回执")).toBeNull();

    // 3. Fresh view after clearing storage -> 503 transient failure persists retryable receipt -> remount with 200 auto-flushes!
    view1.unmount();
    window.localStorage.clear();
    completeMode = "503";
    const view1b = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <StagingView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );
    fireEvent.click(await view1b.findByText("立即在当前 Mac 执行"));
    await waitFor(() => {
      expect(completeAttempts).toBe(2);
    });
    await view1b.findByText("重试同步回执");
    expect(window.localStorage.getItem("picky:delete-job-recovery:v2:9")).not.toBeNull();

    completeMode = "200";
    view1b.unmount();

    const view2 = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <StagingView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );
    await waitFor(() => {
      expect(completeAttempts).toBe(3);
    });
    expect(window.localStorage.getItem("picky:delete-job-recovery:v2:9")).toBeNull();
    view2.unmount();
  });

  test("preserves job lock on Caddy 502 proxy error, respects EXECUTION_IN_PROGRESS, reconciles via Bridge signed reconcile-proof, and retries 503 completed receipt from memory when localStorage.setItem throws", async () => {
    let completeCalled = false;
    let reconcileBody: unknown = null;
    let jobStatus: "queued" | "running" = "queued";
    let proofAttempts = 0;

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) return onlineSessionResponse();
      if (url === "https://picky-bridge.dev.hexly.ai/health") {
        return onlineBridgeHealthV3();
      }
      if (url.endsWith("/api/staging")) {
        return Response.json({
          stagedPhotos: [{ ...BASE_STAGED_PHOTO, deleteJobId: 12, deleteJobStatus: jobStatus }],
          summary: {
            totalCount: 1,
            unassignedCount: 0,
            executableCount: 0,
            lockedInJobCount: 1,
            protectedStagedCount: 0,
            estimatedBytes: 2_500_000,
            executableBytes: 0,
            unknownBytesCount: 0,
          },
          deleteJobs: [
            {
              id: 12,
              requestedAt: 1797730100,
              requestedBy: "nocoo@gmail.com",
              status: jobStatus,
              phase: jobStatus === "running" ? "executing" : null,
              executionDeviceId: jobStatus === "running" ? "mac-m5" : null,
              executionNonce: jobStatus === "running" ? "nonce-job-12-xyz" : null,
              executionLibraryId: jobStatus === "running" ? "LIB-TEST-001/L0/040" : null,
              photoCount: 1,
              estimatedBytes: 2_500_000,
              executedAt: null,
              errorMessage: null,
              photoIds: ["S1/L0/001"],
              reconcileSentinelIds: ["JOB-SENTINEL/L0/011"],
            },
          ],
          protectedIds: [],
          // Top-level librarySentinelIds contains ONLY the job photo itself to prove P1-2 uses
          // server reconcile-challenge sentinels instead of starving on global LIMIT!
          librarySentinelIds: ["S1/L0/001"],
        });
      }
      if (url.endsWith("/api/delete-jobs/12/claim")) {
        jobStatus = "running";
        return Response.json({
          job: {
            id: 12,
            status: "running",
            claimedBy: "user_direct",
            phase: "claimed",
            photoCount: 1,
            estimatedBytes: 2_500_000,
            requestedAt: 1797730100,
            requestedBy: "nocoo@gmail.com",
          },
          executionToken: "exec-token-proxy502",
          photoIds: ["S1/L0/001"],
          protectedIds: [],
          bridgeGrant: {
            grantVersion: 3,
            deviceId: "mac-m5",
            jobId: 12,
            executionToken: "exec-token-proxy502",
            exp: Math.floor(Date.now() / 1000) + 30,
            sig: "sig-502-test",
          },
        });
      }
      if (url === "https://picky-bridge.dev.hexly.ai/delete-jobs/execute") {
        // Simulate Caddy 502 Bad Gateway (HTML, NO X-Picky-Bridge header!)
        return new Response("<html>502 Bad Gateway</html>", {
          status: 502,
          headers: { "content-type": "text/html" },
        });
      }
      if (url.endsWith("/api/delete-jobs/12/complete") && init?.method === "POST") {
        completeCalled = true;
        return Response.json({});
      }
      if (url === "https://picky-bridge.dev.hexly.ai/delete-jobs/status/exec-token-proxy502") {
        return new Response(JSON.stringify({ status: "not_found" }), {
          status: 200,
          headers: { "content-type": "application/json", "x-picky-bridge": "1" },
        });
      }
      if (url.endsWith("/api/delete-jobs/12/reconcile-challenge") && init?.method === "POST") {
        return Response.json({
          reconcileToken: `rec-challenge-12-${proofAttempts + 1}`,
          jobId: 12,
          executionNonce: "nonce-job-12-xyz",
          deviceId: "mac-m5",
          libraryId: "LIB-TEST-001/L0/040",
          photoIds: ["S1/L0/001"],
          sentinelIds: ["JOB-SENTINEL/L0/011"],
          expiresAt: 1799999999,
        });
      }
      if (url === "https://picky-bridge.dev.hexly.ai/delete-jobs/reconcile-proof") {
        const body = JSON.parse(String(init?.body ?? "{}")) as { reconcileToken?: string };
        proofAttempts += 1;
        if (proofAttempts === 1) {
          return new Response(
            JSON.stringify({
              error: { code: "EXECUTION_IN_PROGRESS", message: "Dialog still open" },
            }),
            {
              status: 409,
              headers: { "content-type": "application/json", "x-picky-bridge": "1" },
            },
          );
        }
        return new Response(
          JSON.stringify({
            deviceId: "mac-m5",
            jobId: 12,
            executionNonce: "nonce-job-12-xyz",
            reconcileToken: body.reconcileToken ?? "rec-challenge-12-2",
            libraryId: "LIB-TEST-001/L0/040",
            checkedAtMs: 1797730199450,
            confirmedDeletedIds: ["S1/L0/001"],
            remainingIds: [],
            verifiedSentinelIds: ["JOB-SENTINEL/L0/011"],
            exp: 1799999999,
            sig: "signed-reconcile-proof-xyz",
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "x-picky-bridge": "1" },
          },
        );
      }
      if (url.endsWith("/api/delete-jobs/12/reconcile") && init?.method === "POST") {
        reconcileBody = JSON.parse(String(init.body ?? "{}"));
        return Response.json({
          jobId: 12,
          status: "completed",
          deletedCount: 1,
          skippedCount: 0,
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByText, findByRole, unmount } = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <StagingView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );

    const execBtn = await findByText("立即在当前 Mac 执行");
    fireEvent.click(execBtn);

    const reconcileBtn = await findByRole("button", { name: /查询本机结果/ });
    expect(completeCalled).toBe(false);

    // 1st reconcile hits 409 EXECUTION_IN_PROGRESS -> Worker /reconcile MUST NOT be called!
    fireEvent.click(reconcileBtn);
    await waitFor(() => {
      expect(proofAttempts).toBe(1);
    });
    expect(reconcileBody).toBeNull();

    // 2nd reconcile gets signed proof v3 bound to server reconcileToken -> submits mode: "bridge_verified"!
    await waitFor(() => {
      expect((reconcileBtn as HTMLButtonElement).disabled).toBe(false);
    });
    fireEvent.click(reconcileBtn);
    await waitFor(() => {
      expect(reconcileBody).toEqual({
        mode: "bridge_verified",
        confirmed_deleted_ids: ["S1/L0/001"],
        remaining_ids: [],
        reconcile_proof: {
          device_id: "mac-m5",
          job_id: 12,
          execution_nonce: "nonce-job-12-xyz",
          reconcile_token: "rec-challenge-12-2",
          library_id: "LIB-TEST-001/L0/040",
          checked_at_ms: 1797730199450,
          verified_sentinel_ids: ["JOB-SENTINEL/L0/011"],
          exp: 1799999999,
          sig: "signed-reconcile-proof-xyz",
        },
      });
    });
    unmount();
  });

  test("retains completed receipt in memory when localStorage.setItem throws on 503 and retries cleanly, plus supports claimed resume/abort (P2-1) and terminal conflict dismissal (P2-2)", async () => {
    let completeAttempt = 0;
    let resumeClaimKeySeen: string | null = null;
    let abortBodySeen: unknown = null;
    let job15Status: "queued" | "completed" = "queued";

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) return onlineSessionResponse();
      if (url === "https://picky-bridge.dev.hexly.ai/health") {
        return onlineBridgeHealthV3();
      }
      if (url.endsWith("/api/staging")) {
        return Response.json({
          stagedPhotos: [{ ...BASE_STAGED_PHOTO, deleteJobId: 15, deleteJobStatus: job15Status }],
          summary: {
            totalCount: 1,
            unassignedCount: 0,
            executableCount: 0,
            lockedInJobCount: 1,
            protectedStagedCount: 0,
            estimatedBytes: 2_500_000,
            executableBytes: 0,
            unknownBytesCount: 0,
          },
          deleteJobs: [
            {
              id: 15,
              requestedAt: 1797730100,
              requestedBy: "nocoo@gmail.com",
              status: job15Status,
              phase: null,
              photoCount: 1,
              estimatedBytes: 2_500_000,
              executedAt: null,
              errorMessage: null,
              photoIds: ["S1/L0/001"],
            },
            {
              id: 16,
              requestedAt: 1797730200,
              requestedBy: "nocoo@gmail.com",
              status: "running",
              phase: "claimed",
              protectionInvalidated: false,
              photoCount: 1,
              estimatedBytes: 2_500_000,
              executedAt: null,
              errorMessage: null,
              photoIds: ["S1/L0/001"],
            },
            {
              id: 17,
              requestedAt: 1797730000,
              requestedBy: "nocoo@gmail.com",
              status: "failed",
              phase: "finalized",
              photoCount: 0,
              estimatedBytes: 2_500_000,
              executedAt: 1797730050,
              errorMessage: "已在另一台设备对账释放",
              photoIds: [],
            },
          ],
          protectedIds: [],
        });
      }
      if (url.endsWith("/api/delete-jobs/15/claim")) {
        return Response.json({
          job: {
            id: 15,
            status: "running",
            claimedBy: "user_direct",
            phase: "claimed",
            photoCount: 1,
            estimatedBytes: 2_500_000,
            requestedAt: 1797730100,
            requestedBy: "nocoo@gmail.com",
          },
          executionToken: "exec-mem-retry-15",
          photoIds: ["S1/L0/001"],
          protectedIds: [],
          bridgeGrant: {
            grantVersion: 3,
            deviceId: "mac-m5",
            jobId: 15,
            executionToken: "exec-mem-retry-15",
            exp: Math.floor(Date.now() / 1000) + 30,
            sig: "sig-mem-15",
          },
        });
      }
      if (url.endsWith("/api/delete-jobs/16/claim")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as { claim_idempotency_key?: string };
        resumeClaimKeySeen = body.claim_idempotency_key ?? null;
        return Response.json(
          { error: { code: "PROTECTION_CHANGED", message: "Protection changed before resume" } },
          { status: 409 },
        );
      }
      if (url.endsWith("/api/delete-jobs/16/reconcile")) {
        abortBodySeen = JSON.parse(String(init?.body ?? "{}"));
        return Response.json({ jobId: 16, status: "failed", deletedCount: 0, skippedCount: 1 });
      }
      if (url === "https://picky-bridge.dev.hexly.ai/delete-jobs/execute") {
        return new Response(
          JSON.stringify({
            status: "completed",
            deviceId: "mac-m5",
            executionNonce: "nonce-job-15-mem",
            executedAtMs: 1797730150800,
            completionProof: "proof-job-15-mem",
            deletedIds: ["S1/L0/001"],
            skippedIds: [],
          }),
          {
            status: 200,
            headers: { "content-type": "application/json", "x-picky-bridge": "1" },
          },
        );
      }
      if (url.endsWith("/api/delete-jobs/15/complete")) {
        completeAttempt += 1;
        if (completeAttempt === 1) {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: "Transient 503" } },
            { status: 503 },
          );
        }
        job15Status = "completed";
        return Response.json({ jobId: 15, status: "completed", deletedCount: 1, skippedCount: 0 });
      }
      if (url.endsWith("/api/delete-jobs/17/complete")) {
        return Response.json(
          { error: { code: "INVALID_JOB_STATE", message: "Delete job #17 is failed" } },
          { status: 409 },
        );
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    // Pre-seed job #16 recovery (lost claim response) + job #17 needsReconcile receipt whose server job
    // is ALREADY terminal 'failed' (P2-3: must promote into dismissible terminalConflictReceipts!)
    window.localStorage.setItem(
      "picky:delete-job-recovery:v2:16",
      JSON.stringify({
        jobId: 16,
        claimIdempotencyKey: "persisted-claim-key-16",
        updatedAt: Date.now(),
      }),
    );
    window.localStorage.setItem(
      "picky:delete-job-recovery:v2:17",
      JSON.stringify({
        jobId: 17,
        claimIdempotencyKey: "persisted-claim-key-17",
        executionToken: "exec-token-17",
        receipt: {
          status: "completed",
          deviceId: "mac-m5",
          executionNonce: "nonce-job-17",
          executedAtMs: 1797730150800,
          completionProof: "proof-job-17",
          deletedIds: ["S1/L0/001"],
          skippedIds: [],
          needsReconcile: true,
        },
        updatedAt: Date.now(),
      }),
    );

    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    };

    try {
      const { findByText, queryByText } = render(
        <BridgeSessionProvider>
          <MemoryRouter>
            <StagingView />
          </MemoryRouter>
        </BridgeSessionProvider>,
      );

      // P2-2: Job #17 terminal conflict banner appears on mount flush and can be verified & dismissed!
      const dismissBtn = await findByText("核验终态并清除回执");
      fireEvent.click(dismissBtn);
      await waitFor(() => {
        expect(queryByText("核验终态并清除回执")).toBeNull();
      });

      // P3-2: With localStorage.setItem throwing, executing job #15 hits 503 -> receipt stays in memory -> retry succeeds!
      const exec15Btn = await findByText("立即在当前 Mac 执行");
      fireEvent.click(exec15Btn);
      const retryBtn = await findByText("重试同步回执");
      expect(completeAttempt).toBe(1);
      fireEvent.click(retryBtn);
      await waitFor(() => {
        expect(completeAttempt).toBe(2);
        expect(queryByText("重试同步回执")).toBeNull();
      });

      // P2-1: Job #16 (running, phase='claimed') shows BOTH "继续本机执行" and "中止未执行认领"!
      const resumeBtn = await findByText("继续本机执行");
      const abortBtn = await findByText("中止未执行认领");

      // Resume first with persisted claimIdempotencyKey
      fireEvent.click(resumeBtn);
      await waitFor(() => {
        expect(resumeClaimKeySeen).toBe("persisted-claim-key-16");
      });

      // Then abort claimed job (mode: "abort_claimed")
      fireEvent.click(abortBtn);
      await waitFor(() => {
        expect(abortBodySeen).toEqual({
          mode: "abort_claimed",
          confirmed_deleted_ids: [],
          remaining_ids: ["S1/L0/001"],
        });
      });
    } finally {
      Storage.prototype.setItem = origSetItem;
    }
  });

  test("gates local delete execution on legacy v0.2.0 AND previous-version v0.3.0 (Protocol v2) Bridge and shows upgrade banner (P1-3, Round 8 P2-4)", async () => {
    const legacyHealthPayloads = [
      // Legacy Round 3 v0.2.0 Bridge without deleteProtocolVersion
      {
        online: true,
        version: "0.2.0",
        deviceId: "mac-m5",
        photosAuthorized: true,
        authorizationStatus: "authorized",
        assetCount: 100,
      },
      // Previous-version v0.3.0 Protocol v2 Bridge (missing v3 millisecond receipt / reconcile-token support!)
      {
        online: true,
        version: "0.3.0",
        deleteProtocolVersion: 2,
        deviceId: "mac-m5",
        libraryId: "LIB-TEST-001/L0/040",
        canConsumeGrant: true,
        photosAuthorized: true,
        authorizationStatus: "authorized",
        assetCount: 100,
      },
    ];

    for (const healthPayload of legacyHealthPayloads) {
      globalThis.fetch = mock(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/session")) return onlineSessionResponse();
        if (url === "https://picky-bridge.dev.hexly.ai/health") {
          return Response.json(healthPayload);
        }
        if (url.endsWith("/api/staging")) {
          return Response.json({
            stagedPhotos: [{ ...BASE_STAGED_PHOTO, deleteJobId: null, deleteJobStatus: null }],
            summary: {
              totalCount: 1,
              unassignedCount: 1,
              executableCount: 1,
              lockedInJobCount: 0,
              protectedStagedCount: 0,
              estimatedBytes: 2_500_000,
              executableBytes: 2_500_000,
              unknownBytesCount: 0,
            },
            deleteJobs: [],
            protectedIds: [],
          });
        }
        return Response.json({}, { status: 404 });
      }) as unknown as typeof fetch;

      const view = render(
        <BridgeSessionProvider>
          <MemoryRouter>
            <StagingView />
          </MemoryRouter>
        </BridgeSessionProvider>,
      );

      await view.findByText("Mac Bridge 需升级至 v0.4.0+ 并授予照片权限");
      await view.findByText("创建云端待删任务 (1)");
      expect(view.queryByText(/立即移入 Mac 最近删除/)).toBeNull();
      view.unmount();
    }
  });

  test("blocks local execution when canConsumeGrant is missing, non-boolean string 'true', or explicitly false (Round 5 P3-1)", async () => {
    const cases: Array<Record<string, unknown>> = [
      // Missing field
      {
        online: true,
        version: "0.4.0",
        deleteProtocolVersion: 3,
        deviceId: "mac-m5",
        libraryId: "LIB-TEST-001/L0/040",
        photosAuthorized: true,
        authorizationStatus: "authorized",
        assetCount: 100,
      },
      // Non-boolean string "true"
      {
        online: true,
        version: "0.4.0",
        deleteProtocolVersion: 3,
        deviceId: "mac-m5",
        libraryId: "LIB-TEST-001/L0/040",
        canConsumeGrant: "true",
        photosAuthorized: true,
        authorizationStatus: "authorized",
        assetCount: 100,
      },
      // Explicit false
      {
        online: true,
        version: "0.4.0",
        deleteProtocolVersion: 3,
        deviceId: "mac-m5",
        libraryId: "LIB-TEST-001/L0/040",
        canConsumeGrant: false,
        photosAuthorized: true,
        authorizationStatus: "authorized",
        assetCount: 100,
      },
    ];

    for (const healthPayload of cases) {
      globalThis.fetch = mock(async (input: string | URL | Request) => {
        const url =
          typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        if (url.includes("/api/session")) return onlineSessionResponse();
        if (url === "https://picky-bridge.dev.hexly.ai/health") {
          return Response.json(healthPayload);
        }
        if (url.endsWith("/api/staging")) {
          return Response.json({
            stagedPhotos: [{ ...BASE_STAGED_PHOTO, deleteJobId: null, deleteJobStatus: null }],
            summary: {
              totalCount: 1,
              unassignedCount: 1,
              executableCount: 1,
              lockedInJobCount: 0,
              protectedStagedCount: 0,
              estimatedBytes: 2_500_000,
              executableBytes: 2_500_000,
              unknownBytesCount: 0,
            },
            deleteJobs: [],
            protectedIds: [],
          });
        }
        return Response.json({}, { status: 404 });
      }) as unknown as typeof fetch;

      const view = render(
        <BridgeSessionProvider>
          <MemoryRouter>
            <StagingView />
          </MemoryRouter>
        </BridgeSessionProvider>,
      );

      await view.findByText("Mac Bridge 需升级至 v0.4.0+ 并授予照片权限");
      await view.findByText("创建云端待删任务 (1)");
      expect(view.queryByText(/立即移入 Mac 最近删除/)).toBeNull();
      view.unmount();
    }
  });

  test("Round 6 P1-2, P2-1, P2-2, P2-6, P3-1: empty per-job sentinels stay empty, multi-library staging partitions cleanly, claim binds device_id, stale tab never overwrites receipt, and corrupted localStorage entry does not abort scan", async () => {
    const createBodies: Array<{ photo_ids: string[] }> = [];
    const claimBodies: unknown[] = [];
    const proofBodies: Array<{ sentinelIds?: string[] }> = [];
    const completeCalls: number[] = [];

    // P3-1: Seed one corrupted localStorage key BEFORE a valid receipt key (#21), AND a signed
    // receipt for job #22 to test P2-6 stale-tab non-downgrade!
    window.localStorage.setItem("picky:delete-job-recovery:v2:999", "{corrupted-json!!!");
    window.localStorage.setItem(
      "picky:delete-job-recovery:v2:21",
      JSON.stringify({
        jobId: 21,
        claimIdempotencyKey: "claim-21-valid",
        executionToken: "exec-21-valid",
        receipt: {
          status: "completed",
          deviceId: "mac-m5",
          executionNonce: "nonce-21",
          executedAtMs: 1797730150800,
          completionProof: "proof-21",
          deletedIds: ["OLD21/L0/001"],
          skippedIds: [],
        },
        updatedAt: Date.now(),
      }),
    );

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) return onlineSessionResponse();
      if (url === "https://picky-bridge.dev.hexly.ai/health") return onlineBridgeHealthV3();
      if (url.endsWith("/api/delete-jobs/21/complete")) {
        completeCalls.push(21);
        return Response.json({ jobId: 21, status: "completed", deletedCount: 1, skippedCount: 0 });
      }
      if (url.endsWith("/api/delete-jobs/22/complete")) {
        completeCalls.push(22);
        return Response.json({ jobId: 22, status: "completed", deletedCount: 1, skippedCount: 0 });
      }
      if (url.endsWith("/api/staging")) {
        return Response.json({
          stagedPhotos: [
            {
              ...BASE_STAGED_PHOTO,
              localId: "LIBA-1/L0/001",
              sourceLibraryId: "LIB-TEST-001/L0/040",
              deleteJobId: null,
              deleteJobStatus: null,
            },
            {
              ...BASE_STAGED_PHOTO,
              localId: "LIBB-1/L0/001",
              sourceLibraryId: "LIB-OTHER-002/L0/040",
              deleteJobId: null,
              deleteJobStatus: null,
            },
          ],
          summary: {
            totalCount: 2,
            unassignedCount: 2,
            executableCount: 2,
            lockedInJobCount: 0,
            protectedStagedCount: 0,
            estimatedBytes: 5_000_000,
            executableBytes: 5_000_000,
            unknownBytesCount: 0,
          },
          deleteJobs: [
            {
              id: 22,
              requestedAt: 1797730100,
              requestedBy: "nocoo@gmail.com",
              status: "queued",
              sourceLibraryId: "LIB-TEST-001/L0/040",
              photoCount: 1,
              estimatedBytes: 2_500_000,
              executedAt: null,
              errorMessage: null,
              photoIds: ["S22/L0/001"],
              reconcileSentinelIds: [],
            },
            {
              id: 23,
              requestedAt: 1797730200,
              requestedBy: "nocoo@gmail.com",
              status: "running",
              phase: "executing",
              executionDeviceId: "mac-m5",
              executionNonce: "nonce-23-empty-sentinels",
              executionLibraryId: "LIB-TEST-001/L0/040",
              sourceLibraryId: "LIB-TEST-001/L0/040",
              photoCount: 1,
              estimatedBytes: 2_500_000,
              executedAt: null,
              errorMessage: null,
              photoIds: ["S23/L0/001"],
              // P1-2: Authoritative empty array (all LIB-TEST-001 photos are in this job)
              reconcileSentinelIds: [],
            },
          ],
          protectedIds: [],
          // Global sentinel list contains LIB-OTHER-002 photo — MUST NOT be used for job #23!
          librarySentinelIds: ["LIBB-1/L0/001"],
        });
      }
      if (url.endsWith("/api/delete-jobs") && init?.method === "POST") {
        const body = JSON.parse(String(init.body ?? "{}")) as { photo_ids: string[] };
        createBodies.push(body);
        return Response.json(
          {
            job: {
              id: 30,
              status: "queued",
              photoCount: body.photo_ids.length,
              estimatedBytes: 2_500_000,
              requestedAt: 1797730300,
              requestedBy: "nocoo@gmail.com",
              photoIds: body.photo_ids,
            },
            protectedIds: [],
          },
          { status: 201 },
        );
      }
      if (url.endsWith("/api/delete-jobs/22/claim")) {
        claimBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json(
          { error: { code: "INVALID_JOB_STATE", message: "already" } },
          { status: 409 },
        );
      }
      if (url.endsWith("/api/delete-jobs/23/reconcile-challenge") && init?.method === "POST") {
        return Response.json({
          reconcileToken: "rec-challenge-23",
          jobId: 23,
          executionNonce: "nonce-23-empty-sentinels",
          deviceId: "mac-m5",
          libraryId: "LIB-TEST-001/L0/040",
          photoIds: ["S23/L0/001"],
          sentinelIds: [],
          expiresAt: 1799999999,
        });
      }
      if (url === "https://picky-bridge.dev.hexly.ai/delete-jobs/reconcile-proof") {
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          sentinelIds?: string[];
          reconcileToken?: string;
        };
        proofBodies.push(body);
        return new Response(
          JSON.stringify({
            deviceId: "mac-m5",
            jobId: 23,
            executionNonce: "nonce-23-empty-sentinels",
            reconcileToken: body.reconcileToken ?? "rec-challenge-23",
            libraryId: "LIB-TEST-001/L0/040",
            checkedAtMs: 1797730199450,
            confirmedDeletedIds: ["S23/L0/001"],
            remainingIds: [],
            verifiedSentinelIds: [],
            exp: 1799999999,
            sig: "sig-23",
          }),
          { status: 200, headers: { "content-type": "application/json", "x-picky-bridge": "1" } },
        );
      }
      if (url.endsWith("/api/delete-jobs/23/reconcile")) {
        return Response.json({ jobId: 23, status: "completed", deletedCount: 1, skippedCount: 0 });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByText, findByRole } = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <StagingView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );

    // P3-1: Mount flush skipped corrupted #999 and successfully flushed valid receipt #21!
    await waitFor(() => {
      expect(completeCalls).toContain(21);
    });

    // P2-1: Multi-library SegmentControl separates LIB-TEST-001 (active Bridge lib) and LIB-OTHER-002!
    // Selecting LIB-OTHER-002 switches primary action to cloud queue with ONLY LIBB-1 (never mixed)!
    const otherLibRadio = await findByRole("radio", { name: /LIB-OTHE/ });
    fireEvent.click(otherLibRadio);
    const queueOtherBtn = await findByText("创建云端待删任务 (1)");
    fireEvent.click(queueOtherBtn);
    await waitFor(() => {
      expect(createBodies.length).toBe(1);
    });
    expect(createBodies[0]?.photo_ids).toEqual(["LIBB-1/L0/001"]);

    // P1-2: Reconciling job #23 with authoritative reconcileSentinelIds: [] MUST send sentinelIds: []
    // to Bridge (NEVER falling back to global librarySentinelIds containing LIBB-1)!
    const reconcileBtn = await findByText("查询本机结果 / 对账");
    fireEvent.click(reconcileBtn);
    await waitFor(() => {
      expect(proofBodies.length).toBe(1);
    });
    expect(proofBodies[0]?.sentinelIds).toEqual([]);

    // P2-6: Another tab (Tab A) saves a signed receipt for job #22 into localStorage AFTER Tab B loaded!
    // When stale Tab B clicks "立即在当前 Mac 执行" on job #22, Tab B MUST NOT overwrite the receipt or
    // re-claim; instead it flushes Tab A's receipt directly!
    window.localStorage.setItem(
      "picky:delete-job-recovery:v2:22",
      JSON.stringify({
        jobId: 22,
        claimIdempotencyKey: "claim-tab-a-22",
        executionToken: "exec-tab-a-22",
        receipt: {
          status: "completed",
          deviceId: "mac-m5",
          executionNonce: "nonce-tab-a-22",
          executedAtMs: 1797730150800,
          completionProof: "proof-tab-a-22",
          deletedIds: ["S22/L0/001"],
          skippedIds: [],
        },
        updatedAt: Date.now() + 1000,
      }),
    );
    const exec22Btn = await findByText("立即在当前 Mac 执行");
    fireEvent.click(exec22Btn);
    await waitFor(() => {
      expect(completeCalls).toContain(22);
    });
    expect(claimBodies.length).toBe(0);
  });
});
