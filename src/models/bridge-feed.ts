import type { AlbumPhoto } from "./album.ts";

export interface BridgeFeedAsset {
  readonly localId: string;
  readonly filename: string;
  readonly creationTs: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly isFavorite: boolean;
  readonly isScreenshot: boolean;
  readonly isLivePhoto: boolean;
  readonly isUserAdjusted: boolean;
  readonly canDelete: boolean;
  readonly lat: number | null;
  readonly lng: number | null;
  readonly signedThumbPath: string;
}

export interface BridgeFeedResponse {
  readonly totalCount: number;
  readonly offset: number;
  readonly limit: number;
  readonly hasMore: boolean;
  readonly nextOffset: number;
  readonly snapshotId?: string;
  readonly signExp: number;
  readonly items: readonly BridgeFeedAsset[];
}

export class BridgeFeedSnapshotExpiredError extends Error {
  constructor(message = "本机照片库快照已更新，正在从最新位置重新加载") {
    super(message);
    this.name = "BridgeFeedSnapshotExpiredError";
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

export function bridgeFeedAssetToAlbumPhoto(asset: BridgeFeedAsset): AlbumPhoto {
  const safeTs = Number.isFinite(asset.creationTs) && asset.creationTs > 0 ? asset.creationTs : 0;
  const dt = new Date(safeTs * 1000);
  const year = dt.getFullYear();
  const month = pad2(dt.getMonth() + 1);
  const day = pad2(dt.getDate());
  const dayKey = `${year}-${month}-${day}`;
  const monthDay = `${month}-${day}`;
  const captureTzOffset = -dt.getTimezoneOffset() * 60;

  return {
    localId: asset.localId,
    filename: asset.filename,
    uti: null,
    origBytes: null,
    creationTs: Math.floor(safeTs),
    captureTzOffset,
    dayKey,
    monthDay,
    pixelWidth: asset.pixelWidth > 0 ? asset.pixelWidth : 4,
    pixelHeight: asset.pixelHeight > 0 ? asset.pixelHeight : 3,
    isLivePhoto: asset.isLivePhoto,
    isScreenshot: asset.isScreenshot,
    isFavorite: asset.isFavorite,
    adjustmentsState: asset.isUserAdjusted ? 1 : 0,
    burstId: null,
    canDelete: asset.canDelete,
    lat: asset.lat,
    lng: asset.lng,
    placeLabel: null,
    cloudSyncTier: "none",
    r2ThumbKey: null,
    r2PreviewKey: null,
    assetStatus: "active",
    effectiveCategory: asset.isScreenshot ? "screenshot" : "other",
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
}
