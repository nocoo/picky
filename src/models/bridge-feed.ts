import type { AlbumPhoto } from "./album.ts";

export interface BridgeFeedAsset {
  readonly localId: string;
  readonly filename: string;
  readonly creationTs: number;
  readonly dayKey?: string;
  readonly captureTzOffset?: number;
  readonly pixelWidth: number;
  readonly pixelHeight: number;
  readonly isFavorite: boolean;
  readonly isScreenshot: boolean;
  readonly isLivePhoto: boolean;
  readonly isUserAdjusted: boolean;
  readonly burstId?: string | null;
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

const VALID_DAY_KEY_RE = /^\d{4}-\d{2}-\d{2}$/;

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function pad4(n: number): string {
  return String(n).padStart(4, "0");
}

export function bridgeFeedAssetToAlbumPhoto(asset: BridgeFeedAsset): AlbumPhoto {
  const safeTs = Number.isFinite(asset.creationTs) ? asset.creationTs : 0;
  const dt = new Date(safeTs * 1000);
  const captureTzOffset =
    typeof asset.captureTzOffset === "number" && Number.isFinite(asset.captureTzOffset)
      ? Math.trunc(asset.captureTzOffset)
      : -dt.getTimezoneOffset() * 60;

  let dayKey: string;
  if (typeof asset.dayKey === "string" && VALID_DAY_KEY_RE.test(asset.dayKey)) {
    dayKey = asset.dayKey;
  } else {
    // Derive calendar date using the authoritative captureTzOffset so pre-1970 negative timestamps
    // and cross-timezone assets resolve consistently without browser-local drift.
    const shifted = new Date((safeTs + captureTzOffset) * 1000);
    dayKey = `${pad4(shifted.getUTCFullYear())}-${pad2(shifted.getUTCMonth() + 1)}-${pad2(shifted.getUTCDate())}`;
  }
  const monthDay = dayKey.slice(5);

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
    burstId: asset.burstId ?? null,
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
