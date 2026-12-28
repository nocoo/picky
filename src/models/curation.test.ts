import { describe, expect, test } from "bun:test";
import {
  type CurationCluster,
  buildAiRecommendedKeepSelection,
  buildInitialKeepSelection,
  computeFittedLoupeTransform,
  computeLoupeOrigin,
  keepAllMembers,
  mergeKeepSelectionWithDraft,
  stageAllUnprotectedMembers,
  toggleMemberKeep,
} from "./curation.ts";

function makeMember(
  photoId: string,
  opts: {
    recommendedKeep?: boolean;
    isProtected?: boolean;
    decision?: string;
    decidedBy?: string | null;
    decisionVersion?: number;
  } = {},
) {
  return {
    photoId,
    rankOrder: 1,
    choiceProb: 0.5,
    rankScore: null,
    sharpScore: 0.9,
    exprScore: 0.8,
    redundantProb: null,
    recommendedKeep: opts.recommendedKeep ?? false,
    isProtected: opts.isProtected ?? false,
    photo: {
      localId: photoId,
      filename: `${photoId}.HEIC`,
      uti: "public.heic",
      origBytes: 1000,
      creationTs: 1,
      captureTzOffset: 0,
      dayKey: "2026-12-20",
      monthDay: "12-20",
      pixelWidth: 4000,
      pixelHeight: 3000,
      isLivePhoto: false,
      isScreenshot: false,
      isFavorite: opts.isProtected ?? false,
      adjustmentsState: 0,
      burstId: "c1",
      canDelete: !(opts.isProtected ?? false),
      lat: null,
      lng: null,
      placeLabel: null,
      cloudSyncTier: "hd_preview" as const,
      r2ThumbKey: null,
      r2PreviewKey: null,
      assetStatus: "active",
      effectiveCategory: "people",
      blurProb: 0.02,
      pflawProb: null,
      qualScore: 3.0,
      captionZh: null,
      sceneTags: [],
      captionModel: null,
      aestheticsScore: null,
      faceCount: 1,
      maxFaceQuality: 0.9,
      ocrText: null,
      decision: opts.decision ?? "pending",
      decidedBy: opts.decidedBy ?? null,
      decisionVersion: opts.decisionVersion ?? 1,
    },
  };
}

describe("curation multi-keep selection, draft preservation, and letterbox-aware 1:1 loupe helpers", () => {
  const cluster: CurationCluster = {
    id: "c1",
    dayKey: "2026-12-20",
    sceneId: null,
    kind: "people_burst",
    startTs: 1,
    spanSec: 5,
    photoCount: 3,
    distinctMulti: 0.7,
    recommendedKeepCount: 2,
    winnerPhotoId: "P1",
    winnerConfidence: 0.9,
    stage2Model: "gemini-decision-2",
    clusterStatus: "pending",
    updatedAt: 1,
    dayStoryTitle: null,
    sceneTitle: null,
    placeLabel: null,
    members: [
      makeMember("P1", { recommendedKeep: true }),
      makeMember("P2", { recommendedKeep: true }),
      makeMember("P3", { recommendedKeep: false, isProtected: true }),
    ],
  };

  test("pre-selects AI recommendedKeep + protected members and never allows unselecting protected photos", () => {
    const initial = buildInitialKeepSelection(cluster);
    expect(Array.from(initial).sort()).toEqual(["P1", "P2", "P3"]);

    const afterToggleP2 = toggleMemberKeep(initial, cluster.members[1]!);
    expect(Array.from(afterToggleP2).sort()).toEqual(["P1", "P3"]);

    const afterToggleP3 = toggleMemberKeep(afterToggleP2, cluster.members[2]!);
    expect(Array.from(afterToggleP3).sort()).toEqual(["P1", "P3"]);

    const stagedAll = stageAllUnprotectedMembers(cluster);
    expect(Array.from(stagedAll)).toEqual(["P3"]);

    expect(Array.from(keepAllMembers(cluster)).sort()).toEqual(["P1", "P2", "P3"]);
  });

  test("preserves explicit 0-keep, mixes pending AI pre-selection cleanly, preserves unsaved drafts, and lets R reset strictly to AI recommendation", () => {
    // Explicit 0-keep when user staged all unprotected members
    const zeroKeepCluster: CurationCluster = {
      ...cluster,
      members: [
        makeMember("P1", { recommendedKeep: true, decision: "stage_delete", decidedBy: "user" }),
        makeMember("P2", { recommendedKeep: false, decision: "stage_delete", decidedBy: "user" }),
      ],
    };
    expect(Array.from(buildInitialKeepSelection(zeroKeepCluster))).toEqual([]);
    // R (buildAiRecommendedKeepSelection) restores pure AI recommendation even after user edits!
    expect(Array.from(buildAiRecommendedKeepSelection(zeroKeepCluster))).toEqual(["P1"]);

    // One user-decided photo does NOT wipe pending AI recommendations on other frames
    const partialUserCluster: CurationCluster = {
      ...cluster,
      members: [
        makeMember("P1", { recommendedKeep: true, decision: "pending", decidedBy: null }),
        makeMember("P2", { recommendedKeep: false, decision: "keep", decidedBy: "user" }),
      ],
    };
    expect(Array.from(buildInitialKeepSelection(partialUserCluster)).sort()).toEqual(["P1", "P2"]);

    // P2-4: Version-aware draft merge preserves unconflicted local edits, adopts remote Device B
    // decision changes instead of silently overwriting them, and adopts fresh AI defaults for new members.
    const updatedAfterFavAndRemoteEdit: CurationCluster = {
      ...cluster,
      members: [
        // P1: Device A did NOT edit P1; Device B bumped P1 to v2 with explicit user 'keep'
        makeMember("P1", {
          recommendedKeep: false,
          decision: "keep",
          decidedBy: "user",
          decisionVersion: 2,
        }),
        // P2: Device A explicitly edited P2 -> keep, and P2's version stayed v1 -> preserved!
        makeMember("P2", { recommendedKeep: false, decisionVersion: 1 }),
        // P3: Device A just favorited P3 (selfUpdatedPhotoId = P3, version bumped 1 -> 2) -> protected keep, NO false conflict!
        makeMember("P3", { recommendedKeep: false, isProtected: true, decisionVersion: 2 }),
        // P4: Newly added cluster member (not in baseVersions) with AI recommendedKeep -> kept (NOT silently staged for delete!)
        makeMember("P4", { recommendedKeep: true, decisionVersion: 1 }),
      ],
    };
    const merged = mergeKeepSelectionWithDraft(updatedAfterFavAndRemoteEdit, {
      keepIds: new Set(["P2", "P3"]),
      editedIds: new Set(["P2"]),
      baseVersions: new Map([
        ["P1", 1],
        ["P2", 1],
        ["P3", 1],
      ]),
      selfUpdatedPhotoId: "P3",
    });
    expect(Array.from(merged.keepIds).sort()).toEqual(["P1", "P2", "P3", "P4"]);
    expect(Array.from(merged.remainingEditedIds)).toEqual(["P2"]);
    expect(merged.conflictedPhotoIds).toEqual(["P1"]);
    expect(merged.addedPhotoIds).toEqual(["P4"]);
  });

  test("computes letterbox-aware 1:1 loupe origin and pixel scale for portrait photo in wide container", () => {
    const portraitPhoto = {
      pixelWidth: 2000,
      pixelHeight: 4000,
      faces: [
        {
          id: 1,
          personId: 1,
          personLabel: "小团子",
          bboxX: 0.2,
          bboxY: 0.1,
          bboxW: 0.2,
          bboxH: 0.3,
          captureQuality: 0.9,
        },
      ],
    };
    expect(computeLoupeOrigin(portraitPhoto)).toEqual({
      originX: 30,
      originY: 25,
      hasFaceTarget: true,
    });

    // Container 1000x500 renders a 2000x4000 portrait as 250x500 centered (offsetX = 375).
    // Face center at fx=0.30 is at x = 375 + 0.30 * 250 = 450 => 45.0% of container width (NOT 30%!).
    // With loaded 1000x2000 natural image and dpr=2: true 1:1 scale = 1000 / (250 * 2) = 2.0.
    const fitted = computeFittedLoupeTransform(
      portraitPhoto,
      { width: 1000, height: 500 },
      { naturalWidth: 1000, naturalHeight: 2000 },
      2,
    );
    expect(fitted.originX).toBe(45);
    expect(fitted.originY).toBe(25);
    expect(fitted.scale).toBe(2);
    expect(fitted.isTrueOneToOne).toBe(true);
    expect(fitted.hasFaceTarget).toBe(true);

    // P3-1: Exact 5x boundary: 5.04x MUST cap at 5 with isTrueOneToOne === false; 5.0x stays true!
    const slightlyOverCap = computeFittedLoupeTransform(
      portraitPhoto,
      { width: 1000, height: 500 },
      { naturalWidth: 1260, naturalHeight: 2520 },
      1,
    );
    expect(slightlyOverCap.scale).toBe(5);
    expect(slightlyOverCap.isTrueOneToOne).toBe(false);

    const exactCap = computeFittedLoupeTransform(
      portraitPhoto,
      { width: 1000, height: 500 },
      { naturalWidth: 1250, naturalHeight: 2500 },
      1,
    );
    expect(exactCap.scale).toBe(5);
    expect(exactCap.isTrueOneToOne).toBe(true);

    // P3-1: Before preview image loads (loadedDims absent/0), NEVER report isTrueOneToOne === true!
    const unloaded = computeFittedLoupeTransform(
      portraitPhoto,
      { width: 1000, height: 500 },
      undefined,
      2,
    );
    expect(unloaded.isTrueOneToOne).toBe(false);

    // When true 1:1 far exceeds 5x ceiling (e.g. 2000x4000 in 1000x500 DPR 1 -> 8x), scale caps at 5
    const capped = computeFittedLoupeTransform(
      portraitPhoto,
      { width: 1000, height: 500 },
      { naturalWidth: 2000, naturalHeight: 4000 },
      1,
    );
    expect(capped.scale).toBe(5);
    expect(capped.isTrueOneToOne).toBe(false);
  });
});
