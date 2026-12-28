import { describe, expect, it } from "bun:test";
import { resolvePhotoMediaSource } from "./media-router.ts";

describe("MediaSourceRouter online Bridge vs offline R2 graceful degradation", () => {
  const hdPhoto = {
    localId: "P1/L0/001",
    cloudSyncTier: "hd_preview" as const,
    r2ThumbKey: "thumbs/512/abc.jpg",
    r2PreviewKey: "previews/1024/abc.jpg",
  };
  const thumbOnlyPhoto = {
    localId: "P2/L0/001",
    cloudSyncTier: "thumb_only" as const,
    r2ThumbKey: "thumbs/512/def.jpg",
    r2PreviewKey: null,
  };
  const localOnlyPhoto = {
    localId: "P3/L0/001",
    cloudSyncTier: "none" as const,
    r2ThumbKey: null,
    r2PreviewKey: null,
  };

  it("prefers live local Mac Bridge signed URL and retains full Bridge -> R2 preview -> R2 thumb fallback chain", () => {
    const res = resolvePhotoMediaSource({
      photo: hdPhoto,
      desiredSize: "preview",
      bridgeOnline: true,
      forceOfflinePreview: false,
      bridgeBaseUrl: "https://picky-bridge.dev.hexly.ai",
      signedBridgePath: "/assets/P1%2FL0%2F001/image?size=1024&network=0&exp=1&sig=s",
    });
    expect(res.mode).toBe("bridge");
    expect(res.url).toBe(
      "https://picky-bridge.dev.hexly.ai/assets/P1%2FL0%2F001/image?size=1024&network=0&exp=1&sig=s",
    );
    expect(res.candidates.map((c) => c.mode)).toEqual(["bridge", "r2_hd", "r2_thumb"]);
  });

  it("gracefully degrades to R2 HD preview, R2 512px thumb, or local-only placeholder when Bridge is offline", () => {
    const hdOffline = resolvePhotoMediaSource({
      photo: hdPhoto,
      desiredSize: "preview",
      bridgeOnline: false,
      forceOfflinePreview: false,
      bridgeBaseUrl: null,
      signedBridgePath: null,
    });
    expect(hdOffline.mode).toBe("r2_hd");
    expect(hdOffline.url).toBe("/api/media/previews/1024/abc.jpg");
    expect(hdOffline.candidates.map((c) => c.mode)).toEqual(["r2_hd", "r2_thumb"]);

    const hdThumbOffline = resolvePhotoMediaSource({
      photo: hdPhoto,
      desiredSize: "thumb",
      bridgeOnline: false,
      forceOfflinePreview: false,
      bridgeBaseUrl: null,
      signedBridgePath: null,
    });
    expect(hdThumbOffline.mode).toBe("r2_thumb");
    expect(hdThumbOffline.url).toBe("/api/media/thumbs/512/abc.jpg");

    const thumbOffline = resolvePhotoMediaSource({
      photo: thumbOnlyPhoto,
      desiredSize: "preview",
      bridgeOnline: false,
      forceOfflinePreview: false,
      bridgeBaseUrl: null,
      signedBridgePath: null,
    });
    expect(thumbOffline.mode).toBe("r2_thumb");
    expect(thumbOffline.url).toBe("/api/media/thumbs/512/def.jpg");

    const noneOffline = resolvePhotoMediaSource({
      photo: localOnlyPhoto,
      desiredSize: "thumb",
      bridgeOnline: true,
      forceOfflinePreview: true,
      bridgeBaseUrl: "https://picky-bridge.dev.hexly.ai",
      signedBridgePath: "/assets/P3%2FL0%2F001/image?size=512&network=0&exp=1&sig=s",
    });
    expect(noneOffline.mode).toBe("local_only_placeholder");
    expect(noneOffline.url).toBeNull();
    expect(noneOffline.candidates).toEqual([]);
  });
});
