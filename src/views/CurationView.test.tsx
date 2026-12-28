import { afterEach, describe, expect, mock, test } from "bun:test";
import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { BridgeSessionProvider } from "../viewmodels/BridgeSessionContext.tsx";
import { advanceChainedUndoVersions } from "../viewmodels/useCurationWorkbench.ts";
import { CurationView } from "./CurationView.tsx";

describe("CurationView darkroom keyboard flow, real favorite protection, CAS expected_version, decode-gated Blink, and chained undo", () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    cleanup();
    globalThis.fetch = originalFetch;
  });

  test("advanceChainedUndoVersions advances contiguous local undo but refuses to cross intervening cross-device edits (P1-3)", () => {
    // 1. Contiguous local chain: op1 (v1->v2), op2 (v2->v3), op3 (v3->v4); undoing op3 (base=3 -> v5)
    // advances op2 (exp=3 === op3.base=3) to v5 while leaving op1 untouched!
    const contiguousStack = [
      {
        label: "op1",
        previousDecisions: [
          {
            photo_id: "P1",
            decision: "pending" as const,
            base_version: 1,
            expected_version: 2,
            restore_decided_by: "ai" as const,
          },
        ],
      },
      {
        label: "op2",
        previousDecisions: [
          {
            photo_id: "P1",
            decision: "stage_delete" as const,
            base_version: 2,
            expected_version: 3,
            restore_decided_by: "user" as const,
          },
        ],
      },
    ];
    const poppedContiguous = {
      label: "op3",
      previousDecisions: [
        {
          photo_id: "P1",
          decision: "keep" as const,
          base_version: 3,
          expected_version: 4,
          restore_decided_by: "user" as const,
        },
      ],
    };
    const afterContiguous = advanceChainedUndoVersions(contiguousStack, poppedContiguous, {
      P1: 5,
    });
    expect(afterContiguous[1]?.previousDecisions[0]?.expected_version).toBe(5);
    expect(afterContiguous[0]?.previousDecisions[0]?.expected_version).toBe(2);

    // 2. Cross-device interleaving (5-step sequence):
    // Step 1: Local keep (v1->v2) => op1(base=1, exp=2)
    // Step 2: Other device stage_delete (v2->v3)
    // Step 3: Local refresh + keep (v3->v4) => op3(base=3, exp=4)
    // Step 4: Local undo op3 (v4->v5) => op1.exp (2) !== op3.base (3) => MUST NOT advance op1!
    const interleavedStack = [
      {
        label: "op1",
        previousDecisions: [
          {
            photo_id: "P1",
            decision: "pending" as const,
            base_version: 1,
            expected_version: 2,
            restore_decided_by: "ai" as const,
          },
        ],
      },
    ];
    const poppedAfterOtherDevice = {
      label: "op3",
      previousDecisions: [
        {
          photo_id: "P1",
          decision: "stage_delete" as const,
          base_version: 3,
          expected_version: 4,
          restore_decided_by: "user" as const,
        },
      ],
    };
    const afterInterleaved = advanceChainedUndoVersions(interleavedStack, poppedAfterOtherDevice, {
      P1: 5,
    });
    expect(afterInterleaved[0]?.previousDecisions[0]?.expected_version).toBe(2);
  });

  test("updates real favorite protection on refresh, gates Blink Diff on image decode, sends expected_version, ignores Shift+Enter / Cmd+Shift+Z, and performs CAS undo", async () => {
    const decisionPosts: unknown[] = [];
    const favoritePatches: Array<{ url: string; body: unknown }> = [];
    let p2Favorited = false;
    let queueFetches = 0;

    globalThis.fetch = mock(async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (url.includes("/api/session")) {
        return Response.json({
          user: { email: "nocoo@gmail.com", name: "Nocoo" },
          environment: "local",
          bridge: { registered: false },
        });
      }
      if (url.includes("/api/curation/queue")) {
        queueFetches += 1;
        return Response.json({
          clusters: [
            {
              id: "c-kb-1",
              dayKey: "2026-12-20",
              sceneId: "s-1",
              kind: "people_burst",
              startTs: 1797730000,
              spanSec: 3,
              photoCount: 3,
              distinctMulti: 0.6,
              recommendedKeepCount: 1,
              winnerPhotoId: "P1/L0/001",
              winnerConfidence: 0.9,
              stage2Model: "gemini-decision-2",
              clusterStatus: "pending",
              updatedAt: 1,
              dayStoryTitle: "公园散步",
              sceneTitle: "小团子草坪连拍",
              placeLabel: "朝阳公园",
              members: [
                {
                  photoId: "P1/L0/001",
                  rankOrder: 1,
                  choiceProb: 0.85,
                  rankScore: null,
                  sharpScore: 0.9,
                  exprScore: 0.9,
                  redundantProb: null,
                  recommendedKeep: true,
                  isProtected: false,
                  photo: {
                    localId: "P1/L0/001",
                    filename: "IMG_1.HEIC",
                    uti: "public.heic",
                    origBytes: 2_000_000,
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
                    burstId: "c-kb-1",
                    canDelete: true,
                    lat: null,
                    lng: null,
                    placeLabel: null,
                    cloudSyncTier: "hd_preview",
                    r2ThumbKey: "thumbs/512/p1.jpg",
                    r2PreviewKey: "previews/1024/p1.jpg",
                    assetStatus: "active",
                    effectiveCategory: "people",
                    blurProb: 0.01,
                    pflawProb: null,
                    qualScore: 3.4,
                    captionZh: "第一张",
                    sceneTags: [],
                    captionModel: null,
                    aestheticsScore: null,
                    faceCount: 1,
                    maxFaceQuality: 0.9,
                    ocrText: null,
                    decision: "keep",
                    decidedBy: "ai",
                    decisionVersion: 1,
                    faces: [
                      {
                        id: 1,
                        personId: 1,
                        personLabel: "小团子",
                        bboxX: 0.3,
                        bboxY: 0.2,
                        bboxW: 0.2,
                        bboxH: 0.2,
                        captureQuality: 0.9,
                      },
                    ],
                  },
                },
                {
                  photoId: "P2/L0/001",
                  rankOrder: 2,
                  choiceProb: 0.15,
                  rankScore: null,
                  sharpScore: 0.7,
                  exprScore: 0.7,
                  redundantProb: null,
                  recommendedKeep: false,
                  // Reflects REAL server-side protection after PATCH /favorite!
                  isProtected: p2Favorited,
                  photo: {
                    localId: "P2/L0/001",
                    filename: "IMG_2.HEIC",
                    uti: "public.heic",
                    origBytes: 2_000_000,
                    creationTs: 1797730002,
                    captureTzOffset: 28800,
                    dayKey: "2026-12-20",
                    monthDay: "12-20",
                    pixelWidth: 4032,
                    pixelHeight: 3024,
                    isLivePhoto: false,
                    isScreenshot: false,
                    isFavorite: p2Favorited,
                    adjustmentsState: 0,
                    burstId: "c-kb-1",
                    canDelete: true,
                    lat: null,
                    lng: null,
                    placeLabel: null,
                    cloudSyncTier: "hd_preview",
                    r2ThumbKey: "thumbs/512/p2.jpg",
                    r2PreviewKey: "previews/1024/p2.jpg",
                    assetStatus: "active",
                    effectiveCategory: "people",
                    blurProb: 0.2,
                    pflawProb: null,
                    qualScore: 2.1,
                    captionZh: "第二张",
                    sceneTags: [],
                    captionModel: null,
                    aestheticsScore: null,
                    faceCount: 0,
                    maxFaceQuality: null,
                    ocrText: null,
                    decision: p2Favorited ? "keep" : "pending",
                    decidedBy: p2Favorited ? "user" : null,
                    decisionVersion: p2Favorited ? 2 : 1,
                    faces: [],
                  },
                },
                {
                  photoId: "PROT/L0/001",
                  rankOrder: 3,
                  choiceProb: 0.1,
                  rankScore: null,
                  sharpScore: 0.8,
                  exprScore: 0.8,
                  redundantProb: null,
                  recommendedKeep: false,
                  isProtected: true,
                  photo: {
                    localId: "PROT/L0/001",
                    filename: "IMG_PROT.HEIC",
                    uti: "public.heic",
                    origBytes: 2_000_000,
                    creationTs: 1797730004,
                    captureTzOffset: 28800,
                    dayKey: "2026-12-20",
                    monthDay: "12-20",
                    pixelWidth: 4032,
                    pixelHeight: 3024,
                    isLivePhoto: false,
                    isScreenshot: false,
                    isFavorite: false,
                    adjustmentsState: 0,
                    burstId: "c-kb-1",
                    canDelete: true,
                    lat: null,
                    lng: null,
                    placeLabel: null,
                    cloudSyncTier: "hd_preview",
                    r2ThumbKey: "thumbs/512/prot.jpg",
                    r2PreviewKey: "previews/1024/prot.jpg",
                    assetStatus: "active",
                    effectiveCategory: "people",
                    blurProb: 0.05,
                    pflawProb: null,
                    qualScore: 3.1,
                    captionZh: "显式受保护",
                    sceneTags: [],
                    captionModel: null,
                    aestheticsScore: null,
                    faceCount: 0,
                    maxFaceQuality: null,
                    ocrText: null,
                    decision: "protected",
                    decidedBy: "ai",
                    decisionVersion: 1,
                    faces: [],
                  },
                },
              ],
            },
          ],
          topics: { food: [], screenshot: [], lowQuality: [], protectedDocs: [] },
          summary: {
            pendingClusterCount: 1,
            resolvedClusterCount: 0,
            stagedDeleteCount: 0,
            estimatedReclaimableBytes: 0,
            protectedCount: p2Favorited ? 2 : 1,
            foodCount: 0,
            screenshotCount: 0,
            lowQualityCount: 0,
          },
        });
      }
      if (url.endsWith("/api/triage/decisions") && init?.method === "POST") {
        decisionPosts.push(JSON.parse(String(init.body ?? "{}")));
        return Response.json({
          updatedCount: 1,
          clusterId: "c-kb-1",
          clusterStatus: "resolved",
          stagedDeleteCount: 0,
          versions: { "P1/L0/001": 2 },
        });
      }
      if (url.includes("/favorite") && init?.method === "PATCH") {
        favoritePatches.push({ url, body: JSON.parse(String(init.body ?? "{}")) });
        p2Favorited = true;
        return Response.json({
          localId: "P2/L0/001",
          isFavorite: true,
          decision: "keep",
          decisionVersion: 2,
        });
      }
      return Response.json({}, { status: 404 });
    }) as unknown as typeof fetch;

    const { findByText, queryByText, getByRole, container } = render(
      <BridgeSessionProvider>
        <MemoryRouter>
          <CurationView />
        </MemoryRouter>
      </BridgeSessionProvider>,
    );

    await findByText("小团子草坪连拍");

    // P2-4: Before BOTH focused & partner images decode successfully, Blink Diff MUST stay locked!
    fireEvent.keyDown(window, { key: "b" });
    expect(queryByText(/Blink Diff 对比帧/)).toBeNull();

    // P2-4: Failed img.decode() on partner MUST NOT mark partner as decoded!
    const focusedImg = container.querySelector('img[alt="第一张"]') as HTMLImageElement;
    const partnerImg = container.querySelector('img[alt="第二张"]') as HTMLImageElement;
    expect(focusedImg).not.toBeNull();
    expect(partnerImg).not.toBeNull();

    focusedImg.decode = () => Promise.resolve();
    partnerImg.decode = () => Promise.reject(new Error("decode failed"));
    fireEvent.load(focusedImg);
    fireEvent.load(partnerImg);
    await new Promise((r) => setTimeout(r, 20));
    fireEvent.keyDown(window, { key: "b" });
    expect(queryByText(/Blink Diff 对比帧/)).toBeNull();

    // Once partner image decodes cleanly -> Blink Diff unlocks!
    partnerImg.decode = () => Promise.resolve();
    fireEvent.load(partnerImg);
    await findByText("Blink Diff");

    // Press Z -> loupe activates centered on main face
    fireEvent.keyDown(window, { key: "z" });
    await findByText(/自动居中主脸/);

    // Press B -> Blink Diff displays partner frame (#2 = P2); pressing F targets displayedMember (P2)!
    fireEvent.keyDown(window, { key: "b" });
    await findByText(/Blink Diff 对比帧 \(#2\)/);
    fireEvent.keyDown(window, { key: "f" });
    await waitFor(() => {
      expect(favoritePatches.length).toBe(1);
      expect(queueFetches).toBe(2);
    });
    expect(favoritePatches[0]?.url).toContain("P2%2FL0%2F001");
    // P2-4: Favorite toggle MUST pass expected_version CAS!
    expect(favoritePatches[0]?.body).toEqual({ is_favorite: true, expected_version: 1 });
    await findByText("自动保护 · 锁定保留");

    // Exit Blink Diff
    fireEvent.keyDown(window, { key: "b" });
    await waitFor(() => {
      expect(queryByText(/Blink Diff 对比帧/)).toBeNull();
    });

    // Round 5 P2-1: In this 3-member cluster (winner #1 = P1, #2 = P2, #3 = PROT), moving focus
    // #1 -> #2 -> #3 keeps partner FIXED on winner #1 (P1) without remounting or resetting #1!
    fireEvent.keyDown(window, { key: "ArrowRight" }); // focus #2 (P2), partner #1 (P1)
    await waitFor(() => {
      expect(container.querySelector('img[alt="第二张"]')).not.toBeNull();
      expect(container.querySelector('img[alt="第一张"]')).not.toBeNull();
    });
    const focused2 = container.querySelector('img[alt="第二张"]') as HTMLImageElement;
    const partner1 = container.querySelector('img[alt="第一张"]') as HTMLImageElement;
    focused2.decode = () => Promise.resolve();
    partner1.decode = () => Promise.resolve();
    fireEvent.load(focused2);
    fireEvent.load(partner1);
    await findByText("Blink Diff");

    // Now move focus #2 -> #3 (PROT): partner1 (P1) is the SAME DOM instance and does NOT fire load again!
    fireEvent.keyDown(window, { key: "ArrowRight" });
    await waitFor(() => {
      expect(container.querySelector('img[alt="显式受保护"]')).not.toBeNull();
    });
    expect(container.querySelector('img[alt="第一张"]')).toBe(partner1);
    const focused3 = container.querySelector('img[alt="显式受保护"]') as HTMLImageElement;
    focused3.decode = () => Promise.resolve();
    fireEvent.load(focused3);
    await findByText("Blink Diff");

    // Pressing B on #3 MUST open Blink Diff comparing #3 against still-decoded winner #1!
    fireEvent.keyDown(window, { key: "b" });
    await findByText(/Blink Diff 对比帧 \(#1\)/);
    fireEvent.keyDown(window, { key: "b" });
    await waitFor(() => {
      expect(queryByText(/Blink Diff 对比帧/)).toBeNull();
    });
    // Return focus back to #1
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.keyDown(window, { key: "ArrowLeft" });

    // P3-1: Leaving clusters tab -> returning remounts SAME URL and resets Blink readiness until decode!
    fireEvent.click(getByRole("radio", { name: /美食/ }));
    fireEvent.click(getByRole("radio", { name: /连拍审片/ }));
    await findByText("预加载对比帧");
    fireEvent.keyDown(window, { key: "b" });
    expect(queryByText(/Blink Diff 对比帧/)).toBeNull();

    // Focused button Enter, Shift+Enter, and repeat Enter MUST all be ignored!
    const keepAllBtn = getByRole("button", { name: /全留/ });
    fireEvent.keyDown(keepAllBtn, { key: "Enter" });
    fireEvent.keyDown(window, { key: "Enter", shiftKey: true });
    fireEvent.keyDown(window, { key: "Enter", repeat: true });
    expect(decisionPosts.length).toBe(0);

    // Press Enter -> excludes BOTH PROT AND newly favorited P2, AND sends expected_version: 1 on P1!
    fireEvent.keyDown(window, { key: "Enter" });
    await waitFor(() => {
      expect(decisionPosts.length).toBe(1);
      const undoBtn = getByRole("button", { name: /撤销 \(1\)/ }) as HTMLButtonElement;
      expect(undoBtn.disabled).toBe(false);
    });
    expect(decisionPosts[0]).toEqual({
      cluster_id: "c-kb-1",
      cluster_status: "resolved",
      decisions: [{ photo_id: "P1/L0/001", decision: "keep", expected_version: 1 }],
    });

    // Cmd+Shift+Z ignored; Cmd+Z sends CAS undo with expected_version: 2 & restore_decided_by: 'ai'
    fireEvent.keyDown(window, { key: "z", metaKey: true, shiftKey: true });
    expect(decisionPosts.length).toBe(1);

    fireEvent.keyDown(window, { key: "z", metaKey: true });
    await waitFor(() => {
      expect(decisionPosts.length).toBe(2);
    });
    expect(decisionPosts[1]).toEqual({
      cluster_id: "c-kb-1",
      cluster_status: "pending",
      decisions: [
        { photo_id: "P1/L0/001", decision: "keep", expected_version: 2, restore_decided_by: "ai" },
      ],
    });
  });
});
