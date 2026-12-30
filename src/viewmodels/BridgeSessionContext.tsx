import {
  type ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import type { BridgeHealthInfo, SessionInfo } from "../models/album.ts";
import { type BridgeFeedResponse, BridgeFeedSnapshotExpiredError } from "../models/bridge-feed.ts";
import type { BridgeImageSize } from "../models/media-router.ts";
import type {
  BridgeDayAssetsResponse,
  BridgeDayCalendarResponse,
  DayContextInfo,
  DayOrganizeAnalysis,
  DayOrganizeBridgeCommitPayload,
  DayOrganizeBridgeCommitResult,
  StoryModelId,
} from "../models/organize.ts";
import { apiFetch } from "./api-client.ts";

export interface PrimedBridgePathEntry {
  readonly localId: string;
  readonly size: BridgeImageSize;
  readonly allowNetwork?: boolean;
  readonly path: string;
  readonly exp: number;
}

interface SignedCacheEntry {
  readonly path: string;
  readonly exp: number;
}

interface PendingSignKey {
  readonly localId: string;
  readonly size: BridgeImageSize;
  readonly allowNetwork: boolean;
}

export interface BridgeSessionState {
  readonly session: SessionInfo | null;
  readonly sessionLoading: boolean;
  readonly sessionError: string | null;
  readonly sessionGeneration: number;
  readonly bridgeOnline: boolean;
  readonly bridgeProbing: boolean;
  readonly bridgeHealth: BridgeHealthInfo | null;
  readonly forceOfflinePreview: boolean;
  readonly setForceOfflinePreview: (next: boolean) => void;
  readonly refreshBridgeStatus: () => Promise<void>;
  readonly getSignedBridgePath: (
    localId: string,
    size: BridgeImageSize,
    allowNetwork?: boolean,
  ) => string | null;
  readonly requestSignedBridgePath: (
    localId: string,
    size: BridgeImageSize,
    allowNetwork?: boolean,
  ) => void;
  readonly retainSignedBridgePath: (
    localId: string,
    size: BridgeImageSize,
    allowNetwork?: boolean,
  ) => () => void;
  readonly invalidateSignedBridgePath: (
    localId: string,
    size: BridgeImageSize,
    allowNetwork?: boolean,
  ) => void;
  readonly isBridgeAssetFailed: (
    localId: string,
    size: BridgeImageSize,
    allowNetwork?: boolean,
  ) => boolean;
  readonly markBridgeAssetFailed: (
    localId: string,
    size: BridgeImageSize,
    allowNetwork?: boolean,
  ) => void;
  readonly primeSignedBridgePaths: (entries: readonly PrimedBridgePathEntry[]) => void;
  readonly fetchBridgeFeed: (
    offset: number,
    limit?: number,
    snapshotId?: string | null,
    signal?: AbortSignal,
    untilDay?: string | null,
  ) => Promise<BridgeFeedResponse>;
  readonly fetchBridgeDayAssets: (
    dayKey: string,
    signal?: AbortSignal,
  ) => Promise<BridgeDayAssetsResponse>;
  readonly fetchBridgeDayContext: (dayKey: string, signal?: AbortSignal) => Promise<DayContextInfo>;
  readonly fetchBridgeDayCalendar: (
    offset?: number,
    limit?: number,
    around?: string | null,
    signal?: AbortSignal,
  ) => Promise<BridgeDayCalendarResponse>;
  readonly fetchBridgeCalendarScope: (
    scope: { readonly year?: number; readonly month?: string },
    signal?: AbortSignal,
  ) => Promise<BridgeDayCalendarResponse>;
  readonly analyzeBridgeDay: (
    dayKey: string,
    storyModel?: StoryModelId,
    signal?: AbortSignal,
  ) => Promise<DayOrganizeAnalysis>;
  readonly commitBridgeDay: (
    payload: DayOrganizeBridgeCommitPayload,
    signal?: AbortSignal,
  ) => Promise<DayOrganizeBridgeCommitResult>;
  readonly reportBridgeMediaFailure: () => void;
}

const BridgeSessionContext = createContext<BridgeSessionState | null>(null);

const OFFLINE_STORAGE_KEY = "picky:force-offline-preview";
const SIGN_SAFETY_MARGIN_SEC = 30;
const SIGN_HARD_EXPIRY_MARGIN_SEC = 3;
const SIGN_RENEWAL_INTERVAL_MS = 15_000;
const FAILED_ASSET_TTL_MS = 60_000;
const HEALTH_FAILURE_REPROBE_COOLDOWN_MS = 5_000;
const SIGN_BATCH_MAX = 100;
const HEALTH_PROBE_TIMEOUT_MS = 800;
const BACKGROUND_HEALTH_PROBE_TIMEOUT_MS = 2500;
const SIGN_REQUEST_TIMEOUT_MS = 5000;

function isSameBridgeHealth(a: BridgeHealthInfo | null, b: BridgeHealthInfo | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.online === b.online &&
    a.version === b.version &&
    a.deleteProtocolVersion === b.deleteProtocolVersion &&
    a.deviceId === b.deviceId &&
    a.libraryId === b.libraryId &&
    a.canConsumeGrant === b.canConsumeGrant &&
    a.canOrganize === b.canOrganize &&
    a.photosAuthorized === b.photosAuthorized &&
    a.authorizationStatus === b.authorizationStatus &&
    a.assetCount === b.assetCount
  );
}

function makeCacheKey(localId: string, size: BridgeImageSize, allowNetwork: boolean): string {
  return `${localId}\0${size}\0${allowNetwork ? "1" : "0"}`;
}

function readStoredForceOffline(): boolean {
  try {
    return (
      typeof window !== "undefined" && window.sessionStorage.getItem(OFFLINE_STORAGE_KEY) === "1"
    );
  } catch {
    return false;
  }
}

export function BridgeSessionProvider({
  children,
  renewalIntervalMs = SIGN_RENEWAL_INTERVAL_MS,
}: {
  children: ReactNode;
  renewalIntervalMs?: number;
}) {
  const [session, setSession] = useState<SessionInfo | null>(null);
  const [sessionLoading, setSessionLoading] = useState(true);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const [sessionGeneration, setSessionGeneration] = useState(0);
  const [bridgeOnline, setBridgeOnline] = useState(false);
  const [bridgeProbing, setBridgeProbing] = useState(false);
  const [bridgeHealth, setBridgeHealth] = useState<BridgeHealthInfo | null>(null);
  const [forceOfflinePreview, setForceOfflinePreviewState] =
    useState<boolean>(readStoredForceOffline);
  const [cacheVersion, setCacheVersion] = useState(0);

  const signedCacheRef = useRef<Map<string, SignedCacheEntry>>(new Map());
  const activeConsumersRef = useRef<Map<string, number>>(new Map());
  const failedAssetsRef = useRef<Map<string, number>>(new Map());
  const pendingQueueRef = useRef<Map<string, PendingSignKey>>(new Map());
  // Tracks in-flight keys mapped to the generation that owns them so stale `finally` never clears newer entries.
  const inFlightGenRef = useRef<Map<string, number>>(new Map());
  const activeAbortsRef = useRef<Set<AbortController>>(new Set());
  const healthProbeSeqRef = useRef(0);
  const healthAbortRef = useRef<AbortController | null>(null);
  const lastFailureReprobeAtRef = useRef(0);
  const signingLoopActiveRef = useRef(false);
  // Persists across signing loop invocations so >100 queued photos under persistent 401 never loop infinitely.
  const authRetryExhaustedRef = useRef(false);
  const flushTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const refreshPromiseRef = useRef<Promise<boolean> | null>(null);
  const generationRef = useRef(0);
  const sessionRef = useRef<SessionInfo | null>(null);
  const bridgeOnlineRef = useRef(false);
  const forceOfflineRef = useRef(forceOfflinePreview);
  const mountedRef = useRef(true);

  sessionRef.current = session;
  bridgeOnlineRef.current = bridgeOnline;
  forceOfflineRef.current = forceOfflinePreview;

  const invalidateHealthProbes = useCallback(() => {
    healthProbeSeqRef.current += 1;
    healthAbortRef.current?.abort();
    healthAbortRef.current = null;
    if (mountedRef.current) {
      setBridgeProbing(false);
    }
  }, []);

  const cancelPendingSigning = useCallback(
    (clearCache: boolean) => {
      generationRef.current += 1;
      invalidateHealthProbes();
      if (mountedRef.current) {
        setSessionGeneration(generationRef.current);
      }
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      for (const ctrl of activeAbortsRef.current) {
        ctrl.abort();
      }
      activeAbortsRef.current.clear();
      pendingQueueRef.current.clear();
      inFlightGenRef.current.clear();
      if (clearCache) {
        signedCacheRef.current.clear();
        failedAssetsRef.current.clear();
      }
    },
    [invalidateHealthProbes],
  );

  const setForceOfflinePreview = useCallback(
    (next: boolean) => {
      setForceOfflinePreviewState(next);
      forceOfflineRef.current = next;
      cancelPendingSigning(false);
      try {
        window.sessionStorage.setItem(OFFLINE_STORAGE_KEY, next ? "1" : "0");
      } catch {
        // Ignore storage errors in restricted environments.
      }
    },
    [cancelPendingSigning],
  );

  const probeBridgeHealth = useCallback(
    async (bridgeUrl: string, options?: { readonly background?: boolean }): Promise<boolean> => {
      const isBackground = options?.background === true;
      healthAbortRef.current?.abort();
      const controller = new AbortController();
      healthAbortRef.current = controller;
      const probeSeq = healthProbeSeqRef.current + 1;
      healthProbeSeqRef.current = probeSeq;
      const probeGen = generationRef.current;

      if (!isBackground) {
        setBridgeProbing(true);
      }
      const timeoutMs = isBackground ? BACKGROUND_HEALTH_PROBE_TIMEOUT_MS : HEALTH_PROBE_TIMEOUT_MS;
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      const isCurrentProbe = () =>
        mountedRef.current &&
        healthProbeSeqRef.current === probeSeq &&
        generationRef.current === probeGen;

      try {
        const res = await fetch(`${bridgeUrl.replace(/\/+$/, "")}/health`, {
          method: "GET",
          signal: controller.signal,
        });
        if (!isCurrentProbe()) return false;
        if (!res.ok) {
          setBridgeOnline(false);
          bridgeOnlineRef.current = false;
          setBridgeHealth(null);
          return false;
        }
        const data = (await res.json()) as Partial<BridgeHealthInfo>;
        if (!isCurrentProbe()) return false;
        const ok = data.online === true;
        setBridgeOnline(ok);
        bridgeOnlineRef.current = ok;
        const nextHealth: BridgeHealthInfo | null = ok
          ? {
              online: true,
              version: typeof data.version === "string" ? data.version : "unknown",
              deleteProtocolVersion:
                typeof data.deleteProtocolVersion === "number"
                  ? data.deleteProtocolVersion
                  : undefined,
              deviceId: typeof data.deviceId === "string" ? data.deviceId : "",
              libraryId: typeof data.libraryId === "string" ? data.libraryId : null,
              canConsumeGrant:
                typeof data.canConsumeGrant === "boolean" ? data.canConsumeGrant : undefined,
              canOrganize: typeof data.canOrganize === "boolean" ? data.canOrganize : undefined,
              photosAuthorized: data.photosAuthorized === true,
              authorizationStatus:
                typeof data.authorizationStatus === "string" ? data.authorizationStatus : "unknown",
              assetCount: typeof data.assetCount === "number" ? data.assetCount : 0,
            }
          : null;
        setBridgeHealth((prev) => (isSameBridgeHealth(prev, nextHealth) ? prev : nextHealth));
        return ok;
      } catch {
        if (isCurrentProbe()) {
          setBridgeOnline(false);
          bridgeOnlineRef.current = false;
          setBridgeHealth(null);
        }
        return false;
      } finally {
        clearTimeout(timer);
        if (healthAbortRef.current === controller) {
          healthAbortRef.current = null;
        }
        if (!isBackground && mountedRef.current && healthProbeSeqRef.current === probeSeq) {
          setBridgeProbing(false);
        }
      }
    },
    [],
  );

  const loadSessionAndProbe = useCallback(async (): Promise<boolean> => {
    if (refreshPromiseRef.current) {
      return refreshPromiseRef.current;
    }
    const task = (async () => {
      setSessionLoading(true);
      setSessionError(null);
      cancelPendingSigning(true);
      try {
        const data = await apiFetch<SessionInfo>("/api/session");
        if (!mountedRef.current) return false;
        setSession(data);
        sessionRef.current = data;
        if (data.bridge.registered && data.bridge.available && data.bridge.bridgeUrl) {
          return await probeBridgeHealth(data.bridge.bridgeUrl);
        }
        setBridgeOnline(false);
        bridgeOnlineRef.current = false;
        setBridgeHealth(null);
        return false;
      } catch (err) {
        if (!mountedRef.current) return false;
        setSessionError(err instanceof Error ? err.message : "无法获取会话信息");
        setBridgeOnline(false);
        bridgeOnlineRef.current = false;
        setBridgeHealth(null);
        return false;
      } finally {
        refreshPromiseRef.current = null;
        if (mountedRef.current) {
          setSessionLoading(false);
        }
      }
    })();
    refreshPromiseRef.current = task;
    return task;
  }, [cancelPendingSigning, probeBridgeHealth]);

  useEffect(() => {
    mountedRef.current = true;
    const activeAborts = activeAbortsRef.current;
    void loadSessionAndProbe();
    return () => {
      mountedRef.current = false;
      healthProbeSeqRef.current += 1;
      healthAbortRef.current?.abort();
      healthAbortRef.current = null;
      if (flushTimerRef.current !== null) {
        clearTimeout(flushTimerRef.current);
      }
      for (const ctrl of activeAborts) {
        ctrl.abort();
      }
      activeAborts.clear();
    };
  }, [loadSessionAndProbe]);

  /**
   * Serialized queue drainer: only one `/media/sign` batch runs at a time, eliminating concurrent
   * controller clobbering on simulated offline and ensuring 401 session refresh cleanly retries
   * EVERY failed and pending item at most once.
   */
  const runSigningLoop = useCallback(async () => {
    if (signingLoopActiveRef.current) return;
    signingLoopActiveRef.current = true;

    try {
      while (pendingQueueRef.current.size > 0 && mountedRef.current) {
        if (forceOfflineRef.current || !bridgeOnlineRef.current) {
          pendingQueueRef.current.clear();
          break;
        }
        if (refreshPromiseRef.current) {
          const online = await refreshPromiseRef.current;
          if (!online || forceOfflineRef.current || !mountedRef.current) break;
        }

        const currentSession = sessionRef.current;
        const bridgeUrl = currentSession?.bridge.bridgeUrl;
        const token = currentSession?.bridge.sessionToken;
        if (!bridgeUrl || !token) {
          pendingQueueRef.current.clear();
          break;
        }

        const allQueued = Array.from(pendingQueueRef.current.entries());
        const chunk = allQueued.slice(0, SIGN_BATCH_MAX);
        for (const [k] of chunk) {
          pendingQueueRef.current.delete(k);
        }
        if (chunk.length === 0) break;

        const batchGen = generationRef.current;
        for (const [k] of chunk) {
          inFlightGenRef.current.set(k, batchGen);
        }

        const reqAbort = new AbortController();
        activeAbortsRef.current.add(reqAbort);
        const timeoutId = setTimeout(() => reqAbort.abort(), SIGN_REQUEST_TIMEOUT_MS);

        try {
          const res = await fetch(`${bridgeUrl.replace(/\/+$/, "")}/media/sign`, {
            method: "POST",
            signal: reqAbort.signal,
            headers: {
              authorization: `Bearer ${token}`,
              "content-type": "application/json",
            },
            body: JSON.stringify({
              items: chunk.map(([, item]) => ({
                localId: item.localId,
                size: item.size,
                allowNetwork: item.allowNetwork,
              })),
            }),
          });

          if (
            batchGen !== generationRef.current ||
            forceOfflineRef.current ||
            !mountedRef.current
          ) {
            continue;
          }

          if (res.status === 401) {
            if (!authRetryExhaustedRef.current) {
              authRetryExhaustedRef.current = true;
              // Snapshot both the failed chunk AND anything else waiting in the queue before
              // loadSessionAndProbe clears pendingQueueRef, then re-enqueue them after refresh.
              const retryItems = new Map<string, PendingSignKey>(chunk);
              for (const [k, item] of pendingQueueRef.current.entries()) {
                retryItems.set(k, item);
              }
              const refreshedOnline = await loadSessionAndProbe();
              if (refreshedOnline && !forceOfflineRef.current && mountedRef.current) {
                for (const [k, item] of retryItems.entries()) {
                  if (!pendingQueueRef.current.has(k)) {
                    pendingQueueRef.current.set(k, item);
                  }
                }
                continue;
              }
            } else {
              // Refreshed session STILL failed with 401: invalidate any older health probes, halt
              // signing queue, and degrade cleanly to R2 until user explicitly re-probes.
              invalidateHealthProbes();
              pendingQueueRef.current.clear();
              inFlightGenRef.current.clear();
              if (mountedRef.current) {
                setBridgeOnline(false);
                bridgeOnlineRef.current = false;
                setBridgeHealth(null);
              }
            }
            break;
          }

          if (!res.ok) {
            continue;
          }

          const json = (await res.json()) as {
            exp?: number;
            items?: Array<{
              localId: string;
              size: BridgeImageSize;
              allowNetwork?: boolean;
              exp?: number;
              path: string;
            }>;
          };

          if (
            batchGen !== generationRef.current ||
            forceOfflineRef.current ||
            !mountedRef.current
          ) {
            continue;
          }

          let added = 0;
          for (const signed of json.items ?? []) {
            const key = makeCacheKey(signed.localId, signed.size, signed.allowNetwork === true);
            signedCacheRef.current.set(key, {
              path: signed.path,
              exp: signed.exp ?? json.exp ?? Math.floor(Date.now() / 1000) + 300,
            });
            added += 1;
          }
          if (added > 0 && mountedRef.current) {
            setCacheVersion((v) => v + 1);
          }
          authRetryExhaustedRef.current = false;
        } catch {
          if (
            batchGen === generationRef.current &&
            !forceOfflineRef.current &&
            mountedRef.current
          ) {
            invalidateHealthProbes();
            setBridgeOnline(false);
            bridgeOnlineRef.current = false;
            setBridgeHealth(null);
            pendingQueueRef.current.clear();
          }
          break;
        } finally {
          clearTimeout(timeoutId);
          activeAbortsRef.current.delete(reqAbort);
          for (const [k] of chunk) {
            if (inFlightGenRef.current.get(k) === batchGen) {
              inFlightGenRef.current.delete(k);
            }
          }
        }
      }
    } finally {
      signingLoopActiveRef.current = false;
      if (
        pendingQueueRef.current.size > 0 &&
        bridgeOnlineRef.current &&
        !forceOfflineRef.current &&
        mountedRef.current &&
        flushTimerRef.current === null
      ) {
        flushTimerRef.current = setTimeout(() => {
          flushTimerRef.current = null;
          void runSigningLoop();
        }, 0);
      }
    }
  }, [invalidateHealthProbes, loadSessionAndProbe]);

  const scheduleSignKey = useCallback(
    (localId: string, size: BridgeImageSize, allowNetwork: boolean) => {
      if (
        forceOfflineRef.current ||
        !bridgeOnlineRef.current ||
        !sessionRef.current?.bridge.bridgeUrl
      ) {
        return;
      }
      const key = makeCacheKey(localId, size, allowNetwork);
      if (
        inFlightGenRef.current.get(key) === generationRef.current ||
        pendingQueueRef.current.has(key)
      ) {
        return;
      }
      pendingQueueRef.current.set(key, { localId, size, allowNetwork });
      if (!signingLoopActiveRef.current && flushTimerRef.current === null) {
        flushTimerRef.current = setTimeout(() => {
          flushTimerRef.current = null;
          void runSigningLoop();
        }, 20);
      }
    },
    [runSigningLoop],
  );

  useEffect(() => {
    if (!bridgeOnline || forceOfflinePreview) return;
    // Proactively renew ONLY actively mounted Bridge URLs entering the 30s pre-expiry window,
    // and evict unmounted expired entries so navigating across albums never starves live signing.
    const interval = setInterval(() => {
      if (forceOfflineRef.current || !bridgeOnlineRef.current) return;
      const nowMs = Date.now();
      const nowSec = Math.floor(nowMs / 1000);
      for (const [key, entry] of signedCacheRef.current.entries()) {
        const consumers = activeConsumersRef.current.get(key) ?? 0;
        if (consumers <= 0) {
          if (nowSec >= entry.exp - SIGN_HARD_EXPIRY_MARGIN_SEC) {
            signedCacheRef.current.delete(key);
          }
          continue;
        }
        const failUntil = failedAssetsRef.current.get(key);
        if (failUntil !== undefined && nowMs < failUntil) continue;
        if (nowSec >= entry.exp - SIGN_SAFETY_MARGIN_SEC) {
          const parts = key.split("\0");
          const localId = parts[0];
          const size = parts[1] as BridgeImageSize | undefined;
          const allowNetwork = parts[2] === "1";
          if (localId && size) {
            scheduleSignKey(localId, size, allowNetwork);
          }
        }
      }
    }, renewalIntervalMs);
    return () => clearInterval(interval);
  }, [bridgeOnline, forceOfflinePreview, renewalIntervalMs, scheduleSignKey]);

  const getSignedBridgePath = useCallback(
    (localId: string, size: BridgeImageSize, allowNetwork = false): string | null => {
      void cacheVersion;
      if (forceOfflineRef.current) return null;
      const key = makeCacheKey(localId, size, allowNetwork);
      const entry = signedCacheRef.current.get(key);
      if (!entry) return null;
      const nowSec = Math.floor(Date.now() / 1000);
      // Stale-while-revalidate: keep returning a still-valid URL until near hard expiry so active
      // views never flash back to R2/placeholder while requestSignedBridgePath refreshes in background.
      if (nowSec >= entry.exp - SIGN_HARD_EXPIRY_MARGIN_SEC) {
        signedCacheRef.current.delete(key);
        return null;
      }
      return entry.path;
    },
    [cacheVersion],
  );

  const requestSignedBridgePath = useCallback(
    (localId: string, size: BridgeImageSize, allowNetwork = false) => {
      const key = makeCacheKey(localId, size, allowNetwork);
      const existing = signedCacheRef.current.get(key);
      const nowSec = Math.floor(Date.now() / 1000);
      if (existing && nowSec < existing.exp - SIGN_SAFETY_MARGIN_SEC) return;
      scheduleSignKey(localId, size, allowNetwork);
    },
    [scheduleSignKey],
  );

  const retainSignedBridgePath = useCallback(
    (localId: string, size: BridgeImageSize, allowNetwork = false): (() => void) => {
      const key = makeCacheKey(localId, size, allowNetwork);
      activeConsumersRef.current.set(key, (activeConsumersRef.current.get(key) ?? 0) + 1);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        const next = (activeConsumersRef.current.get(key) ?? 1) - 1;
        if (next <= 0) {
          activeConsumersRef.current.delete(key);
        } else {
          activeConsumersRef.current.set(key, next);
        }
      };
    },
    [],
  );

  const invalidateSignedBridgePath = useCallback(
    (localId: string, size: BridgeImageSize, allowNetwork = false) => {
      const key = makeCacheKey(localId, size, allowNetwork);
      signedCacheRef.current.delete(key);
      scheduleSignKey(localId, size, allowNetwork);
    },
    [scheduleSignKey],
  );

  const isBridgeAssetFailed = useCallback(
    (localId: string, size: BridgeImageSize, allowNetwork = false): boolean => {
      void cacheVersion;
      const key = makeCacheKey(localId, size, allowNetwork);
      const until = failedAssetsRef.current.get(key);
      if (until === undefined) return false;
      if (Date.now() >= until) {
        failedAssetsRef.current.delete(key);
        return false;
      }
      return true;
    },
    [cacheVersion],
  );

  const markBridgeAssetFailed = useCallback(
    (localId: string, size: BridgeImageSize, allowNetwork = false) => {
      const key = makeCacheKey(localId, size, allowNetwork);
      signedCacheRef.current.delete(key);
      failedAssetsRef.current.set(key, Date.now() + FAILED_ASSET_TTL_MS);
    },
    [],
  );

  const primeSignedBridgePaths = useCallback((entries: readonly PrimedBridgePathEntry[]) => {
    if (entries.length === 0) return;
    let updated = 0;
    const nowSec = Math.floor(Date.now() / 1000);
    for (const entry of entries) {
      if (!entry.localId || !entry.path || entry.exp <= nowSec + SIGN_HARD_EXPIRY_MARGIN_SEC) {
        continue;
      }
      const key = makeCacheKey(entry.localId, entry.size, entry.allowNetwork === true);
      const existing = signedCacheRef.current.get(key);
      if (!existing || entry.exp > existing.exp) {
        signedCacheRef.current.set(key, { path: entry.path, exp: entry.exp });
        updated += 1;
      }
    }
    if (updated > 0 && mountedRef.current) {
      setCacheVersion((v) => v + 1);
    }
  }, []);

  const fetchBridgeFeed = useCallback(
    async (
      offset: number,
      limit = 60,
      snapshotId?: string | null,
      signal?: AbortSignal,
      untilDay?: string | null,
    ): Promise<BridgeFeedResponse> => {
      const execute = async (allowRefreshRetry: boolean): Promise<BridgeFeedResponse> => {
        if (forceOfflineRef.current || !bridgeOnlineRef.current) {
          throw new Error("Mac Bridge 当前离线");
        }
        if (refreshPromiseRef.current) {
          const online = await refreshPromiseRef.current;
          if (!online || forceOfflineRef.current) {
            throw new Error("Mac Bridge 当前离线");
          }
        }
        const current = sessionRef.current;
        const bridgeUrl = current?.bridge.bridgeUrl;
        const token = current?.bridge.sessionToken;
        if (!bridgeUrl || !token) {
          throw new Error("缺少 Mac Bridge 会话凭证");
        }

        const reqGen = generationRef.current;
        const reqBridgeUrl = bridgeUrl;
        const safeOffset = Math.max(0, Math.floor(offset));
        const safeLimit = Math.min(100, Math.max(1, Math.floor(limit)));
        const qs = new URLSearchParams({
          offset: String(safeOffset),
          limit: String(safeLimit),
        });
        if (safeOffset > 0 && snapshotId) {
          qs.set("snapshot", snapshotId);
        }
        if (untilDay) {
          qs.set("untilDay", untilDay);
        }
        const res = await fetch(`${bridgeUrl.replace(/\/+$/, "")}/assets/feed?${qs.toString()}`, {
          method: "GET",
          signal,
          headers: { authorization: `Bearer ${token}` },
        });

        if (res.status === 401 && allowRefreshRetry) {
          const refreshedOnline = await loadSessionAndProbe();
          if (refreshedOnline && !forceOfflineRef.current && !signal?.aborted) {
            return execute(false);
          }
          throw new Error("Mac Bridge 会话凭证已失效，请重新连接");
        }

        if (res.status === 409) {
          const body = (await res.json().catch(() => null)) as {
            error?: { code?: string; message?: string };
          } | null;
          if (body?.error?.code === "SNAPSHOT_EXPIRED") {
            throw new BridgeFeedSnapshotExpiredError(body.error.message);
          }
        }

        if (!res.ok) {
          throw new Error(`本机全库接口返回 HTTP ${res.status}`);
        }

        const data = (await res.json()) as BridgeFeedResponse;
        const canPrimeCache =
          !signal?.aborted &&
          mountedRef.current &&
          !forceOfflineRef.current &&
          bridgeOnlineRef.current &&
          generationRef.current === reqGen &&
          sessionRef.current?.bridge.bridgeUrl === reqBridgeUrl;
        if (canPrimeCache && Array.isArray(data.items) && typeof data.signExp === "number") {
          primeSignedBridgePaths(
            data.items.map((item) => ({
              localId: item.localId,
              size: "512" as const,
              allowNetwork: false,
              path: item.signedThumbPath,
              exp: data.signExp,
            })),
          );
        }
        return data;
      };

      return execute(true);
    },
    [loadSessionAndProbe, primeSignedBridgePaths],
  );

  const callAuthenticatedBridge = useCallback(
    async <T,>(
      path: string,
      options: {
        method: "GET" | "POST";
        body?: unknown;
        signal?: AbortSignal;
        errorLabel: string;
        onSuccess?: (data: T, reqGen: number, reqBridgeUrl: string) => void;
      },
    ): Promise<T> => {
      const execute = async (allowRefreshRetry: boolean): Promise<T> => {
        if (forceOfflineRef.current || !bridgeOnlineRef.current) {
          throw new Error("Mac Bridge 当前离线");
        }
        if (refreshPromiseRef.current) {
          const online = await refreshPromiseRef.current;
          if (!online || forceOfflineRef.current) {
            throw new Error("Mac Bridge 当前离线");
          }
        }
        const current = sessionRef.current;
        const bridgeUrl = current?.bridge.bridgeUrl;
        const token = current?.bridge.sessionToken;
        if (!bridgeUrl || !token) {
          throw new Error("缺少 Mac Bridge 会话凭证");
        }

        const reqGen = generationRef.current;
        const reqBridgeUrl = bridgeUrl;
        const headers: Record<string, string> = {
          authorization: `Bearer ${token}`,
        };
        if (options.body !== undefined) {
          headers["content-type"] = "application/json";
        }
        const res = await fetch(`${bridgeUrl.replace(/\/+$/, "")}${path}`, {
          method: options.method,
          signal: options.signal,
          headers,
          body: options.body !== undefined ? JSON.stringify(options.body) : undefined,
        });

        if (res.status === 401 && allowRefreshRetry) {
          const refreshedOnline = await loadSessionAndProbe();
          if (refreshedOnline && !forceOfflineRef.current && !options.signal?.aborted) {
            return execute(false);
          }
          throw new Error("Mac Bridge 会话凭证已失效，请重新连接");
        }

        if (!res.ok) {
          const errJson = (await res.json().catch(() => null)) as {
            error?: { message?: string };
          } | null;
          throw new Error(
            errJson?.error?.message ?? `${options.errorLabel}返回 HTTP ${res.status}`,
          );
        }

        const data = (await res.json()) as T;
        if (
          options.onSuccess &&
          !options.signal?.aborted &&
          mountedRef.current &&
          !forceOfflineRef.current &&
          bridgeOnlineRef.current &&
          generationRef.current === reqGen &&
          sessionRef.current?.bridge.bridgeUrl === reqBridgeUrl
        ) {
          options.onSuccess(data, reqGen, reqBridgeUrl);
        }
        return data;
      };

      return execute(true);
    },
    [loadSessionAndProbe],
  );

  const fetchBridgeDayAssets = useCallback(
    async (dayKey: string, signal?: AbortSignal): Promise<BridgeDayAssetsResponse> => {
      return callAuthenticatedBridge<BridgeDayAssetsResponse>(
        `/assets/day/${encodeURIComponent(dayKey)}`,
        {
          method: "GET",
          signal,
          errorLabel: "本机单日照片接口",
          onSuccess: (data) => {
            if (Array.isArray(data.items) && typeof data.signExp === "number") {
              primeSignedBridgePaths(
                data.items.map((item) => ({
                  localId: item.localId,
                  size: "512" as const,
                  allowNetwork: false,
                  path: item.signedThumbPath,
                  exp: data.signExp,
                })),
              );
            }
          },
        },
      );
    },
    [callAuthenticatedBridge, primeSignedBridgePaths],
  );

  const fetchBridgeDayContext = useCallback(
    async (dayKey: string, signal?: AbortSignal): Promise<DayContextInfo> => {
      return callAuthenticatedBridge<DayContextInfo>(
        `/days/${encodeURIComponent(dayKey)}/context`,
        {
          method: "GET",
          signal,
          errorLabel: "本机单日背景信息接口",
        },
      );
    },
    [callAuthenticatedBridge],
  );

  const primeCalendarItems = useCallback(
    (data: BridgeDayCalendarResponse) => {
      if (!Array.isArray(data.items) || typeof data.signExp !== "number") return;
      const seen = new Set<string>();
      const entries: Array<{
        readonly localId: string;
        readonly size: "512";
        readonly allowNetwork: false;
        readonly path: string;
        readonly exp: number;
      }> = [];
      const pushUnique = (localId: string | undefined, path: string | undefined) => {
        if (!localId || !path || seen.has(localId)) return;
        seen.add(localId);
        entries.push({
          localId,
          size: "512",
          allowNetwork: false,
          path,
          exp: data.signExp,
        });
      };
      for (const item of data.items) {
        if (
          Array.isArray(item.previewLocalIds) &&
          Array.isArray(item.previewSignedThumbPaths) &&
          item.previewLocalIds.length > 0
        ) {
          const len = Math.min(item.previewLocalIds.length, item.previewSignedThumbPaths.length);
          for (let i = 0; i < len; i += 1) {
            pushUnique(item.previewLocalIds[i], item.previewSignedThumbPaths[i]);
          }
        }
        pushUnique(item.coverLocalId, item.coverSignedThumbPath);
      }
      primeSignedBridgePaths(entries);
    },
    [primeSignedBridgePaths],
  );

  const fetchBridgeDayCalendar = useCallback(
    async (
      offset = 0,
      limit = 60,
      around?: string | null,
      signal?: AbortSignal,
    ): Promise<BridgeDayCalendarResponse> => {
      const qs = new URLSearchParams({
        offset: String(Math.max(0, Math.floor(offset))),
        limit: String(Math.min(120, Math.max(1, Math.floor(limit)))),
      });
      if (around) {
        qs.set("around", around);
      }
      return callAuthenticatedBridge<BridgeDayCalendarResponse>(`/days/calendar?${qs.toString()}`, {
        method: "GET",
        signal,
        errorLabel: "本机日期目录接口",
        onSuccess: primeCalendarItems,
      });
    },
    [callAuthenticatedBridge, primeCalendarItems],
  );

  const fetchBridgeCalendarScope = useCallback(
    async (
      scope: { readonly year?: number; readonly month?: string },
      signal?: AbortSignal,
    ): Promise<BridgeDayCalendarResponse> => {
      const qs = new URLSearchParams();
      if (scope.month) {
        qs.set("month", scope.month);
      } else if (scope.year !== undefined) {
        qs.set("year", String(scope.year));
      }
      return callAuthenticatedBridge<BridgeDayCalendarResponse>(`/days/calendar?${qs.toString()}`, {
        method: "GET",
        signal,
        errorLabel: "本机日历视图接口",
        onSuccess: primeCalendarItems,
      });
    },
    [callAuthenticatedBridge, primeCalendarItems],
  );

  const analyzeBridgeDay = useCallback(
    async (
      dayKey: string,
      storyModel?: StoryModelId,
      signal?: AbortSignal,
    ): Promise<DayOrganizeAnalysis> => {
      return callAuthenticatedBridge<DayOrganizeAnalysis>("/organize/analyze", {
        method: "POST",
        body: { dayKey, storyModel },
        signal,
        errorLabel: "AI 单日分析接口",
      });
    },
    [callAuthenticatedBridge],
  );

  const commitBridgeDay = useCallback(
    async (
      payload: DayOrganizeBridgeCommitPayload,
      signal?: AbortSignal,
    ): Promise<DayOrganizeBridgeCommitResult> => {
      return callAuthenticatedBridge<DayOrganizeBridgeCommitResult>("/organize/commit", {
        method: "POST",
        body: payload,
        signal,
        errorLabel: "本机云端同步接口",
      });
    },
    [callAuthenticatedBridge],
  );

  const reportBridgeMediaFailure = useCallback(() => {
    const bridgeUrl = sessionRef.current?.bridge.bridgeUrl;
    if (
      !bridgeUrl ||
      !bridgeOnlineRef.current ||
      forceOfflineRef.current ||
      authRetryExhaustedRef.current
    ) {
      return;
    }
    // Never abort an in-flight /health probe or storm-probe on concurrent broken assets.
    if (healthAbortRef.current !== null) return;
    const now = Date.now();
    if (now - lastFailureReprobeAtRef.current < HEALTH_FAILURE_REPROBE_COOLDOWN_MS) return;
    lastFailureReprobeAtRef.current = now;
    void probeBridgeHealth(bridgeUrl, { background: true });
  }, [probeBridgeHealth]);

  const refreshBridgeStatus = useCallback(async () => {
    authRetryExhaustedRef.current = false;
    failedAssetsRef.current.clear();
    await loadSessionAndProbe();
  }, [loadSessionAndProbe]);

  const value = useMemo<BridgeSessionState>(
    () => ({
      session,
      sessionLoading,
      sessionError,
      sessionGeneration,
      bridgeOnline,
      bridgeProbing,
      bridgeHealth,
      forceOfflinePreview,
      setForceOfflinePreview,
      refreshBridgeStatus,
      getSignedBridgePath,
      requestSignedBridgePath,
      retainSignedBridgePath,
      invalidateSignedBridgePath,
      isBridgeAssetFailed,
      markBridgeAssetFailed,
      primeSignedBridgePaths,
      fetchBridgeFeed,
      fetchBridgeDayAssets,
      fetchBridgeDayContext,
      fetchBridgeDayCalendar,
      fetchBridgeCalendarScope,
      analyzeBridgeDay,
      commitBridgeDay,
      reportBridgeMediaFailure,
    }),
    [
      session,
      sessionLoading,
      sessionError,
      sessionGeneration,
      bridgeOnline,
      bridgeProbing,
      bridgeHealth,
      forceOfflinePreview,
      setForceOfflinePreview,
      refreshBridgeStatus,
      getSignedBridgePath,
      requestSignedBridgePath,
      retainSignedBridgePath,
      invalidateSignedBridgePath,
      isBridgeAssetFailed,
      markBridgeAssetFailed,
      primeSignedBridgePaths,
      fetchBridgeFeed,
      fetchBridgeDayAssets,
      fetchBridgeDayContext,
      fetchBridgeDayCalendar,
      fetchBridgeCalendarScope,
      analyzeBridgeDay,
      commitBridgeDay,
      reportBridgeMediaFailure,
    ],
  );

  return <BridgeSessionContext.Provider value={value}>{children}</BridgeSessionContext.Provider>;
}

export function useBridgeSession(): BridgeSessionState {
  const ctx = useContext(BridgeSessionContext);
  if (!ctx) {
    throw new Error("useBridgeSession must be used inside BridgeSessionProvider");
  }
  return ctx;
}
