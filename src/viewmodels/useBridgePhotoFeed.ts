import { useCallback, useEffect, useRef, useState } from "react";
import type { AlbumPhoto } from "../models/album.ts";
import {
  BridgeFeedSnapshotExpiredError,
  bridgeFeedAssetToAlbumPhoto,
} from "../models/bridge-feed.ts";
import { isAbortError } from "./api-client.ts";
import { useBridgeSession } from "./BridgeSessionContext.tsx";

const DEFAULT_PAGE_SIZE = 60;

export interface UseBridgePhotoFeedOptions {
  readonly enabled: boolean;
  readonly pageSize?: number;
  readonly untilDay?: string | null;
}

export function useBridgePhotoFeed({
  enabled,
  pageSize = DEFAULT_PAGE_SIZE,
  untilDay = null,
}: UseBridgePhotoFeedOptions) {
  const { session, bridgeOnline, bridgeHealth, forceOfflinePreview, fetchBridgeFeed } =
    useBridgeSession();

  const canFetch = enabled && bridgeOnline && !forceOfflinePreview;
  const bridgeIdentity = `${session?.bridge.bridgeUrl ?? ""}|${bridgeHealth?.libraryId ?? ""}|${untilDay ?? ""}`;

  const [photos, setPhotos] = useState<readonly AlbumPhoto[]>([]);
  const [totalCount, setTotalCount] = useState(0);
  const [hasMore, setHasMore] = useState(false);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [resetGeneration, setResetGeneration] = useState(0);

  const controllerRef = useRef<AbortController | null>(null);
  const seqRef = useRef(0);
  const inFlightModeRef = useRef<"reset" | "append" | null>(null);
  const failedModeRef = useRef<"reset" | "append" | null>(null);
  const nextOffsetRef = useRef(0);
  const snapshotIdRef = useRef<string | null>(null);
  const seenIdsRef = useRef<Set<string>>(new Set());
  const loadedIdentityRef = useRef<string | null>(null);

  const loadPage = useCallback(
    async (mode: "reset" | "append") => {
      if (!canFetch) return;
      if (mode === "append") {
        if (inFlightModeRef.current !== null) return;
        if (loadedIdentityRef.current !== bridgeIdentity) return;
      } else {
        controllerRef.current?.abort();
      }

      const controller = new AbortController();
      controllerRef.current = controller;
      const seq = seqRef.current + 1;
      seqRef.current = seq;
      inFlightModeRef.current = mode;

      const offset = mode === "reset" ? 0 : nextOffsetRef.current;
      const snapshotId = mode === "append" ? snapshotIdRef.current : null;
      if (mode === "reset") {
        setLoading(true);
        setLoadingMore(false);
      } else {
        setLoadingMore(true);
      }
      setError(null);

      try {
        const res = await fetchBridgeFeed(
          offset,
          pageSize,
          snapshotId,
          controller.signal,
          untilDay,
        );
        if (controller.signal.aborted || seqRef.current !== seq) return;

        if (mode === "append" && snapshotId && res.snapshotId && res.snapshotId !== snapshotId) {
          throw new BridgeFeedSnapshotExpiredError();
        }

        failedModeRef.current = null;
        const mapped = res.items.map(bridgeFeedAssetToAlbumPhoto);
        if (mode === "reset") {
          const nextSeen = new Set<string>();
          const deduped: AlbumPhoto[] = [];
          for (const photo of mapped) {
            if (!nextSeen.has(photo.localId)) {
              nextSeen.add(photo.localId);
              deduped.push(photo);
            }
          }
          seenIdsRef.current = nextSeen;
          setPhotos(deduped);
          loadedIdentityRef.current = bridgeIdentity;
          setResetGeneration((gen) => gen + 1);
        } else {
          // Compute deduplicated additions outside the React state updater so StrictMode
          // double-invocation never drops an entire appended page via ref mutation.
          const toAppend: AlbumPhoto[] = [];
          for (const photo of mapped) {
            if (!seenIdsRef.current.has(photo.localId)) {
              seenIdsRef.current.add(photo.localId);
              toAppend.push(photo);
            }
          }
          if (toAppend.length > 0) {
            setPhotos((prev) => {
              const existing = new Set(prev.map((p) => p.localId));
              const unique = toAppend.filter((p) => !existing.has(p.localId));
              return unique.length > 0 ? [...prev, ...unique] : prev;
            });
          }
        }

        nextOffsetRef.current = res.nextOffset;
        snapshotIdRef.current = res.snapshotId ?? snapshotIdRef.current;
        setTotalCount(res.totalCount);
        setHasMore(res.hasMore);
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || seqRef.current !== seq) {
          return;
        }
        if (err instanceof BridgeFeedSnapshotExpiredError && mode === "append") {
          // Invalidate prior snapshot identity immediately so even if this controlled reset is
          // aborted (e.g. tab switch/offline) or fails, re-activation or retry always restarts
          // from offset 0 and never merges a new snapshot onto stale pages.
          inFlightModeRef.current = null;
          loadedIdentityRef.current = null;
          snapshotIdRef.current = null;
          nextOffsetRef.current = 0;
          failedModeRef.current = "reset";
          void loadPage("reset");
          return;
        }
        failedModeRef.current = mode;
        setError(err instanceof Error ? err.message : "加载本机 Apple Photos 全库失败");
      } finally {
        if (seqRef.current === seq) {
          inFlightModeRef.current = null;
          if (!controller.signal.aborted) {
            setLoading(false);
            setLoadingMore(false);
          }
        }
      }
    },
    [bridgeIdentity, canFetch, fetchBridgeFeed, pageSize, untilDay],
  );

  useEffect(() => {
    if (!canFetch) {
      controllerRef.current?.abort();
      inFlightModeRef.current = null;
      setLoading(false);
      setLoadingMore(false);
      return;
    }

    if (loadedIdentityRef.current !== bridgeIdentity || seenIdsRef.current.size === 0) {
      seenIdsRef.current = new Set();
      nextOffsetRef.current = 0;
      snapshotIdRef.current = null;
      failedModeRef.current = null;
      loadedIdentityRef.current = null;
      setPhotos([]);
      setTotalCount(0);
      setHasMore(false);
      void loadPage("reset");
    }

    return () => {
      controllerRef.current?.abort();
      inFlightModeRef.current = null;
    };
  }, [bridgeIdentity, canFetch, loadPage]);

  const canLoadMore =
    canFetch &&
    !loading &&
    !loadingMore &&
    !error &&
    hasMore &&
    loadedIdentityRef.current === bridgeIdentity;

  const loadMore = useCallback(() => {
    if (canLoadMore) {
      void loadPage("append");
    }
  }, [canLoadMore, loadPage]);

  const retryLoadMore = useCallback(() => {
    if (!canFetch || loading || loadingMore) return;
    const modeToRetry =
      failedModeRef.current ??
      (photos.length === 0 || loadedIdentityRef.current !== bridgeIdentity ? "reset" : "append");
    if (modeToRetry === "append" && !hasMore) return;
    void loadPage(modeToRetry);
  }, [bridgeIdentity, canFetch, hasMore, loadPage, loading, loadingMore, photos.length]);

  const refresh = useCallback(() => {
    if (!canFetch) return;
    // Keep existing photos & pagination identity intact until reset succeeds so a failed refresh
    // never strands loaded items or disables retry.
    void loadPage("reset");
  }, [canFetch, loadPage]);

  return {
    active: canFetch,
    bridgeIdentity,
    resetGeneration,
    photos,
    totalCount,
    hasMore,
    canLoadMore,
    loading,
    loadingMore,
    error,
    loadMore,
    retryLoadMore,
    refresh,
  };
}
