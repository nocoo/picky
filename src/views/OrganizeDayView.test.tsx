import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { buildOrganizeTimelineBlocks, resolveOrganizeBurstClusters } from "../models/organize.ts";
import { BridgeSessionProvider } from "../viewmodels/BridgeSessionContext.tsx";
import {
  JOB_RECOVERY_KEY_PREFIX,
  clearSharedRecovery,
  readAllSharedRecoveries,
  resetSharedUnpersistedRecoveries,
} from "../viewmodels/protocol-v3-delete.ts";
import { notifyDayOrganized, useCloudDaysByKeys } from "../viewmodels/useCloudDaysByKeys.ts";
import { OrganizeDayView } from "./OrganizeDayView.tsx";

describe("OrganizeDayView single-screen AI workbench", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
    resetSharedUnpersistedRecoveries();
    window.localStorage.clear();
    window.sessionStorage.clear();
  });

  function makeOrganizeFetch(options?: {
    analyzeOverrides?: Partial<{ scenesComplete: boolean; clustersComplete: boolean }>;
    analyzeResponse?: (body: Record<string, unknown>) => Response | Promise<Response>;
    deleteJobId?: number;
    cloudDayResponse?: (dayKey: string) => Response | Promise<Response>;
    calendarResponse?: (url: URL) => Response | Promise<Response>;
    bridgeCommitResponse?: (body: Record<string, unknown>) => Response | Promise<Response>;
    cloudCommitResponse?: (body: Record<string, unknown>) => Response | Promise<Response>;
    claimDeleteResponse?: (
      body: Record<string, unknown>,
      createdIds: readonly string[],
    ) => Response | Promise<Response>;
    completeDeleteResponse?: (body: Record<string, unknown>) => Response | Promise<Response>;
    executeDeleteResponse?: (body: Record<string, unknown>) => Response | Promise<Response>;
    onAnalyze?: (body: Record<string, unknown>) => void;
    onBridgeCommit?: (body: Record<string, unknown>) => void;
    onCloudCommit?: (body: Record<string, unknown>) => void;
    onSyncPolicyPatch?: (body: Record<string, unknown>) => void;
    onDeleteStep?: (step: string, body: Record<string, unknown>) => void;
  }) {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    const jobId = options?.deleteJobId ?? 701;
    let lastCreatedDeleteIds: string[] = ["P2/L0/001"];

    return mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const method = (init?.method ?? "GET").toUpperCase();

      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: {
            registered: true,
            available: true,
            deviceId: "mac-org",
            bridgeUrl: "https://picky-bridge.dev.hexly.ai",
            libraryId: "LIB-ORG/L0/040",
            sessionToken: "tok-org",
            expiresAt: nowSec + 600,
          },
        });
      }
      if (url.endsWith("/health")) {
        return Response.json({
          online: true,
          version: "0.5.0",
          deleteProtocolVersion: 3,
          deviceId: "mac-org",
          libraryId: "LIB-ORG/L0/040",
          canConsumeGrant: true,
          canOrganize: true,
          photosAuthorized: true,
          authorizationStatus: "authorized",
          assetCount: 3,
        });
      }
      if (url.includes("/days/calendar")) {
        const parsed = new URL(url, "https://picky-bridge.dev.hexly.ai");
        if (options?.calendarResponse) {
          return options.calendarResponse(parsed);
        }
        return Response.json({
          totalDays: 2,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 2,
          signExp: exp,
          items: [
            {
              dayKey: "2026-12-28",
              photoCount: 3,
              coverLocalId: "P1/L0/001",
              coverSignedThumbPath: `/assets/P1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p1`,
              latestTs: nowSec - 10,
            },
            {
              dayKey: "2026-12-27",
              photoCount: 1,
              coverLocalId: "P9/L0/001",
              coverSignedThumbPath: `/assets/P9%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p9`,
              latestTs: nowSec - 86_400,
            },
          ],
        });
      }
      if (url.includes("/api/days/by-keys")) {
        return Response.json({ days: {} });
      }
      if (url.includes("/sync-policy") && method === "PATCH") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onSyncPolicyPatch?.(body);
        return Response.json({ ok: true, syncPolicy: body.sync_policy });
      }
      if (url.includes("/organize-commit") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onCloudCommit?.(body);
        if (options?.cloudCommitResponse) {
          return options.cloudCommitResponse(body);
        }
        const decisions = (body.decisions as Array<{ photo_id: string; decision: string }>) ?? [];
        const appliedKeepIds = decisions
          .filter((d) => d.decision === "keep")
          .map((d) => d.photo_id);
        const appliedDeleteIds = decisions
          .filter((d) => d.decision === "stage_delete")
          .map((d) => d.photo_id);
        return Response.json({
          dayKey: "2026-12-28",
          syncPolicy: body.sync_policy ?? "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 3 - appliedDeleteIds.length,
          stagedDeleteCount: appliedDeleteIds.length,
          appliedKeepIds,
          appliedDeleteIds,
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 3,
          ftsPending: false,
        });
      }
      if (url.match(/\/api\/days\/\d{4}-\d{2}-\d{2}$/)) {
        const dayKey = url.slice(-10);
        if (options?.cloudDayResponse) {
          return options.cloudDayResponse(dayKey);
        }
        return Response.json(
          { error: { code: "NOT_FOUND", message: "not synced" } },
          { status: 404 },
        );
      }
      if (url.includes("/assets/day/2026-12-27")) {
        return Response.json({
          dayKey: "2026-12-27",
          libraryId: "LIB-ORG/L0/040",
          totalCount: 1,
          signExp: exp,
          items: [
            {
              localId: "P9/L0/001",
              filename: "IMG_DAY27.HEIC",
              creationTs: nowSec - 86_400,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/P9%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p9`,
            },
          ],
        });
      }
      if (url.includes("/assets/day/")) {
        const dayKey = url.split("/assets/day/")[1]?.split("?")[0] ?? "2026-12-28";
        return Response.json({
          dayKey,
          libraryId: "LIB-ORG/L0/040",
          totalCount: 3,
          signExp: exp,
          items: [
            {
              localId: "P1/L0/001",
              filename: "IMG_KEEP.HEIC",
              creationTs: nowSec - 300,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: 39.9,
              lng: 116.4,
              signedThumbPath: `/assets/P1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p1`,
            },
            {
              localId: "P2/L0/001",
              filename: "IMG_BLUR.HEIC",
              creationTs: nowSec - 298,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: 39.9,
              lng: 116.4,
              signedThumbPath: `/assets/P2%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p2`,
            },
            {
              localId: "P3/L0/001",
              filename: "IMG_FAV.HEIC",
              creationTs: nowSec - 200,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: true,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: 39.9,
              lng: 116.4,
              signedThumbPath: `/assets/P3%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p3`,
            },
          ],
        });
      }
      if (url.endsWith("/organize/analyze")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onAnalyze?.(body);
        if (options?.analyzeResponse) {
          return options.analyzeResponse(body);
        }
        return Response.json({
          dayKey: body.dayKey ?? "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalPhotos: 3,
          analyzedAt: nowSec,
          triageModel: "gemini-decision-2",
          storyModel: "auto/gpt-6.1-terra",
          durationMs: 2400,
          scenesComplete: options?.analyzeOverrides?.scenesComplete ?? true,
          clustersComplete: options?.analyzeOverrides?.clustersComplete ?? true,
          warnings: [],
          verdicts: [
            {
              localId: "P1/L0/001",
              analyzed: true,
              recommendedAction: "keep",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "连拍组最佳（置信度 95%）",
              clusterId: "2026-12-28-c1",
              clusterRole: "burst_best",
              blurProb: 0.05,
              pflawProb: 0.02,
              qualScore: 3.7,
              categoryProbs: { people: 0.95 },
            },
            {
              localId: "P2/L0/001",
              analyzed: true,
              recommendedAction: "delete",
              bucket: "flawed",
              effectiveCategory: "people",
              reason: "主体严重模糊（模糊度 91%）",
              clusterId: "2026-12-28-c1",
              clusterRole: "burst_reject_high",
              blurProb: 0.91,
              pflawProb: 0.4,
              qualScore: 0.8,
              categoryProbs: { people: 0.9 },
            },
            {
              localId: "P3/L0/001",
              analyzed: true,
              recommendedAction: "protected",
              bucket: "keep",
              effectiveCategory: "scenery_life",
              reason: "已收藏照片，受保护",
              clusterId: null,
              clusterRole: null,
              blurProb: 0.05,
              pflawProb: null,
              qualScore: 3.5,
              categoryProbs: { scenery_life: 0.92 },
            },
          ],
          clusters: [],
          scenes: [
            {
              id: "2026-12-28-s1",
              seqIndex: 0,
              title: "冬日公园散步",
              timeRange: "11:55-12:00",
              placeLabel: "朝阳公园",
              photoIds: ["P1/L0/001", "P2/L0/001", "P3/L0/001"],
              summary: "阳光很好的公园散步时光。",
              decisionTip: "清理模糊的 P2。",
              startTs: nowSec - 300,
              endTs: nowSec - 200,
              centerLat: 39.9,
              centerLng: 116.4,
              coverPhotoId: "P1/L0/001",
            },
          ],
          story: {
            title: "冬日暖阳下的公园散步",
            body: "中午去公园走了一圈，阳光正好，拍下几张温暖的合影。",
            placeSummary: "朝阳公园",
            keyActivities: ["公园散步"],
            moodTags: ["明媚"],
            highlightIds: ["P1/L0/001", "P3/L0/001"],
            model: "auto/gpt-6.1-terra",
            tier: "standard",
          },
        });
      }
      if (url.endsWith("/organize/commit")) {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onBridgeCommit?.(body);
        if (options?.bridgeCommitResponse) {
          return options.bridgeCommitResponse(body);
        }
        const keepIds = (body.keepIds as string[]) ?? [];
        const deleteIds = (body.deleteIds as string[]) ?? [];
        return Response.json({
          dayKey: body.dayKey ?? "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          uploadedMedia: keepIds.length * 2,
          batchesIngested: 1,
          keepCount: keepIds.length,
          stagedDeleteCount: deleteIds.length,
        });
      }
      if (url.endsWith("/api/delete-jobs") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onDeleteStep?.("create", body);
        const ids = (body.photo_ids as string[]) ?? [];
        lastCreatedDeleteIds = ids;
        return Response.json(
          {
            job: {
              id: jobId,
              status: "queued",
              totalCount: ids.length,
              deletedCount: 0,
              skippedCount: 0,
              photoIds: ids,
              deletedIds: [],
              skippedIds: [],
              createdAt: nowSec,
              claimedAt: null,
              completedAt: null,
              errorMessage: null,
            },
          },
          { status: 201 },
        );
      }
      if (url.endsWith(`/api/delete-jobs/${jobId}/claim`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onDeleteStep?.("claim", body);
        if (options?.claimDeleteResponse) {
          return options.claimDeleteResponse(body, lastCreatedDeleteIds);
        }
        return Response.json({
          job: {
            id: jobId,
            status: "running",
            totalCount: lastCreatedDeleteIds.length,
            deletedCount: 0,
            skippedCount: 0,
            photoIds: lastCreatedDeleteIds,
            deletedIds: [],
            skippedIds: [],
            createdAt: nowSec,
            claimedAt: nowSec,
            completedAt: null,
            errorMessage: null,
          },
          photoIds: lastCreatedDeleteIds,
          protectedIds: ["P3/L0/001"],
          executionToken: `exec-tok-${jobId}`,
          bridgeGrant: {
            grantVersion: 3,
            deviceId: "mac-org",
            jobId,
            executionToken: `exec-tok-${jobId}`,
            exp: nowSec + 180,
            sig: `grant-sig-${jobId}`,
          },
        });
      }
      if (url.endsWith("/delete-jobs/execute") && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onDeleteStep?.("execute", body);
        if (options?.executeDeleteResponse) {
          return options.executeDeleteResponse(body);
        }
        return Response.json(
          {
            deviceId: "mac-org",
            executionNonce: `nonce-${jobId}`,
            executedAtMs: Date.now(),
            completionProof: `proof-sig-${jobId}`,
            deletedIds: lastCreatedDeleteIds,
            skippedIds: [],
          },
          { headers: { "x-picky-bridge": "1" } },
        );
      }
      if (url.endsWith(`/api/delete-jobs/${jobId}/complete`) && method === "POST") {
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        options?.onDeleteStep?.("complete", body);
        if (options?.completeDeleteResponse) {
          return options.completeDeleteResponse(body);
        }
        return Response.json({
          job: {
            id: jobId,
            status: "completed",
            totalCount: lastCreatedDeleteIds.length,
            deletedCount: lastCreatedDeleteIds.length,
            skippedCount: 0,
            photoIds: lastCreatedDeleteIds,
            deletedIds: lastCreatedDeleteIds,
            skippedIds: [],
            createdAt: nowSec,
            claimedAt: nowSec,
            completedAt: nowSec,
            errorMessage: null,
          },
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;
  }

  test("auto-starts AI analysis, lets user 1-click rescue, edit story, and commit with CAS + library + reconcile flags", async () => {
    let analyzeCalls = 0;
    let bridgeCommitBody: Record<string, unknown> | null = null;
    let cloudCommitBody: Record<string, unknown> | null = null;

    globalThis.fetch = makeOrganizeFetch({
      onAnalyze: () => {
        analyzeCalls += 1;
      },
      onBridgeCommit: (b) => {
        bridgeCommitBody = b;
      },
      onCloudCommit: (b) => {
        cloudCommitBody = b;
      },
    });

    const { findByText, getByLabelText, findByLabelText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByText("待清理 1");
    expect(analyzeCalls).toBe(1);
    const titleInput = (await findByLabelText("标题")) as HTMLInputElement;
    expect(titleInput.value).toBe("冬日暖阳下的公园散步");

    const favBtn = getByLabelText("IMG_FAV.HEIC 受保护，不可标记删除") as HTMLButtonElement;
    expect(favBtn.disabled).toBe(true);

    // One-click rescue AI-deleted P2 back to keep
    fireEvent.click(getByLabelText("点击勾回保留 IMG_BLUR.HEIC"));
    await findByText("已勾回");

    fireEvent.change(titleInput, { target: { value: "修改后的冬日公园故事" } });
    fireEvent.click(await findByText("保存并同步"));
    await findByText("2026-12-28 已同步");

    expect(bridgeCommitBody).not.toBeNull();
    const bCommit = bridgeCommitBody as unknown as {
      expectedLibraryId: string;
      keepIds: string[];
      deleteIds: string[];
      reconcileScenes: boolean;
      reconcileClusters: boolean;
    };
    expect(bCommit.expectedLibraryId).toBe("LIB-ORG/L0/040");
    expect(bCommit.keepIds.sort()).toEqual(["P1/L0/001", "P2/L0/001", "P3/L0/001"]);
    expect(bCommit.deleteIds).toEqual([]);
    expect(bCommit.reconcileScenes).toBe(true);
    expect(bCommit.reconcileClusters).toBe(true);

    const cCommit = cloudCommitBody as unknown as {
      story_title: string;
      decisions: Array<{ photo_id: string; decision: string; expected_version: number }>;
    };
    expect(cCommit.story_title).toBe("修改后的冬日公园故事");
    expect(cCommit.decisions).toEqual([
      { photo_id: "P1/L0/001", decision: "keep", expected_version: 1 },
      { photo_id: "P2/L0/001", decision: "keep", expected_version: 1 },
    ]);
  });

  test("executes Protocol v3 inline delete strictly on server-confirmed appliedDeleteIds (P1-1, P2-6)", async () => {
    const deleteSteps: Array<{ step: string; body: Record<string, unknown> }> = [];

    globalThis.fetch = makeOrganizeFetch({
      onDeleteStep: (step, body) => {
        deleteSteps.push({ step, body });
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: 1,
          appliedKeepIds: ["P1/L0/001"],
          appliedDeleteIds: ["P2/L0/001"],
          skippedProtectedIds: ["P3/L0/001"],
          skippedProtectedCount: 1,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 3,
          ftsPending: false,
        }),
    });

    const { findByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByText("待清理 1");
    fireEvent.click(await findByText("一键同步"));
    const delBtn = await findByText("立即删除（1）");

    fireEvent.click(delBtn);
    await findByText(/已通过 Protocol v3 将 1 张照片移入 Apple Photos「最近删除」/);

    expect(deleteSteps.map((s) => s.step)).toEqual(["create", "claim", "execute", "complete"]);
    // Exact strict schema contracts for all 4 Protocol v3 steps
    expect(deleteSteps[0]?.body).toEqual({ photo_ids: ["P2/L0/001"] });
    expect(deleteSteps[1]?.body.device_id).toBe("mac-org");
    expect(typeof deleteSteps[1]?.body.claim_idempotency_key).toBe("string");
    expect(deleteSteps[2]?.body).toEqual({
      grantVersion: 3,
      deviceId: "mac-org",
      jobId: 701,
      executionToken: "exec-tok-701",
      grantExp: expect.any(Number),
      grantSig: "grant-sig-701",
      localIds: ["P2/L0/001"],
      protectedIds: ["P3/L0/001"],
    });
    expect(deleteSteps[3]?.body).toEqual({
      execution_token: "exec-tok-701",
      execution_nonce: "nonce-701",
      device_id: "mac-org",
      executed_at_ms: expect.any(Number),
      completion_proof: "proof-sig-701",
      status: "completed",
      deleted_ids: ["P2/L0/001"],
      skipped_ids: [],
    });
    // Recovery record cleaned up after successful completion
    expect(window.localStorage.getItem(`${JOB_RECOVERY_KEY_PREFIX}701`)).toBeNull();
  });

  test("respects autoStart=false and commits manual edits with reconcileScenes=false & reconcileClusters=false (P1-7)", async () => {
    window.localStorage.setItem("picky:organize-auto-start", "0");
    let analyzeCalls = 0;
    let bridgeCommitBody: Record<string, unknown> | null = null;

    globalThis.fetch = makeOrganizeFetch({
      onAnalyze: () => {
        analyzeCalls += 1;
      },
      onBridgeCommit: (b) => {
        bridgeCommitBody = b;
      },
    });

    const { findByText, findByLabelText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByLabelText("点击标记清理 IMG_KEEP.HEIC");
    await new Promise((r) => setTimeout(r, 40));
    expect(analyzeCalls).toBe(0);

    const titleInput = (await findByLabelText("标题")) as HTMLInputElement;
    fireEvent.change(titleInput, { target: { value: "纯手动编写标题" } });
    fireEvent.click(await findByText("保存并同步"));
    await findByText("2026-12-28 已同步");

    const bCommit = bridgeCommitBody as unknown as {
      reconcileScenes: boolean;
      reconcileClusters: boolean;
      scenes: unknown[];
      clusters: unknown[];
    };
    expect(bCommit.reconcileScenes).toBe(false);
    expect(bCommit.reconcileClusters).toBe(false);
    expect(bCommit.scenes).toEqual([]);
    expect(bCommit.clusters).toEqual([]);
  });

  test("preserves raw {{p:id}} placeholders, skips auto-overwrite on already-organized days, uses CAS versions, and skips pre-PATCH on downgrade (P0-1, P1-2, P1-5, P3-3)", async () => {
    let analyzeCalls = 0;
    let syncPolicyPatchCalls = 0;
    let cloudCommitBody: Record<string, unknown> | null = null;
    const nowSec = Math.floor(Date.now() / 1000);

    globalThis.fetch = makeOrganizeFetch({
      onAnalyze: () => {
        analyzeCalls += 1;
      },
      onSyncPolicyPatch: () => {
        syncPolicyPatchCalls += 1;
      },
      onCloudCommit: (b) => {
        cloudCommitBody = b;
      },
      cloudDayResponse: () =>
        Response.json({
          day: {
            dayKey: "2026-12-28",
            monthDay: "12-28",
            photoCount: 3,
            pendingCurationCount: 0,
            syncPolicy: "hd_preview",
            placeSummary: "朝阳公园",
            cities: ["Beijing"],
            storyTitle: "带小明去公园",
            storyBody: "下午和小明在草坪上玩飞盘。",
            rawStoryTitle: "带{{p:42}}去公园",
            rawStoryBody: "下午和{{p:42}}在草坪上玩飞盘。",
            keyActivities: ["陪小明玩"],
            rawKeyActivities: ["陪{{p:42}}玩"],
            moodTags: ["温暖"],
            rawMoodTags: ["温暖"],
            highlightIds: ["P1/L0/001"],
            storyModel: "auto/gemini-4-neon",
            storyTier: "deep",
            storyGeneratedAt: nowSec - 60,
            triageStatus: "done",
            reviewedAt: nowSec - 60,
            highlights: [],
          },
          scenes: [],
          photos: [
            {
              localId: "P1/L0/001",
              decision: "keep",
              decidedBy: "user",
              decisionVersion: 3,
              effectiveCategory: "people",
            },
            {
              localId: "P2/L0/001",
              decision: "keep",
              decidedBy: "user",
              decisionVersion: 2,
              effectiveCategory: "people",
            },
          ],
          burstClusters: [],
        }),
    });

    const { findByLabelText, findByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    const titleInput = (await findByLabelText("标题")) as HTMLInputElement;
    const bodyInput = (await findByLabelText("正文")) as HTMLTextAreaElement;
    // Must hydrate raw {{p:42}}, NEVER rendered private display name "小明"!
    expect(titleInput.value).toBe("带{{p:42}}去公园");
    expect(bodyInput.value).toBe("下午和{{p:42}}在草坪上玩飞盘。");

    // Must NOT auto-run AI and clobber an already-organized day!
    await new Promise((r) => setTimeout(r, 40));
    expect(analyzeCalls).toBe(0);

    // Downgrade sync policy hd_preview -> thumb_only and save
    fireEvent.click(await findByText("仅缩略图"));
    fireEvent.click(await findByText("保存并同步"));
    await findByText("2026-12-28 已同步");

    // Downgrade MUST NOT trigger destructive pre-ingest PATCH /sync-policy (P1-5)
    expect(syncPolicyPatchCalls).toBe(0);

    const cCommit = cloudCommitBody as unknown as {
      story_title: string;
      story_model: string;
      story_tier: string;
      sync_policy: string;
      decisions: Array<{ photo_id: string; decision: string; expected_version: number }>;
    };
    expect(cCommit.story_title).toBe("带{{p:42}}去公园");
    expect(cCommit.story_model).toBe("auto/gemini-4-neon");
    expect(cCommit.story_tier).toBe("deep");
    expect(cCommit.sync_policy).toBe("thumb_only");
    expect(cCommit.decisions).toEqual([
      { photo_id: "P1/L0/001", decision: "keep", expected_version: 3 },
      { photo_id: "P2/L0/001", decision: "keep", expected_version: 2 },
    ]);
  });

  test("surfaces 409 VERSION_CONFLICT cleanly with reload action instead of false success (P1-2)", async () => {
    window.localStorage.setItem("picky:organize-auto-start", "0");

    globalThis.fetch = makeOrganizeFetch({
      cloudCommitResponse: () =>
        Response.json(
          {
            error: {
              code: "VERSION_CONFLICT",
              message: "检测到 1 张照片在其他页面被更新，请刷新后重试",
            },
          },
          { status: 409 },
        ),
    });

    const { findByText, queryByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await findByText("一键同步"));
    await findByText("检测到并发更新冲突");
    await findByText("刷新");
    expect(queryByText("2026-12-28 已同步")).toBeNull();
  });

  test("blocks commit when cloud day load returns 500 error so existing cloud story cannot be overwritten (P2-5)", async () => {
    globalThis.fetch = makeOrganizeFetch({
      cloudDayResponse: () =>
        Response.json(
          { error: { code: "INTERNAL", message: "D1 transient failure" } },
          { status: 500 },
        ),
    });

    const { findByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByText("云端状态读取失败");
    const submitBtn = (await findByText("一键同步")).closest("button")!;
    expect(submitBtn.disabled).toBe(true);
  });

  test("supports calendar pagination beyond 60 days and around neighbor navigation (P2-7)", async () => {
    window.localStorage.setItem("picky:organize-auto-start", "0");
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    const requestedOffsets: number[] = [];

    globalThis.fetch = makeOrganizeFetch({
      calendarResponse: (parsed) => {
        const offset = Number(parsed.searchParams.get("offset") ?? "0");
        requestedOffsets.push(offset);
        if (offset === 0) {
          return Response.json({
            totalDays: 80,
            offset: 0,
            limit: 60,
            hasMore: true,
            nextOffset: 60,
            aroundIndex: 70,
            newerDayKey: "2026-06-02",
            olderDayKey: "2026-05-31",
            signExp: exp,
            items: [
              {
                dayKey: "2026-12-28",
                photoCount: 3,
                coverLocalId: "P1/L0/001",
                coverSignedThumbPath: `/assets/P1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p1`,
                latestTs: nowSec,
              },
            ],
          });
        }
        return Response.json({
          totalDays: 80,
          offset: 60,
          limit: 60,
          hasMore: false,
          nextOffset: 80,
          signExp: exp,
          items: [
            {
              dayKey: "2026-06-01",
              photoCount: 4,
              coverLocalId: "P60/L0/001",
              coverSignedThumbPath: `/assets/P60%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p60`,
              latestTs: nowSec - 180 * 86_400,
            },
          ],
        });
      },
    });

    const { findByText, findByLabelText } = render(
      <MemoryRouter initialEntries={["/organize/2026-06-01"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // Anchor neighbors from `?around=2026-06-01` enable prev/next even before offset=60 loads!
    const loadMoreBtn = await findByText("更多日期");
    const newerBtn = (await findByText("较新一天")).closest("button")!;
    const olderBtn = (await findByText("较早一天")).closest("button")!;
    expect(newerBtn.disabled).toBe(false);
    expect(olderBtn.disabled).toBe(false);

    fireEvent.click(loadMoreBtn);
    await waitFor(() => {
      expect(requestedOffsets).toContain(60);
    });
    const selectTrigger = (await findByLabelText("选择整理日期")) as unknown as HTMLButtonElement;
    await waitFor(() => {
      expect(selectTrigger.textContent).toContain("2026-06-01 · 4 张");
    });
  });

  test("switching days during in-flight commit unblocks the new day immediately and ignores stale completion (P1-3, P1-9)", async () => {
    window.localStorage.setItem("picky:organize-auto-start", "0");
    let releaseCloudCommit: ((res: Response) => void) | null = null;

    globalThis.fetch = makeOrganizeFetch({
      cloudCommitResponse: () =>
        new Promise<Response>((resolve) => {
          releaseCloudCommit = resolve;
        }),
    });

    const { Link: RouterLink } = await import("react-router");
    const { findByText, findByLabelText, queryByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <RouterLink to="/organize/2026-12-27">switch-day-27</RouterLink>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByText("一键同步");
    fireEvent.click(await findByText("一键同步"));
    await waitFor(() => {
      expect(releaseCloudCommit).not.toBeNull();
    });

    const selectTrigger = (await findByLabelText("选择整理日期")) as unknown as HTMLButtonElement;
    expect(selectTrigger.disabled).toBe(true);

    // Navigate to 2026-12-27 while 2026-12-28 commit is STILL in flight!
    fireEvent.click(await findByText("switch-day-27"));
    const day27PhotoBtn = (await findByLabelText(
      "点击标记清理 IMG_DAY27.HEIC",
    )) as unknown as HTMLButtonElement;
    // P1-3: New day MUST NOT be permanently locked by old day's in-flight commit!
    expect(day27PhotoBtn.disabled).toBe(false);
    const day27SubmitBtn = (await findByText("一键同步")).closest("button")!;
    expect(day27SubmitBtn.disabled).toBe(false);

    // Resolve the stale 2026-12-28 commit -> MUST NOT pollute 2026-12-27 AND 2026-12-27 stays interactive!
    releaseCloudCommit!(
      Response.json({
        dayKey: "2026-12-28",
        syncPolicy: "hd_preview",
        triageStatus: "done",
        pendingCurationCount: 0,
        keepCount: 3,
        stagedDeleteCount: 0,
        appliedKeepIds: ["P1/L0/001", "P2/L0/001"],
        appliedDeleteIds: [],
        skippedProtectedIds: [],
        skippedProtectedCount: 0,
        purgedR2Keys: 0,
        r2PurgePending: false,
        ftsIndexed: 3,
        ftsPending: false,
      }),
    );
    await new Promise((r) => setTimeout(r, 40));
    expect(queryByText("2026-12-28 已同步")).toBeNull();
    expect(day27SubmitBtn.disabled).toBe(false);
    expect(selectTrigger.disabled).toBe(false);
  });

  test("Round 4 P1-3, P1-6, P2-5, P3-1, P3-2: delete-in-flight locks same-day mutations while unlocking switched day, merges cloud isFavorite protection, clears old anchor at index 0, and separates hasStory from triageStatus=done", async () => {
    window.localStorage.setItem("picky:organize-auto-start", "0");
    let releaseExecuteDelete: ((res: Response) => void) | null = null;
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;

    globalThis.fetch = makeOrganizeFetch({
      cloudDayResponse: (dayKey) => {
        if (dayKey === "2026-12-28") {
          return Response.json({
            day: {
              dayKey: "2026-12-28",
              monthDay: "12-28",
              photoCount: 3,
              pendingCurationCount: 1,
              syncPolicy: "hd_preview",
              placeSummary: null,
              cities: [],
              storyTitle: "进行中草稿",
              storyBody: "已有草稿正文",
              rawStoryTitle: "进行中草稿",
              rawStoryBody: "已有草稿正文",
              keyActivities: [],
              rawKeyActivities: [],
              moodTags: [],
              rawMoodTags: [],
              highlightIds: [],
              storyModel: null,
              storyTier: "standard",
              storyGeneratedAt: nowSec - 10,
              triageStatus: "in_progress",
              reviewedAt: null,
              highlights: [],
            },
            scenes: [],
            photos: [
              {
                localId: "P1/L0/001",
                isFavorite: true,
                adjustmentsState: 0,
                canDelete: true,
                decision: "keep",
                decidedBy: "user",
                decisionVersion: 1,
              },
              {
                localId: "P2/L0/001",
                isFavorite: false,
                adjustmentsState: 0,
                canDelete: true,
                decision: "stage_delete",
                decidedBy: "user",
                decisionVersion: 1,
              },
            ],
            burstClusters: [],
          });
        }
        return Response.json({ error: { code: "NOT_FOUND", message: "404" } }, { status: 404 });
      },
      calendarResponse: (parsed) => {
        const around = parsed.searchParams.get("around");
        return Response.json({
          totalDays: 3,
          offset: 0,
          limit: 60,
          hasMore: false,
          nextOffset: 3,
          newerDayKey: around === "2026-06-01" ? "2026-06-02" : null,
          olderDayKey: around === "2026-06-01" ? "2026-05-31" : "2026-12-27",
          signExp: exp,
          items: [
            {
              dayKey: "2026-12-28",
              photoCount: 3,
              coverLocalId: "P1/L0/001",
              coverSignedThumbPath: `/assets/P1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p1`,
              latestTs: nowSec,
            },
            {
              dayKey: "2026-12-27",
              photoCount: 1,
              coverLocalId: "P9/L0/001",
              coverSignedThumbPath: `/assets/P9%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p9`,
              latestTs: nowSec - 86_400,
            },
          ],
        });
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: 1,
          appliedKeepIds: [],
          appliedDeleteIds: ["P2/L0/001"],
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 3,
          ftsPending: false,
        }),
      executeDeleteResponse: () =>
        new Promise<Response>((resolve) => {
          releaseExecuteDelete = resolve;
        }),
    });

    const { Link: RouterLink } = await import("react-router");
    const { findByText, findByLabelText, getByLabelText } = render(
      <MemoryRouter initialEntries={["/organize/2026-06-01"]}>
        <BridgeSessionProvider>
          <RouterLink to="/organize/2026-12-28">go-day-28</RouterLink>
          <RouterLink to="/organize/2026-12-27">go-day-27</RouterLink>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // On out-of-window 2026-06-01, anchor newerDayKey=2026-06-02 enables 较新一天
    await waitFor(() => {
      const newer = Array.from(document.querySelectorAll("button")).find((b) =>
        b.textContent?.includes("较新一天"),
      );
      expect(newer?.disabled).toBe(false);
    });

    // Navigate to newest day 2026-12-28 (index 0): P3-1 newerDayKey MUST be strictly disabled!
    fireEvent.click(await findByText("go-day-28"));
    // P2-5: Cloud-favorited P1 MUST immediately be protected & disabled!
    const p1Btn = (await findByLabelText(
      "IMG_KEEP.HEIC 受保护，不可标记删除",
    )) as unknown as HTMLButtonElement;
    expect(p1Btn.disabled).toBe(true);

    const newerOnIdx0 = (await findByText("较新一天")).closest("button")!;
    expect(newerOnIdx0.disabled).toBe(true);

    // P3-2: 2026-12-28 is in_progress with storyBody -> calendar trigger shows 进行中 (not 已整理)
    const selectTrigger = (await findByLabelText("选择整理日期")) as unknown as HTMLButtonElement;
    expect(selectTrigger.textContent).toContain("进行中");

    // Commit & start inline delete -> while delete is in flight on 2026-12-28, P1-6 same-day mutex
    // MUST lock photo tiles, story input, analyze button, and commit button!
    fireEvent.click(await findByText("一键同步"));
    fireEvent.click(await findByText("立即删除（1）"));
    await waitFor(() => {
      expect(releaseExecuteDelete).not.toBeNull();
    });
    expect(
      (getByLabelText("点击勾回保留 IMG_BLUR.HEIC") as unknown as HTMLButtonElement).disabled,
    ).toBe(true);
    expect((getByLabelText("标题") as unknown as HTMLInputElement).disabled).toBe(true);
    expect((await findByText("重跑 AI")).closest("button")!.disabled).toBe(true);

    // P1-3: Switching to 2026-12-27 during in-flight delete MUST immediately unlock 2026-12-27!
    fireEvent.click(await findByText("go-day-27"));
    const day27Photo = (await findByLabelText(
      "点击标记清理 IMG_DAY27.HEIC",
    )) as unknown as HTMLButtonElement;
    expect(day27Photo.disabled).toBe(false);
    expect((await findByText("一键同步")).closest("button")!.disabled).toBe(false);

    // Finish stale 2026-12-28 delete -> 2026-12-27 stays completely untouched & unlocked!
    releaseExecuteDelete!(
      Response.json(
        {
          deviceId: "mac-org",
          executionNonce: "nonce-701",
          executedAtMs: Date.now(),
          completionProof: "proof-sig-701",
          deletedIds: ["P2/L0/001"],
          skippedIds: [],
        },
        { headers: { "x-picky-bridge": "1" } },
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(day27Photo.disabled).toBe(false);
  });

  test("Round 3/4 P1-2, P1-5, P2-5, P2-7: partial AI disables reconcile, unwritable localStorage keeps receipt in shared memory with honest warning, 501 deletes with real workbench IDs & skippedIds remove deleted/retain skipped+remainder, and >20 tags block before Bridge upload", async () => {
    let bridgeCommitBody: Record<string, unknown> | null = null;
    let bridgeCommitCalls = 0;

    // 1. P1-2 & P2-7: scenesComplete=false + clustersComplete=false MUST send reconcile=false,
    // and adding 21 activity tags MUST fail pre-flight BEFORE calling Bridge /organize/commit!
    globalThis.fetch = makeOrganizeFetch({
      analyzeOverrides: { scenesComplete: false, clustersComplete: false },
      onBridgeCommit: (b) => {
        bridgeCommitCalls += 1;
        bridgeCommitBody = b;
      },
    });

    const { findByText, findByLabelText, unmount } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByText("待清理 1");
    const tagInput = (await findByLabelText("添加活动标签")) as unknown as HTMLInputElement;
    const addBtn = await findByLabelText("添加标签");
    for (let i = 1; i <= 20; i += 1) {
      fireEvent.change(tagInput, { target: { value: `额外标签${i}` } });
      fireEvent.click(addBtn);
    }
    fireEvent.click(await findByText("保存并同步"));
    await findByText(/活动标签最多保留 20 个/);
    expect(bridgeCommitCalls).toBe(0);

    // Remove 1 tag so total is 20 -> now commit runs with reconcileScenes=false & reconcileClusters=false!
    fireEvent.click(await findByLabelText("移除活动标签 额外标签20"));
    fireEvent.click(await findByText("保存并同步"));
    await findByText("2026-12-28 已同步");
    expect(bridgeCommitCalls).toBe(1);
    const bCommit = bridgeCommitBody as unknown as {
      reconcileScenes: boolean;
      reconcileClusters: boolean;
    };
    expect(bCommit.reconcileScenes).toBe(false);
    expect(bCommit.reconcileClusters).toBe(false);
    unmount();

    // 2. P1-5 & P2-5 & P3-3: 501 appliedDeleteIds INCLUDING real workbench IDs P1/L0/001 (deleted)
    // and P2/L0/001 (skipped by Bridge!) -> verifies P1 removed from workbench DOM, skipped P2
    // retained, remaining 2 (P2 skipped + 1 overflow) stay actionable, AND unwritable localStorage
    // retains signed receipt in shared SPA memory with honest warning!
    const ids501 = [
      "P1/L0/001",
      "P2/L0/001",
      ...Array.from({ length: 499 }, (_, i) => `DEL_${i}/L0/001`),
    ];
    let createdPhotoIdsLen = 0;
    globalThis.fetch = makeOrganizeFetch({
      onDeleteStep: (step, body) => {
        if (step === "create") {
          createdPhotoIdsLen = ((body.photo_ids as string[]) ?? []).length;
        }
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: 501,
          appliedKeepIds: [],
          appliedDeleteIds: ids501,
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 3,
          ftsPending: false,
        }),
      executeDeleteResponse: () =>
        Response.json(
          {
            deviceId: "mac-org",
            executionNonce: "nonce-701",
            executedAtMs: Date.now(),
            completionProof: "proof-sig-701",
            deletedIds: ["P1/L0/001", ...ids501.slice(2, 500)],
            skippedIds: ["P2/L0/001"],
          },
          { headers: { "x-picky-bridge": "1" } },
        ),
      completeDeleteResponse: () =>
        Response.json(
          { error: { code: "INTERNAL", message: "D1 temporary 503" } },
          { status: 503 },
        ),
    });

    const origSetItem = Storage.prototype.setItem;
    Storage.prototype.setItem = () => {
      throw new DOMException("QuotaExceededError", "QuotaExceededError");
    };

    try {
      const view2 = render(
        <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
          <BridgeSessionProvider>
            <Routes>
              <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
            </Routes>
          </BridgeSessionProvider>
        </MemoryRouter>,
      );

      await view2.findByText("待清理 1");
      fireEvent.click(await view2.findByText("一键同步"));
      const batchBtn = await view2.findByText("立即删除（本批 500/501）");
      fireEvent.click(batchBtn);

      await view2.findByText(/浏览器本地存储不可用，签名回执已暂存在当前标签页内存中/);
      expect(createdPhotoIdsLen).toBe(500);
      // Deleted P1/L0/001 removed from workbench DOM while skipped P2/L0/001 remains!
      expect(view2.queryByLabelText("点击标记清理 IMG_KEEP.HEIC")).toBeNull();
      expect(view2.queryByLabelText("点击勾回保留 IMG_BLUR.HEIC")).not.toBeNull();
      // P2-3: Because batch #1's receipt hit 503 (`pending_sync`), skipped P2 stays locked under
      // job #701 in D1 and is separated into `lockedReceiptDeleteIds`, while ONLY the untried
      // 501st photo (`DEL_498/L0/001`) remains in batch #2 (never hitting 409 DELETE_JOB_IN_FLIGHT)!
      await view2.findByText(/未确认任务 #701 · 1 张锁定/);
      const batch2Btn = await view2.findByText("立即删除（1）");
      // Shared recovery store retains signed receipt for `/staging`!
      const shared = readAllSharedRecoveries();
      expect(shared.get(701)?.receipt?.completionProof).toBe("proof-sig-701");

      // Execute batch #2 (ONLY the 1 untried unlocked photo DEL_498/L0/001) under fresh job #702!
      let batch2PhotoIds: string[] = [];
      globalThis.fetch = makeOrganizeFetch({
        deleteJobId: 702,
        onDeleteStep: (step, body) => {
          if (step === "create") {
            batch2PhotoIds = (body.photo_ids as string[]) ?? [];
          }
        },
        executeDeleteResponse: () =>
          Response.json(
            {
              deviceId: "mac-org",
              executionNonce: "nonce-702",
              executedAtMs: Date.now(),
              completionProof: "proof-sig-702",
              deletedIds: ["DEL_498/L0/001"],
              skippedIds: [],
            },
            { headers: { "x-picky-bridge": "1" } },
          ),
      });
      fireEvent.click(batch2Btn);
      await view2.findByText(/已通过 Protocol v3 将 1 张照片移入 Apple Photos/);
      expect(batch2PhotoIds).toEqual(["DEL_498/L0/001"]);
      expect(view2.queryByText(/立即删除/)).toBeNull();
      view2.unmount();
    } finally {
      Storage.prototype.setItem = origSetItem;
    }
  });

  test("Round 5 P1-1/P2-3/P2-4/P3-1/P3-2: real Swift-omitted-nil JSON passes draft preflight & coalesces nulls in Worker wire payload, excludes bridgeRes.skippedProtectedIds from Worker decisions & cluster keep, disables scene reconcile on dropped members, and renders honest summary", async () => {
    let capturedCloudBody: Record<string, unknown> | null = null;
    const nowSec = Math.floor(Date.now() / 1000);

    // Real Swift JSONEncoder omits ALL nil optional keys (placeLabel, decisionTip, centerLat,
    // centerLng, coverPhotoId, placeSummary, distinctMulti, winnerConfidence, stage2Model, thumbKey)!
    globalThis.fetch = makeOrganizeFetch({
      analyzeResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalPhotos: 3,
          analyzedAt: nowSec - 90,
          triageModel: "gemini-decision-2",
          storyModel: "auto/gpt-6.1-terra",
          durationMs: 1200,
          scenesComplete: true,
          clustersComplete: true,
          warnings: [],
          verdicts: [
            {
              localId: "P1/L0/001",
              analyzed: true,
              recommendedAction: "keep",
              bucket: "keep",
              effectiveCategory: "people",
              reason: "清晰",
              blurProb: 0.04,
              qualScore: 3.6,
              categoryProbs: { people: 0.96 },
            },
            {
              localId: "P2/L0/001",
              analyzed: true,
              recommendedAction: "delete",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "连拍副片",
              clusterId: "2026-12-28-abcd1234-c1",
              blurProb: 0.72,
              qualScore: 1.1,
              categoryProbs: { people: 0.91 },
            },
            {
              localId: "P3/L0/001",
              analyzed: true,
              recommendedAction: "protected",
              bucket: "keep",
              effectiveCategory: "scenery_life",
              reason: "收藏保护",
              blurProb: 0.03,
              qualScore: 3.5,
              categoryProbs: { scenery_life: 0.95 },
            },
          ],
          clusters: [
            {
              id: "2026-12-28-abcd1234-c1",
              kind: "manual_burst",
              startTs: nowSec - 300,
              spanSec: 2,
              photoIds: ["P1/L0/001", "P2/L0/001"],
              recommendedKeepCount: 1,
              // winnerPhotoId, winnerConfidence, distinctMulti, stage2Model omitted (Swift nil!)
            },
          ],
          scenes: [
            {
              id: "2026-12-28-abcd1234-s1",
              seqIndex: 0,
              title: "Swift真实输出场景",
              timeRange: "11:55-12:00",
              photoIds: ["P1/L0/001", "P2/L0/001", "P3/L0/001"],
              summary: "无可选字段的真实编码",
              startTs: nowSec - 300,
              endTs: nowSec - 200,
              // placeLabel, decisionTip, centerLat, centerLng, coverPhotoId ALL omitted!
            },
          ],
          story: {
            title: "Swift 省略可选键的故事",
            body: "验证 validateOrganizeCommitDraft 不崩且 Worker payload 完整。",
            keyActivities: ["散步"],
            moodTags: ["轻松"],
            highlightIds: ["P1/L0/001"],
            model: "auto/gpt-6.1-terra",
            tier: "standard",
            // placeSummary omitted!
          },
        }),
      bridgeCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          uploadedMedia: 1,
          batchesIngested: 0,
          keepCount: 3,
          stagedDeleteCount: 0,
          preservedExistingMediaCount: 0,
          // P2-3: Bridge reports P2 became newly protected in Apple Photos!
          skippedProtectedIds: ["P2/L0/001"],
          stagedMedia: [
            {
              photoId: "P1/L0/001",
              thumbKey: "thumbs/2026-12-28/p1-r5.jpg",
              // previewKey omitted (Swift nil!)
              preserveThumb: false,
              preservePreview: true,
            },
          ],
          seedPhotos: [
            {
              localId: "P1/L0/001",
              assetHash: "h1",
              filename: "IMG_KEEP.HEIC",
              creationTs: nowSec - 300,
              captureTzOffset: 28800,
              dayKey: "2026-12-28",
              monthDay: "12-28",
              pixelWidth: 4032,
              pixelHeight: 3024,
              isLivePhoto: 0,
              isScreenshot: 0,
              isFavorite: 0,
              adjustmentsState: 0,
              canDelete: 1,
              syncedAt: nowSec,
            },
          ],
          aiAnalysis: [
            {
              photoId: "P1/L0/001",
              triageModel: "gemini-decision-2",
              triagePromptVer: "v3-live",
              effectiveCategory: "people",
              categoryProbsJson: '{"people":0.96}',
              blurProb: 0.04,
              qualScore: 3.6,
              triageAt: nowSec - 90,
            },
          ],
          prepareProof: {
            prepareId: "prep-r5-1",
            deviceId: "mac-org",
            libraryId: "LIB-ORG/L0/040",
            exp: nowSec + 300,
            sig: "sig-r5-1",
          },
        }),
      onCloudCommit: (body) => {
        capturedCloudBody = body;
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 3,
          stagedDeleteCount: 0,
          humanKeepCount: 1,
          humanStagedDeleteCount: 0,
          undecidedCount: 0,
          appliedKeepIds: ["P1/L0/001"],
          appliedDeleteIds: [],
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 3,
          ftsPending: false,
        }),
    });

    const view = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await view.findByText("待清理 1");
    fireEvent.click(await view.findByText("一键同步"));
    await view.findByText("2026-12-28 已同步");

    // P3-1: Honest post-commit banner (NO misleading "未上传 R2" wording!)
    await view.findByText(/保留 1（共 1）/);
    await view.findByText(/待删 0/);
    expect(view.queryByText(/未上传 R2/)).toBeNull();

    // Verify exact Worker wire payload!
    const body = capturedCloudBody as unknown as {
      expected_day_cas: { existed: boolean };
      prepare_proof: { prepare_id: string; sig: string };
      seed_photos: Array<{ local_id: string; uti: null }>;
      ai_analysis: Array<{ photo_id: string; pflaw_prob: null }>;
      staged_media: Array<{ photo_id: string; thumb_key: string; preview_key: null }>;
      decisions: Array<{ photo_id: string; decision: string }>;
      reconcile_scenes: boolean;
      scenes: Array<{ place_label: null; decision_tip: null }>;
      reconcile_clusters: boolean;
      clusters: Array<{
        distinct_multi: null;
        members: Array<{ photo_id: string; recommended_keep: number }>;
      }>;
    };
    expect(body.expected_day_cas).toEqual({ existed: false });
    expect(body.prepare_proof.prepare_id).toBe("prep-r5-1");
    expect(body.seed_photos[0]?.uti).toBeNull();
    expect(body.ai_analysis[0]?.pflaw_prob).toBeNull();
    expect(body.staged_media[0]?.preview_key).toBeNull();
    expect(body.reconcile_scenes).toBe(true);
    expect(body.scenes[0]?.place_label).toBeNull();
    expect(body.scenes[0]?.decision_tip).toBeNull();
    // P2-3: P2/L0/001 skipped by Bridge MUST be excluded from Worker decisions & marked keep in cluster!
    expect(body.decisions.map((d) => d.photo_id)).toEqual(["P1/L0/001"]);
    const p2Member = body.clusters[0]?.members.find((m) => m.photo_id === "P2/L0/001");
    expect(p2Member?.recommended_keep).toBe(1);

    // P2-5: Clicking "恢复 AI 推荐" after commit MUST keep newly-protected P2/L0/001 protected!
    fireEvent.click(await view.findByText("恢复 AI 推荐"));
    const p2ProtectedBtn = (await view.findByLabelText(
      "IMG_BLUR.HEIC 受保护，不可标记删除",
    )) as HTMLButtonElement;
    expect(p2ProtectedBtn.disabled).toBe(true);
    view.unmount();

    // P2-4: Scene containing an unknown/dropped photo ID MUST disable reconcile_scenes!
    let capturedDroppedBody: Record<string, unknown> | null = null;
    globalThis.fetch = makeOrganizeFetch({
      analyzeResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalPhotos: 3,
          analyzedAt: nowSec,
          triageModel: "gemini-decision-2",
          storyModel: "auto/gpt-6.1-terra",
          durationMs: 1000,
          scenesComplete: true,
          clustersComplete: true,
          warnings: [],
          verdicts: [],
          clusters: [],
          scenes: [
            {
              id: "2026-12-28-abcd1234-s1",
              seqIndex: 0,
              title: "含漂移成员的场景",
              timeRange: "11:55-12:00",
              photoIds: ["P1/L0/001", "GHOST_DELETED/L0/001"],
              summary: "包含已不在当前快照中的成员",
              startTs: nowSec - 300,
              endTs: nowSec - 200,
            },
          ],
          story: {
            title: "成员漂移检测",
            body: "正文",
            keyActivities: [],
            moodTags: [],
            highlightIds: ["P1/L0/001"],
            model: "auto/gpt-6.1-terra",
            tier: "standard",
          },
        }),
      onCloudCommit: (b) => {
        capturedDroppedBody = b;
      },
    });
    const viewDropped = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await viewDropped.findByText("一键同步"));
    await viewDropped.findByText("2026-12-28 已同步");
    expect((capturedDroppedBody as unknown as { reconcile_scenes: boolean }).reconcile_scenes).toBe(
      false,
    );
    viewDropped.unmount();
  });

  test("useCloudDaysByKeys ignores stale out-of-order responses and exposes error status (P3-2)", async () => {
    let resolveFirst: ((r: Response) => void) | null = null;
    let callIdx = 0;

    globalThis.fetch = mock(async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/days/by-keys")) {
        callIdx += 1;
        if (callIdx === 1) {
          return new Promise<Response>((resolve) => {
            resolveFirst = resolve;
          });
        }
        if (callIdx === 2) {
          return Response.json({
            days: {
              "2026-12-28": {
                dayKey: "2026-12-28",
                monthDay: "12-28",
                photoCount: 3,
                pendingCurationCount: 0,
                syncPolicy: "hd_preview",
                placeSummary: null,
                cities: [],
                storyTitle: "最新故事标题",
                storyBody: "最新正文",
                keyActivities: [],
                moodTags: [],
                storyModel: null,
                storyTier: "standard",
                storyGeneratedAt: 100,
                triageStatus: "done",
                reviewedAt: 100,
                highlights: [],
              },
            },
          });
        }
        return Response.json({ error: { code: "INTERNAL", message: "boom" } }, { status: 500 });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    function LookupHarness({ dayKeys }: { readonly dayKeys: readonly string[] }) {
      const { daysByKey, statusByKey, refreshKeys } = useCloudDaysByKeys(dayKeys);
      return (
        <div>
          <span data-testid="title">{daysByKey["2026-12-28"]?.storyTitle ?? "none"}</span>
          <span data-testid="status">{statusByKey["2026-12-28"] ?? "idle"}</span>
          <button type="button" onClick={() => refreshKeys(["2026-12-28"])}>
            retry
          </button>
        </div>
      );
    }

    const { getByTestId, getByText } = render(<LookupHarness dayKeys={["2026-12-28"]} />);
    await waitFor(() => {
      expect(resolveFirst).not.toBeNull();
    });

    // Trigger a newer refresh (call #2) before call #1 resolves!
    notifyDayOrganized("2026-12-28");
    await waitFor(() => {
      expect(getByTestId("title").textContent).toBe("最新故事标题");
      expect(getByTestId("status").textContent).toBe("loaded");
    });

    // Now resolve the STALE call #1 with empty days -> MUST NOT overwrite "最新故事标题"!
    resolveFirst!(Response.json({ days: {} }));
    await new Promise((r) => setTimeout(r, 30));
    expect(getByTestId("title").textContent).toBe("最新故事标题");

    // Refresh hitting 500 -> exposes explicit "error" status
    fireEvent.click(getByText("retry"));
    await waitFor(() => {
      expect(getByTestId("status").textContent).toBe("error");
    });
  });

  test("Round 6 & Round 7 P2-1/P2-2/P2-3/P3-1/P3-2: adopts authoritative decisionVersions, exercises real DELETE_FAILED cancel-503 receipt flow, handles claim-released protection & EMPTY_DELETE_SET, and persists zero-skipped 503 job recovery across subsequent batches", async () => {
    const extraDeleteIds = Array.from(
      { length: 501 },
      (_, i) => `C_${String(i).padStart(3, "0")}/L0/001`,
    );
    let commitCount = 0;
    let secondCommitDecisions: Array<{ photo_id: string; expected_version: number }> = [];
    let batch2CreateIds: string[] = [];
    let cancelCompleteCalls = 0;
    let capturedCancelCompleteBody: Record<string, unknown> | null = null;

    globalThis.fetch = makeOrganizeFetch({
      cloudCommitResponse: () => {
        commitCount += 1;
        return Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "in_progress",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: 10,
          humanKeepCount: 2,
          humanStagedDeleteCount: 2,
          undecidedCount: 8,
          appliedKeepIds: ["P1/L0/001"],
          appliedDeleteIds: extraDeleteIds,
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          decisionVersions: {
            "P1/L0/001": 4,
            "P2/L0/001": 5,
            "P3/L0/001": 1,
          },
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 1,
          ftsPending: false,
        });
      },
      onCloudCommit: (body) => {
        if (commitCount === 1) {
          secondCommitDecisions =
            (body.decisions as Array<{ photo_id: string; expected_version: number }>) ?? [];
        }
      },
      deleteJobId: 801,
      // P3-1: Exact real Swift Bridge `DELETE_FAILED` payload (HTTP 500 + error.code + signed proof)
      // so shared executor genuinely enters `cancelled_on_bridge` and submits `status: "failed"`!
      executeDeleteResponse: () =>
        Response.json(
          {
            error: {
              code: "DELETE_FAILED",
              message: "用户取消删除",
            },
            deviceId: "mac-org",
            executionNonce: "nonce-801",
            executedAtMs: 1_800_000_000_000,
            completionProof: "cancel-proof-801",
          },
          { status: 500, headers: { "x-picky-bridge": "1" } },
        ),
      onDeleteStep: (step, body) => {
        if (step === "complete") {
          cancelCompleteCalls += 1;
          capturedCancelCompleteBody = body;
        }
      },
      completeDeleteResponse: () =>
        Response.json({ error: { code: "UNAVAILABLE", message: "D1 503" } }, { status: 503 }),
    });

    const view = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await view.findByText("待清理 1");
    fireEvent.click(await view.findByText("一键同步"));
    // P3-2: Summary strictly distinguishes humanStagedDeleteCount (2) from AI-only staged (8)!
    await view.findByText("待删队列 2");
    await view.findByText("AI 待确认 8");

    // P3-1 + P2-3: Batch #1 (500 photos) hits real Bridge DELETE_FAILED -> submits failed receipt
    // to `/complete` -> 503 -> isolates all 500 claimed photos under #801 and saves recovery!
    fireEvent.click(await view.findByText("立即删除（本批 500/501）"));
    await view.findByText(/未确认任务 #801 · 500 张锁定/);
    expect(cancelCompleteCalls).toBe(1);
    expect(capturedCancelCompleteBody).not.toBeNull();
    expect((capturedCancelCompleteBody as unknown as { status: string }).status).toBe("failed");
    expect(
      (capturedCancelCompleteBody as unknown as { completion_proof: string }).completion_proof,
    ).toBe("cancel-proof-801");
    expect(readAllSharedRecoveries().get(801)?.receipt?.status).toBe("failed");
    expect(readAllSharedRecoveries().get(801)?.receipt?.completionProof).toBe("cancel-proof-801");
    const batch2Btn = await view.findByText("立即删除（1）");

    // Batch #2 hits Bridge 500 (`lock_preserved`) under job #802 -> isolates 501st photo too!
    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 802,
      onDeleteStep: (step, body) => {
        if (step === "create") {
          batch2CreateIds = (body.photo_ids as string[]) ?? [];
        }
      },
      executeDeleteResponse: () => new Response("bridge crash", { status: 500 }),
    });
    fireEvent.click(batch2Btn);
    await view.findByText(/未确认任务 #801、#802 · 501 张锁定/);
    expect(batch2CreateIds).toEqual(["C_500/L0/001"]);
    expect(view.queryByText(/立即删除/)).toBeNull();
    // Recovery link remains visible even when pendingDeleteIds is empty!
    expect(view.queryByText("待删队列")).not.toBeNull();

    // P2-1: Follow-up commit uses authoritative `decisionVersions` (P1=4, P2=5) from commit #1!
    globalThis.fetch = makeOrganizeFetch({
      onCloudCommit: (body) => {
        secondCommitDecisions =
          (body.decisions as Array<{ photo_id: string; expected_version: number }>) ?? [];
      },
    });
    fireEvent.click(await view.findByText("一键同步"));
    await waitFor(() => {
      expect(secondCommitDecisions.length).toBeGreaterThan(0);
    });
    expect(secondCommitDecisions.find((d) => d.photo_id === "P1/L0/001")?.expected_version).toBe(4);
    expect(secondCommitDecisions.find((d) => d.photo_id === "P2/L0/001")?.expected_version).toBe(5);
    view.unmount();

    // Round 7 & Round 8 P2-1a / P2-2: REAL Worker `/claim` contract (`protectedIds ⊆ photoIds`):
    // - Batch #1 claim releases `P2/L0/001` as newly favorited -> Worker omits P2 from BOTH
    //   `photoIds` AND `protectedIds` (`protectedIds: []`), while bumping P2's version to 3 in D1!
    // - Bridge deletes ALL 499 claimed photos (`skippedIds: []`), `/complete` returns 503 (#901).
    // - Workbench detects `batchIds - claimedPhotoIds = [P2]`, refreshes `GET /api/days/2026-12-28`,
    //   updates P2 to protected (disabled!) AND refreshes P2's `decisionVersion` to 3!
    // - Batch #2 executes ONLY untried `R7_499/L0/001` (#902 -> 200 OK); #901 warning & `/staging`
    //   persist until `clearSharedRecovery(901)`.
    // - Immediate follow-up organize commit uses refreshed CAS versions (no 409 VERSION_CONFLICT)!
    const r7DeleteIds = [
      "P2/L0/001",
      ...Array.from({ length: 500 }, (_, i) => `R7_${String(i).padStart(3, "0")}/L0/001`),
    ];
    let r7Batch2CreateIds: string[] = [];
    let r7DayDetailCalls = 0;
    let r7FollowupCommitBody: Record<string, unknown> | null = null;
    const nowSec = Math.floor(Date.now() / 1000);
    const makePostClaimDayDetail = (p2Version: number) =>
      Response.json({
        day: {
          dayKey: "2026-12-28",
          monthDay: "12-28",
          photoCount: 3,
          pendingCurationCount: 0,
          syncPolicy: "hd_preview",
          placeSummary: "朝阳公园",
          cities: [],
          storyTitle: "公园散步的午后",
          storyBody: "午后在朝阳公园散步，阳光很好。",
          rawStoryTitle: "公园散步的午后",
          rawStoryBody: "午后在朝阳公园散步，阳光很好。",
          keyActivities: [],
          moodTags: [],
          highlightIds: ["P1/L0/001"],
          storyModel: "auto/gpt-6.1-terra",
          storyTier: "standard",
          storyGeneratedAt: nowSec,
          triageStatus: "in_progress",
          reviewedAt: null,
          highlights: [],
          dayCas: {
            existed: true,
            syncPolicy: "hd_preview",
            triageStatus: "in_progress",
            storyGeneratedAt: nowSec,
            reviewedAt: null,
            storyTitle: "公园散步的午后",
            storyBody: "午后在朝阳公园散步，阳光很好。",
            scenesVersion: "LIB-ORG/L0/040:100:200",
            clustersVersion: "LIB-ORG/L0/040:100:200",
            sceneCount: 1,
            clusterCount: 0,
          },
        },
        scenes: [],
        burstClusters: [],
        photos: [
          {
            localId: "P1/L0/001",
            filename: "IMG_KEEP.HEIC",
            creationTs: nowSec - 300,
            dayKey: "2026-12-28",
            pixelWidth: 4032,
            pixelHeight: 3024,
            isLivePhoto: false,
            isScreenshot: false,
            isFavorite: false,
            adjustmentsState: 0,
            canDelete: true,
            cloudSyncTier: "hd_preview",
            assetStatus: "active",
            decision: "keep",
            decidedBy: "user",
            decisionVersion: 2,
          },
          {
            localId: "P2/L0/001",
            filename: "IMG_BLUR.HEIC",
            creationTs: nowSec - 298,
            dayKey: "2026-12-28",
            pixelWidth: 4032,
            pixelHeight: 3024,
            isLivePhoto: false,
            isScreenshot: false,
            isFavorite: true,
            adjustmentsState: 0,
            canDelete: true,
            cloudSyncTier: "none",
            assetStatus: "active",
            decision: "keep",
            decidedBy: "ai",
            decisionVersion: p2Version,
          },
          {
            localId: "P3/L0/001",
            filename: "IMG_FAV.HEIC",
            creationTs: nowSec - 200,
            dayKey: "2026-12-28",
            pixelWidth: 4032,
            pixelHeight: 3024,
            isLivePhoto: false,
            isScreenshot: false,
            isFavorite: true,
            adjustmentsState: 0,
            canDelete: true,
            cloudSyncTier: "hd_preview",
            assetStatus: "active",
            decision: "protected",
            decidedBy: "ai",
            decisionVersion: 1,
          },
        ],
      });

    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 901,
      cloudDayResponse: () => {
        r7DayDetailCalls += 1;
        // First load is brand-new day (404); post-claim refresh returns P2 favorited + version 3!
        if (r7DayDetailCalls === 1) {
          return Response.json(
            { error: { code: "NOT_FOUND", message: "not synced" } },
            { status: 404 },
          );
        }
        return makePostClaimDayDetail(3);
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: r7DeleteIds.length,
          humanKeepCount: 2,
          humanStagedDeleteCount: r7DeleteIds.length,
          undecidedCount: 0,
          appliedKeepIds: ["P1/L0/001"],
          appliedDeleteIds: r7DeleteIds,
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          decisionVersions: {
            "P1/L0/001": 2,
            "P2/L0/001": 2,
            "P3/L0/001": 1,
          },
          // Provide complete initial dayCas matching `makePostClaimDayDetail` on editorial/policy/
          // watermarks, differing ONLY on `triageStatus`/`reviewedAt` (positive non-concurrent path!)
          dayCas: {
            existed: true,
            syncPolicy: "hd_preview",
            triageStatus: "done",
            storyGeneratedAt: nowSec,
            reviewedAt: nowSec,
            storyTitle: "公园散步的午后",
            storyBody: "午后在朝阳公园散步，阳光很好。",
            scenesVersion: "LIB-ORG/L0/040:100:200",
            clustersVersion: "LIB-ORG/L0/040:100:200",
            sceneCount: 1,
            clusterCount: 0,
          },
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 1,
          ftsPending: false,
        }),
      // Strictly adheres to real Worker invariant: `protectedIds ⊆ photoIds` (P2 absent from BOTH!)
      claimDeleteResponse: (_body, createdIds) => {
        const claimed = createdIds.filter((id) => id !== "P2/L0/001");
        return Response.json({
          job: {
            id: 901,
            status: "running",
            totalCount: claimed.length,
            deletedCount: 0,
            skippedCount: 0,
            photoIds: claimed,
            deletedIds: [],
            skippedIds: [],
            createdAt: nowSec,
            claimedAt: nowSec,
            completedAt: null,
            errorMessage: null,
          },
          photoIds: claimed,
          protectedIds: [],
          executionToken: "exec-tok-901",
          bridgeGrant: {
            grantVersion: 3,
            deviceId: "mac-org",
            jobId: 901,
            executionToken: "exec-tok-901",
            exp: nowSec + 180,
            sig: "grant-sig-901",
          },
        });
      },
      executeDeleteResponse: (body) =>
        Response.json(
          {
            deviceId: "mac-org",
            executionNonce: "nonce-901",
            executedAtMs: Date.now(),
            completionProof: "proof-sig-901",
            deletedIds: (body.localIds as string[]) ?? [],
            skippedIds: [],
          },
          { headers: { "x-picky-bridge": "1" } },
        ),
      completeDeleteResponse: () =>
        Response.json({ error: { code: "UNAVAILABLE", message: "D1 503" } }, { status: 503 }),
    });

    const viewR7 = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    fireEvent.click(await viewR7.findByText("一键同步"));
    fireEvent.click(await viewR7.findByText("立即删除（本批 500/501）"));
    // Zero skipped photos, yet job #901 MUST still surface its pending receipt warning!
    await viewR7.findByText(/未确认任务 #901 · 待补传回执/);
    // P2/L0/001 was absent from BOTH `photoIds` AND `protectedIds`, yet workbench refreshed cloud
    // state and immediately marked P2 protected (disabled)!
    const p2ProtBtn = (await viewR7.findByLabelText(
      "IMG_BLUR.HEIC 受保护，不可标记删除",
    )) as HTMLButtonElement;
    expect(p2ProtBtn.disabled).toBe(true);
    const r7Batch2Btn = await viewR7.findByText("立即删除（1）");

    // Execute batch #2 (ONLY untried R7_499/L0/001) -> succeeds 200 OK; job #901 warning MUST persist!
    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 902,
      onDeleteStep: (step, body) => {
        if (step === "create") {
          r7Batch2CreateIds = (body.photo_ids as string[]) ?? [];
        }
      },
      onCloudCommit: (body) => {
        r7FollowupCommitBody = body;
      },
    });
    fireEvent.click(r7Batch2Btn);
    await viewR7.findByText(/已通过 Protocol v3 将 1 张照片移入 Apple Photos/);
    expect(r7Batch2CreateIds).toEqual(["R7_499/L0/001"]);
    expect(viewR7.queryByText(/未确认任务 #901 · 待补传回执/)).not.toBeNull();
    expect(viewR7.queryByText("待删队列")).not.toBeNull();

    // P3-1 positive non-concurrent Day-CAS path: editorial/policy/watermarks matched identically,
    // so ONLY `triage_status` ("in_progress") and `reviewed_at` (null) advanced safely with ZERO
    // concurrent-conflict banner!
    expect(viewR7.queryByText("检测到并发更新冲突")).toBeNull();
    fireEvent.click(await viewR7.findByText("一键同步"));
    await waitFor(() => {
      expect(r7FollowupCommitBody).not.toBeNull();
    });
    const followupTyped = r7FollowupCommitBody as unknown as {
      decisions: Array<{ photo_id: string; decision: string; expected_version: number }>;
      expected_day_cas: {
        existed: boolean;
        triage_status?: string;
        reviewed_at?: number | null;
        scenes_version?: string;
        clusters_version?: string;
      };
    };
    const p2FollowupDec = followupTyped.decisions.find((d) => d.photo_id === "P2/L0/001");
    expect(p2FollowupDec).toBeUndefined(); // Protected photo excluded from decisions!
    expect(followupTyped.expected_day_cas.existed).toBe(true);
    expect(followupTyped.expected_day_cas.triage_status).toBe("in_progress");
    expect(followupTyped.expected_day_cas.reviewed_at).toBeNull();
    expect(followupTyped.expected_day_cas.scenes_version).toBe("LIB-ORG/L0/040:100:200");
    expect(followupTyped.expected_day_cas.clusters_version).toBe("LIB-ORG/L0/040:100:200");
    viewR7.unmount();

    // Round 8 P3-1: Single-batch delete hits 503 (#904), NO second batch runs; another tab resolves
    // #904 (`clearSharedRecovery(904)` + `storage` event) -> warning, job ID, stale deleteNowError,
    // AND `/staging` recovery link ALL disappear together!
    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 904,
      completeDeleteResponse: () =>
        Response.json({ error: { code: "UNAVAILABLE", message: "D1 503" } }, { status: 503 }),
    });
    const viewSingle503 = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await viewSingle503.findByText("一键同步"));
    fireEvent.click(await viewSingle503.findByText("立即删除（1）"));
    await viewSingle503.findByText(/未确认任务 #904 · 待补传回执/);
    await viewSingle503.findByText(/Apple Photos 已移入最近删除（任务 #904/);
    expect(viewSingle503.queryByText("待删队列")).not.toBeNull();

    // Simulate another tab completing recovery in `/staging` via storage event (no batch #2!)
    clearSharedRecovery(904);
    window.dispatchEvent(new StorageEvent("storage", { key: `${JOB_RECOVERY_KEY_PREFIX}904` }));
    await waitFor(() => {
      expect(viewSingle503.queryByText(/#904/)).toBeNull();
    });
    expect(viewSingle503.queryByText(/云端回执同步失败/)).toBeNull();
    expect(viewSingle503.queryByText("待删队列")).toBeNull();
    viewSingle503.unmount();

    // Round 7 & Round 8 P2-1b: Claim returns 409 EMPTY_DELETE_SET (all photos became protected/keep)
    // -> workbench refreshes cloud day state (updating P2 to keep/protected & version 4), clears
    // batch from pendingDeleteIds, leaves ZERO locked warnings, clears recovery, AND follow-up commit
    // sends refreshed expected_version 4!
    let emptyDayCalls = 0;
    let emptyFollowupBody: Record<string, unknown> | null = null;
    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 903,
      cloudDayResponse: () => {
        emptyDayCalls += 1;
        if (emptyDayCalls === 1) {
          return Response.json(
            { error: { code: "NOT_FOUND", message: "not synced" } },
            { status: 404 },
          );
        }
        // Suppose P2 was kept on another device (non-favorite, decision: "keep", version: 4)
        return Response.json({
          day: {
            dayKey: "2026-12-28",
            monthDay: "12-28",
            photoCount: 3,
            pendingCurationCount: 0,
            syncPolicy: "hd_preview",
            placeSummary: "朝阳公园",
            cities: [],
            storyTitle: "冬日公园散步",
            storyBody: "正文",
            rawStoryTitle: "冬日公园散步",
            rawStoryBody: "正文",
            keyActivities: [],
            moodTags: [],
            highlightIds: ["P1/L0/001"],
            storyModel: "auto/gpt-6.1-terra",
            storyTier: "standard",
            storyGeneratedAt: nowSec,
            triageStatus: "done",
            reviewedAt: nowSec,
            highlights: [],
          },
          scenes: [],
          burstClusters: [],
          photos: [
            {
              localId: "P1/L0/001",
              filename: "IMG_KEEP.HEIC",
              creationTs: nowSec - 300,
              dayKey: "2026-12-28",
              pixelWidth: 4032,
              pixelHeight: 3024,
              isLivePhoto: false,
              isScreenshot: false,
              isFavorite: false,
              adjustmentsState: 0,
              canDelete: true,
              cloudSyncTier: "hd_preview",
              assetStatus: "active",
              decision: "keep",
              decidedBy: "user",
              decisionVersion: 2,
            },
            {
              localId: "P2/L0/001",
              filename: "IMG_BLUR.HEIC",
              creationTs: nowSec - 298,
              dayKey: "2026-12-28",
              pixelWidth: 4032,
              pixelHeight: 3024,
              isLivePhoto: false,
              isScreenshot: false,
              isFavorite: false,
              adjustmentsState: 0,
              canDelete: true,
              cloudSyncTier: "hd_preview",
              assetStatus: "active",
              decision: "keep",
              decidedBy: "user",
              decisionVersion: 4,
            },
          ],
        });
      },
      claimDeleteResponse: () =>
        Response.json(
          { error: { code: "EMPTY_DELETE_SET", message: "所有照片已受保护，任务已自动取消" } },
          { status: 409 },
        ),
      onCloudCommit: (body) => {
        emptyFollowupBody = body;
      },
    });
    const viewEmpty = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await viewEmpty.findByText("一键同步"));
    fireEvent.click(await viewEmpty.findByText("立即删除（1）"));
    await viewEmpty.findByText(/任务 #903 内的 1 张照片均已受保护或不再待删，云端已自动取消该任务/);
    expect(viewEmpty.queryByText(/未确认任务/)).toBeNull();
    expect(viewEmpty.queryByText(/立即删除/)).toBeNull();
    expect(readAllSharedRecoveries().has(903)).toBe(false);

    // Follow-up organize commit MUST send refreshed `decision: "keep"` and `expected_version: 4` for P2!
    emptyFollowupBody = null;
    fireEvent.click(await viewEmpty.findByText("一键同步"));
    await waitFor(() => {
      expect(emptyFollowupBody).not.toBeNull();
    });
    const emptyDecs = (
      emptyFollowupBody as unknown as {
        decisions: Array<{ photo_id: string; decision: string; expected_version: number }>;
      }
    ).decisions;
    expect(emptyDecs.find((d) => d.photo_id === "P2/L0/001")).toEqual({
      photo_id: "P2/L0/001",
      decision: "keep",
      expected_version: 4,
    });
    viewEmpty.unmount();

    // Round 9 P1-1: Concurrent edit to non-released P1 (version 2 -> 9) AND concurrent day story /
    // syncPolicy edit by another tab while P2 is released during `/claim`:
    // Workbench MUST NOT advance P1's expected_version (keeps 2!) and MUST NOT adopt the new
    // storyTitle / syncPolicy in `dayCas` (keeps old CAS AND raises conflict banner)!
    let p11DayCalls = 0;
    let p11FollowupBody: Record<string, unknown> | null = null;
    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 905,
      cloudDayResponse: () => {
        p11DayCalls += 1;
        if (p11DayCalls === 1) {
          return Response.json(
            { error: { code: "NOT_FOUND", message: "not synced" } },
            { status: 404 },
          );
        }
        return Response.json({
          day: {
            dayKey: "2026-12-28",
            monthDay: "12-28",
            photoCount: 3,
            pendingCurationCount: 0,
            syncPolicy: "thumb_only",
            placeSummary: "朝阳公园",
            cities: [],
            storyTitle: "另一标签页的新故事",
            storyBody: "并发正文",
            rawStoryTitle: "另一标签页的新故事",
            rawStoryBody: "并发正文",
            keyActivities: [],
            moodTags: [],
            highlightIds: ["P1/L0/001"],
            storyModel: "auto/gpt-6.1-terra",
            storyTier: "standard",
            storyGeneratedAt: nowSec + 50,
            triageStatus: "in_progress",
            reviewedAt: null,
            highlights: [],
            dayCas: {
              existed: true,
              syncPolicy: "thumb_only",
              triageStatus: "in_progress",
              storyGeneratedAt: nowSec + 50,
              reviewedAt: null,
              storyTitle: "另一标签页的新故事",
              storyBody: "并发正文",
              scenesVersion: "LIB-ORG/L0/040:200:300",
              clustersVersion: "LIB-ORG/L0/040:200:300",
              sceneCount: 2,
              clusterCount: 0,
            },
          },
          scenes: [],
          burstClusters: [],
          photos: [
            {
              localId: "P1/L0/001",
              filename: "IMG_KEEP.HEIC",
              creationTs: nowSec - 300,
              dayKey: "2026-12-28",
              pixelWidth: 4032,
              pixelHeight: 3024,
              isLivePhoto: false,
              isScreenshot: false,
              isFavorite: false,
              adjustmentsState: 0,
              canDelete: true,
              cloudSyncTier: "thumb_only",
              assetStatus: "active",
              decision: "stage_delete",
              decidedBy: "user",
              decisionVersion: 9, // Concurrently bumped by Tab B!
            },
            {
              localId: "P2/L0/001",
              filename: "IMG_BLUR.HEIC",
              creationTs: nowSec - 298,
              dayKey: "2026-12-28",
              pixelWidth: 4032,
              pixelHeight: 3024,
              isLivePhoto: false,
              isScreenshot: false,
              isFavorite: false,
              adjustmentsState: 0,
              canDelete: true,
              cloudSyncTier: "thumb_only",
              assetStatus: "active",
              decision: "keep",
              decidedBy: "user",
              decisionVersion: 5, // Released by `/claim`!
            },
          ],
        });
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: 1,
          humanKeepCount: 2,
          humanStagedDeleteCount: 1,
          undecidedCount: 0,
          appliedKeepIds: ["P1/L0/001"],
          appliedDeleteIds: ["P2/L0/001"],
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          decisionVersions: { "P1/L0/001": 2, "P2/L0/001": 2, "P3/L0/001": 1 },
          dayCas: {
            existed: true,
            syncPolicy: "hd_preview",
            triageStatus: "done",
            storyGeneratedAt: nowSec,
            reviewedAt: nowSec,
            storyTitle: "公园散步的午后",
            storyBody: "午后在朝阳公园散步，阳光很好。",
            scenesVersion: "LIB-ORG/L0/040:100:200",
            clustersVersion: "LIB-ORG/L0/040:100:200",
            sceneCount: 1,
            clusterCount: 0,
          },
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 1,
          ftsPending: false,
        }),
      claimDeleteResponse: () =>
        Response.json(
          { error: { code: "EMPTY_DELETE_SET", message: "照片已释放" } },
          { status: 409 },
        ),
      onCloudCommit: (body) => {
        p11FollowupBody = body;
      },
    });
    const viewP11 = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await viewP11.findByText("一键同步"));
    fireEvent.click(await viewP11.findByText("立即删除（1）"));
    await viewP11.findByText(/任务 #905 内的 1 张照片均已受保护或不再待删/);
    // Concurrent story/syncPolicy drift MUST immediately surface the conflict banner!
    await viewP11.findByText("检测到并发更新冲突");

    p11FollowupBody = null;
    fireEvent.click(await viewP11.findByText("一键同步"));
    await waitFor(() => {
      expect(p11FollowupBody).not.toBeNull();
    });
    const p11Typed = p11FollowupBody as unknown as {
      decisions: Array<{ photo_id: string; decision: string; expected_version: number }>;
      expected_day_cas: {
        existed: boolean;
        sync_policy: string;
        story_title: string;
        scenes_version: string;
      };
    };
    // Non-released P1 MUST retain its original reviewed expected_version (2, NEVER 9)!
    expect(p11Typed.decisions.find((d) => d.photo_id === "P1/L0/001")?.expected_version).toBe(2);
    // Released P2 receives its synced decision & version (5)!
    expect(p11Typed.decisions.find((d) => d.photo_id === "P2/L0/001")).toEqual({
      photo_id: "P2/L0/001",
      decision: "keep",
      expected_version: 5,
    });
    // Day-CAS MUST retain Tab A's original storyTitle/syncPolicy/scenesVersion (NEVER adopt Tab B's)!
    expect(p11Typed.expected_day_cas.sync_policy).toBe("hd_preview");
    expect(p11Typed.expected_day_cas.story_title).toBe("公园散步的午后");
    expect(p11Typed.expected_day_cas.scenes_version).toBe("LIB-ORG/L0/040:100:200");
    viewP11.unmount();

    // Round 9 P2-1 & P3-1:
    // - P2 is deleted/moved in cloud, so `GET /api/days/2026-12-28` completely OMITS P2 from `photos`!
    // - `GET /api/days/2026-12-28` is delayed while `/complete` returned 503 (#906); another tab
    //   resolves & clears recovery for #906 BEFORE the delayed `GET /api/days` finishes!
    // - Verifies: (1) #906 does NOT reappear as a stale unconfirmed warning/error or `/staging` link;
    //   (2) missing P2 is evicted from snapshot, decisions, and highlights so follow-up commit
    //   carries ZERO reference to P2!
    let p21DayCalls = 0;
    let resolveDelayedDayDetail: ((res: Response) => void) | null = null;
    let p21BridgeCommitBody: Record<string, unknown> | null;
    let p21CloudCommitBody: Record<string, unknown> | null;
    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 906,
      cloudDayResponse: () => {
        p21DayCalls += 1;
        if (p21DayCalls === 1) {
          return Response.json(
            { error: { code: "NOT_FOUND", message: "not synced" } },
            { status: 404 },
          );
        }
        return new Promise<Response>((resolve) => {
          resolveDelayedDayDetail = resolve;
        });
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: 2,
          humanKeepCount: 2,
          humanStagedDeleteCount: 2,
          undecidedCount: 0,
          appliedKeepIds: ["P1/L0/001"],
          appliedDeleteIds: ["P2/L0/001", "P_OTHER/L0/001"],
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 1,
          ftsPending: false,
        }),
      claimDeleteResponse: () =>
        Response.json({
          job: {
            id: 906,
            status: "running",
            totalCount: 1,
            deletedCount: 0,
            skippedCount: 0,
            photoIds: ["P_OTHER/L0/001"],
            deletedIds: [],
            skippedIds: [],
            createdAt: nowSec,
            claimedAt: nowSec,
            completedAt: null,
            errorMessage: null,
          },
          photoIds: ["P_OTHER/L0/001"],
          protectedIds: [],
          executionToken: "exec-tok-906",
          bridgeGrant: {
            grantVersion: 3,
            deviceId: "mac-org",
            jobId: 906,
            executionToken: "exec-tok-906",
            exp: nowSec + 180,
            sig: "grant-sig-906",
          },
        }),
      executeDeleteResponse: () =>
        Response.json(
          {
            deviceId: "mac-org",
            executionNonce: "nonce-906",
            executedAtMs: Date.now(),
            completionProof: "proof-sig-906",
            deletedIds: ["P_OTHER/L0/001"],
            skippedIds: [],
          },
          { headers: { "x-picky-bridge": "1" } },
        ),
      completeDeleteResponse: () =>
        Response.json({ error: { code: "UNAVAILABLE", message: "D1 503" } }, { status: 503 }),
      onBridgeCommit: (body) => {
        p21BridgeCommitBody = body;
      },
      onCloudCommit: (body) => {
        p21CloudCommitBody = body;
      },
    });

    const viewP21 = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    fireEvent.click(await viewP21.findByText("一键同步"));
    // P3-2: Verify P2 photo card IS present in DOM via stable accessible label BEFORE deletion!
    expect(viewP21.queryByLabelText("查看大图 IMG_BLUR.HEIC")).not.toBeNull();
    fireEvent.click(await viewP21.findByText("立即删除（2）"));

    // Wait until delayed `GET /api/days/2026-12-28` is in flight!
    await waitFor(() => {
      expect(resolveDelayedDayDetail).not.toBeNull();
    });
    // Another tab resolves #906 while `GET /api/days` is STILL in flight!
    clearSharedRecovery(906);
    // Now resolve `GET /api/days` with P2 completely ABSENT from `photos` (deleted/moved in cloud)!
    resolveDelayedDayDetail!(
      Response.json({
        day: {
          dayKey: "2026-12-28",
          monthDay: "12-28",
          photoCount: 2,
          pendingCurationCount: 0,
          syncPolicy: "hd_preview",
          placeSummary: "朝阳公园",
          cities: [],
          storyTitle: "公园散步的午后",
          storyBody: "午后在朝阳公园散步，阳光很好。",
          rawStoryTitle: "公园散步的午后",
          rawStoryBody: "午后在朝阳公园散步，阳光很好。",
          keyActivities: [],
          moodTags: [],
          highlightIds: ["P1/L0/001"],
          storyModel: "auto/gpt-6.1-terra",
          storyTier: "standard",
          storyGeneratedAt: nowSec,
          triageStatus: "done",
          reviewedAt: nowSec,
          highlights: [],
        },
        scenes: [],
        burstClusters: [],
        photos: [
          {
            localId: "P1/L0/001",
            filename: "IMG_KEEP.HEIC",
            creationTs: nowSec - 300,
            dayKey: "2026-12-28",
            pixelWidth: 4032,
            pixelHeight: 3024,
            isLivePhoto: false,
            isScreenshot: false,
            isFavorite: false,
            adjustmentsState: 0,
            canDelete: true,
            cloudSyncTier: "hd_preview",
            assetStatus: "active",
            decision: "keep",
            decidedBy: "user",
            decisionVersion: 2,
          },
          {
            localId: "P3/L0/001",
            filename: "IMG_FAV.HEIC",
            creationTs: nowSec - 200,
            dayKey: "2026-12-28",
            pixelWidth: 4032,
            pixelHeight: 3024,
            isLivePhoto: false,
            isScreenshot: false,
            isFavorite: true,
            adjustmentsState: 0,
            canDelete: true,
            cloudSyncTier: "hd_preview",
            assetStatus: "active",
            decision: "protected",
            decidedBy: "ai",
            decisionVersion: 1,
          },
        ],
      }),
    );

    // P3-1: Job #906 resolved mid-refresh -> MUST show synced status, ZERO stale error/warning!
    await viewP21.findByText(/任务 #906 的云端回执已由其他页面同步完成/);
    expect(viewP21.queryByText(/待补传回执/)).toBeNull();
    expect(viewP21.queryByText(/云端回执同步失败/)).toBeNull();
    expect(viewP21.queryByText("待删队列")).toBeNull();
    // P2-1 & P3-2: Missing P2 MUST be evicted from DOM (verified via stable aria-label) & omitted from commit payloads!
    expect(viewP21.queryByLabelText("查看大图 IMG_BLUR.HEIC")).toBeNull();
    p21BridgeCommitBody = null;
    p21CloudCommitBody = null;
    fireEvent.click(await viewP21.findByText("一键同步"));
    await waitFor(() => {
      expect(p21CloudCommitBody).not.toBeNull();
    });
    const bTyped = p21BridgeCommitBody as unknown as {
      keepIds: string[];
      deleteIds: string[];
    };
    const cTyped = p21CloudCommitBody as unknown as {
      decisions: Array<{ photo_id: string }>;
      highlight_ids: string[];
    };
    expect(bTyped.keepIds).not.toContain("P2/L0/001");
    expect(bTyped.deleteIds).not.toContain("P2/L0/001");
    expect(cTyped.decisions.map((d) => d.photo_id)).not.toContain("P2/L0/001");
    expect(cTyped.highlight_ids).not.toContain("P2/L0/001");
    viewP21.unmount();

    // Round 10 P2-1: Recovery persisted to localStorage (clearing in-memory copy), `/complete` hits
    // 503 (#907) with 1 skipped photo (`P_SKIP/L0/001`), AND while delayed `GET /api/days` is in
    // flight, `localStorage.getItem` throws an exception (`unavailable`)!
    // Workbench MUST fail closed: NEVER claim external completion, KEEP #907 warning + `/staging`
    // link, KEEP `P_SKIP` isolated out of `pendingDeleteIds`, and preserve warning across storage events!
    let p907DayCalls = 0;
    let resolveDelayed907: ((res: Response) => void) | null = null;
    globalThis.fetch = makeOrganizeFetch({
      deleteJobId: 907,
      cloudDayResponse: () => {
        p907DayCalls += 1;
        if (p907DayCalls === 1) {
          return Response.json(
            { error: { code: "NOT_FOUND", message: "not synced" } },
            { status: 404 },
          );
        }
        return new Promise<Response>((resolve) => {
          resolveDelayed907 = resolve;
        });
      },
      cloudCommitResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 2,
          stagedDeleteCount: 3,
          humanKeepCount: 2,
          humanStagedDeleteCount: 3,
          undecidedCount: 0,
          appliedKeepIds: ["P1/L0/001"],
          appliedDeleteIds: ["P2/L0/001", "P_DEL/L0/001", "P_SKIP/L0/001"],
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 1,
          ftsPending: false,
        }),
      claimDeleteResponse: () =>
        Response.json({
          job: {
            id: 907,
            status: "running",
            totalCount: 2,
            deletedCount: 0,
            skippedCount: 0,
            photoIds: ["P_DEL/L0/001", "P_SKIP/L0/001"],
            deletedIds: [],
            skippedIds: [],
            createdAt: nowSec,
            claimedAt: nowSec,
            completedAt: null,
            errorMessage: null,
          },
          photoIds: ["P_DEL/L0/001", "P_SKIP/L0/001"],
          protectedIds: [],
          executionToken: "exec-tok-907",
          bridgeGrant: {
            grantVersion: 3,
            deviceId: "mac-org",
            jobId: 907,
            executionToken: "exec-tok-907",
            exp: nowSec + 180,
            sig: "grant-sig-907",
          },
        }),
      executeDeleteResponse: () =>
        Response.json(
          {
            deviceId: "mac-org",
            executionNonce: "nonce-907",
            executedAtMs: Date.now(),
            completionProof: "proof-sig-907",
            deletedIds: ["P_DEL/L0/001"],
            skippedIds: ["P_SKIP/L0/001"],
          },
          { headers: { "x-picky-bridge": "1" } },
        ),
      completeDeleteResponse: () =>
        Response.json({ error: { code: "UNAVAILABLE", message: "D1 503" } }, { status: 503 }),
    });

    const origGetItem = Storage.prototype.getItem;
    const view907 = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );
    try {
      const syncBtn907 = (await view907.findByRole("button", {
        name: /一键同步/,
      })) as HTMLButtonElement;
      await waitFor(() => {
        expect(syncBtn907.disabled).toBe(false);
      });
      fireEvent.click(syncBtn907);
      fireEvent.click(await view907.findByText("立即删除（3）"));
      await waitFor(() => {
        expect(resolveDelayed907).not.toBeNull();
      });

      // Recovery WAS persisted to localStorage (so memory fallback was cleared); now storage throws!
      Storage.prototype.getItem = function throwingGetItem(key: string) {
        if (key === `${JOB_RECOVERY_KEY_PREFIX}907`) {
          throw new Error("localStorage unavailable");
        }
        return origGetItem.call(this, key);
      };

      resolveDelayed907!(makePostClaimDayDetail(3));

      // MUST fail closed: unconfirmed warning + 1 locked photo + `/staging` link retained, ZERO
      // false "已由其他页面同步完成", and `P_SKIP` is NOT placed back in `pendingDeleteIds`!
      await view907.findByText(/未确认任务 #907 · 1 张锁定/);
      expect(view907.queryByText(/已由其他页面同步完成/)).toBeNull();
      expect(view907.queryByText("待删队列")).not.toBeNull();
      expect(view907.queryByText(/立即删除/)).toBeNull();

      // Even if a storage event arrives while storage is unreadable, warning MUST NOT be cleared!
      window.dispatchEvent(new StorageEvent("storage", { key: `${JOB_RECOVERY_KEY_PREFIX}907` }));
      await new Promise((r) => setTimeout(r, 20));
      expect(view907.queryByText(/未确认任务 #907 · 1 张锁定/)).not.toBeNull();
      expect(view907.queryByText("待删队列")).not.toBeNull();
    } finally {
      Storage.prototype.getItem = origGetItem;
      view907.unmount();
    }
  });

  test("displays consistent 进行中 status in BOTH Basalt Select trigger and status badge when triageStatus is in_progress without storyBody (P2-4)", async () => {
    window.localStorage.setItem("picky:organize-auto-start", "0");
    const nowSec = Math.floor(Date.now() / 1000);
    const baseFetch = makeOrganizeFetch({
      cloudDayResponse: () =>
        Response.json({
          day: {
            dayKey: "2026-12-28",
            monthDay: "12-28",
            photoCount: 3,
            pendingCurationCount: 1,
            syncPolicy: "hd_preview",
            placeSummary: null,
            cities: [],
            storyTitle: null,
            storyBody: null,
            rawStoryTitle: null,
            rawStoryBody: null,
            keyActivities: [],
            rawKeyActivities: [],
            moodTags: [],
            rawMoodTags: [],
            highlightIds: [],
            storyModel: null,
            storyTier: "standard",
            storyGeneratedAt: null,
            triageStatus: "in_progress",
            reviewedAt: null,
            highlights: [],
          },
          scenes: [],
          photos: [],
          burstClusters: [],
        }),
    });

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/days/by-keys")) {
        return Response.json({
          days: {
            "2026-12-28": {
              dayKey: "2026-12-28",
              monthDay: "12-28",
              photoCount: 3,
              pendingCurationCount: 1,
              syncPolicy: "hd_preview",
              placeSummary: null,
              cities: [],
              storyTitle: null,
              storyBody: null,
              keyActivities: [],
              moodTags: [],
              storyModel: null,
              storyTier: "standard",
              storyGeneratedAt: null,
              triageStatus: "in_progress",
              reviewedAt: null,
              highlights: [],
            },
          },
        });
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;

    const { findByLabelText, findAllByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    const selectTrigger = (await findByLabelText("选择整理日期")) as unknown as HTMLButtonElement;
    await waitFor(() => {
      expect(selectTrigger.textContent).toContain("进行中");
    });
    // Both Select trigger and right-hand status badge show 进行中 (even with storyBody === null!)
    const inProgressMatches = await findAllByText(/进行中/);
    expect(inProgressMatches.length).toBeGreaterThanOrEqual(2);
    expect(nowSec).toBeGreaterThan(0);
  });

  test("toggles keep/delete strictly in place without reordering DOM nodes, frames burst clusters with quick actions, and renders GPS/weather/solar/lunar context", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const baseFetch = makeOrganizeFetch({
      analyzeResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalPhotos: 3,
          analyzedAt: nowSec,
          triageModel: "gemini-decision-2",
          storyModel: "auto/gpt-6.1-terra",
          durationMs: 1800,
          scenesComplete: true,
          clustersComplete: true,
          warnings: [],
          verdicts: [
            {
              localId: "P1/L0/001",
              analyzed: true,
              recommendedAction: "keep",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "连拍组最佳（置信度 95%）",
              clusterId: "2026-12-28-c1",
              clusterRole: "burst_best",
              blurProb: 0.05,
              pflawProb: 0.02,
              qualScore: 3.7,
              categoryProbs: { people: 0.95 },
            },
            {
              localId: "P2/L0/001",
              analyzed: true,
              recommendedAction: "delete",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "连拍冗余帧（模糊）",
              clusterId: "2026-12-28-c1",
              clusterRole: "burst_dup_high",
              blurProb: 0.85,
              pflawProb: 0.3,
              qualScore: 1.1,
              categoryProbs: { people: 0.9 },
            },
            {
              localId: "P3/L0/001",
              analyzed: true,
              recommendedAction: "protected",
              bucket: "keep",
              effectiveCategory: "scenery_life",
              reason: "已收藏照片，受保护",
              clusterId: null,
              clusterRole: null,
              blurProb: 0.05,
              pflawProb: null,
              qualScore: 3.5,
              categoryProbs: { scenery_life: 0.92 },
            },
          ],
          clusters: [
            {
              id: "2026-12-28-c1",
              kind: "manual_burst",
              startTs: nowSec - 300,
              spanSec: 2,
              photoIds: ["P1/L0/001", "P2/L0/001"],
              winnerPhotoId: "P1/L0/001",
              winnerConfidence: 0.95,
              distinctMulti: 0.15,
              recommendedKeepCount: 1,
              stage2Model: "gemini-decision-2",
            },
          ],
          scenes: [
            {
              id: "2026-12-28-s1",
              seqIndex: 0,
              title: "冬日公园散步",
              timeRange: "11:55-12:00",
              placeLabel: "朝阳公园",
              photoIds: ["P1/L0/001", "P2/L0/001", "P3/L0/001"],
              summary: "阳光很好的公园散步时光。",
              decisionTip: "保留最佳连拍帧。",
              startTs: nowSec - 300,
              endTs: nowSec - 200,
              centerLat: 39.9,
              centerLng: 116.4,
              coverPhotoId: "P1/L0/001",
            },
          ],
          story: {
            title: "冬日暖阳下的公园散步",
            body: "中午去朝阳公园走了一圈，阳光正好。",
            placeSummary: null,
            keyActivities: ["公园散步"],
            moodTags: ["明媚"],
            highlightIds: ["P1/L0/001", "P3/L0/001"],
            model: "auto/gpt-6.1-terra",
            tier: "standard",
          },
          dayContext: {
            dayKey: "2026-12-28",
            timezoneOffsetSec: 28800,
            gpsPhotoCount: 3,
            primaryLat: 39.9,
            primaryLng: 116.4,
            placeSummary: "北京市 · 朝阳区 · 朝阳公园",
            places: [
              {
                id: "stop-1",
                label: "朝阳区 · 朝阳公园",
                locality: "北京市",
                subLocality: "朝阳区",
                areaOfInterest: "朝阳公园",
                lat: 39.9,
                lng: 116.4,
                firstTs: nowSec - 300,
                lastTs: nowSec - 200,
                photoIds: ["P1/L0/001", "P2/L0/001", "P3/L0/001"],
              },
            ],
            photoPlaces: {
              "P1/L0/001": "朝阳公园",
              "P2/L0/001": "朝阳公园",
              "P3/L0/001": "朝阳公园",
            },
            calendar: {
              weekday: "周一",
              lunarDate: "腊月初十",
              lunarMonth: 12,
              lunarDay: 10,
              isLeapMonth: false,
              solarTerm: "冬至",
              festivals: ["圣诞节"],
            },
            solar: {
              sunrise: "07:35",
              sunset: "16:54",
              daylightMinutes: 559,
              source: "open-meteo",
            },
            weather: {
              weatherCode: 0,
              condition: "晴",
              iconKey: "sun",
              tempMinC: -6,
              tempMaxC: 3,
              precipitationMm: 0,
            },
          },
        }),
    });

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/days/2026-12-28/context")) {
        return Response.json({
          dayKey: "2026-12-28",
          timezoneOffsetSec: 28800,
          gpsPhotoCount: 3,
          primaryLat: 39.9,
          primaryLng: 116.4,
          placeSummary: "北京市 · 朝阳区 · 朝阳公园",
          places: [
            {
              id: "stop-1",
              label: "朝阳区 · 朝阳公园",
              locality: "北京市",
              subLocality: "朝阳区",
              areaOfInterest: "朝阳公园",
              lat: 39.9,
              lng: 116.4,
              firstTs: nowSec - 300,
              lastTs: nowSec - 200,
              photoIds: ["P1/L0/001", "P2/L0/001", "P3/L0/001"],
            },
          ],
          photoPlaces: {
            "P1/L0/001": "朝阳公园",
            "P2/L0/001": "朝阳公园",
            "P3/L0/001": "朝阳公园",
          },
          calendar: {
            weekday: "周一",
            lunarDate: "腊月初十",
            lunarMonth: 12,
            lunarDay: 10,
            isLeapMonth: false,
            solarTerm: "冬至",
            festivals: ["圣诞节"],
          },
          solar: {
            sunrise: "07:35",
            sunset: "16:54",
            daylightMinutes: 559,
            source: "open-meteo",
          },
          weather: {
            weatherCode: 0,
            condition: "晴",
            iconKey: "sun",
            tempMinC: -6,
            tempMaxC: 3,
            precipitationMm: 0,
          },
        });
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;

    const { container, findByLabelText, findByText, getByLabelText, getByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // 1. Day Context Strip renders GPS places, weather, sunrise/sunset, lunar/solar term/festival
    const contextStrip = await findByLabelText("当日背景信息");
    await waitFor(() => {
      expect(contextStrip.textContent).toContain("农历腊月初十");
      expect(contextStrip.textContent).toContain("冬至");
      expect(contextStrip.textContent).toContain("圣诞节");
      expect(contextStrip.textContent).toContain("晴");
      expect(contextStrip.textContent).toContain("07:35");
      expect(contextStrip.textContent).toContain("16:54");
      expect(contextStrip.textContent).toContain("朝阳区 · 朝阳公园");
    });

    // Place input auto-populated from GPS reverse geocoding when story.placeSummary is null
    const placeInput = (await findByLabelText("地点")) as unknown as HTMLInputElement;
    await waitFor(() => {
      expect(placeInput.value).toBe("北京市 · 朝阳区 · 朝阳公园");
    });

    // 2. Burst cluster section frames P1 & P2 together with winner badge and quick actions
    const burstSection = await findByLabelText("连拍组 #1");
    expect(burstSection.textContent).toContain("推荐");
    expect(burstSection.textContent).toContain("1/2");
    expect(burstSection.textContent).toContain("2/2");
    expect(burstSection.textContent).toContain("留 1 / 删 1");

    // 3. Verify strictly IN-PLACE toggle: DOM order AND exact tile element never jump or remount!
    const getOrderedPhotoIds = () =>
      Array.from(container.querySelectorAll("[data-photo-id]")).map((el) =>
        el.getAttribute("data-photo-id"),
      );
    expect(getOrderedPhotoIds()).toEqual(["P1/L0/001", "P2/L0/001", "P3/L0/001"]);
    const p2NodeBefore = container.querySelector('[data-photo-id="P2/L0/001"]');
    expect(p2NodeBefore?.getAttribute("data-decision")).toBe("stage_delete");

    fireEvent.click(getByLabelText("点击勾回保留 IMG_BLUR.HEIC"));

    expect(getOrderedPhotoIds()).toEqual(["P1/L0/001", "P2/L0/001", "P3/L0/001"]);
    const p2NodeAfter = container.querySelector('[data-photo-id="P2/L0/001"]');
    expect(p2NodeAfter).toBe(p2NodeBefore);
    expect(p2NodeAfter?.getAttribute("data-decision")).toBe("keep");
    expect(burstSection.textContent).toContain("留 2 / 删 0");

    // 4. Quick actions on burst cluster work cleanly in place
    fireEvent.click(getByText("全删"));
    expect(
      container.querySelector('[data-photo-id="P1/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");
    expect(
      container.querySelector('[data-photo-id="P2/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");
    expect(burstSection.textContent).toContain("留 0 / 删 2");

    fireEvent.click(getByText("仅留推荐"));
    expect(
      container.querySelector('[data-photo-id="P1/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("keep");
    expect(
      container.querySelector('[data-photo-id="P2/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");
    expect(getOrderedPhotoIds()).toEqual(["P1/L0/001", "P2/L0/001", "P3/L0/001"]);

    // 5. Burst filter chip shows only burst cluster photos
    const burstFilterBtn = await findByText(/连拍组 1/);
    fireEvent.click(burstFilterBtn);
    expect(getOrderedPhotoIds()).toEqual(["P1/L0/001", "P2/L0/001"]);
  });

  test("preserves strict in-place DOM node identity & order inside delete/keep filters (P1-2) and protects mixed protected burst members under quick actions (P2-2)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    const baseFetch = makeOrganizeFetch({
      analyzeResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalPhotos: 4,
          analyzedAt: nowSec,
          triageModel: "gemini-decision-2",
          storyModel: "auto/gpt-6.1-terra",
          durationMs: 1200,
          scenesComplete: true,
          clustersComplete: true,
          warnings: [],
          verdicts: [
            {
              localId: "P1/L0/001",
              analyzed: true,
              recommendedAction: "keep",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "连拍最佳",
              clusterId: "c1",
              clusterRole: "burst_best",
              blurProb: 0.05,
              pflawProb: null,
              qualScore: 3.8,
              categoryProbs: { people: 0.95 },
            },
            {
              localId: "PX/L0/001",
              analyzed: true,
              recommendedAction: "delete",
              bucket: "flawed",
              effectiveCategory: "scenery_life",
              reason: "严重模糊",
              clusterId: null,
              clusterRole: null,
              blurProb: 0.92,
              pflawProb: null,
              qualScore: 0.9,
              categoryProbs: { scenery_life: 0.9 },
            },
            {
              localId: "P2/L0/001",
              analyzed: true,
              recommendedAction: "delete",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "连拍冗余",
              clusterId: "c1",
              clusterRole: "burst_dup_high",
              blurProb: 0.6,
              pflawProb: null,
              qualScore: 1.5,
              categoryProbs: { people: 0.9 },
            },
            {
              localId: "P3/L0/001",
              analyzed: true,
              recommendedAction: "protected",
              bucket: "burst",
              effectiveCategory: "document",
              reason: "文档保护",
              clusterId: "c1",
              clusterRole: "burst_distinct_alt",
              blurProb: 0.05,
              pflawProb: null,
              qualScore: 3.4,
              categoryProbs: { document: 0.9 },
            },
          ],
          clusters: [
            {
              id: "c1",
              kind: "manual_burst",
              startTs: nowSec - 300,
              spanSec: 10,
              photoIds: ["P1/L0/001", "P2/L0/001", "P3/L0/001"],
              winnerPhotoId: "P1/L0/001",
              winnerConfidence: 0.95,
              distinctMulti: 0.2,
              recommendedKeepCount: 1,
              stage2Model: "gemini-decision-2",
            },
          ],
          scenes: [],
          story: {
            title: "测试",
            body: "正文",
            placeSummary: null,
            keyActivities: [],
            moodTags: [],
            highlightIds: ["P1/L0/001"],
            model: "auto/gpt-6.1-terra",
            tier: "standard",
          },
        }),
    });

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/assets/day/2026-12-28")) {
        return Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalCount: 4,
          signExp: exp,
          items: [
            {
              localId: "P1/L0/001",
              filename: "IMG_A1.HEIC",
              creationTs: nowSec - 300,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/P1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p1`,
            },
            {
              localId: "PX/L0/001",
              filename: "IMG_MID_SOLO.HEIC",
              creationTs: nowSec - 295,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/PX%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=px`,
            },
            {
              localId: "P2/L0/001",
              filename: "IMG_A2.HEIC",
              creationTs: nowSec - 290,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/P2%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p2`,
            },
            {
              localId: "P3/L0/001",
              filename: "IMG_A3_DOC_FAV.HEIC",
              creationTs: nowSec - 285,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: true,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: true,
              canDelete: false,
              lat: null,
              lng: null,
              signedThumbPath: `/assets/P3%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p3`,
            },
          ],
        });
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;

    const { container, findByText, getAllByText, getByLabelText, queryByText } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByText("待清理 2");

    // P2-2: Non-contiguous burst [P1, P2, P3] interrupted by PX preserves exact chronological order!
    const getOrderedPhotoIds = () =>
      Array.from(container.querySelectorAll("[data-photo-id]")).map((el) =>
        el.getAttribute("data-photo-id"),
      );
    expect(getOrderedPhotoIds()).toEqual(["P1/L0/001", "PX/L0/001", "P2/L0/001", "P3/L0/001"]);

    // Clicking "全删" on the burst cluster deletes P1 & P2, while P3 stays strictly "protected"!
    fireEvent.click(getAllByText("全删")[0]!);
    expect(
      container.querySelector('[data-photo-id="P1/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");
    expect(
      container.querySelector('[data-photo-id="P2/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");
    expect(
      container.querySelector('[data-photo-id="P3/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("protected");

    // Restore winner only -> P1=keep, P2=stage_delete, P3=protected
    fireEvent.click(getAllByText("仅留推荐")[0]!);
    expect(
      container.querySelector('[data-photo-id="P1/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("keep");
    expect(
      container.querySelector('[data-photo-id="P2/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");
    expect(
      container.querySelector('[data-photo-id="P3/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("protected");

    // P1-2: Switch to "待清理" filter ([PX, P2]). Rescuing BOTH keeps BOTH cards in place without unmounting or empty state!
    fireEvent.click(await findByText("待清理 2"));
    expect(getOrderedPhotoIds()).toEqual(["PX/L0/001", "P2/L0/001"]);
    const pxBefore = container.querySelector('[data-photo-id="PX/L0/001"]');
    const p2Before = container.querySelector('[data-photo-id="P2/L0/001"]');

    fireEvent.click(getByLabelText("点击勾回保留 IMG_MID_SOLO.HEIC"));
    expect(getOrderedPhotoIds()).toEqual(["PX/L0/001", "P2/L0/001"]);
    expect(container.querySelector('[data-photo-id="PX/L0/001"]')).toBe(pxBefore);
    expect(pxBefore?.getAttribute("data-decision")).toBe("keep");

    fireEvent.click(getByLabelText("点击勾回保留 IMG_A2.HEIC"));
    expect(getOrderedPhotoIds()).toEqual(["PX/L0/001", "P2/L0/001"]);
    expect(container.querySelector('[data-photo-id="P2/L0/001"]')).toBe(p2Before);
    expect(p2Before?.getAttribute("data-decision")).toBe("keep");
    expect(queryByText("无待清理照片")).toBeNull();

    // P1-2: Switch to "保留" filter and toggle a card to delete -> stays strictly in place!
    fireEvent.click(await findByText("保留 3"));
    expect(getOrderedPhotoIds()).toEqual(["P1/L0/001", "PX/L0/001", "P2/L0/001"]);
    const p1KeepBefore = container.querySelector('[data-photo-id="P1/L0/001"]');
    fireEvent.click(getByLabelText("点击标记清理 IMG_A1.HEIC"));
    expect(getOrderedPhotoIds()).toEqual(["P1/L0/001", "PX/L0/001", "P2/L0/001"]);
    expect(container.querySelector('[data-photo-id="P1/L0/001"]')).toBe(p1KeepBefore);
    expect(p1KeepBefore?.getAttribute("data-decision")).toBe("stage_delete");
  });

  test("prevents slow GET /context from overwriting fresher AI dayContext (P1-3) and tracks placeSummary edits independently of photo toggles (P2-6)", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const { promise: slowContextPromise, resolve: resolveSlowContext } =
      Promise.withResolvers<Response>();

    const baseFetch = makeOrganizeFetch({
      analyzeResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalPhotos: 3,
          analyzedAt: nowSec,
          triageModel: "gemini-decision-2",
          storyModel: "auto/gpt-6.1-terra",
          durationMs: 1100,
          scenesComplete: true,
          clustersComplete: true,
          warnings: [],
          verdicts: [],
          clusters: [],
          scenes: [],
          story: {
            title: "AI 标题",
            body: "AI 正文",
            placeSummary: "北京市 · AI权威地点",
            keyActivities: [],
            moodTags: [],
            highlightIds: ["P1/L0/001"],
            model: "auto/gpt-6.1-terra",
            tier: "standard",
          },
          dayContext: {
            dayKey: "2026-12-28",
            timezoneOffsetSec: 28800,
            gpsPhotoCount: 3,
            primaryLat: 39.9,
            primaryLng: 116.4,
            placeSummary: "北京市 · AI权威地点",
            places: [
              {
                id: "stop-1",
                label: "AI权威地点",
                locality: "北京市",
                subLocality: "海淀区",
                areaOfInterest: "AI权威地点",
                lat: 39.9,
                lng: 116.4,
                firstTs: nowSec - 300,
                lastTs: nowSec - 200,
                tzOffsetSec: 28800,
                photoIds: ["P1/L0/001"],
              },
            ],
            photoPlaces: { "P1/L0/001": "AI权威地点" },
            calendar: {
              weekday: "周一",
              lunarDate: "腊月初十",
              lunarMonth: 12,
              lunarDay: 10,
              isLeapMonth: false,
              solarTerm: null,
              festivals: [],
            },
            solar: {
              sunrise: "07:35",
              sunset: "16:54",
              daylightMinutes: 559,
              source: "open-meteo",
            },
            weather: {
              weatherCode: 0,
              condition: "晴",
              iconKey: "sun",
              tempMinC: -5,
              tempMaxC: 4,
              precipitationMm: 0,
            },
          },
        }),
    });

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/days/2026-12-28/context")) {
        return slowContextPromise;
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;

    const view1 = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    const ctxStrip = await view1.findByLabelText("当日背景信息");
    await waitFor(() => {
      expect(ctxStrip.textContent).toContain("AI权威地点");
      expect(ctxStrip.textContent).toContain("晴");
    });

    // Now the slower GET /context finally resolves with stale/degraded data (no weather, old label):
    // MUST NOT overwrite the fresher AI dayContext!
    resolveSlowContext(
      Response.json({
        dayKey: "2026-12-28",
        timezoneOffsetSec: 28800,
        gpsPhotoCount: 3,
        primaryLat: 39.9,
        primaryLng: 116.4,
        placeSummary: "陈旧降级地点",
        places: [
          {
            id: "stop-old",
            label: "陈旧降级地点",
            locality: null,
            subLocality: null,
            areaOfInterest: null,
            lat: 39.9,
            lng: 116.4,
            firstTs: nowSec - 300,
            lastTs: nowSec - 200,
            tzOffsetSec: 28800,
            photoIds: ["P1/L0/001"],
          },
        ],
        photoPlaces: { "P1/L0/001": "陈旧降级地点" },
        calendar: {
          weekday: "周一",
          lunarDate: "腊月初十",
          lunarMonth: 12,
          lunarDay: 10,
          isLeapMonth: false,
          solarTerm: null,
          festivals: [],
        },
        solar: null,
        weather: null,
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    expect(ctxStrip.textContent).toContain("AI权威地点");
    expect(ctxStrip.textContent).not.toContain("陈旧降级地点");
    view1.unmount();

    // P2-6: Clicking a photo BEFORE GPS returns STILL lets GPS auto-fill empty placeSummary!
    window.localStorage.setItem("picky:organize-auto-start", "0");
    const { promise: gpsLaterPromise, resolve: resolveGpsLater } =
      Promise.withResolvers<Response>();
    const baseFetch2 = makeOrganizeFetch();
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/days/2026-12-28/context")) {
        return gpsLaterPromise;
      }
      return baseFetch2(input, init);
    }) as unknown as typeof fetch;

    const view2 = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    const toggleBtn = await view2.findByLabelText("点击标记清理 IMG_KEEP.HEIC");
    fireEvent.click(toggleBtn);
    const placeInput2 = (await view2.findByLabelText("地点")) as unknown as HTMLInputElement;
    expect(placeInput2.value).toBe("");

    resolveGpsLater(
      Response.json({
        dayKey: "2026-12-28",
        timezoneOffsetSec: 28800,
        gpsPhotoCount: 3,
        primaryLat: 39.9,
        primaryLng: 116.4,
        placeSummary: "北京市 · 延迟回填地点",
        places: [],
        photoPlaces: {},
        calendar: {
          weekday: "周一",
          lunarDate: "腊月初十",
          lunarMonth: 12,
          lunarDay: 10,
          isLeapMonth: false,
          solarTerm: null,
          festivals: [],
        },
        solar: null,
        weather: null,
      }),
    );

    await waitFor(() => {
      expect(placeInput2.value).toBe("北京市 · 延迟回填地点");
    });
    view2.unmount();

    // Unit check: native burstId synthesis & non-contiguous timeline block order
    const basePhoto = {
      filename: "a.HEIC",
      uti: null,
      origBytes: null,
      captureTzOffset: 28800,
      dayKey: "2026-12-28",
      monthDay: "12-28",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isLivePhoto: false,
      isScreenshot: false,
      isFavorite: false,
      adjustmentsState: 0,
      canDelete: true,
      lat: null,
      lng: null,
      placeLabel: null,
      cloudSyncTier: "none" as const,
      r2ThumbKey: null,
      r2PreviewKey: null,
      assetStatus: "active",
      effectiveCategory: "other",
      blurProb: null,
      pflawProb: null,
      qualScore: null,
      captionZh: null,
      sceneTags: [],
      captionModel: null,
      aestheticsScore: null,
      faceCount: 0,
      maxFaceQuality: null,
      ocrText: null,
      decision: "pending",
      decidedBy: null,
    };
    const nativePhotos = [
      { ...basePhoto, localId: "N1", creationTs: 100, burstId: "SYS-1" },
      { ...basePhoto, localId: "NX", creationTs: 102, burstId: null },
      { ...basePhoto, localId: "N2", creationTs: 104, burstId: "SYS-1" },
    ];
    const nativeClusters = resolveOrganizeBurstClusters(nativePhotos, null, []);
    expect(nativeClusters.length).toBe(1);
    expect(nativeClusters[0]?.kind).toBe("system_burst");
    const blocks = buildOrganizeTimelineBlocks(nativePhotos, nativeClusters);
    expect(blocks.map((b) => b.kind)).toEqual(["burst", "solo", "burst"]);
    expect(blocks.flatMap((b) => b.photos.map((p) => p.localId))).toEqual(["N1", "NX", "N2"]);
  });

  test("renders short burst & solo segments cleanly on >240-photo days (P1-1) and recovers GPS placeSummary after failed commit (P2-5)", async () => {
    window.localStorage.setItem("picky:organize-auto-start", "0");
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;

    // 1. P1-1: 260-photo day containing a 1-photo solo segment, a 2-photo native burst, and a long solo tail.
    // Every short segment (1 photo, 2 photos) MUST render its actual cards immediately (never blank null)!
    const items260 = Array.from({ length: 260 }, (_, i) => ({
      localId: `L${i}/L0/001`,
      filename: `IMG_${i}.HEIC`,
      creationTs: nowSec - 1000 + i,
      pixelWidth: 4032,
      pixelHeight: 3024,
      isFavorite: i === 0,
      isScreenshot: false,
      isLivePhoto: false,
      isUserAdjusted: false,
      burstId: i === 1 || i === 2 ? "BURST-SHORT" : null,
      canDelete: true,
      lat: null,
      lng: null,
      signedThumbPath: `/assets/L${i}%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=s${i}`,
    }));

    const baseFetchLarge = makeOrganizeFetch();
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/assets/day/2026-12-28")) {
        return Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalCount: items260.length,
          signExp: exp,
          items: items260,
        });
      }
      return baseFetchLarge(input, init);
    }) as unknown as typeof fetch;

    const largeView = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    // Wait for the 1-photo leading solo segment (L0) and 2-photo burst segment (L1, L2) to mount!
    await largeView.findByLabelText("IMG_0.HEIC 受保护，不可标记删除");
    await largeView.findByLabelText("点击标记清理 IMG_1.HEIC");
    await largeView.findByLabelText("点击标记清理 IMG_2.HEIC");
    // Filter to protected (1 photo on a 260-photo day) -> MUST render that 1 photo (never blank)!
    fireEvent.click(await largeView.findByText("受保护 1"));
    expect(largeView.queryByLabelText("IMG_0.HEIC 受保护，不可标记删除")).not.toBeNull();
    largeView.unmount();

    // 2. P2-5: GPS resolves DURING a failing commit -> failure releases commit lock and recovers GPS placeSummary!
    const { promise: delayedCtx, resolve: resolveDelayedCtx } = Promise.withResolvers<Response>();
    let commitAttempts = 0;
    let secondCommitPlace: unknown = null;
    const baseFetchFail = makeOrganizeFetch({
      cloudCommitResponse: (body) => {
        commitAttempts += 1;
        if (commitAttempts === 1) {
          return Response.json(
            { error: { code: "INTERNAL_ERROR", message: "transient failure" } },
            { status: 500 },
          );
        }
        secondCommitPlace = body.place_summary;
        return Response.json({
          dayKey: "2026-12-28",
          syncPolicy: "hd_preview",
          triageStatus: "done",
          pendingCurationCount: 0,
          keepCount: 3,
          stagedDeleteCount: 0,
          appliedKeepIds: ["P1/L0/001", "P2/L0/001"],
          appliedDeleteIds: [],
          skippedProtectedIds: [],
          skippedProtectedCount: 0,
          purgedR2Keys: 0,
          r2PurgePending: false,
          ftsIndexed: 3,
          ftsPending: false,
        });
      },
    });
    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/days/2026-12-28/context")) {
        return delayedCtx;
      }
      return baseFetchFail(input, init);
    }) as unknown as typeof fetch;

    const retryView = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    const placeInput = (await retryView.findByLabelText("地点")) as unknown as HTMLInputElement;
    expect(placeInput.value).toBe("");

    // Resolve GPS right as the first commit fails
    fireEvent.click(await retryView.findByText("一键同步"));
    resolveDelayedCtx(
      Response.json({
        dayKey: "2026-12-28",
        timezoneOffsetSec: 28800,
        gpsPhotoCount: 3,
        primaryLat: 39.9,
        primaryLng: 116.4,
        placeSummary: "北京市 · 失败后恢复地点",
        places: [],
        photoPlaces: {},
        photoTimeZones: {},
        calendar: {
          weekday: "周一",
          lunarDate: "腊月初十",
          lunarMonth: 12,
          lunarDay: 10,
          isLeapMonth: false,
          solarTerm: null,
          festivals: [],
        },
        solar: null,
        weather: null,
      }),
    );

    await retryView.findByText("同步失败");
    await waitFor(() => {
      expect(placeInput.value).toBe("北京市 · 失败后恢复地点");
    });

    // Retry commit -> sends recovered GPS placeSummary to cloud!
    fireEvent.click(await retryView.findByText("一键同步"));
    await retryView.findByText("2026-12-28 已同步");
    expect(secondCommitPlace).toBe("北京市 · 失败后恢复地点");
  });

  test("opens full-screen immersive preview with horizontal swipe, trackpad wheel, keyboard triage, and burst controls intact", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const exp = nowSec + 300;
    const baseFetch = makeOrganizeFetch({
      analyzeResponse: () =>
        Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalPhotos: 3,
          analyzedAt: nowSec,
          triageModel: "gemini-decision-2",
          storyModel: "auto/gpt-6.1-terra",
          durationMs: 900,
          scenesComplete: true,
          clustersComplete: true,
          warnings: [],
          verdicts: [
            {
              localId: "P1/L0/001",
              analyzed: true,
              recommendedAction: "keep",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "表情自然清晰",
              clusterId: "burst_full",
              clusterRole: "burst_best",
              blurProb: 0.04,
              pflawProb: null,
              qualScore: 4.5,
              categoryProbs: { people: 0.9 },
            },
            {
              localId: "P2/L0/001",
              analyzed: true,
              recommendedAction: "delete",
              bucket: "burst",
              effectiveCategory: "people",
              reason: "连拍轻微闭眼",
              clusterId: "burst_full",
              clusterRole: "burst_dup_high",
              blurProb: 0.2,
              pflawProb: null,
              qualScore: 1.8,
              categoryProbs: { people: 0.9 },
            },
            {
              localId: "P3/L0/001",
              analyzed: true,
              recommendedAction: "protected",
              bucket: "daily",
              effectiveCategory: "daily",
              reason: "收藏保护",
              clusterId: null,
              clusterRole: null,
              blurProb: 0.05,
              pflawProb: null,
              qualScore: 4.2,
              categoryProbs: { daily: 0.9 },
            },
          ],
          scenes: [],
          clusters: [
            {
              id: "burst_full",
              kind: "manual_burst",
              startTs: nowSec - 300,
              spanSec: 3,
              photoIds: ["P1/L0/001", "P2/L0/001"],
              winnerPhotoId: "P1/L0/001",
              winnerConfidence: 0.94,
              distinctMulti: 0.2,
              recommendedKeepCount: 1,
              stage2Model: "gemini-decision-2",
            },
          ],
          story: {
            title: "全屏预览测试",
            body: "测试内容",
            placeSummary: "北京市 · 大兴区",
            keyActivities: [],
            moodTags: [],
            highlightIds: ["P1/L0/001"],
            model: "auto/gpt-6.1-terra",
            tier: "standard",
          },
        }),
    });

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/assets/day/2026-12-28")) {
        return Response.json({
          dayKey: "2026-12-28",
          libraryId: "LIB-ORG/L0/040",
          totalCount: 3,
          signExp: exp,
          items: [
            {
              localId: "P1/L0/001",
              filename: "IMG_A1.HEIC",
              creationTs: nowSec - 300,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: 39.78,
              lng: 116.44,
              signedThumbPath: `/assets/P1%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p1`,
            },
            {
              localId: "P2/L0/001",
              filename: "IMG_A2.HEIC",
              creationTs: nowSec - 297,
              pixelWidth: 4032,
              pixelHeight: 3024,
              isFavorite: false,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: true,
              lat: 39.78,
              lng: 116.44,
              signedThumbPath: `/assets/P2%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p2`,
            },
            {
              localId: "P3/L0/001",
              filename: "IMG_FAV.HEIC",
              creationTs: nowSec - 100,
              pixelWidth: 3024,
              pixelHeight: 4032,
              isFavorite: true,
              isScreenshot: false,
              isLivePhoto: false,
              isUserAdjusted: false,
              canDelete: false,
              lat: 39.78,
              lng: 116.44,
              signedThumbPath: `/assets/P3%2FL0%2F001/image?size=512&network=0&exp=${exp}&sig=p3`,
            },
          ],
        });
      }
      return baseFetch(input, init);
    }) as unknown as typeof fetch;

    const { container, findByText, getByLabelText, getByRole, queryByRole } = render(
      <MemoryRouter initialEntries={["/organize/2026-12-28"]}>
        <BridgeSessionProvider>
          <Routes>
            <Route path="/organize/:dayKey" element={<OrganizeDayView />} />
          </Routes>
        </BridgeSessionProvider>
      </MemoryRouter>,
    );

    await findByText("待清理 1");

    // Open full-screen immersive preview on P1 (burst member)
    fireEvent.click(getByLabelText("查看大图 IMG_A1.HEIC"));
    const dialog = getByRole("dialog");
    expect(dialog.getAttribute("data-immersive-lightbox")).toBe("true");
    expect(dialog.textContent).toContain("1 / 3");
    expect(dialog.textContent).toContain("连拍 #1");
    expect(dialog.textContent).toContain("仅留推荐");
    expect(dialog.textContent).toContain("全留");
    expect(dialog.textContent).toContain("全删");
    expect(dialog.textContent).toContain("恢复 AI 推荐");

    // Press X inside preview -> marks P1 stage_delete in place
    fireEvent.keyDown(window, { key: "x" });
    expect(
      container.querySelector('[data-photo-id="P1/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");

    // Click burst "仅留推荐" inside preview -> restores P1 keep & P2 stage_delete
    const previewTriageBar = getByLabelText("预览筛选操作");
    const keepWinnerBtn = Array.from(previewTriageBar.querySelectorAll("button")).find((b) =>
      b.textContent?.includes("仅留推荐"),
    );
    expect(keepWinnerBtn).toBeDefined();
    fireEvent.click(keepWinnerBtn!);
    expect(
      container.querySelector('[data-photo-id="P1/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("keep");
    expect(
      container.querySelector('[data-photo-id="P2/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("stage_delete");

    // Horizontal pointer swipe LEFT advances to P2
    const stage = dialog.querySelector('[data-lightbox-stage="true"]') as HTMLElement;
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 280,
    });
    fireEvent.pointerMove(stage, { pointerId: 1, isPrimary: true, clientX: 160, clientY: 284 });
    fireEvent.pointerUp(stage, { pointerId: 1, isPrimary: true, clientX: 160, clientY: 284 });
    expect(dialog.textContent).toContain("2 / 3");
    expect(dialog.textContent).toContain("IMG_A2.HEIC");

    // Press K -> rescues P2 to keep
    fireEvent.keyDown(window, { key: "k" });
    expect(
      container.querySelector('[data-photo-id="P2/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("keep");

    // Press ArrowRight -> moves to protected P3 (favorite protected, K/X cannot delete)
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(dialog.textContent).toContain("3 / 3");
    expect(dialog.textContent).toContain("收藏保护");
    fireEvent.keyDown(window, { key: "x" });
    expect(
      container.querySelector('[data-photo-id="P3/L0/001"]')?.getAttribute("data-decision"),
    ).toBe("protected");

    // Escape closes preview cleanly
    fireEvent.keyDown(window, { key: "Escape" });
    expect(queryByRole("dialog")).toBeNull();

    // Switch to frozen "待清理" filter, restore AI recommendations so P2 is stage_delete,
    // open full-screen preview on P2, rescue via K -> stays open in place without jumping!
    fireEvent.click(await findByText("恢复 AI 推荐"));
    fireEvent.click(await findByText("待清理 1"));
    fireEvent.click(getByLabelText("查看大图 IMG_A2.HEIC"));
    const filteredDialog = getByRole("dialog");
    expect(filteredDialog.textContent).toContain("1 / 1");
    expect(filteredDialog.textContent).toContain("IMG_A2.HEIC");
    fireEvent.keyDown(window, { key: "k" });
    expect(getByRole("dialog").textContent).toContain("IMG_A2.HEIC");
    expect(getByRole("dialog").textContent).toContain("已勾回");
    fireEvent.keyDown(window, { key: "Escape" });
    expect(queryByRole("dialog")).toBeNull();
  });
});
