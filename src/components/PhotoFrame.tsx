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
  readonly preferCloudOnly?: boolean;
  readonly alt?: string;
  readonly className?: string;
  readonly imgClassName?: string;
  readonly showSourceBadge?: boolean;
  readonly compactPlaceholder?: boolean;
  readonly loading?: "lazy" | "eager";
  readonly onImageLoad?: (event: SyntheticEvent<HTMLImageElement>) => void;
  readonly onImageError?: () => void;
  readonly onImageSrcChange?: (src: string | null) => void;
  readonly onImageUnmount?: () => void;
  readonly onResolvedModeChange?: (mode: ResolvedMediaMode | null) => void;
}

const BRIDGE_SIGN_WAIT_TIMEOUT_MS = 450;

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

function parseSignedUrlExp(url: string): number | null {
  const match = /[?&]exp=(\d+)/.exec(url);
  if (!match?.[1]) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

interface FailureState {
  readonly resourceKey: string;
  readonly failedUrls: readonly string[];
  readonly bridgeResignAttempted: boolean;
  readonly resigningBridge: boolean;
}

interface PinnedBridgeState {
  readonly identityKey: string;
  readonly url: string;
}

export function PhotoFrame({
  photo,
  desiredSize = "thumb",
  allowNetwork = false,
  preferCloudOnly = false,
  alt,
  className = "",
  imgClassName = "size-full object-contain",
  showSourceBadge = false,
  compactPlaceholder = false,
  loading = "eager",
  onImageLoad,
  onImageError,
  onImageSrcChange,
  onImageUnmount,
  onResolvedModeChange,
}: PhotoFrameProps) {
  const {
    session,
    sessionLoading,
    sessionGeneration,
    bridgeOnline,
    forceOfflinePreview,
    getSignedBridgePath,
    requestSignedBridgePath,
    retainSignedBridgePath,
    invalidateSignedBridgePath,
    isBridgeAssetFailed,
    markBridgeAssetFailed,
    reportBridgeMediaFailure,
  } = useBridgeSession();

  const effectiveForceOffline = forceOfflinePreview || preferCloudOnly;
  const bridgeSize = desiredSizeToBridgeParam(desiredSize);
  const bridgeAssetFailed = isBridgeAssetFailed(photo.localId, bridgeSize, allowNetwork);
  const signedBridgePath =
    bridgeOnline && !effectiveForceOffline && !bridgeAssetFailed
      ? getSignedBridgePath(photo.localId, bridgeSize, allowNetwork)
      : null;

  useEffect(() => {
    if (!bridgeOnline || effectiveForceOffline || bridgeAssetFailed) return;
    return retainSignedBridgePath(photo.localId, bridgeSize, allowNetwork);
  }, [
    bridgeOnline,
    effectiveForceOffline,
    bridgeAssetFailed,
    photo.localId,
    bridgeSize,
    allowNetwork,
    retainSignedBridgePath,
  ]);

  useEffect(() => {
    if (bridgeOnline && !effectiveForceOffline && !bridgeAssetFailed) {
      requestSignedBridgePath(photo.localId, bridgeSize, allowNetwork);
    }
  }, [
    bridgeOnline,
    effectiveForceOffline,
    bridgeAssetFailed,
    signedBridgePath,
    sessionGeneration,
    photo.localId,
    bridgeSize,
    allowNetwork,
    requestSignedBridgePath,
  ]);

  // Pin already-painted Bridge images across transparent 401 session token refreshes on the SAME
  // Bridge (excluding sessionGeneration), while still resetting unloaded failure states on refresh.
  const mediaIdentityKey = `${photo.localId}|${desiredSize}|${allowNetwork ? 1 : 0}|${bridgeOnline ? 1 : 0}|${effectiveForceOffline ? 1 : 0}|${session?.bridge.bridgeUrl ?? ""}`;
  const resourceKey = `${mediaIdentityKey}|${sessionGeneration}`;

  const [failureState, setFailureState] = useState<FailureState>({
    resourceKey,
    failedUrls: [],
    bridgeResignAttempted: false,
    resigningBridge: false,
  });

  // Once a Bridge image decodes and renders, pin its URL for this mediaIdentityKey so background
  // signed-URL renewals and same-Bridge session refreshes never unmount an already-painted <img>.
  const [pinnedBridge, setPinnedBridge] = useState<PinnedBridgeState | null>(null);

  useEffect(() => {
    setFailureState((prev) =>
      prev.resourceKey === resourceKey
        ? prev
        : {
            resourceKey,
            failedUrls: [],
            bridgeResignAttempted: false,
            resigningBridge: false,
          },
    );
  }, [resourceKey]);

  useEffect(() => {
    setPinnedBridge((prev) => (prev?.identityKey === mediaIdentityKey ? prev : null));
  }, [mediaIdentityKey]);

  const activeFailure =
    failureState.resourceKey === resourceKey
      ? failureState
      : {
          resourceKey,
          failedUrls: [],
          bridgeResignAttempted: false,
          resigningBridge: false,
        };

  const activePinnedUrl =
    pinnedBridge?.identityKey === mediaIdentityKey &&
    !activeFailure.failedUrls.includes(pinnedBridge.url)
      ? pinnedBridge.url
      : null;

  const waitingForSign =
    !activePinnedUrl &&
    bridgeOnline &&
    !effectiveForceOffline &&
    !bridgeAssetFailed &&
    !signedBridgePath &&
    (!activeFailure.bridgeResignAttempted || activeFailure.resigningBridge);

  const waitPhaseKey = `${resourceKey}|${activeFailure.resigningBridge ? "resign" : "init"}`;
  const [signWaitTimedOutKey, setSignWaitTimedOutKey] = useState<string | null>(null);
  const signWaitTimedOut = signWaitTimedOutKey === waitPhaseKey;

  useEffect(() => {
    if (!waitingForSign) {
      setSignWaitTimedOutKey(null);
      return;
    }
    const timer = setTimeout(() => {
      setSignWaitTimedOutKey(waitPhaseKey);
    }, BRIDGE_SIGN_WAIT_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [waitPhaseKey, waitingForSign]);

  const resolved = useMemo(
    () =>
      resolvePhotoMediaSource({
        photo,
        desiredSize,
        bridgeOnline: bridgeOnline && !bridgeAssetFailed,
        forceOfflinePreview: effectiveForceOffline,
        bridgeBaseUrl: session?.bridge.bridgeUrl ?? null,
        signedBridgePath,
      }),
    [
      photo,
      desiredSize,
      bridgeOnline,
      bridgeAssetFailed,
      effectiveForceOffline,
      session?.bridge.bridgeUrl,
      signedBridgePath,
    ],
  );

  // Avoid flashing R2/placeholder during the ~20ms Bridge /media/sign batch (initial or expired
  // re-sign), or flashing "仅存本机图库" on local-only photos before initial /api/session completes.
  const hasAnyCloudAsset = Boolean(photo.r2ThumbKey || photo.r2PreviewKey);
  const awaitingBridgeSign =
    (waitingForSign && !signWaitTimedOut) ||
    (!activePinnedUrl && !hasAnyCloudAsset && sessionLoading && !effectiveForceOffline);

  const activeCandidate = awaitingBridgeSign
    ? null
    : activePinnedUrl
      ? { mode: "bridge" as const, url: activePinnedUrl }
      : (resolved.candidates.find((c) => !activeFailure.failedUrls.includes(c.url)) ?? null);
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

  const reportedMode: ResolvedMediaMode | null = awaitingBridgeSign ? null : effectiveMode;
  useEffect(() => {
    onResolvedModeChange?.(reportedMode);
  }, [onResolvedModeChange, reportedMode]);

  const bridgeReadFallback =
    bridgeOnline &&
    !effectiveForceOffline &&
    (bridgeAssetFailed || activeFailure.failedUrls.length > 0);
  const placeholderTitle = bridgeReadFallback ? "本机暂不可读取" : "仅存本机图库";
  const placeholderHint = bridgeReadFallback
    ? "可能仅存 iCloud 或尚无本地缓存"
    : forceOfflinePreview
      ? "离线模拟：未同步云端预览"
      : "连接 Mac Bridge 后可直出原图";

  return (
    <div
      className={`relative overflow-hidden bg-basalt-muted/40 ${className}`}
      data-media-mode={awaitingBridgeSign ? "loading" : effectiveMode}
    >
      {awaitingBridgeSign ? (
        <div aria-hidden="true" className="size-full bg-basalt-muted/40" />
      ) : !activeCandidate ? (
        compactPlaceholder ? (
          <div
            title={`${placeholderTitle}（${placeholderHint}）`}
            className="flex size-full items-center justify-center border border-dashed border-basalt-border/80 bg-basalt-muted/30 text-basalt-muted-foreground"
          >
            {bridgeReadFallback || photo.cloudSyncTier !== "none" ? (
              <Cloud aria-hidden="true" className="size-4" />
            ) : (
              <Laptop aria-hidden="true" className="size-4" />
            )}
          </div>
        ) : (
          <div className="flex size-full min-h-24 flex-col items-center justify-center gap-basalt-space-sm border border-dashed border-basalt-border/80 bg-basalt-muted/30 p-basalt-card-sm text-center">
            {bridgeReadFallback || photo.cloudSyncTier !== "none" ? (
              <Cloud aria-hidden="true" className="size-4 text-basalt-muted-foreground" />
            ) : (
              <Laptop aria-hidden="true" className="size-4 text-basalt-muted-foreground" />
            )}
            <span className="text-basalt-xs font-medium text-basalt-foreground">
              {placeholderTitle}
            </span>
            <span className="text-basalt-xs text-basalt-muted-foreground">{placeholderHint}</span>
          </div>
        )
      ) : (
        <img
          key={activeCandidate.url}
          src={activeCandidate.url}
          alt={imgAlt}
          loading={loading}
          decoding="sync"
          className={imgClassName}
          onLoad={(event) => {
            if (activeCandidate.mode === "bridge") {
              setPinnedBridge({ identityKey: mediaIdentityKey, url: activeCandidate.url });
              if (activeFailure.resigningBridge) {
                setFailureState((prev) =>
                  prev.resourceKey === resourceKey ? { ...prev, resigningBridge: false } : prev,
                );
              }
            }
            onImageLoad?.(event);
          }}
          onError={() => {
            onImageError?.();
            const failedUrl = activeCandidate.url;
            if (activeCandidate.mode === "bridge") {
              setPinnedBridge((prev) => (prev?.url === failedUrl ? null : prev));
              const exp = parseSignedUrlExp(failedUrl);
              const nowSec = Math.floor(Date.now() / 1000);
              const urlExpired = exp !== null && exp <= nowSec;
              if (urlExpired && !activeFailure.bridgeResignAttempted) {
                // Retry signing once ONLY when the signed URL has strictly expired.
                setFailureState({
                  resourceKey,
                  failedUrls: [...activeFailure.failedUrls, failedUrl],
                  bridgeResignAttempted: true,
                  resigningBridge: true,
                });
                invalidateSignedBridgePath(photo.localId, bridgeSize, allowNetwork);
                return;
              }
              markBridgeAssetFailed(photo.localId, bridgeSize, allowNetwork);
              setFailureState({
                resourceKey,
                failedUrls: [...activeFailure.failedUrls, failedUrl],
                bridgeResignAttempted: true,
                resigningBridge: false,
              });
              reportBridgeMediaFailure();
              return;
            }
            setFailureState({
              resourceKey,
              failedUrls: [...activeFailure.failedUrls, failedUrl],
              bridgeResignAttempted: activeFailure.bridgeResignAttempted,
              resigningBridge: false,
            });
          }}
        />
      )}
      {showSourceBadge && !awaitingBridgeSign && activeCandidate ? (
        <div className="pointer-events-none absolute right-basalt-space-md bottom-basalt-space-md">
          <Badge tone={badge.tone} variant="soft">
            {badge.label}
          </Badge>
        </div>
      ) : null}
    </div>
  );
}
