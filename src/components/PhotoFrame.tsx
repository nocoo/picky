import { Badge } from "@nocoo/basalt";
import { Cloud, Laptop } from "@nocoo/basalt/icons";
import { type SyntheticEvent, useEffect, useMemo, useState } from "react";
import {
  type DesiredMediaSize,
  type MediaRoutablePhoto,
  type ResolvedMediaMode,
  desiredSizeToBridgeParam,
  resolvePhotoMediaSource,
} from "../models/media-router.ts";
import { useBridgeSession } from "../viewmodels/BridgeSessionContext.tsx";

export interface PhotoFrameProps {
  readonly photo: MediaRoutablePhoto & {
    readonly filename?: string;
    readonly captionZh?: string | null;
  };
  readonly desiredSize?: DesiredMediaSize;
  readonly allowNetwork?: boolean;
  readonly alt?: string;
  readonly className?: string;
  readonly imgClassName?: string;
  readonly showSourceBadge?: boolean;
  readonly loading?: "lazy" | "eager";
  readonly onImageLoad?: (event: SyntheticEvent<HTMLImageElement>) => void;
  readonly onImageError?: () => void;
  readonly onImageSrcChange?: (src: string | null) => void;
  readonly onImageUnmount?: () => void;
}

function sourceBadgeMeta(mode: ResolvedMediaMode) {
  switch (mode) {
    case "bridge":
      return { label: "Bridge", tone: "success" as const };
    case "r2_hd":
      return { label: "R2 高清", tone: "info" as const };
    case "r2_thumb":
      return { label: "R2 512px", tone: "neutral" as const };
    case "local_only_placeholder":
      return { label: "仅存本机", tone: "warning" as const };
  }
}

interface FailureState {
  readonly resourceKey: string;
  readonly failedUrls: readonly string[];
  readonly bridgeResignAttempted: boolean;
}

export function PhotoFrame({
  photo,
  desiredSize = "thumb",
  allowNetwork = false,
  alt,
  className = "",
  imgClassName = "size-full object-cover",
  showSourceBadge = false,
  loading = "lazy",
  onImageLoad,
  onImageError,
  onImageSrcChange,
  onImageUnmount,
}: PhotoFrameProps) {
  const {
    session,
    sessionGeneration,
    bridgeOnline,
    forceOfflinePreview,
    getSignedBridgePath,
    requestSignedBridgePath,
    invalidateSignedBridgePath,
    reportBridgeMediaFailure,
  } = useBridgeSession();

  const bridgeSize = desiredSizeToBridgeParam(desiredSize);
  const signedBridgePath =
    bridgeOnline && !forceOfflinePreview
      ? getSignedBridgePath(photo.localId, bridgeSize, allowNetwork)
      : null;

  useEffect(() => {
    if (bridgeOnline && !forceOfflinePreview && !signedBridgePath) {
      requestSignedBridgePath(photo.localId, bridgeSize, allowNetwork);
    }
  }, [
    bridgeOnline,
    forceOfflinePreview,
    signedBridgePath,
    sessionGeneration,
    photo.localId,
    bridgeSize,
    allowNetwork,
    requestSignedBridgePath,
  ]);

  const resolved = useMemo(
    () =>
      resolvePhotoMediaSource({
        photo,
        desiredSize,
        bridgeOnline,
        forceOfflinePreview,
        bridgeBaseUrl: session?.bridge.bridgeUrl ?? null,
        signedBridgePath,
      }),
    [
      photo,
      desiredSize,
      bridgeOnline,
      forceOfflinePreview,
      session?.bridge.bridgeUrl,
      signedBridgePath,
    ],
  );

  const resourceKey = `${photo.localId}|${desiredSize}|${allowNetwork ? 1 : 0}|${bridgeOnline ? 1 : 0}|${forceOfflinePreview ? 1 : 0}|${sessionGeneration}`;

  const [failureState, setFailureState] = useState<FailureState>({
    resourceKey,
    failedUrls: [],
    bridgeResignAttempted: false,
  });

  useEffect(() => {
    setFailureState((prev) =>
      prev.resourceKey === resourceKey
        ? prev
        : { resourceKey, failedUrls: [], bridgeResignAttempted: false },
    );
  }, [resourceKey]);

  const activeFailure =
    failureState.resourceKey === resourceKey
      ? failureState
      : { resourceKey, failedUrls: [], bridgeResignAttempted: false };

  const activeCandidate =
    resolved.candidates.find((c) => !activeFailure.failedUrls.includes(c.url)) ?? null;
  const activeSrc = activeCandidate?.url ?? null;
  const effectiveMode: ResolvedMediaMode = activeCandidate?.mode ?? "local_only_placeholder";
  const badge = sourceBadgeMeta(effectiveMode);
  const imgAlt = alt ?? photo.captionZh ?? photo.filename ?? photo.localId;

  useEffect(() => {
    onImageSrcChange?.(activeSrc);
    return () => {
      onImageUnmount?.();
    };
  }, [activeSrc, onImageSrcChange, onImageUnmount]);

  return (
    <div
      className={`relative overflow-hidden bg-basalt-muted/40 ${className}`}
      data-media-mode={effectiveMode}
    >
      {!activeCandidate ? (
        <div className="flex size-full min-h-24 flex-col items-center justify-center gap-1.5 border border-dashed border-basalt-border/80 bg-basalt-muted/30 p-3 text-center">
          {photo.cloudSyncTier === "none" ? (
            <Laptop aria-hidden="true" className="size-4 text-basalt-muted-foreground" />
          ) : (
            <Cloud aria-hidden="true" className="size-4 text-basalt-muted-foreground" />
          )}
          <span className="text-basalt-xs font-medium text-basalt-foreground">仅存本机图库</span>
          <span className="text-basalt-xs text-basalt-muted-foreground">
            {forceOfflinePreview ? "离线模拟：未同步云端预览" : "连接 Mac Bridge 后可直出原图"}
          </span>
        </div>
      ) : (
        <img
          key={activeCandidate.url}
          src={activeCandidate.url}
          alt={imgAlt}
          loading={loading}
          decoding="async"
          className={imgClassName}
          onLoad={onImageLoad}
          onError={() => {
            onImageError?.();
            const failedUrl = activeCandidate.url;
            if (activeCandidate.mode === "bridge" && !activeFailure.bridgeResignAttempted) {
              // Retry signing once in case a lazy-loaded image entered the viewport after its 5m URL expired.
              setFailureState({
                resourceKey,
                failedUrls: [...activeFailure.failedUrls, failedUrl],
                bridgeResignAttempted: true,
              });
              invalidateSignedBridgePath(photo.localId, bridgeSize, allowNetwork);
              return;
            }
            setFailureState({
              resourceKey,
              failedUrls: [...activeFailure.failedUrls, failedUrl],
              bridgeResignAttempted: activeFailure.bridgeResignAttempted,
            });
            if (activeCandidate.mode === "bridge") {
              reportBridgeMediaFailure();
            }
          }}
        />
      )}
      {showSourceBadge ? (
        <div className="pointer-events-none absolute right-1.5 bottom-1.5">
          <Badge tone={badge.tone} variant="soft" className="backdrop-blur-xs">
            {badge.label}
          </Badge>
        </div>
      ) : null}
    </div>
  );
}
