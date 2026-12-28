import type { AlbumPhoto } from "./album.ts";

export interface CurationPhoto extends AlbumPhoto {
  readonly decisionVersion?: number;
}

export interface CurationClusterMember {
  readonly photoId: string;
  readonly rankOrder: number;
  readonly choiceProb: number | null;
  readonly rankScore: number | null;
  readonly sharpScore: number | null;
  readonly exprScore: number | null;
  readonly redundantProb: number | null;
  readonly recommendedKeep: boolean;
  readonly isProtected: boolean;
  readonly photo: CurationPhoto;
}

export interface CurationCluster {
  readonly id: string;
  readonly dayKey: string;
  readonly sceneId: string | null;
  readonly kind: string;
  readonly startTs: number;
  readonly spanSec: number;
  readonly photoCount: number;
  readonly distinctMulti: number | null;
  readonly recommendedKeepCount: number;
  readonly winnerPhotoId: string | null;
  readonly winnerConfidence: number | null;
  readonly stage2Model: string | null;
  readonly clusterStatus: string;
  readonly updatedAt: number;
  readonly dayStoryTitle: string | null;
  readonly sceneTitle: string | null;
  readonly placeLabel: string | null;
  readonly members: readonly CurationClusterMember[];
}

export interface CurationTopicPhoto extends CurationPhoto {
  readonly isProtected: boolean;
}

export interface CurationSummary {
  readonly pendingClusterCount: number;
  readonly resolvedClusterCount: number;
  readonly stagedDeleteCount: number;
  readonly estimatedReclaimableBytes: number;
  readonly protectedCount: number;
  readonly foodCount: number;
  readonly screenshotCount: number;
  readonly lowQualityCount: number;
}

export interface CurationQueueResponse {
  readonly clusters: readonly CurationCluster[];
  readonly topics: {
    readonly food: readonly CurationTopicPhoto[];
    readonly screenshot: readonly CurationTopicPhoto[];
    readonly lowQuality: readonly CurationTopicPhoto[];
    readonly protectedDocs: readonly CurationTopicPhoto[];
  };
  readonly pagination?: {
    readonly hasMoreClusters: boolean;
    readonly hasMoreFood: boolean;
    readonly hasMoreScreenshot: boolean;
    readonly hasMoreLowQuality: boolean;
    readonly hasMoreProtectedDocs: boolean;
  };
  readonly summary: CurationSummary;
}

export interface SubmitTriageDecisionsResponse {
  readonly updatedCount: number;
  readonly clusterId: string | null;
  readonly clusterStatus: string | null;
  readonly stagedDeleteCount: number;
  readonly versions?: Record<string, number>;
}

export interface StagedPhoto extends CurationPhoto {
  readonly isProtected?: boolean;
  readonly sourceLibraryId?: string | null;
  readonly deleteJobId: number | null;
  readonly deleteJobStatus: string | null;
}

export interface DeleteJobRecord {
  readonly id: number;
  readonly requestedAt: number;
  readonly requestedBy: string;
  readonly status: "queued" | "running" | "completed" | "failed" | "cancelled" | string;
  readonly claimedBy?: string | null;
  readonly phase?: "claimed" | "executing" | "finalized" | string | null;
  readonly executionDeviceId?: string | null;
  readonly executionNonce?: string | null;
  readonly executionLibraryId?: string | null;
  readonly sourceLibraryId?: string | null;
  readonly protectionInvalidated?: boolean;
  readonly photoCount: number;
  readonly estimatedBytes: number;
  readonly executedAt: number | null;
  readonly errorMessage: string | null;
  readonly photoIds: readonly string[];
  readonly reconcileSentinelIds?: readonly string[];
}

export interface StagingResponse {
  readonly stagedPhotos: readonly StagedPhoto[];
  readonly summary: {
    readonly totalCount: number;
    readonly unassignedCount: number;
    readonly executableCount?: number;
    readonly lockedInJobCount?: number;
    readonly protectedStagedCount?: number;
    readonly missingStagedCount?: number;
    readonly unownedStagedCount?: number;
    readonly estimatedBytes: number;
    readonly executableBytes?: number;
    readonly unknownBytesCount: number;
  };
  readonly deleteJobs: readonly DeleteJobRecord[];
  readonly pagination?: {
    readonly activeJobCount: number;
    readonly historyTotalCount: number;
    readonly hasMoreHistory: boolean;
  };
  readonly protectedIds: readonly string[];
  readonly librarySentinelIds?: readonly string[];
}

export interface CreateDeleteJobResponse {
  readonly job: {
    readonly id: number;
    readonly status: string;
    readonly photoCount: number;
    readonly estimatedBytes: number;
    readonly requestedAt: number;
    readonly requestedBy: string;
    readonly photoIds: readonly string[];
  };
  readonly protectedIds: readonly string[];
  readonly librarySentinelIds?: readonly string[];
}

export interface SignedBridgeDeleteGrant {
  readonly grantVersion?: number;
  readonly deviceId?: string;
  readonly jobId: number;
  readonly executionToken: string;
  readonly exp: number;
  readonly sig: string;
}

export interface ClaimDeleteJobResponse {
  readonly job: {
    readonly id: number;
    readonly status: string;
    readonly claimedBy: string;
    readonly phase?: string;
    readonly photoCount: number;
    readonly estimatedBytes: number;
    readonly requestedAt: number;
    readonly requestedBy: string;
  };
  readonly executionToken: string;
  readonly photoIds: readonly string[];
  readonly protectedIds: readonly string[];
  readonly bridgeGrant?: SignedBridgeDeleteGrant | null;
  readonly resumed?: boolean;
}

export interface ReconcileChallengeResponse {
  readonly reconcileToken: string;
  readonly jobId: number;
  readonly executionNonce: string;
  readonly deviceId: string | null;
  readonly libraryId: string;
  readonly photoIds: readonly string[];
  readonly sentinelIds: readonly string[];
  readonly expiresAt: number;
}

export interface CompleteDeleteJobResponse {
  readonly jobId: number;
  readonly status: string;
  readonly deletedCount?: number;
  readonly skippedCount?: number;
  readonly purgedR2Keys?: number;
  readonly remainingR2PurgeKeys?: number;
  readonly r2PurgeFailed?: boolean;
  readonly releasedPhotos?: number;
  readonly errorMessage?: string;
}

export type CurationTab = "clusters" | "food" | "screenshot" | "lowQuality" | "protectedDocs";

export const MAX_DELETE_JOB_BATCH_SIZE = 500;

export function buildAiRecommendedKeepSelection(cluster: CurationCluster): Set<string> {
  const keep = new Set<string>();
  for (const m of cluster.members) {
    if (m.isProtected || m.recommendedKeep) {
      keep.add(m.photoId);
    }
  }
  if (keep.size === 0 && cluster.members[0]) {
    keep.add(cluster.members[0].photoId);
  }
  return keep;
}

export function buildInitialKeepSelection(cluster: CurationCluster): Set<string> {
  const keep = new Set<string>();
  let anyExplicitUserDecision = false;

  for (const m of cluster.members) {
    if (m.isProtected) {
      keep.add(m.photoId);
      continue;
    }
    const hasUserDecision =
      m.photo.decidedBy === "user" &&
      (m.photo.decision === "keep" || m.photo.decision === "stage_delete");
    if (hasUserDecision) {
      anyExplicitUserDecision = true;
      if (m.photo.decision === "keep") {
        keep.add(m.photoId);
      }
    } else if (m.recommendedKeep) {
      keep.add(m.photoId);
    }
  }

  if (!anyExplicitUserDecision && keep.size === 0 && cluster.members[0]) {
    keep.add(cluster.members[0].photoId);
  }
  return keep;
}

export interface CurationDraftSnapshot {
  readonly keepIds: ReadonlySet<string>;
  readonly editedIds: ReadonlySet<string>;
  readonly baseVersions: ReadonlyMap<string, number>;
  readonly selfUpdatedPhotoId?: string;
}

export interface MergedKeepSelection {
  readonly keepIds: Set<string>;
  readonly remainingEditedIds: Set<string>;
  readonly conflictedPhotoIds: readonly string[];
  readonly addedPhotoIds: readonly string[];
}

/**
 * P2-4: Version-aware draft merge across refreshes (e.g. after favoriting a sibling or 409 reload).
 * - Protected members are always kept.
 * - Newly added cluster members adopt their fresh server/AI default instead of defaulting to delete.
 * - Existing members whose server `decisionVersion` changed on another device adopt the latest
 *   server decision and are reported in `conflictedPhotoIds` so the user must explicitly re-confirm.
 * - Unchanged members preserve explicit local edits (`draft.editedIds`) cleanly.
 */
export function mergeKeepSelectionWithDraft(
  cluster: CurationCluster,
  draft: CurationDraftSnapshot,
): MergedKeepSelection {
  const freshInitial = buildInitialKeepSelection(cluster);
  const nextKeep = new Set<string>();
  const remainingEditedIds = new Set<string>();
  const conflictedPhotoIds: string[] = [];
  const addedPhotoIds: string[] = [];

  for (const m of cluster.members) {
    const currentVersion = m.photo.decisionVersion ?? 1;
    const baseVersion = draft.baseVersions.get(m.photoId);

    if (m.isProtected) {
      nextKeep.add(m.photoId);
      if (
        baseVersion !== undefined &&
        currentVersion !== baseVersion &&
        m.photoId !== draft.selfUpdatedPhotoId
      ) {
        conflictedPhotoIds.push(m.photoId);
      }
      continue;
    }

    if (baseVersion === undefined) {
      addedPhotoIds.push(m.photoId);
      if (freshInitial.has(m.photoId)) {
        nextKeep.add(m.photoId);
      }
      continue;
    }

    const versionChangedRemotely =
      currentVersion !== baseVersion && m.photoId !== draft.selfUpdatedPhotoId;
    if (versionChangedRemotely) {
      conflictedPhotoIds.push(m.photoId);
      if (freshInitial.has(m.photoId)) {
        nextKeep.add(m.photoId);
      }
      continue;
    }

    if (draft.editedIds.has(m.photoId) || m.photoId === draft.selfUpdatedPhotoId) {
      if (draft.keepIds.has(m.photoId)) {
        nextKeep.add(m.photoId);
      }
      if (draft.editedIds.has(m.photoId)) {
        remainingEditedIds.add(m.photoId);
      }
    } else if (freshInitial.has(m.photoId)) {
      nextKeep.add(m.photoId);
    }
  }

  return {
    keepIds: nextKeep,
    remainingEditedIds,
    conflictedPhotoIds,
    addedPhotoIds,
  };
}

export function toggleMemberKeep(
  currentKeep: ReadonlySet<string>,
  member: Pick<CurationClusterMember, "photoId" | "isProtected">,
): Set<string> {
  const next = new Set(currentKeep);
  if (member.isProtected) {
    next.add(member.photoId);
    return next;
  }
  if (next.has(member.photoId)) {
    next.delete(member.photoId);
  } else {
    next.add(member.photoId);
  }
  return next;
}

export function keepAllMembers(cluster: CurationCluster): Set<string> {
  return new Set(cluster.members.map((m) => m.photoId));
}

export function stageAllUnprotectedMembers(cluster: CurationCluster): Set<string> {
  const keep = new Set<string>();
  for (const m of cluster.members) {
    if (m.isProtected) {
      keep.add(m.photoId);
    }
  }
  return keep;
}

export function computeLoupeOrigin(photo: Pick<AlbumPhoto, "faces">): {
  readonly originX: number;
  readonly originY: number;
  readonly hasFaceTarget: boolean;
} {
  const face = photo.faces?.[0];
  if (!face) {
    return { originX: 50, originY: 50, hasFaceTarget: false };
  }
  const cx = Math.min(92, Math.max(8, (face.bboxX + face.bboxW / 2) * 100));
  const cy = Math.min(92, Math.max(8, (face.bboxY + face.bboxH / 2) * 100));
  return { originX: Math.round(cx), originY: Math.round(cy), hasFaceTarget: true };
}

/**
 * Computes letterbox-aware loupe scale and container-space transform-origin.
 * Marks `isTrueOneToOne = true` ONLY when the actually applied scale matches the true 1:1
 * physical pixel ratio without hitting the 5x ceiling (P3-2).
 */
export function computeFittedLoupeTransform(
  photo: Pick<AlbumPhoto, "pixelWidth" | "pixelHeight" | "faces">,
  container: { readonly width: number; readonly height: number } | null,
  loadedDims?: { readonly naturalWidth: number; readonly naturalHeight: number } | null,
  devicePixelRatio = 1,
): {
  readonly scale: number;
  readonly originX: number;
  readonly originY: number;
  readonly hasFaceTarget: boolean;
  readonly isTrueOneToOne: boolean;
} {
  const base = computeLoupeOrigin(photo);
  const hasLoadedDims = Boolean(
    loadedDims && loadedDims.naturalWidth > 0 && loadedDims.naturalHeight > 0,
  );
  const srcW = hasLoadedDims && loadedDims ? loadedDims.naturalWidth : photo.pixelWidth;
  const srcH = hasLoadedDims && loadedDims ? loadedDims.naturalHeight : photo.pixelHeight;

  if (!container || container.width <= 0 || container.height <= 0 || srcW <= 0 || srcH <= 0) {
    return {
      scale: 2,
      originX: base.originX,
      originY: base.originY,
      hasFaceTarget: base.hasFaceTarget,
      isTrueOneToOne: false,
    };
  }

  const fitScale = Math.min(container.width / srcW, container.height / srcH);
  const renderW = srcW * fitScale;
  const renderH = srcH * fitScale;
  const offsetX = (container.width - renderW) / 2;
  const offsetY = (container.height - renderH) / 2;

  const fx = base.originX / 100;
  const fy = base.originY / 100;
  const originX = Math.round(((offsetX + fx * renderW) / container.width) * 1000) / 10;
  const originY = Math.round(((offsetY + fy * renderH) / container.height) * 1000) / 10;

  const dpr = Number.isFinite(devicePixelRatio) && devicePixelRatio > 0 ? devicePixelRatio : 1;
  const trueOneToOne = srcW / (renderW * dpr);

  if (trueOneToOne > 1.1) {
    // P3-1: Exact ceiling check (5x) and require actual loaded preview dimensions before reporting 1:1.
    const capped = trueOneToOne > 5;
    return {
      scale: Math.round(Math.min(trueOneToOne, 5) * 100) / 100,
      originX,
      originY,
      hasFaceTarget: base.hasFaceTarget,
      isTrueOneToOne: hasLoadedDims && !capped,
    };
  }

  return {
    scale: 2,
    originX,
    originY,
    hasFaceTarget: base.hasFaceTarget,
    isTrueOneToOne: false,
  };
}

export function formatClusterKindLabel(kind: string): string {
  switch (kind) {
    case "people_burst":
      return "人像连拍";
    case "food_burst":
      return "美食连拍";
    case "scenery_burst":
      return "风景连拍";
    case "system_burst":
      return "系统连拍";
    default:
      return "相似连拍";
  }
}

export function formatDeleteJobStatus(status: string): {
  readonly label: string;
  readonly tone: "info" | "warning" | "success" | "danger" | "neutral";
} {
  switch (status) {
    case "queued":
      return { label: "排队等待 Mac 执行", tone: "warning" };
    case "running":
      return { label: "本机执行中 / 待核验", tone: "info" };
    case "completed":
      return { label: "已移入最近删除", tone: "success" };
    case "failed":
      return { label: "执行失败 / 已取消", tone: "danger" };
    case "cancelled":
      return { label: "已取消排队", tone: "neutral" };
    default:
      return { label: status, tone: "neutral" };
  }
}
