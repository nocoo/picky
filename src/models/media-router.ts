export type CloudSyncTier = "none" | "thumb_only" | "hd_preview";

export type DesiredMediaSize = "thumb" | "preview" | "hd" | "original";

export type BridgeImageSize = "512" | "1024" | "2048" | "original";

export interface MediaRoutablePhoto {
  readonly localId: string;
  readonly cloudSyncTier: CloudSyncTier;
  readonly r2ThumbKey: string | null;
  readonly r2PreviewKey: string | null;
}

export type ResolvedMediaMode = "bridge" | "r2_hd" | "r2_thumb" | "local_only_placeholder";

export interface MediaCandidate {
  readonly mode: Exclude<ResolvedMediaMode, "local_only_placeholder">;
  readonly url: string;
}

export interface ResolvedPhotoMediaSource {
  readonly mode: ResolvedMediaMode;
  readonly url: string | null;
  readonly fallbackUrl: string | null;
  readonly candidates: readonly MediaCandidate[];
}

export interface ResolvePhotoMediaInput {
  readonly photo: MediaRoutablePhoto;
  readonly desiredSize: DesiredMediaSize;
  readonly bridgeOnline: boolean;
  readonly forceOfflinePreview: boolean;
  readonly bridgeBaseUrl: string | null;
  readonly signedBridgePath: string | null;
}

export function desiredSizeToBridgeParam(size: DesiredMediaSize): BridgeImageSize {
  switch (size) {
    case "thumb":
      return "512";
    case "preview":
      return "1024";
    case "hd":
      return "2048";
    case "original":
      return "original";
  }
}

function buildCloudCandidates(
  photo: MediaRoutablePhoto,
  desiredSize: DesiredMediaSize,
): MediaCandidate[] {
  const candidates: MediaCandidate[] = [];
  if (desiredSize !== "thumb") {
    if (photo.r2PreviewKey) {
      candidates.push({ mode: "r2_hd", url: `/api/media/${photo.r2PreviewKey}` });
    }
    if (photo.r2ThumbKey) {
      candidates.push({ mode: "r2_thumb", url: `/api/media/${photo.r2ThumbKey}` });
    }
  } else {
    if (photo.r2ThumbKey) {
      candidates.push({ mode: "r2_thumb", url: `/api/media/${photo.r2ThumbKey}` });
    }
    if (photo.r2PreviewKey) {
      candidates.push({ mode: "r2_hd", url: `/api/media/${photo.r2PreviewKey}` });
    }
  }
  return candidates;
}

export function resolvePhotoMediaSource(input: ResolvePhotoMediaInput): ResolvedPhotoMediaSource {
  const candidates: MediaCandidate[] = [];
  if (
    input.bridgeOnline &&
    !input.forceOfflinePreview &&
    input.bridgeBaseUrl &&
    input.signedBridgePath
  ) {
    const base = input.bridgeBaseUrl.replace(/\/+$/, "");
    const path = input.signedBridgePath.startsWith("/")
      ? input.signedBridgePath
      : `/${input.signedBridgePath}`;
    candidates.push({ mode: "bridge", url: `${base}${path}` });
  }
  candidates.push(...buildCloudCandidates(input.photo, input.desiredSize));

  const primary = candidates[0];
  if (!primary) {
    return {
      mode: "local_only_placeholder",
      url: null,
      fallbackUrl: null,
      candidates: [],
    };
  }
  return {
    mode: primary.mode,
    url: primary.url,
    fallbackUrl: candidates[1]?.url ?? null,
    candidates,
  };
}
