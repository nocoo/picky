import { type AlbumPhoto, type DayCasSnapshot, formatDayHeading } from "./album.ts";
import type { BridgeFeedAsset } from "./bridge-feed.ts";

export type StoryModelId = "auto/gpt-6.1-terra" | "auto/gpt-6-luna" | "auto/gemini-4-neon";

export interface StoryModelOption {
  readonly id: StoryModelId;
  readonly label: string;
  readonly badge: string;
  readonly description: string;
}

export const STORY_MODEL_OPTIONS: readonly StoryModelOption[] = [
  {
    id: "auto/gpt-6.1-terra",
    label: "GPT-6.1 Terra",
    badge: "推荐均衡",
    description: "叙事克制零脑补 · 约 6s / ¥0.05",
  },
  {
    id: "auto/gpt-6-luna",
    label: "GPT-6 Luna",
    badge: "极速省费",
    description: "秒级出稿 · 约 4s / ¥0.005",
  },
  {
    id: "auto/gemini-4-neon",
    label: "Gemini 4 Neon",
    badge: "精品精写",
    description: "细节更丰富生动 · 适合旅行纪念日",
  },
];

export interface BridgeDayAssetsResponse {
  readonly dayKey: string;
  readonly libraryId?: string | null;
  readonly totalCount: number;
  readonly signExp: number;
  readonly items: readonly BridgeFeedAsset[];
}

export interface BridgeDayCalendarItem {
  readonly dayKey: string;
  readonly photoCount: number;
  readonly coverLocalId: string;
  readonly coverSignedThumbPath: string;
  readonly latestTs: number;
}

export interface BridgeDayCalendarResponse {
  readonly totalDays: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextOffset: number;
  readonly aroundIndex?: number | null;
  readonly newerDayKey?: string | null;
  readonly olderDayKey?: string | null;
  readonly availableYears?: readonly number[];
  readonly signExp: number;
  readonly items: readonly BridgeDayCalendarItem[];
}

export interface DayOrganizePhotoVerdict {
  readonly localId: string;
  readonly analyzed?: boolean;
  readonly recommendedAction: "keep" | "delete" | "protected";
  readonly bucket: "keep" | "burst" | "flawed" | "food" | "document" | "screenshot";
  readonly effectiveCategory: string;
  readonly reason: string;
  readonly clusterId?: string | null;
  readonly clusterRole?: string | null;
  readonly blurProb: number;
  readonly pflawProb?: number | null;
  readonly qualScore: number;
  readonly categoryProbs: Readonly<Record<string, number>>;
  readonly stage2Rank?: number | null;
  readonly stage2ChoiceProb?: number | null;
  readonly stage2Sharp?: number | null;
  readonly stage2Expr?: number | null;
  readonly stage2RedundantProb?: number | null;
}

export interface DayOrganizeClusterDraft {
  readonly id: string;
  readonly kind: string;
  readonly startTs: number;
  readonly spanSec: number;
  readonly photoIds: readonly string[];
  readonly winnerPhotoId?: string | null;
  readonly winnerConfidence?: number | null;
  readonly distinctMulti?: number | null;
  readonly recommendedKeepCount: number;
  readonly stage2Model?: string | null;
}

export interface DayOrganizeSceneDraft {
  readonly id: string;
  readonly seqIndex: number;
  readonly title: string;
  readonly timeRange: string;
  readonly placeLabel?: string | null;
  readonly photoIds: readonly string[];
  readonly summary: string;
  readonly decisionTip?: string | null;
  readonly startTs: number;
  readonly endTs: number;
  readonly centerLat?: number | null;
  readonly centerLng?: number | null;
  readonly coverPhotoId?: string | null;
}

export interface DayOrganizeStoryDraft {
  readonly title: string;
  readonly body: string;
  readonly placeSummary?: string | null;
  readonly keyActivities: readonly string[];
  readonly moodTags: readonly string[];
  readonly highlightIds: readonly string[];
  readonly model: string;
  readonly tier: "standard" | "deep";
}

export interface DayOrganizeAnalysis {
  readonly dayKey: string;
  readonly libraryId?: string | null;
  readonly totalPhotos: number;
  readonly analyzedAt: number;
  readonly triageModel: string;
  readonly storyModel: string;
  readonly durationMs: number;
  readonly scenesComplete?: boolean;
  readonly clustersComplete?: boolean;
  readonly warnings: readonly string[];
  readonly verdicts: readonly DayOrganizePhotoVerdict[];
  readonly clusters: readonly DayOrganizeClusterDraft[];
  readonly scenes: readonly DayOrganizeSceneDraft[];
  readonly story: DayOrganizeStoryDraft;
}

export interface DayOrganizeBridgeCommitPayload {
  readonly dayKey: string;
  readonly expectedLibraryId?: string | null;
  readonly keepIds: readonly string[];
  readonly deleteIds: readonly string[];
  readonly syncPolicy: "inherit" | "none" | "thumb_only" | "hd_preview";
  readonly story: DayOrganizeStoryDraft;
  readonly scenes: readonly DayOrganizeSceneDraft[];
  readonly verdicts: readonly DayOrganizePhotoVerdict[];
  readonly clusters: readonly DayOrganizeClusterDraft[];
  readonly reconcileScenes: boolean;
  readonly reconcileClusters: boolean;
  readonly triageModel?: string | null;
  readonly analyzedAt?: number | null;
}

export interface DayOrganizePrepareProof {
  readonly prepareId: string;
  readonly deviceId: string;
  readonly libraryId: string;
  readonly exp: number;
  readonly sig: string;
}

export interface DayOrganizeSeedPhoto {
  readonly localId: string;
  readonly assetHash: string;
  readonly filename: string;
  readonly uti?: string | null;
  readonly origBytes?: number | null;
  readonly creationTs: number;
  readonly captureTzOffset: number;
  readonly dayKey: string;
  readonly monthDay: string;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly isLivePhoto: number;
  readonly isScreenshot: number;
  readonly isFavorite: number;
  readonly adjustmentsState: number;
  readonly burstId?: string | null;
  readonly canDelete: number;
  readonly lat?: number | null;
  readonly lng?: number | null;
  readonly syncedAt: number;
}

export interface DayOrganizeAiAnalysisRecord {
  readonly photoId: string;
  readonly triageModel: string;
  readonly triagePromptVer: string;
  readonly effectiveCategory: string;
  readonly categoryProbsJson: string;
  readonly blurProb: number;
  readonly pflawProb?: number | null;
  readonly qualScore: number;
  readonly triageAt: number;
}

export interface DayOrganizeStagedMedia {
  readonly photoId: string;
  readonly thumbKey?: string | null;
  readonly previewKey?: string | null;
  readonly preserveThumb: boolean;
  readonly preservePreview: boolean;
}

export interface DayOrganizeBridgeCommitResult {
  readonly dayKey: string;
  readonly libraryId: string;
  readonly uploadedMedia: number;
  readonly batchesIngested: number;
  readonly keepCount: number;
  readonly stagedDeleteCount: number;
  readonly preservedExistingMediaCount?: number;
  readonly skippedProtectedIds?: readonly string[];
  readonly stagedMedia?: readonly DayOrganizeStagedMedia[];
  readonly seedPhotos?: readonly DayOrganizeSeedPhoto[];
  readonly aiAnalysis?: readonly DayOrganizeAiAnalysisRecord[];
  readonly prepareProof?: DayOrganizePrepareProof | null;
}

export interface CloudOrganizeCommitResult {
  readonly dayKey: string;
  readonly syncPolicy: string;
  readonly triageStatus: string;
  readonly pendingCurationCount: number;
  readonly keepCount: number;
  readonly stagedDeleteCount: number;
  readonly humanKeepCount?: number;
  readonly humanStagedDeleteCount?: number;
  readonly undecidedCount?: number;
  readonly appliedKeepIds: readonly string[];
  readonly appliedDeleteIds: readonly string[];
  readonly skippedProtectedIds: readonly string[];
  readonly skippedProtectedCount: number;
  readonly decisionVersions?: Readonly<Record<string, number>>;
  readonly purgedR2Keys: number;
  readonly r2PurgePending: boolean;
  readonly ftsIndexed: number;
  readonly ftsPending: boolean;
  readonly dayCas?: DayCasSnapshot;
}

export interface PhotoDayGroup {
  readonly dayKey: string;
  readonly heading: string;
  readonly photos: readonly AlbumPhoto[];
}

export type OrganizePhotoDecision = "keep" | "stage_delete" | "protected";

export function groupPhotosByDay(photos: readonly AlbumPhoto[]): readonly PhotoDayGroup[] {
  if (photos.length === 0) return [];
  const groups: Array<{ dayKey: string; photos: AlbumPhoto[] }> = [];
  const indexByKey = new Map<string, number>();

  for (const photo of photos) {
    const existingIdx = indexByKey.get(photo.dayKey);
    if (existingIdx !== undefined) {
      groups[existingIdx]?.photos.push(photo);
    } else {
      indexByKey.set(photo.dayKey, groups.length);
      groups.push({ dayKey: photo.dayKey, photos: [photo] });
    }
  }

  return groups.map((g) => ({
    dayKey: g.dayKey,
    heading: formatDayHeading(g.dayKey),
    photos: g.photos,
  }));
}

export function isOrganizePhotoProtected(
  photo: AlbumPhoto,
  verdict?: DayOrganizePhotoVerdict | null,
): boolean {
  return (
    photo.isFavorite ||
    photo.adjustmentsState !== 0 ||
    !photo.canDelete ||
    photo.effectiveCategory === "document" ||
    photo.decision === "protected" ||
    verdict?.recommendedAction === "protected" ||
    verdict?.effectiveCategory === "document" ||
    verdict?.bucket === "document"
  );
}

export function buildInitialOrganizeDecisions(
  photos: readonly AlbumPhoto[],
  analysis: DayOrganizeAnalysis | null,
): Record<string, OrganizePhotoDecision> {
  const verdictById = new Map<string, DayOrganizePhotoVerdict>();
  for (const v of analysis?.verdicts ?? []) {
    verdictById.set(v.localId, v);
  }
  const map: Record<string, OrganizePhotoDecision> = {};
  for (const photo of photos) {
    const verdict = verdictById.get(photo.localId);
    if (isOrganizePhotoProtected(photo, verdict)) {
      map[photo.localId] = "protected";
    } else if (verdict?.recommendedAction === "delete") {
      map[photo.localId] = "stage_delete";
    } else if (!verdict && photo.decision === "stage_delete") {
      map[photo.localId] = "stage_delete";
    } else {
      map[photo.localId] = "keep";
    }
  }
  return map;
}

export interface OrganizeCommitDraftCheckInput {
  readonly totalPhotos: number;
  readonly decisionCount: number;
  readonly storyTitle: string;
  readonly storyBody: string;
  readonly placeSummary: string | null;
  readonly keyActivities: readonly string[];
  readonly moodTags: readonly string[];
  readonly highlightIds: readonly string[];
  readonly reconcileScenes: boolean;
  readonly scenes: readonly DayOrganizeSceneDraft[];
  readonly reconcileClusters: boolean;
  readonly clusters: readonly DayOrganizeClusterDraft[];
}

/**
 * P2-7: Pre-flight validates every Worker & Bridge schema constraint BEFORE issuing any
 * pre-commit sync-policy PATCH or uploading a single byte to R2.
 */
export function validateOrganizeCommitDraft(input: OrganizeCommitDraftCheckInput): string | null {
  if (input.totalPhotos > 2000 || input.decisionCount > 2000) {
    return "单日照片数超过单次提交上限（2,000 张），请拆分或改用后台同步工具整理";
  }
  if (input.storyTitle.length === 0 || input.storyTitle.length > 512) {
    return "故事标题不能为空且不能超过 512 个字符";
  }
  if (input.storyBody.length === 0 || input.storyBody.length > 65536) {
    return "故事正文不能为空且不能超过 65,536 个字符";
  }
  if (typeof input.placeSummary === "string" && input.placeSummary.length > 512) {
    return "地点概括不能超过 512 个字符";
  }
  if (input.keyActivities.length > 20) {
    return `活动标签最多保留 20 个（当前 ${input.keyActivities.length} 个），请删减后再提交`;
  }
  if (input.keyActivities.some((a) => a.trim().length === 0 || a.trim().length > 128)) {
    return "每个活动标签不能为空且长度不能超过 128 个字符";
  }
  if (input.moodTags.length > 12) {
    return `氛围标签最多保留 12 个（当前 ${input.moodTags.length} 个），请删减后再提交`;
  }
  if (input.moodTags.some((m) => m.trim().length === 0 || m.trim().length > 64)) {
    return "每个氛围标签不能为空且长度不能超过 64 个字符";
  }
  if (input.highlightIds.length > 12) {
    return "当日精选照片不能超过 12 张";
  }
  if (input.reconcileScenes) {
    if (input.scenes.length > 200) {
      return `场景分段数量超过上限（${input.scenes.length} / 200）`;
    }
    for (const s of input.scenes) {
      if (typeof s.title === "string" && s.title.length > 512) {
        return `场景标题「${s.title.slice(0, 20)}...」超过 512 个字符上限`;
      }
      if (typeof s.placeLabel === "string" && s.placeLabel.length > 512) {
        return "场景地点标注超过 512 个字符上限";
      }
      if (typeof s.summary === "string" && s.summary.length > 16384) {
        return "场景摘要超过 16,384 个字符上限";
      }
      if (typeof s.decisionTip === "string" && s.decisionTip.length > 4096) {
        return "场景整理提示超过 4,096 个字符上限";
      }
      if (s.photoIds.length === 0 || s.photoIds.length > 5000) {
        return "单个场景包含的照片数必须在 1 至 5,000 张之间";
      }
    }
  }
  if (input.reconcileClusters) {
    if (input.clusters.length > 200) {
      return `连拍组数量超过上限（${input.clusters.length} / 200）`;
    }
    if (input.clusters.some((c) => c.photoIds.length < 2 || c.photoIds.length > 200)) {
      return "单个连拍组包含的照片数必须在 2 至 200 张之间";
    }
  }
  return null;
}
