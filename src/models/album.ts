import type { CloudSyncTier } from "./media-router.ts";

export type SyncPolicy = "inherit" | "none" | "thumb_only" | "hd_preview";

export interface SessionBridgeInfo {
  readonly registered: boolean;
  readonly available?: boolean;
  readonly deviceId?: string;
  readonly bridgeUrl?: string;
  readonly libraryId?: string | null;
  readonly sessionToken?: string;
  readonly expiresAt?: number;
  readonly error?: string;
}

export interface SessionInfo {
  readonly user: {
    readonly email: string;
    readonly name: string;
  };
  readonly environment: string;
  readonly bridge: SessionBridgeInfo;
}

export interface BridgeHealthInfo {
  readonly online: boolean;
  readonly version: string;
  readonly deleteProtocolVersion?: number;
  readonly deviceId: string;
  readonly libraryId?: string | null;
  readonly canConsumeGrant?: boolean;
  readonly canOrganize?: boolean;
  readonly photosAuthorized: boolean;
  readonly authorizationStatus: string;
  readonly assetCount: number;
}

export interface PhotoFace {
  readonly id: number;
  readonly personId: number | null;
  readonly personLabel: string | null;
  readonly bboxX: number;
  readonly bboxY: number;
  readonly bboxW: number;
  readonly bboxH: number;
  readonly captureQuality: number | null;
}

export interface AlbumPhoto {
  readonly localId: string;
  readonly filename: string;
  readonly uti: string | null;
  readonly origBytes: number | null;
  readonly creationTs: number;
  readonly captureTzOffset: number;
  readonly dayKey: string;
  readonly monthDay: string;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly isLivePhoto: boolean;
  readonly isScreenshot: boolean;
  readonly isFavorite: boolean;
  readonly adjustmentsState: number;
  readonly burstId: string | null;
  readonly canDelete: boolean;
  readonly lat: number | null;
  readonly lng: number | null;
  readonly placeLabel: string | null;
  readonly cloudSyncTier: CloudSyncTier;
  readonly r2ThumbKey: string | null;
  readonly r2PreviewKey: string | null;
  readonly assetStatus: string;
  readonly effectiveCategory: string | null;
  readonly blurProb: number | null;
  readonly pflawProb: number | null;
  readonly qualScore: number | null;
  readonly captionZh: string | null;
  readonly sceneTags: readonly string[];
  readonly captionModel: string | null;
  readonly aestheticsScore: number | null;
  readonly faceCount: number;
  readonly maxFaceQuality: number | null;
  readonly ocrText: string | null;
  readonly decision: string;
  readonly decidedBy: string | null;
  readonly decisionVersion?: number;
  readonly faces?: readonly PhotoFace[];
}

export type DayCasSnapshot =
  | { readonly existed: false }
  | {
      readonly existed: true;
      readonly syncPolicy: SyncPolicy;
      readonly triageStatus: "unstarted" | "in_progress" | "done" | string;
      readonly storyGeneratedAt: number | null;
      readonly reviewedAt: number | null;
      readonly storyTitle: string | null;
      readonly storyBody: string | null;
      readonly scenesVersion: string;
      readonly clustersVersion: string;
      readonly sceneCount: number;
      readonly clusterCount: number;
    };

export interface DaySummary {
  readonly dayKey: string;
  readonly monthDay: string;
  readonly photoCount: number;
  readonly pendingCurationCount: number;
  readonly syncPolicy: SyncPolicy;
  readonly placeSummary: string | null;
  readonly cities: readonly string[];
  readonly storyTitle: string | null;
  readonly storyBody: string | null;
  readonly rawStoryTitle?: string | null;
  readonly rawStoryBody?: string | null;
  readonly keyActivities: readonly string[];
  readonly moodTags: readonly string[];
  readonly rawKeyActivities?: readonly string[];
  readonly rawMoodTags?: readonly string[];
  readonly dayCas?: DayCasSnapshot;
  readonly highlightIds?: readonly string[];
  readonly storyModel: string | null;
  readonly storyTier: string;
  readonly storyGeneratedAt: number | null;
  readonly triageStatus: string;
  readonly reviewedAt: number | null;
  readonly highlights: readonly AlbumPhoto[];
  readonly matchedPhotoCount?: number;
}

export interface AlbumStats {
  readonly totalDays: number;
  readonly totalPhotos: number;
  readonly pendingClusters: number;
  readonly stagedDeletes: number;
  readonly hdPreviewPhotos: number;
  readonly thumbOnlyPhotos: number;
  readonly localOnlyPhotos: number;
}

export interface DaysListResponse {
  readonly days: readonly DaySummary[];
  readonly filteredTotalDays: number;
  readonly hasMore: boolean;
  readonly stats: AlbumStats;
}

export interface SceneDetail {
  readonly id: string;
  readonly dayKey: string;
  readonly seqIndex: number;
  readonly startTs: number;
  readonly endTs: number;
  readonly centerLat: number | null;
  readonly centerLng: number | null;
  readonly placeLabel: string | null;
  readonly sceneTitle: string | null;
  readonly storySnippet: string | null;
  readonly decisionTip: string | null;
  readonly rawSceneTitle?: string | null;
  readonly rawStorySnippet?: string | null;
  readonly rawDecisionTip?: string | null;
  readonly coverPhotoId: string | null;
  readonly photoCount: number;
  readonly photos: readonly AlbumPhoto[];
}

export interface BurstClusterMember {
  readonly photoId: string;
  readonly rankOrder: number;
  readonly choiceProb: number | null;
  readonly rankScore: number | null;
  readonly sharpScore: number | null;
  readonly exprScore: number | null;
  readonly redundantProb: number | null;
  readonly recommendedKeep: boolean;
}

export interface BurstCluster {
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
  readonly members: readonly BurstClusterMember[];
}

export interface DayDetailResponse {
  readonly day: DaySummary;
  readonly scenes: readonly SceneDetail[];
  readonly unassignedPhotos: readonly AlbumPhoto[];
  readonly photos: readonly AlbumPhoto[];
  readonly burstClusters: readonly BurstCluster[];
  readonly navigation: {
    readonly prevDayKey: string | null;
    readonly nextDayKey: string | null;
  };
}

export interface OnThisDayResponse {
  readonly monthDay: string;
  readonly exactMatches: readonly DaySummary[];
  readonly nearbyMatches: readonly DaySummary[];
}

export interface PersonRecord {
  readonly id: number;
  readonly roleHint: string | null;
  readonly displayName: string | null;
  readonly externalAlias: string | null;
  readonly effectiveDisplayLabel: string;
  readonly effectiveExternalLabel: string;
  readonly relationship: string | null;
  readonly photoCount: number;
  readonly source: string;
  readonly createdAt: number;
  readonly coverPhoto: AlbumPhoto | null;
  readonly samplePhotos: readonly AlbumPhoto[];
}

export interface PeopleListResponse {
  readonly people: readonly PersonRecord[];
}

export interface PatchPersonResponse {
  readonly person: Omit<PersonRecord, "coverPhoto" | "samplePhotos">;
  readonly ftsIndexed: number;
  readonly ftsRemaining: number;
  readonly ftsDeferred?: boolean;
}

export interface SearchResponse {
  readonly query: string;
  readonly photos: readonly AlbumPhoto[];
  readonly days: readonly DaySummary[];
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(bytes)) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb.toFixed(1)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb.toFixed(1)} MB`;
  return `${(mb / 1024).toFixed(2)} GB`;
}

export function formatTimeOfDay(tsSeconds: number, tzOffsetSec = 0): string {
  const d = new Date((tsSeconds + tzOffsetSec) * 1000);
  const hh = String(d.getUTCHours()).padStart(2, "0");
  const mm = String(d.getUTCMinutes()).padStart(2, "0");
  return `${hh}:${mm}`;
}

export function formatDayHeading(dayKey: string): string {
  const parts = dayKey.split("-").map(Number);
  if (parts.length !== 3) return dayKey;
  const [y, m, d] = parts;
  if (!y || !m || !d) return dayKey;
  const date = new Date(Date.UTC(y, m - 1, d));
  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  const wd = weekdays[date.getUTCDay()] ?? "";
  return `${y} 年 ${m} 月 ${d} 日 · ${wd}`;
}

export function formatSyncPolicyLabel(policy: SyncPolicy | CloudSyncTier | string): string {
  switch (policy) {
    case "hd_preview":
      return "云端高清";
    case "thumb_only":
      return "仅云端缩略图";
    case "none":
      return "仅存本机";
    case "inherit":
      return "跟随默认";
    default:
      return policy;
  }
}

export function syncPolicyTone(
  policy: SyncPolicy | CloudSyncTier | string,
): "success" | "info" | "neutral" | "warning" {
  switch (policy) {
    case "hd_preview":
      return "success";
    case "thumb_only":
      return "info";
    case "none":
      return "warning";
    default:
      return "neutral";
  }
}

export function formatCategoryLabel(category: string | null | undefined): string {
  switch (category) {
    case "people":
      return "人像";
    case "food":
      return "美食";
    case "scenery":
      return "风景";
    case "screenshot":
      return "截图";
    case "document":
      return "文档";
    case "object":
      return "静物";
    case "pet":
      return "萌宠";
    case "accidental":
      return "误触";
    case "blur":
      return "糊片";
    default:
      return category ?? "未分类";
  }
}

export function formatRelationshipLabel(rel: string | null | undefined): string {
  switch (rel) {
    case "child":
      return "孩子";
    case "partner":
      return "伴侣 / 家人";
    case "elder":
      return "长辈";
    case "family":
      return "家人";
    case "friend":
      return "朋友";
    case "self":
      return "本人";
    default:
      return rel ?? "未设定";
  }
}
