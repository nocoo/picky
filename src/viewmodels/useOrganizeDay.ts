import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AlbumPhoto,
  BurstCluster,
  DayCasSnapshot,
  DayDetailResponse,
  DaySummary,
  SyncPolicy,
} from "../models/album.ts";
import { bridgeFeedAssetToAlbumPhoto } from "../models/bridge-feed.ts";
import { MAX_DELETE_JOB_BATCH_SIZE } from "../models/curation.ts";
import {
  type BridgeDayCalendarItem,
  type CloudOrganizeCommitResult,
  type DayContextInfo,
  type DayOrganizeAnalysis,
  type DayOrganizeBridgeCommitResult,
  type DayOrganizePhotoVerdict,
  type DayOrganizeSceneDraft,
  type OrganizePhotoDecision,
  type StoryModelId,
  buildInitialOrganizeDecisions,
  isOrganizePhotoProtected,
  resolveOrganizeBurstClusters,
  validateOrganizeCommitDraft,
} from "../models/organize.ts";
import { useBridgeSession } from "./BridgeSessionContext.tsx";
import { ApiError, apiFetch, isAbortError } from "./api-client.ts";
import {
  createAndExecuteProtocolV3DeleteBatch,
  inspectStoredRecovery,
  subscribeSharedRecoveryStore,
} from "./protocol-v3-delete.ts";
import { notifyDayOrganized } from "./useCloudDaysByKeys.ts";

const AUTO_START_STORAGE_KEY = "picky:organize-auto-start";
const STORY_MODEL_STORAGE_KEY = "picky:organize-story-model";
const VALID_STORY_MODELS = new Set<StoryModelId>([
  "auto/gpt-6.1-terra",
  "auto/gpt-6-luna",
  "auto/gemini-4-neon",
]);

function readStoredAutoStart(): boolean {
  try {
    if (typeof window === "undefined") return true;
    const raw = window.localStorage.getItem(AUTO_START_STORAGE_KEY);
    if (raw === "0") return false;
    return true;
  } catch {
    return true;
  }
}

function readStoredStoryModel(): StoryModelId {
  try {
    if (typeof window === "undefined") return "auto/gpt-6.1-terra";
    const raw = window.localStorage.getItem(STORY_MODEL_STORAGE_KEY);
    if (raw && VALID_STORY_MODELS.has(raw as StoryModelId)) {
      return raw as StoryModelId;
    }
    return "auto/gpt-6.1-terra";
  } catch {
    return "auto/gpt-6.1-terra";
  }
}

export type OrganizeSyncPolicyChoice = SyncPolicy;

function normalizeSyncChoice(policy: SyncPolicy | string | undefined): OrganizeSyncPolicyChoice {
  if (
    policy === "inherit" ||
    policy === "none" ||
    policy === "thumb_only" ||
    policy === "hd_preview"
  ) {
    return policy;
  }
  return "hd_preview";
}

function isDayTriageDone(summary: DaySummary | undefined): boolean {
  return Boolean(summary && summary.triageStatus === "done");
}

function toWireDayCas(cas: DayCasSnapshot) {
  if (!cas.existed) {
    return { existed: false as const };
  }
  return {
    existed: true as const,
    sync_policy: normalizeSyncChoice(cas.syncPolicy),
    triage_status: (cas.triageStatus === "done" || cas.triageStatus === "in_progress"
      ? cas.triageStatus
      : "unstarted") as "unstarted" | "in_progress" | "done",
    story_generated_at: cas.storyGeneratedAt ?? null,
    reviewed_at: cas.reviewedAt ?? null,
    story_title: cas.storyTitle ?? null,
    story_body: cas.storyBody ?? null,
    scenes_version: cas.scenesVersion ?? "",
    clusters_version: cas.clustersVersion ?? "",
    scene_count: cas.sceneCount ?? 0,
    cluster_count: cas.clusterCount ?? 0,
  };
}

interface DaysByKeysResponse {
  readonly days: Readonly<Record<string, DaySummary>>;
}

interface LoadedDaySnapshot {
  readonly dayKey: string;
  readonly daySeq: number;
  readonly libraryId: string | null;
  readonly photos: readonly AlbumPhoto[];
  readonly existingCloudDay: DaySummary | null;
  readonly cloudBurstClusters: readonly BurstCluster[];
  readonly dayCas: DayCasSnapshot;
}

interface NeighborAnchor {
  readonly forDayKey: string;
  readonly newerDayKey: string | null;
  readonly olderDayKey: string | null;
}

export interface UnconfirmedDeleteJobRecord {
  readonly jobId: number;
  readonly kind:
    | "completed_receipt_pending"
    | "cancelled_receipt_pending"
    | "abort_unconfirmed"
    | "lock_preserved"
    | "existing_receipt_pending"
    | "claim_failed";
  readonly deletedCount: number;
  readonly lockedPhotoIds: readonly string[];
  readonly message: string;
}

export interface OrganizeCommitSummary {
  readonly commitId: string;
  readonly dayKey: string;
  readonly bridge: DayOrganizeBridgeCommitResult;
  readonly cloud: CloudOrganizeCommitResult;
  readonly pendingDeleteIds: readonly string[];
  readonly lockedReceiptDeleteIds: readonly string[];
  readonly lockedDeleteJobIds: readonly number[];
  readonly unconfirmedDeleteJobs: readonly UnconfirmedDeleteJobRecord[];
  readonly bridgeSkippedProtectedIds: readonly string[];
}

function summarizeUnconfirmedJobs(jobs: readonly UnconfirmedDeleteJobRecord[]): {
  readonly lockedReceiptDeleteIds: readonly string[];
  readonly lockedDeleteJobIds: readonly number[];
} {
  const lockedIds = new Set<string>();
  const jobIds: number[] = [];
  for (const job of jobs) {
    if (!jobIds.includes(job.jobId)) {
      jobIds.push(job.jobId);
    }
    for (const id of job.lockedPhotoIds) {
      lockedIds.add(id);
    }
  }
  return {
    lockedReceiptDeleteIds: Array.from(lockedIds),
    lockedDeleteJobIds: jobIds,
  };
}

const EMPTY_PHOTOS: readonly AlbumPhoto[] = [];

export function useOrganizeDay(routeDayKey: string | undefined) {
  const {
    session,
    bridgeOnline,
    bridgeHealth,
    forceOfflinePreview,
    refreshBridgeStatus,
    fetchBridgeDayAssets,
    fetchBridgeDayContext,
    fetchBridgeDayCalendar,
    analyzeBridgeDay,
    commitBridgeDay,
  } = useBridgeSession();

  const canUseBridge = bridgeOnline && !forceOfflinePreview;
  const bridgeCanOrganize = canUseBridge && bridgeHealth?.canOrganize !== false;

  const [autoStart, setAutoStartState] = useState<boolean>(readStoredAutoStart);
  const [storyModel, setStoryModelState] = useState<StoryModelId>(readStoredStoryModel);

  const [calendarDays, setCalendarDays] = useState<readonly BridgeDayCalendarItem[]>([]);
  const [calendarCloudDays, setCalendarCloudDays] = useState<Readonly<Record<string, DaySummary>>>(
    {},
  );
  const [calendarHasMore, setCalendarHasMore] = useState(false);
  const [calendarNextOffset, setCalendarNextOffset] = useState(0);
  const [calendarLoading, setCalendarLoading] = useState(false);
  const [calendarLoadingMore, setCalendarLoadingMore] = useState(false);
  // P3-1: Bind neighbor anchors to the exact dayKey they were probed for so old anchors NEVER leak!
  const [neighborAnchor, setNeighborAnchor] = useState<NeighborAnchor | null>(null);

  const [activeDayKey, setActiveDayKey] = useState<string | null>(routeDayKey ?? null);
  const [reloadNonce, setReloadNonce] = useState(0);
  // P1-5: Atomic loaded-day snapshot prevents stale Day A photos/cloud state from leaking into Day B!
  const [loadedSnapshot, setLoadedSnapshot] = useState<LoadedDaySnapshot | null>(null);
  const loadedDayCasRef = useRef<DayCasSnapshot | null>(null);
  loadedDayCasRef.current = loadedSnapshot?.dayCas ?? null;
  const [decisionVersions, setDecisionVersions] = useState<Readonly<Record<string, number>>>({});
  const [loadingPhotos, setLoadingPhotos] = useState(false);
  const [photosError, setPhotosError] = useState<string | null>(null);
  const [cloudLoadError, setCloudLoadError] = useState<string | null>(null);

  const [analysis, setAnalysis] = useState<DayOrganizeAnalysis | null>(null);
  const [analyzingSeq, setAnalyzingSeq] = useState<number | null>(null);
  const [analyzeError, setAnalyzeError] = useState<string | null>(null);
  const [dayContext, setDayContext] = useState<DayContextInfo | null>(null);
  const [loadingDayContext, setLoadingDayContext] = useState(false);

  const [decisions, setDecisions] = useState<Record<string, OrganizePhotoDecision>>({});
  const [storyTitle, setStoryTitleState] = useState("");
  const [storyBody, setStoryBodyState] = useState("");
  const [placeSummary, setPlaceSummaryState] = useState("");
  const [keyActivities, setKeyActivitiesState] = useState<string[]>([]);
  const [moodTags, setMoodTagsState] = useState<string[]>([]);
  const [highlightIds, setHighlightIdsState] = useState<string[]>([]);
  const [storySourceModel, setStorySourceModel] = useState<string | null>(null);
  const [storySourceTier, setStorySourceTier] = useState<"standard" | "deep">("standard");
  const [scenes, setScenes] = useState<readonly DayOrganizeSceneDraft[]>([]);
  const [syncPolicy, setSyncPolicyState] = useState<OrganizeSyncPolicyChoice>("hd_preview");
  const [userEdited, setUserEdited] = useState(false);

  // P1-3 & P1-6: Sequence-bound busy states establish strict same-day operation mutex while
  // immediately unlocking any newly navigated day!
  const [daySeq, setDaySeq] = useState(0);
  const [committingSeq, setCommittingSeq] = useState<number | null>(null);
  const [deletingSeq, setDeletingSeq] = useState<number | null>(null);
  const analyzing = analyzingSeq !== null && analyzingSeq === daySeq;
  const committing = committingSeq !== null && committingSeq === daySeq;
  const deletingNow = deletingSeq !== null && deletingSeq === daySeq;
  const dayBusy = analyzing || committing || deletingNow;

  const [commitError, setCommitError] = useState<string | null>(null);
  const [commitVersionConflict, setCommitVersionConflict] = useState(false);
  const [commitResult, setCommitResult] = useState<OrganizeCommitSummary | null>(null);
  const commitResultIdRef = useRef<string | null>(null);

  const [deleteNowStatus, setDeleteNowStatus] = useState<string | null>(null);
  const [deleteNowErrorState, setDeleteNowErrorState] = useState<{
    readonly message: string;
    readonly jobId: number | null;
  } | null>(null);
  const setDeleteNowError = useCallback((message: string | null, jobId: number | null = null) => {
    setDeleteNowErrorState(message === null ? null : { message, jobId });
  }, []);

  const dayLoadAbortRef = useRef<AbortController | null>(null);
  const contextAbortRef = useRef<AbortController | null>(null);
  const analyzeAbortRef = useRef<AbortController | null>(null);
  const calendarMoreAbortRef = useRef<AbortController | null>(null);
  const calendarGenRef = useRef(0);
  const initialRouteDayKeyRef = useRef<string | undefined>(routeDayKey);
  const autoTriggeredSeqRef = useRef<number | null>(null);
  const activeDaySeqRef = useRef(0);
  const editRevisionRef = useRef(0);
  // Dedicated placeSummary & context version/priority guards (P1-3, P2-5, P2-6)
  const placeSummaryUserEditedRef = useRef(false);
  const commitPlaceLockRef = useRef<{
    readonly daySeq: number;
    readonly state: "idle" | "in_flight" | "succeeded";
  }>({ daySeq: 0, state: "idle" });
  const latestDayContextPlaceRef = useRef<{
    readonly daySeq: number;
    readonly place: string | null;
  }>({ daySeq: 0, place: null });
  const contextVersionRef = useRef(0);
  const contextSourceRef = useRef<{
    readonly daySeq: number;
    readonly source: "none" | "get" | "ai";
    readonly version: number;
  }>({ daySeq: 0, source: "none", version: 0 });

  const snapshotMatchesActive =
    loadedSnapshot !== null &&
    loadedSnapshot.dayKey === activeDayKey &&
    loadedSnapshot.daySeq === daySeq;
  const photos = snapshotMatchesActive ? loadedSnapshot.photos : EMPTY_PHOTOS;
  const existingCloudDay = snapshotMatchesActive ? loadedSnapshot.existingCloudDay : null;

  const setAutoStart = useCallback((next: boolean) => {
    setAutoStartState(next);
    try {
      window.localStorage.setItem(AUTO_START_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const setStoryModel = useCallback((next: StoryModelId) => {
    setStoryModelState(next);
    try {
      window.localStorage.setItem(STORY_MODEL_STORAGE_KEY, next);
    } catch {
      // Ignore storage errors.
    }
  }, []);

  const markUserEdited = useCallback(() => {
    editRevisionRef.current += 1;
    setUserEdited(true);
    commitResultIdRef.current = null;
    setCommitResult(null);
    setCommitError(null);
    setCommitVersionConflict(false);
  }, []);

  useEffect(() => {
    if (routeDayKey) {
      setActiveDayKey(routeDayKey);
    }
  }, [routeDayKey]);

  const hydrateCalendarCloudStatuses = useCallback(
    async (items: readonly BridgeDayCalendarItem[], signal?: AbortSignal) => {
      if (items.length === 0) return {};
      const qs = new URLSearchParams({
        keys: items
          .slice(0, 60)
          .map((d) => d.dayKey)
          .join(","),
      });
      const res = await apiFetch<DaysByKeysResponse>(`/api/days/by-keys?${qs.toString()}`, {
        signal,
      }).catch(() => ({ days: {} }));
      if (!signal?.aborted) {
        setCalendarCloudDays((prev) => ({ ...prev, ...res.days }));
      }
      return res.days;
    },
    [],
  );

  // P3-1: Load initial 60-day calendar window ONCE per Bridge session (preserves paginated pages!).
  useEffect(() => {
    calendarMoreAbortRef.current?.abort();
    const gen = calendarGenRef.current + 1;
    calendarGenRef.current = gen;

    if (!canUseBridge) {
      setCalendarLoading(false);
      setCalendarLoadingMore(false);
      return;
    }
    const controller = new AbortController();
    setCalendarLoading(true);
    void (async () => {
      try {
        const anchorKey = initialRouteDayKeyRef.current ?? null;
        const cal = await fetchBridgeDayCalendar(0, 60, anchorKey, controller.signal);
        if (controller.signal.aborted || calendarGenRef.current !== gen) return;
        setCalendarDays(cal.items);
        setCalendarHasMore(cal.hasMore);
        setCalendarNextOffset(cal.nextOffset);
        if (anchorKey) {
          setNeighborAnchor({
            forDayKey: anchorKey,
            newerDayKey: cal.newerDayKey ?? null,
            olderDayKey: cal.olderDayKey ?? null,
          });
        }
        const cloudMap = await hydrateCalendarCloudStatuses(cal.items, controller.signal);
        if (controller.signal.aborted || calendarGenRef.current !== gen) return;

        if (!initialRouteDayKeyRef.current && cal.items.length > 0) {
          // P3-2: Strictly check `triageStatus === 'done'` (NOT storyBody alone!) when picking
          // the first unorganized day!
          const firstUnorganized = cal.items.find(
            (item) => !isDayTriageDone(cloudMap[item.dayKey]),
          );
          setActiveDayKey(
            (prev) => prev ?? firstUnorganized?.dayKey ?? cal.items[0]?.dayKey ?? null,
          );
        }
      } catch (err) {
        if (isAbortError(err)) return;
      } finally {
        if (!controller.signal.aborted && calendarGenRef.current === gen) {
          setCalendarLoading(false);
        }
      }
    })();

    return () => {
      controller.abort();
      calendarMoreAbortRef.current?.abort();
    };
  }, [canUseBridge, fetchBridgeDayCalendar, hydrateCalendarCloudStatuses]);

  // P3-1: Probe neighbor anchors strictly bound to activeDayKey when outside loaded window or at tail.
  useEffect(() => {
    if (!canUseBridge || !activeDayKey) return;
    const idx = calendarDays.findIndex((d) => d.dayKey === activeDayKey);
    const needsProbe = idx === -1 || (idx === calendarDays.length - 1 && calendarHasMore);
    if (!needsProbe) return;
    if (neighborAnchor?.forDayKey === activeDayKey) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const cal = await fetchBridgeDayCalendar(0, 1, activeDayKey, controller.signal);
        if (controller.signal.aborted) return;
        setNeighborAnchor({
          forDayKey: activeDayKey,
          newerDayKey: cal.newerDayKey ?? null,
          olderDayKey: cal.olderDayKey ?? null,
        });
      } catch {
        // Non-fatal neighbor probe failure.
      }
    })();
    return () => controller.abort();
  }, [
    activeDayKey,
    calendarDays,
    calendarHasMore,
    canUseBridge,
    fetchBridgeDayCalendar,
    neighborAnchor?.forDayKey,
  ]);

  const loadMoreCalendarDays = useCallback(async () => {
    if (!canUseBridge || !calendarHasMore || calendarLoadingMore) return;
    calendarMoreAbortRef.current?.abort();
    const controller = new AbortController();
    calendarMoreAbortRef.current = controller;
    const gen = calendarGenRef.current;

    setCalendarLoadingMore(true);
    try {
      const cal = await fetchBridgeDayCalendar(
        calendarNextOffset,
        60,
        activeDayKey,
        controller.signal,
      );
      if (controller.signal.aborted || calendarGenRef.current !== gen) return;
      setCalendarDays((prev) => {
        const seen = new Set(prev.map((d) => d.dayKey));
        const appended = cal.items.filter((d) => !seen.has(d.dayKey));
        return appended.length > 0 ? [...prev, ...appended] : prev;
      });
      setCalendarHasMore(cal.hasMore);
      setCalendarNextOffset(cal.nextOffset);
      await hydrateCalendarCloudStatuses(cal.items, controller.signal);
    } catch (err) {
      if (isAbortError(err)) return;
    } finally {
      if (!controller.signal.aborted && calendarGenRef.current === gen) {
        setCalendarLoadingMore(false);
      }
    }
  }, [
    activeDayKey,
    calendarHasMore,
    calendarLoadingMore,
    calendarNextOffset,
    canUseBridge,
    fetchBridgeDayCalendar,
    hydrateCalendarCloudStatuses,
  ]);

  const runAnalysisForSnapshot = useCallback(
    async (snapshot: LoadedDaySnapshot, model: StoryModelId) => {
      if (!bridgeCanOrganize || snapshot.photos.length === 0) return;
      analyzeAbortRef.current?.abort();
      const controller = new AbortController();
      analyzeAbortRef.current = controller;

      const startEditRev = editRevisionRef.current;
      const expectedSeq = snapshot.daySeq;
      setAnalyzingSeq(expectedSeq);
      setAnalyzeError(null);
      commitResultIdRef.current = null;
      setCommitResult(null);
      setCommitError(null);
      setCommitVersionConflict(false);

      try {
        const res = await analyzeBridgeDay(snapshot.dayKey, model, controller.signal);
        if (controller.signal.aborted || activeDaySeqRef.current !== expectedSeq) return;

        // P1-5: Verify library identity did NOT change between loading photos and AI analysis!
        if (snapshot.libraryId && res.libraryId && snapshot.libraryId !== res.libraryId) {
          setAnalyzeError("分析期间本机 Apple Photos 图库已切换，请重新加载当天照片后再分析。");
          return;
        }

        setAnalysis(res);
        if (res.dayContext) {
          // AI-returned context is authoritative for this day; cancel any slower GET /context so it
          // can never overwrite fresher AI results (P1-3).
          contextAbortRef.current?.abort();
          contextAbortRef.current = null;
          contextVersionRef.current += 1;
          contextSourceRef.current = {
            daySeq: expectedSeq,
            source: "ai",
            version: contextVersionRef.current,
          };
          setDayContext(res.dayContext);
          if (res.dayContext.placeSummary) {
            latestDayContextPlaceRef.current = {
              daySeq: expectedSeq,
              place: res.dayContext.placeSummary,
            };
          }
          setLoadingDayContext(false);
        }
        if (!snapshot.libraryId && res.libraryId) {
          setLoadedSnapshot((prev) =>
            prev && prev.daySeq === expectedSeq
              ? { ...prev, libraryId: res.libraryId ?? null }
              : prev,
          );
        }

        if (editRevisionRef.current === startEditRev) {
          setDecisions(buildInitialOrganizeDecisions(snapshot.photos, res));
          setStoryTitleState(res.story.title);
          setStoryBodyState(res.story.body);
          if (!placeSummaryUserEditedRef.current) {
            const candidatePlace = res.story.placeSummary ?? res.dayContext?.placeSummary ?? null;
            if (candidatePlace) {
              setPlaceSummaryState(candidatePlace);
            }
          }
          setKeyActivitiesState([...res.story.keyActivities]);
          setMoodTagsState([...res.story.moodTags]);
          setHighlightIdsState([...res.story.highlightIds]);
          setStorySourceModel(res.story.model);
          setStorySourceTier(res.story.tier === "deep" ? "deep" : "standard");
          setScenes(res.scenes);
          setUserEdited(false);
        } else if (
          !placeSummaryUserEditedRef.current &&
          !(
            commitPlaceLockRef.current.daySeq === expectedSeq &&
            commitPlaceLockRef.current.state !== "idle"
          )
        ) {
          const candidatePlace = res.story.placeSummary ?? res.dayContext?.placeSummary ?? null;
          if (candidatePlace) {
            setPlaceSummaryState((prev) => (prev.trim().length === 0 ? candidatePlace : prev));
          }
        }
      } catch (err) {
        if (
          isAbortError(err) ||
          controller.signal.aborted ||
          activeDaySeqRef.current !== expectedSeq
        ) {
          return;
        }
        setAnalyzeError(err instanceof Error ? err.message : "AI 分析失败，请重试");
      } finally {
        setAnalyzingSeq((prev) => (prev === expectedSeq ? null : prev));
      }
    },
    [analyzeBridgeDay, bridgeCanOrganize],
  );

  // Load selected day's photos from Bridge + existing cloud story into an atomic LoadedDaySnapshot.
  useEffect(() => {
    dayLoadAbortRef.current?.abort();
    contextAbortRef.current?.abort();
    contextAbortRef.current = null;
    analyzeAbortRef.current?.abort();

    const seq = activeDaySeqRef.current + 1;
    activeDaySeqRef.current = seq;
    setDaySeq(seq);
    autoTriggeredSeqRef.current = null;
    editRevisionRef.current = 0;
    placeSummaryUserEditedRef.current = false;
    commitPlaceLockRef.current = { daySeq: seq, state: "idle" };
    latestDayContextPlaceRef.current = { daySeq: seq, place: null };
    contextSourceRef.current = { daySeq: seq, source: "none", version: 0 };

    // P1-5: Immediately clear loadedSnapshot on day switch so Day A's data can NEVER leak into Day B!
    setLoadedSnapshot(null);
    setDecisionVersions({});
    setDecisions({});
    setAnalysis(null);
    setAnalyzeError(null);
    setDayContext(null);
    setLoadingDayContext(false);
    setPlaceSummaryState("");
    commitResultIdRef.current = null;
    setCommitResult(null);
    setCommitError(null);
    setCommitVersionConflict(false);
    setDeleteNowStatus(null);
    setDeleteNowError(null);
    setCloudLoadError(null);
    setUserEdited(false);

    if (!activeDayKey) {
      setLoadingPhotos(false);
      return;
    }

    if (!canUseBridge) {
      setPhotosError(null);
      setLoadingPhotos(false);
      return;
    }

    const controller = new AbortController();
    dayLoadAbortRef.current = controller;
    const contextController = new AbortController();
    contextAbortRef.current = contextController;
    setLoadingPhotos(true);
    setPhotosError(null);

    // Fetch rich day context (GPS reverse geocoding, solar/lunar, solar term, historical weather)
    // in parallel without blocking photo grid rendering.
    const ctxReqVersion = ++contextVersionRef.current;
    setLoadingDayContext(true);
    void fetchBridgeDayContext(activeDayKey, contextController.signal)
      .then((ctx) => {
        if (contextController.signal.aborted || activeDaySeqRef.current !== seq) return;
        // P1-3: Never let a slower GET /context overwrite fresher AI context or a newer version.
        const current = contextSourceRef.current;
        if (
          current.daySeq === seq &&
          (current.source === "ai" || current.version > ctxReqVersion)
        ) {
          return;
        }
        contextSourceRef.current = { daySeq: seq, source: "get", version: ctxReqVersion };
        setDayContext(ctx);
        const resolvedPlace = ctx.placeSummary;
        if (resolvedPlace) {
          latestDayContextPlaceRef.current = { daySeq: seq, place: resolvedPlace };
        }
        // P2-5 & P2-6: Auto-fill empty placeSummary unless user edited it OR a commit is active/succeeded.
        const lockedByCommit =
          commitPlaceLockRef.current.daySeq === seq && commitPlaceLockRef.current.state !== "idle";
        if (resolvedPlace && !placeSummaryUserEditedRef.current && !lockedByCommit) {
          setPlaceSummaryState((prev) => (prev.trim().length === 0 ? resolvedPlace : prev));
        }
      })
      .catch(() => {
        // Non-fatal: day context degrades gracefully if offline or unavailable.
      })
      .finally(() => {
        if (activeDaySeqRef.current === seq && !contextController.signal.aborted) {
          setLoadingDayContext(false);
        }
      });

    void (async () => {
      try {
        const bridgePromise = fetchBridgeDayAssets(activeDayKey, controller.signal);
        const cloudPromise = apiFetch<DayDetailResponse>(
          `/api/days/${encodeURIComponent(activeDayKey)}`,
          { signal: controller.signal },
        )
          .then((detail) => ({ kind: "ok" as const, detail }))
          .catch((err: unknown) => {
            if (isAbortError(err)) throw err;
            if (err instanceof ApiError && err.status === 404) {
              return { kind: "not_found" as const };
            }
            return {
              kind: "error" as const,
              message: err instanceof Error ? err.message : "无法加载云端日期状态",
            };
          });

        const [bridgeDay, cloudState] = await Promise.all([bridgePromise, cloudPromise]);
        if (controller.signal.aborted || activeDaySeqRef.current !== seq) return;

        const mappedPhotos = bridgeDay.items.map(bridgeFeedAssetToAlbumPhoto);
        const cloudDetail = cloudState.kind === "ok" ? cloudState.detail : null;

        if (cloudState.kind === "error") {
          setCloudLoadError(cloudState.message);
        }

        const cloudDecisionById = new Map<string, AlbumPhoto>();
        const versionsMap: Record<string, number> = {};
        for (const cp of cloudDetail?.photos ?? []) {
          cloudDecisionById.set(cp.localId, cp);
          versionsMap[cp.localId] = cp.decisionVersion ?? 1;
        }
        for (const mp of mappedPhotos) {
          if (versionsMap[mp.localId] === undefined) {
            versionsMap[mp.localId] = 1;
          }
        }
        setDecisionVersions(versionsMap);

        // P2-5: Merge BOTH local and cloud protection attributes (`isFavorite`, `adjustmentsState`,
        // `canDelete`) defensively so Web-favorited photos are immediately protected!
        const hydratedPhotos: AlbumPhoto[] = mappedPhotos.map((p) => {
          const cloud = cloudDecisionById.get(p.localId);
          if (!cloud) return p;
          return {
            ...p,
            isFavorite: p.isFavorite || cloud.isFavorite === true,
            adjustmentsState:
              p.adjustmentsState !== 0 ? p.adjustmentsState : (cloud.adjustmentsState ?? 0),
            canDelete: p.canDelete && cloud.canDelete !== false,
            decision: cloud.decision,
            decidedBy: cloud.decidedBy,
            decisionVersion: cloud.decisionVersion,
            effectiveCategory: cloud.effectiveCategory ?? p.effectiveCategory,
            blurProb: cloud.blurProb,
            pflawProb: cloud.pflawProb,
            qualScore: cloud.qualScore,
            captionZh: cloud.captionZh,
          };
        });

        const cloudDay = cloudDetail?.day ?? null;
        const dayCas: DayCasSnapshot = cloudDay
          ? (cloudDay.dayCas ?? {
              existed: true,
              syncPolicy: normalizeSyncChoice(cloudDay.syncPolicy),
              triageStatus: cloudDay.triageStatus,
              storyGeneratedAt: cloudDay.storyGeneratedAt,
              reviewedAt: cloudDay.reviewedAt,
              storyTitle: cloudDay.rawStoryTitle ?? cloudDay.storyTitle,
              storyBody: cloudDay.rawStoryBody ?? cloudDay.storyBody,
              scenesVersion: "",
              clustersVersion: "",
              sceneCount: cloudDetail?.scenes.length ?? 0,
              clusterCount: cloudDetail?.burstClusters.length ?? 0,
            })
          : { existed: false };

        setLoadedSnapshot({
          dayKey: activeDayKey,
          daySeq: seq,
          libraryId: bridgeDay.libraryId ?? bridgeHealth?.libraryId ?? null,
          photos: hydratedPhotos,
          existingCloudDay: cloudDay,
          cloudBurstClusters: cloudDetail?.burstClusters ?? [],
          dayCas,
        });
        setDecisions(buildInitialOrganizeDecisions(hydratedPhotos, null));

        if (cloudDay) {
          setCalendarCloudDays((prev) => ({ ...prev, [activeDayKey]: cloudDay }));
          // P0-1: Always hydrate editor from RAW placeholder templates (`{{p:id}}`).
          setStoryTitleState(
            cloudDay.rawStoryTitle ?? cloudDay.storyTitle ?? `${activeDayKey} 的生活记录`,
          );
          setStoryBodyState(cloudDay.rawStoryBody ?? cloudDay.storyBody ?? "");
          if (!placeSummaryUserEditedRef.current) {
            setPlaceSummaryState((prev) => (cloudDay.placeSummary ? cloudDay.placeSummary : prev));
          }
          setKeyActivitiesState([...(cloudDay.rawKeyActivities ?? cloudDay.keyActivities)]);
          setMoodTagsState([...(cloudDay.rawMoodTags ?? cloudDay.moodTags)]);
          setHighlightIdsState([...(cloudDay.highlightIds ?? [])]);
          setStorySourceModel(cloudDay.storyModel ?? null);
          setStorySourceTier(cloudDay.storyTier === "deep" ? "deep" : "standard");
          setSyncPolicyState(normalizeSyncChoice(cloudDay.syncPolicy));
          setScenes(
            (cloudDetail?.scenes ?? []).map((s) => ({
              id: s.id,
              seqIndex: s.seqIndex,
              title: s.rawSceneTitle ?? s.sceneTitle ?? `场景 ${s.seqIndex + 1}`,
              timeRange: "",
              placeLabel: s.placeLabel,
              photoIds: s.photos.map((sp) => sp.localId),
              summary: s.rawStorySnippet ?? s.storySnippet ?? "",
              decisionTip: s.rawDecisionTip ?? s.decisionTip,
              startTs: s.startTs,
              endTs: s.endTs,
              centerLat: s.centerLat,
              centerLng: s.centerLng,
              coverPhotoId: s.coverPhotoId,
            })),
          );
        } else {
          setStoryTitleState(`${activeDayKey} 的生活记录`);
          setStoryBodyState("");
          setKeyActivitiesState([]);
          setMoodTagsState([]);
          setHighlightIdsState([]);
          setStorySourceModel(null);
          setStorySourceTier("standard");
          setScenes([]);
          setSyncPolicyState("hd_preview");
        }
      } catch (err) {
        if (isAbortError(err) || controller.signal.aborted || activeDaySeqRef.current !== seq) {
          return;
        }
        setLoadedSnapshot(null);
        setPhotosError(err instanceof Error ? err.message : "读取当天本机照片失败");
      } finally {
        if (activeDaySeqRef.current === seq && !controller.signal.aborted) {
          setLoadingPhotos(false);
        }
      }
    })();

    return () => {
      controller.abort();
      contextController.abort();
      analyzeAbortRef.current?.abort();
    };
  }, [
    activeDayKey,
    bridgeHealth?.libraryId,
    canUseBridge,
    fetchBridgeDayAssets,
    fetchBridgeDayContext,
    reloadNonce,
    setDeleteNowError,
  ]);

  const reloadCurrentDay = useCallback(() => {
    setReloadNonce((n) => n + 1);
  }, []);

  // P3-2: Separate `hasExistingStory` (protects edited copy from auto-overwrite) from `isTriageDone`!
  const hasExistingStory = Boolean(existingCloudDay?.storyBody);
  const isTriageDone = isDayTriageDone(existingCloudDay ?? undefined);

  // P1-5: Auto-start triggers ONLY when `loadedSnapshot` matches the current `(activeDayKey, daySeq)`!
  useEffect(() => {
    if (
      !autoStart ||
      !bridgeCanOrganize ||
      loadingPhotos ||
      cloudLoadError !== null ||
      !snapshotMatchesActive ||
      !loadedSnapshot ||
      hasExistingStory ||
      isTriageDone ||
      loadedSnapshot.photos.length === 0 ||
      dayBusy ||
      analysis !== null ||
      autoTriggeredSeqRef.current === loadedSnapshot.daySeq
    ) {
      return;
    }
    autoTriggeredSeqRef.current = loadedSnapshot.daySeq;
    void runAnalysisForSnapshot(loadedSnapshot, storyModel);
  }, [
    analysis,
    autoStart,
    bridgeCanOrganize,
    cloudLoadError,
    dayBusy,
    hasExistingStory,
    isTriageDone,
    loadedSnapshot,
    loadingPhotos,
    runAnalysisForSnapshot,
    snapshotMatchesActive,
    storyModel,
  ]);

  const startAiAnalysis = useCallback(() => {
    if (
      !bridgeCanOrganize ||
      loadingPhotos ||
      !snapshotMatchesActive ||
      !loadedSnapshot ||
      loadedSnapshot.photos.length === 0 ||
      dayBusy
    ) {
      return;
    }
    autoTriggeredSeqRef.current = loadedSnapshot.daySeq;
    void runAnalysisForSnapshot(loadedSnapshot, storyModel);
  }, [
    bridgeCanOrganize,
    dayBusy,
    loadedSnapshot,
    loadingPhotos,
    runAnalysisForSnapshot,
    snapshotMatchesActive,
    storyModel,
  ]);

  const verdictById = useMemo(() => {
    const map = new Map<string, DayOrganizePhotoVerdict>();
    for (const v of analysis?.verdicts ?? []) {
      map.set(v.localId, v);
    }
    return map;
  }, [analysis]);

  const burstClusters = useMemo(
    () =>
      resolveOrganizeBurstClusters(
        photos,
        analysis,
        snapshotMatchesActive ? loadedSnapshot?.cloudBurstClusters : undefined,
      ),
    [analysis, loadedSnapshot?.cloudBurstClusters, photos, snapshotMatchesActive],
  );

  const togglePhotoDecision = useCallback(
    (localId: string) => {
      if (dayBusy || !snapshotMatchesActive) return;
      const photo = photos.find((p) => p.localId === localId);
      if (!photo) return;
      const verdict = verdictById.get(localId);
      if (isOrganizePhotoProtected(photo, verdict)) return;
      setDecisions((prev) => {
        const current = prev[localId] ?? "keep";
        if (current === "protected") return prev;
        const next: OrganizePhotoDecision = current === "stage_delete" ? "keep" : "stage_delete";
        return { ...prev, [localId]: next };
      });
      markUserEdited();
    },
    [dayBusy, markUserEdited, photos, snapshotMatchesActive, verdictById],
  );

  const setPhotoDecision = useCallback(
    (localId: string, target: "keep" | "stage_delete") => {
      if (dayBusy || !snapshotMatchesActive) return;
      const photo = photos.find((p) => p.localId === localId);
      if (!photo) return;
      const verdict = verdictById.get(localId);
      if (isOrganizePhotoProtected(photo, verdict)) return;
      const current = decisions[localId] ?? "keep";
      if (current === "protected" || current === target) return;
      setDecisions((prev) => {
        const prevDec = prev[localId] ?? "keep";
        if (prevDec === "protected" || prevDec === target) return prev;
        return { ...prev, [localId]: target };
      });
      markUserEdited();
    },
    [dayBusy, decisions, markUserEdited, photos, snapshotMatchesActive, verdictById],
  );

  const applyAiRecommendations = useCallback(() => {
    if (dayBusy || !snapshotMatchesActive) return;
    setDecisions(buildInitialOrganizeDecisions(photos, analysis));
    editRevisionRef.current += 1;
    setUserEdited(false);
    commitResultIdRef.current = null;
    setCommitResult(null);
    setCommitError(null);
  }, [analysis, dayBusy, photos, snapshotMatchesActive]);

  const keepAllPhotos = useCallback(() => {
    if (dayBusy || !snapshotMatchesActive) return;
    setDecisions((prev) => {
      const next: Record<string, OrganizePhotoDecision> = {};
      for (const photo of photos) {
        const verdict = verdictById.get(photo.localId);
        next[photo.localId] = isOrganizePhotoProtected(photo, verdict)
          ? "protected"
          : prev[photo.localId] === "protected"
            ? "protected"
            : "keep";
      }
      return next;
    });
    markUserEdited();
  }, [dayBusy, markUserEdited, photos, snapshotMatchesActive, verdictById]);

  const applyBurstAction = useCallback(
    (clusterId: string, mode: "keep_winner" | "keep_all" | "delete_all") => {
      if (dayBusy || !snapshotMatchesActive) return;
      const cluster = burstClusters.find((c) => c.id === clusterId);
      if (!cluster) return;
      const photoById = new Map(photos.map((p) => [p.localId, p]));
      const winnerId = cluster.winnerPhotoId ?? cluster.photoIds[0] ?? null;
      setDecisions((prev) => {
        const next = { ...prev };
        for (const id of cluster.photoIds) {
          const photo = photoById.get(id);
          if (!photo) continue;
          const verdict = verdictById.get(id);
          if (isOrganizePhotoProtected(photo, verdict) || prev[id] === "protected") {
            next[id] = "protected";
            continue;
          }
          if (mode === "keep_all") {
            next[id] = "keep";
          } else if (mode === "delete_all") {
            next[id] = "stage_delete";
          } else {
            next[id] = id === winnerId ? "keep" : "stage_delete";
          }
        }
        return next;
      });
      markUserEdited();
    },
    [burstClusters, dayBusy, markUserEdited, photos, snapshotMatchesActive, verdictById],
  );

  const applyBurstKeepWinner = useCallback(
    (clusterId: string) => applyBurstAction(clusterId, "keep_winner"),
    [applyBurstAction],
  );
  const applyBurstKeepAll = useCallback(
    (clusterId: string) => applyBurstAction(clusterId, "keep_all"),
    [applyBurstAction],
  );
  const applyBurstDeleteAll = useCallback(
    (clusterId: string) => applyBurstAction(clusterId, "delete_all"),
    [applyBurstAction],
  );

  const summaryCounts = useMemo(() => {
    let keepCount = 0;
    let deleteCount = 0;
    let protectedCount = 0;
    let rescuedCount = 0;
    for (const photo of photos) {
      const dec = decisions[photo.localId] ?? "keep";
      const aiRec = verdictById.get(photo.localId)?.recommendedAction;
      if (dec === "protected") {
        protectedCount += 1;
      } else if (dec === "stage_delete") {
        deleteCount += 1;
      } else {
        keepCount += 1;
        if (aiRec === "delete") rescuedCount += 1;
      }
    }
    return {
      total: photos.length,
      keepCount,
      deleteCount,
      protectedCount,
      rescuedCount,
    };
  }, [decisions, photos, verdictById]);

  const commitDay = useCallback(async () => {
    if (
      !snapshotMatchesActive ||
      !loadedSnapshot ||
      loadedSnapshot.photos.length === 0 ||
      !bridgeCanOrganize ||
      cloudLoadError !== null ||
      loadingPhotos ||
      dayBusy
    ) {
      return;
    }

    const commitDayKey = loadedSnapshot.dayKey;
    const commitSeq = loadedSnapshot.daySeq;
    const snapPhotos = loadedSnapshot.photos;

    const keepIds: string[] = [];
    const deleteIds: string[] = [];
    const decisionList: Array<{
      photo_id: string;
      decision: "keep" | "stage_delete";
      expected_version: number;
    }> = [];

    for (const photo of snapPhotos) {
      const dec = decisions[photo.localId] ?? "keep";
      const verdict = verdictById.get(photo.localId);
      const expectedVersion = decisionVersions[photo.localId] ?? 1;
      if (dec === "stage_delete" && !isOrganizePhotoProtected(photo, verdict)) {
        deleteIds.push(photo.localId);
        decisionList.push({
          photo_id: photo.localId,
          decision: "stage_delete",
          expected_version: expectedVersion,
        });
      } else {
        keepIds.push(photo.localId);
        if (dec !== "protected") {
          decisionList.push({
            photo_id: photo.localId,
            decision: "keep",
            expected_version: expectedVersion,
          });
        }
      }
    }

    const trimmedTitle = storyTitle.trim() || `${commitDayKey} 的生活记录`;
    const trimmedBody =
      storyBody.trim() ||
      `${commitDayKey} 共记录 ${snapPhotos.length} 张照片，已完成整理并同步云端。`;
    const trimmedPlace = placeSummary.trim() || null;
    const keepSet = new Set(keepIds);
    const validHighlights = highlightIds.filter((id) => keepSet.has(id)).slice(0, 12);
    const finalHighlights = validHighlights.length > 0 ? validHighlights : keepIds.slice(0, 6);

    const reconcileScenes = analysis?.scenesComplete === true;
    const reconcileClusters = analysis?.clustersComplete === true;

    const preflightError = validateOrganizeCommitDraft({
      totalPhotos: snapPhotos.length,
      decisionCount: decisionList.length,
      storyTitle: trimmedTitle,
      storyBody: trimmedBody,
      placeSummary: trimmedPlace,
      keyActivities,
      moodTags,
      highlightIds: finalHighlights,
      reconcileScenes,
      scenes: reconcileScenes ? scenes : [],
      reconcileClusters,
      clusters: reconcileClusters ? (analysis?.clusters ?? []) : [],
    });
    if (preflightError) {
      setCommitError(preflightError);
      return;
    }

    setCommittingSeq(commitSeq);
    commitPlaceLockRef.current = { daySeq: commitSeq, state: "in_flight" };
    setCommitError(null);
    setCommitVersionConflict(false);
    setDeleteNowStatus(null);
    setDeleteNowError(null);

    try {
      const effectiveModel =
        storySourceModel ?? loadedSnapshot.existingCloudDay?.storyModel ?? null;
      const effectiveTier: "standard" | "deep" = storySourceModel
        ? storySourceTier
        : loadedSnapshot.existingCloudDay?.storyTier === "deep"
          ? "deep"
          : "standard";

      // Step 1: Pure zero-D1-write Bridge prepare uploads new R2 objects under unique nonce keys,
      // checks live PhotoKit protection, and returns signed prepareProof + seedPhotos + aiAnalysis + stagedMedia!
      const bridgeRes = await commitBridgeDay({
        dayKey: commitDayKey,
        expectedLibraryId: loadedSnapshot.libraryId ?? bridgeHealth?.libraryId ?? null,
        keepIds,
        deleteIds,
        syncPolicy,
        story: {
          title: trimmedTitle,
          body: trimmedBody,
          placeSummary: trimmedPlace,
          keyActivities,
          moodTags,
          highlightIds: finalHighlights,
          model: effectiveModel ?? storyModel,
          tier: effectiveTier,
        },
        scenes: reconcileScenes ? scenes : [],
        verdicts: analysis?.verdicts ?? [],
        clusters: reconcileClusters ? (analysis?.clusters ?? []) : [],
        reconcileScenes,
        reconcileClusters,
        triageModel: analysis?.triageModel ?? null,
        analyzedAt: analysis?.analyzedAt ?? null,
      });

      const validAssetIds = new Set(snapPhotos.map((p) => p.localId));
      // P2-3: Immediately exclude Bridge-reported newly protected photos from both Worker decisions
      // and cluster recommended_keep derivation so Worker never receives a delete request for them!
      const bridgeSkippedSet = new Set(bridgeRes.skippedProtectedIds ?? []);
      const finalDecisionList = decisionList.filter((d) => !bridgeSkippedSet.has(d.photo_id));
      const effectiveDeleteSet = new Set(deleteIds.filter((id) => !bridgeSkippedSet.has(id)));

      // P1-1 & P2-4: Coalesce ALL Swift-omitted optionals (`?? null`) and require ZERO dropped
      // scene/cluster members before authorizing destructive reconcile!
      let allSceneMembersValid = true;
      const wireScenes = reconcileScenes
        ? scenes
            .map((s, idx) => {
              const uniqueInput = Array.from(new Set(s.photoIds));
              const validIds = uniqueInput.filter((id) => validAssetIds.has(id));
              if (validIds.length === 0 || validIds.length !== uniqueInput.length) {
                allSceneMembersValid = false;
                return null;
              }
              return {
                id: s.id,
                seq_index: idx,
                start_ts: s.startTs,
                end_ts: Math.max(s.startTs, s.endTs),
                center_lat: s.centerLat ?? null,
                center_lng: s.centerLng ?? null,
                place_label: s.placeLabel ?? null,
                scene_title: s.title,
                story_snippet: s.summary,
                decision_tip: s.decisionTip ?? null,
                cover_photo_id:
                  s.coverPhotoId && validIds.includes(s.coverPhotoId)
                    ? s.coverPhotoId
                    : (validIds[0] ?? null),
                photo_ids: validIds,
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
        : [];

      let allClusterMembersValid = true;
      const wireClusters = reconcileClusters
        ? (analysis?.clusters ?? [])
            .map((c) => {
              const uniqueInput = Array.from(new Set(c.photoIds));
              const validIds = uniqueInput.filter((id) => validAssetIds.has(id));
              if (validIds.length < 2 || validIds.length !== uniqueInput.length) {
                allClusterMembersValid = false;
                return null;
              }
              const members = validIds.map((pid, rankIdx) => {
                const v = verdictById.get(pid);
                return {
                  photo_id: pid,
                  rank_order: rankIdx + 1,
                  choice_prob: v?.stage2ChoiceProb ?? null,
                  rank_score: v?.stage2Rank ?? null,
                  sharp_score: v?.stage2Sharp ?? null,
                  expr_score: v?.stage2Expr ?? null,
                  redundant_prob: v?.stage2RedundantProb ?? null,
                  recommended_keep: effectiveDeleteSet.has(pid) ? 0 : 1,
                };
              });
              return {
                id: c.id,
                kind: c.kind,
                start_ts: c.startTs,
                span_sec: Math.max(0, c.spanSec),
                distinct_multi: c.distinctMulti ?? null,
                recommended_keep_count: members.filter((m) => m.recommended_keep === 1).length,
                winner_photo_id:
                  c.winnerPhotoId && validIds.includes(c.winnerPhotoId)
                    ? c.winnerPhotoId
                    : (validIds[0] ?? null),
                winner_confidence: c.winnerConfidence ?? null,
                stage2_model: c.stage2Model ?? analysis?.triageModel ?? null,
                members,
              };
            })
            .filter((x): x is NonNullable<typeof x> => x !== null)
        : [];

      const effectiveReconcileScenes =
        reconcileScenes && allSceneMembersValid && wireScenes.length === scenes.length;
      const effectiveReconcileClusters =
        reconcileClusters &&
        allClusterMembersValid &&
        wireClusters.length === (analysis?.clusters.length ?? 0);

      // Step 2: Single atomic CAS-gated Worker publish commits seed_photos, ai_analysis, decisions,
      // staged_media, scenes, burst_clusters, sync_policy, story, and FTS5 ALL together!
      const cloudRes = await apiFetch<CloudOrganizeCommitResult>(
        `/api/days/${encodeURIComponent(commitDayKey)}/organize-commit`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            story_title: trimmedTitle,
            story_body: trimmedBody,
            place_summary: trimmedPlace,
            key_activities: keyActivities,
            mood_tags: moodTags,
            highlight_ids: finalHighlights,
            story_model: effectiveModel,
            story_tier: effectiveTier,
            sync_policy: syncPolicy,
            library_id: bridgeRes.libraryId || loadedSnapshot.libraryId || null,
            expected_day_cas: toWireDayCas(loadedSnapshot.dayCas),
            prepare_proof: bridgeRes.prepareProof
              ? {
                  prepare_id: bridgeRes.prepareProof.prepareId,
                  device_id: bridgeRes.prepareProof.deviceId,
                  library_id: bridgeRes.prepareProof.libraryId,
                  exp: bridgeRes.prepareProof.exp,
                  sig: bridgeRes.prepareProof.sig,
                }
              : undefined,
            seed_photos: (bridgeRes.seedPhotos ?? []).map((sp) => ({
              local_id: sp.localId,
              asset_hash: sp.assetHash,
              filename: sp.filename,
              uti: sp.uti ?? null,
              orig_bytes: sp.origBytes ?? null,
              creation_ts: sp.creationTs,
              capture_tz_offset: sp.captureTzOffset,
              day_key: sp.dayKey,
              month_day: sp.monthDay,
              pixel_width: sp.pixelWidth,
              pixel_height: sp.pixelHeight,
              is_live_photo: sp.isLivePhoto,
              is_screenshot: sp.isScreenshot,
              is_favorite: sp.isFavorite,
              adjustments_state: sp.adjustmentsState,
              burst_id: sp.burstId ?? null,
              can_delete: sp.canDelete,
              lat: sp.lat ?? null,
              lng: sp.lng ?? null,
              synced_at: sp.syncedAt,
            })),
            ai_analysis: (bridgeRes.aiAnalysis ?? []).map((ai) => ({
              photo_id: ai.photoId,
              triage_model: ai.triageModel,
              triage_prompt_ver: ai.triagePromptVer,
              effective_category: ai.effectiveCategory,
              category_probs_json: ai.categoryProbsJson,
              blur_prob: ai.blurProb,
              pflaw_prob: ai.pflawProb ?? null,
              qual_score: ai.qualScore,
              triage_at: ai.triageAt,
            })),
            decisions: finalDecisionList,
            staged_media: (bridgeRes.stagedMedia ?? []).map((sm) => ({
              photo_id: sm.photoId,
              thumb_key: sm.thumbKey ?? null,
              preview_key: sm.previewKey ?? null,
              preserve_thumb: sm.preserveThumb,
              preserve_preview: sm.preservePreview,
            })),
            reconcile_scenes: effectiveReconcileScenes,
            scenes: effectiveReconcileScenes ? wireScenes : [],
            reconcile_clusters: effectiveReconcileClusters,
            clusters: effectiveReconcileClusters ? wireClusters : [],
          }),
        },
      );

      notifyDayOrganized(commitDayKey);

      if (activeDaySeqRef.current !== commitSeq) return;

      // P2-1: Prefer server-authoritative post-commit `decisionVersions` map so protection-reconciled
      // and explicitly decided photos NEVER drift from D1 CAS versions!
      setDecisionVersions((prev) => {
        const next = { ...prev };
        if (cloudRes.decisionVersions) {
          for (const [id, ver] of Object.entries(cloudRes.decisionVersions)) {
            next[id] = ver;
          }
        } else {
          for (const id of [...cloudRes.appliedKeepIds, ...cloudRes.appliedDeleteIds]) {
            next[id] = (next[id] ?? 1) + 1;
          }
        }
        return next;
      });
      const allNewlyProtected = new Set([
        ...(bridgeRes.skippedProtectedIds ?? []),
        ...cloudRes.skippedProtectedIds,
      ]);
      if (allNewlyProtected.size > 0) {
        setDecisions((prev) => {
          const next = { ...prev };
          for (const id of allNewlyProtected) {
            next[id] = "protected";
          }
          return next;
        });
      }

      const newCommitId = crypto.randomUUID();
      commitResultIdRef.current = newCommitId;
      setCommitResult({
        commitId: newCommitId,
        dayKey: commitDayKey,
        bridge: bridgeRes,
        cloud: cloudRes,
        pendingDeleteIds: cloudRes.appliedDeleteIds.filter((id) => !allNewlyProtected.has(id)),
        lockedReceiptDeleteIds: [],
        lockedDeleteJobIds: [],
        unconfirmedDeleteJobs: [],
        bridgeSkippedProtectedIds: bridgeRes.skippedProtectedIds ?? [],
      });
      setUserEdited(false);

      const nextDayCas: DayCasSnapshot = cloudRes.dayCas ?? {
        existed: true,
        syncPolicy,
        triageStatus: cloudRes.triageStatus,
        storyGeneratedAt: Math.floor(Date.now() / 1000),
        reviewedAt: cloudRes.triageStatus === "done" ? Math.floor(Date.now() / 1000) : null,
        storyTitle: trimmedTitle,
        storyBody: trimmedBody,
        scenesVersion: "",
        clustersVersion: "",
        sceneCount: effectiveReconcileScenes ? wireScenes.length : 0,
        clusterCount: effectiveReconcileClusters ? wireClusters.length : 0,
      };

      const updatedSummary: DaySummary = {
        dayKey: commitDayKey,
        monthDay: commitDayKey.slice(5),
        photoCount: snapPhotos.length,
        pendingCurationCount: cloudRes.pendingCurationCount,
        syncPolicy,
        placeSummary: trimmedPlace,
        cities: loadedSnapshot.existingCloudDay?.cities ?? [],
        storyTitle: trimmedTitle,
        storyBody: trimmedBody,
        rawStoryTitle: trimmedTitle,
        rawStoryBody: trimmedBody,
        keyActivities,
        moodTags,
        rawKeyActivities: keyActivities,
        rawMoodTags: moodTags,
        highlightIds: finalHighlights,
        storyModel: effectiveModel,
        storyTier: effectiveTier,
        storyGeneratedAt: nextDayCas.existed ? nextDayCas.storyGeneratedAt : null,
        triageStatus: cloudRes.triageStatus,
        reviewedAt: nextDayCas.existed ? nextDayCas.reviewedAt : null,
        highlights: loadedSnapshot.existingCloudDay?.highlights ?? [],
        dayCas: nextDayCas,
      };

      // P2-5: Also persist newly discovered protection onto `loadedSnapshot.photos` so clicking
      // "恢复 AI 推荐" or re-deriving decisions NEVER reverts those protected photos to stage_delete!
      setLoadedSnapshot((prev) =>
        prev && prev.daySeq === commitSeq
          ? {
              ...prev,
              photos:
                allNewlyProtected.size > 0
                  ? prev.photos.map((p) =>
                      allNewlyProtected.has(p.localId) ? { ...p, decision: "protected" } : p,
                    )
                  : prev.photos,
              existingCloudDay: updatedSummary,
              dayCas: nextDayCas,
            }
          : prev,
      );
      commitPlaceLockRef.current = { daySeq: commitSeq, state: "succeeded" };
      setCalendarCloudDays((prev) => ({ ...prev, [commitDayKey]: updatedSummary }));
    } catch (err) {
      if (activeDaySeqRef.current !== commitSeq) return;
      // P2-5: Release commit lock on failure and recover any GPS place that arrived during the failed commit!
      commitPlaceLockRef.current = { daySeq: commitSeq, state: "idle" };
      if (
        !placeSummaryUserEditedRef.current &&
        latestDayContextPlaceRef.current.daySeq === commitSeq &&
        latestDayContextPlaceRef.current.place
      ) {
        const recoveredPlace = latestDayContextPlaceRef.current.place;
        setPlaceSummaryState((prev) => (prev.trim().length === 0 ? recoveredPlace : prev));
      }
      if (err instanceof ApiError && err.status === 409 && err.code === "VERSION_CONFLICT") {
        setCommitVersionConflict(true);
      }
      setCommitError(err instanceof Error ? err.message : "同步云端失败，请重试");
    } finally {
      setCommittingSeq((prev) => (prev === commitSeq ? null : prev));
    }
  }, [
    analysis,
    bridgeCanOrganize,
    bridgeHealth?.libraryId,
    cloudLoadError,
    commitBridgeDay,
    dayBusy,
    decisionVersions,
    decisions,
    highlightIds,
    keyActivities,
    loadedSnapshot,
    loadingPhotos,
    moodTags,
    placeSummary,
    scenes,
    setDeleteNowError,
    snapshotMatchesActive,
    storyBody,
    storyModel,
    storySourceModel,
    storySourceTier,
    storyTitle,
    syncPolicy,
    verdictById,
  ]);

  // P1-1, P1-3, P1-5, P1-6, P2-5: Shared Protocol v3 delete executor locked by same-day mutex and
  // bound to the exact `(daySeq, commitId)`!
  const executeStagedDeletesNow = useCallback(async () => {
    if (!commitResult || commitResult.pendingDeleteIds.length === 0 || dayBusy) return;
    const bridgeUrl = session?.bridge.bridgeUrl;
    const sessionToken = session?.bridge.sessionToken;
    const deviceId = session?.bridge.deviceId;
    const canDeleteLocally = Boolean(
      canUseBridge &&
      bridgeUrl &&
      sessionToken &&
      deviceId &&
      bridgeHealth?.deviceId === deviceId &&
      (bridgeHealth?.deleteProtocolVersion ?? 0) >= 3 &&
      bridgeHealth?.canConsumeGrant === true &&
      bridgeHealth?.authorizationStatus === "authorized",
    );
    if (!canDeleteLocally || !bridgeUrl || !sessionToken || !deviceId) {
      setDeleteNowError(
        "本机 Mac Bridge 未就绪（需在线、v0.4.0+ 且授予完整照片权限），请前往「待删队列」统一提交。",
      );
      return;
    }

    const opSeq = activeDaySeqRef.current;
    const opCommitId = commitResult.commitId;
    const opDayKey = commitResult.dayKey;
    const batchIds = commitResult.pendingDeleteIds.slice(0, MAX_DELETE_JOB_BATCH_SIZE);
    setDeletingSeq(opSeq);
    setDeleteNowError(null);
    setDeleteNowStatus(null);

    // P1-1 & P2-1: Worker `/claim` enforces `protectedIds ⊆ photoIds`, so photos released during
    // `/claim` (newly protected, kept elsewhere, deleted, or moved day) are absent from BOTH
    // `photoIds` and `protectedIds`. Refresh ONLY the released members' authoritative state &
    // CAS versions — NEVER silently advance `decisionVersions` of non-released photos or overwrite
    // `dayCas` editorial/policy/watermark fields when concurrent edits occurred!
    const syncCloudReleasedPhotoStates = async (
      releasedIds: readonly string[],
    ): Promise<boolean> => {
      if (releasedIds.length === 0) return true;
      try {
        const detail = await apiFetch<DayDetailResponse>(
          `/api/days/${encodeURIComponent(opDayKey)}`,
        );
        if (activeDaySeqRef.current !== opSeq) return true;

        const releasedSet = new Set(releasedIds);
        const cloudById = new Map<string, AlbumPhoto>();
        for (const cp of detail.photos) {
          cloudById.set(cp.localId, cp);
        }

        // P2-1: `GET /api/days/:dayKey` filters `day_key = ? AND asset_status != 'deleted'`, so
        // any released member absent from `detail.photos` (or marked deleted / moved day) is no
        // longer an active member of `opDayKey` and MUST be evicted from snapshot, decisions, and
        // highlights so subsequent commits never carry dead references!
        const removedFromDayIds = new Set<string>();
        const decisionUpdates: Record<string, OrganizePhotoDecision> = {};
        const releasedVersionUpdates: Record<string, number> = {};
        for (const id of releasedSet) {
          const cloud = cloudById.get(id);
          if (!cloud || cloud.assetStatus === "deleted" || cloud.dayKey !== opDayKey) {
            removedFromDayIds.add(id);
            continue;
          }
          if (cloud.decisionVersion !== undefined) {
            releasedVersionUpdates[id] = cloud.decisionVersion;
          }
          if (isOrganizePhotoProtected(cloud)) {
            decisionUpdates[id] = "protected";
          } else if (cloud.decision === "stage_delete") {
            decisionUpdates[id] = "stage_delete";
          } else {
            decisionUpdates[id] = "keep";
          }
        }

        // P1-1: Advance `decisionVersions` STRICTLY for released members whose decisions were
        // synced above (and prune evicted IDs); NEVER silently bump non-released photos!
        if (removedFromDayIds.size > 0 || Object.keys(releasedVersionUpdates).length > 0) {
          setDecisionVersions((prev) => {
            const next: Record<string, number> = Object.fromEntries(
              Object.entries(prev).filter(([id]) => !removedFromDayIds.has(id)),
            );
            for (const [id, ver] of Object.entries(releasedVersionUpdates)) {
              next[id] = ver;
            }
            return next;
          });
        }

        if (removedFromDayIds.size > 0 || Object.keys(decisionUpdates).length > 0) {
          setDecisions((prev) => {
            const next: Record<string, OrganizePhotoDecision> = Object.fromEntries(
              Object.entries(prev).filter(([id]) => !removedFromDayIds.has(id)),
            );
            for (const [id, dec] of Object.entries(decisionUpdates)) {
              next[id] = dec;
            }
            return next;
          });
        }
        if (removedFromDayIds.size > 0) {
          setHighlightIdsState((prev) => prev.filter((id) => !removedFromDayIds.has(id)));
        }

        const isSameDayEditorialAndPolicy = (
          prevCas: DayCasSnapshot,
          incomingCas: DayCasSnapshot,
        ): boolean =>
          prevCas.existed &&
          incomingCas.existed &&
          prevCas.syncPolicy === incomingCas.syncPolicy &&
          (prevCas.storyGeneratedAt ?? null) === (incomingCas.storyGeneratedAt ?? null) &&
          (prevCas.storyTitle ?? null) === (incomingCas.storyTitle ?? null) &&
          (prevCas.storyBody ?? null) === (incomingCas.storyBody ?? null) &&
          (prevCas.scenesVersion ?? "") === (incomingCas.scenesVersion ?? "") &&
          (prevCas.clustersVersion ?? "") === (incomingCas.clustersVersion ?? "") &&
          (prevCas.sceneCount ?? 0) === (incomingCas.sceneCount ?? 0) &&
          (prevCas.clusterCount ?? 0) === (incomingCas.clusterCount ?? 0);

        const incomingCas = detail.day?.dayCas;
        const currentCas = loadedDayCasRef.current;
        const detectedConcurrentDayEdit = Boolean(
          currentCas?.existed &&
          incomingCas?.existed &&
          !isSameDayEditorialAndPolicy(currentCas, incomingCas),
        );

        setLoadedSnapshot((prev) => {
          if (!prev || prev.daySeq !== opSeq) return prev;
          const nextPhotos = prev.photos
            .filter((p) => !removedFromDayIds.has(p.localId))
            .map((p) => {
              if (!releasedSet.has(p.localId)) return p;
              const cloud = cloudById.get(p.localId);
              if (!cloud) return p;
              const nextProtected = isOrganizePhotoProtected(cloud);
              return {
                ...p,
                isFavorite: cloud.isFavorite === true,
                adjustmentsState: cloud.adjustmentsState ?? 0,
                canDelete: cloud.canDelete !== false,
                effectiveCategory: cloud.effectiveCategory ?? p.effectiveCategory,
                decision: nextProtected ? "protected" : cloud.decision,
                decidedBy: cloud.decidedBy,
                decisionVersion: cloud.decisionVersion ?? p.decisionVersion,
              };
            });

          // P1-1: Only advance `triageStatus`/`reviewedAt` on `dayCas` when editorial, policy,
          // and scene/cluster watermarks are UNCHANGED! If another tab/device edited story,
          // syncPolicy, scenes, or clusters concurrently, preserve old `prev.dayCas` (so Worker
          // rejects stale overwrite with 409) and flag `commitVersionConflict`!
          const nextDayCas =
            prev.dayCas.existed &&
            incomingCas?.existed &&
            isSameDayEditorialAndPolicy(prev.dayCas, incomingCas)
              ? {
                  ...prev.dayCas,
                  triageStatus: incomingCas.triageStatus,
                  reviewedAt: incomingCas.reviewedAt,
                }
              : prev.dayCas;

          return {
            ...prev,
            photos: nextPhotos,
            dayCas: nextDayCas,
          };
        });
        if (detectedConcurrentDayEdit) {
          setCommitVersionConflict(true);
          setCommitError(
            "检测到其他页面已修改当日故事、同步策略或场景/连拍信息，请点击刷新最新状态后再提交",
          );
        }
        return true;
      } catch {
        return false;
      }
    };

    try {
      const result = await createAndExecuteProtocolV3DeleteBatch(batchIds, {
        bridgeUrl,
        sessionToken,
        deviceId,
        refreshBridgeStatus,
      });
      if (activeDaySeqRef.current !== opSeq || commitResultIdRef.current !== opCommitId) return;

      const batchSet = new Set(batchIds);
      const untriedIds = commitResult.pendingDeleteIds.filter((id) => !batchSet.has(id));

      const applyClaimProtection = (protectedIds: readonly string[]) => {
        if (protectedIds.length === 0) return;
        const protSet = new Set(protectedIds);
        setDecisions((prev) => {
          const next = { ...prev };
          for (const id of protSet) {
            next[id] = "protected";
          }
          return next;
        });
        setLoadedSnapshot((prev) =>
          prev && prev.daySeq === opSeq
            ? {
                ...prev,
                photos: prev.photos.map((p) =>
                  protSet.has(p.localId) ? { ...p, decision: "protected" } : p,
                ),
              }
            : prev,
        );
      };

      const recordUnconfirmedJob = (
        record: UnconfirmedDeleteJobRecord,
        nextPendingIds: readonly string[],
      ) => {
        setCommitResult((prev) => {
          if (!prev || prev.commitId !== opCommitId) return prev;
          const nextJobs = [
            ...prev.unconfirmedDeleteJobs.filter((j) => j.jobId !== record.jobId),
            record,
          ];
          const derived = summarizeUnconfirmedJobs(nextJobs);
          return {
            ...prev,
            pendingDeleteIds: nextPendingIds,
            unconfirmedDeleteJobs: nextJobs,
            lockedReceiptDeleteIds: derived.lockedReceiptDeleteIds,
            lockedDeleteJobIds: derived.lockedDeleteJobIds,
          };
        });
      };

      if (result.kind === "empty_delete_set") {
        // Server auto-cancelled the job because every member became protected or non-stage_delete;
        // refresh authoritative cloud decisions & CAS versions for all released members!
        const synced = await syncCloudReleasedPhotoStates(batchIds);
        if (activeDaySeqRef.current !== opSeq || commitResultIdRef.current !== opCommitId) return;
        setCommitResult((prev) =>
          prev && prev.commitId === opCommitId ? { ...prev, pendingDeleteIds: untriedIds } : prev,
        );
        const refreshSuffix = synced ? "" : "（云端状态刷新失败，再次提交前请先手动刷新页面）";
        setDeleteNowStatus(
          `任务 #${result.jobId} 内的 ${batchIds.length} 张照片均已受保护或不再待删，云端已自动取消该任务并释放锁定${
            untriedIds.length > 0 ? `；剩余 ${untriedIds.length} 张可继续提交` : ""
          }${refreshSuffix}`,
        );
        return;
      }

      if (result.kind === "completed") {
        applyClaimProtection(result.protectedPhotoIds);
        const claimedSet = new Set(result.claimedPhotoIds);
        const deletedSet = new Set(result.deletedIds);
        // P2-1: Strictly derive skipped members from Worker's authoritative `claimedPhotoIds`
        // (NEVER from raw `batchIds`), and sync cloud state for `batchIds - claimedPhotoIds`!
        const skippedInBatchIds = result.claimedPhotoIds.filter((id) => !deletedSet.has(id));
        const claimReleasedIds = batchIds.filter((id) => !claimedSet.has(id));
        const outcome = result.receiptOutcome;
        const receiptFinalized = outcome.kind === "synced" || outcome.kind === "already_finalized";

        const nextPendingIds = receiptFinalized
          ? [...skippedInBatchIds, ...untriedIds]
          : untriedIds;

        if (deletedSet.size > 0) {
          setLoadedSnapshot((prev) =>
            prev && prev.daySeq === opSeq
              ? { ...prev, photos: prev.photos.filter((p) => !deletedSet.has(p.localId)) }
              : prev,
          );
          setDecisions((prev) =>
            Object.fromEntries(Object.entries(prev).filter(([id]) => !deletedSet.has(id))),
          );
          setHighlightIdsState((prev) => prev.filter((id) => !deletedSet.has(id)));
        }

        const releasedSynced = await syncCloudReleasedPhotoStates(claimReleasedIds);
        if (activeDaySeqRef.current !== opSeq || commitResultIdRef.current !== opCommitId) return;
        const refreshNote =
          claimReleasedIds.length > 0 && !releasedSynced
            ? "（部分认领释放照片状态未能自动刷新，再次提交前请手动刷新）"
            : "";

        // P3-1 & P2-1: Re-check shared recovery AFTER awaiting `syncCloudReleasedPhotoStates`.
        // ONLY treat as externally resolved when storage was read cleanly and confirmed `absent`!
        // Storage read errors or corrupted entries (`unavailable`) MUST fail closed!
        const resolvedExternally =
          !receiptFinalized && inspectStoredRecovery(result.jobId).status === "absent";

        if (receiptFinalized || resolvedExternally) {
          const effectivePendingIds = [...skippedInBatchIds, ...untriedIds];
          setCommitResult((prev) =>
            prev && prev.commitId === opCommitId
              ? { ...prev, pendingDeleteIds: effectivePendingIds }
              : prev,
          );
          const parts = [
            `已通过 Protocol v3 将 ${result.deletedIds.length} 张照片移入 Apple Photos「最近删除」（30 天内可恢复）`,
          ];
          if (resolvedExternally) {
            parts.push(`任务 #${result.jobId} 的云端回执已由其他页面同步完成`);
          }
          if (claimReleasedIds.length > 0) {
            parts.push(`认领阶段自动释放 ${claimReleasedIds.length} 张已受保护/变更照片`);
          }
          if (skippedInBatchIds.length > 0) {
            parts.push(`本机跳过 ${skippedInBatchIds.length} 张（已保留在待删队列）`);
          }
          if (effectivePendingIds.length > 0) {
            parts.push(`剩余 ${effectivePendingIds.length} 张可继续分批提交或前往「待删队列」`);
          }
          setDeleteNowStatus(`${parts.join("；")}${refreshNote}`);
        } else {
          // P2-2: ALWAYS record unconfirmed job in `unconfirmedDeleteJobs` EVEN when
          // `skippedInBatchIds.length === 0`, so job ID & recovery link survive subsequent batches!
          recordUnconfirmedJob(
            {
              jobId: result.jobId,
              kind: "completed_receipt_pending",
              deletedCount: result.deletedIds.length,
              lockedPhotoIds: skippedInBatchIds,
              message: outcome.message,
            },
            nextPendingIds,
          );
          const storageHint = outcome.persisted
            ? "签名回执已保存在本地存储，前往「待删队列」可一键补传"
            : "浏览器本地存储不可用，签名回执已暂存在当前标签页内存中，请勿关闭页面并立即前往「待删队列」补传";
          const lockedHint =
            skippedInBatchIds.length > 0
              ? `；本批跳过的 ${skippedInBatchIds.length} 张照片仍锁定在任务 #${result.jobId} 中，回执补传后自动解锁`
              : "";
          setDeleteNowError(
            `Apple Photos 已移入最近删除（任务 #${result.jobId}，${result.deletedIds.length} 张），但云端回执同步失败（${outcome.message}）；${storageHint}${lockedHint}${refreshNote}`,
            result.jobId,
          );
        }
      } else if (result.kind === "cancelled_on_bridge") {
        applyClaimProtection(result.protectedPhotoIds);
        const claimedSet = new Set(result.claimedPhotoIds);
        const claimReleasedIds = batchIds.filter((id) => !claimedSet.has(id));
        await syncCloudReleasedPhotoStates(claimReleasedIds);
        if (activeDaySeqRef.current !== opSeq || commitResultIdRef.current !== opCommitId) return;

        const outcome = result.receiptOutcome;
        const resolvedExternally =
          outcome.kind !== "synced" &&
          outcome.kind !== "already_finalized" &&
          inspectStoredRecovery(result.jobId).status === "absent";
        if (
          outcome.kind === "synced" ||
          outcome.kind === "already_finalized" ||
          resolvedExternally
        ) {
          setCommitResult((prev) =>
            prev && prev.commitId === opCommitId
              ? { ...prev, pendingDeleteIds: [...result.claimedPhotoIds, ...untriedIds] }
              : prev,
          );
          setDeleteNowError(
            resolvedExternally
              ? `本机删除未执行，任务 #${result.jobId} 的解锁回执已由其他页面同步完成`
              : `本机删除已取消，照片已安全释放（${result.message}）`,
          );
        } else {
          recordUnconfirmedJob(
            {
              jobId: result.jobId,
              kind: "cancelled_receipt_pending",
              deletedCount: 0,
              lockedPhotoIds: result.claimedPhotoIds,
              message: outcome.message,
            },
            untriedIds,
          );
          const storageHint = outcome.persisted
            ? "解锁回执已保存在本地存储，请前往「待删队列」重试同步回执"
            : "浏览器本地存储不可用，解锁回执已暂存在当前标签页内存中，请勿关闭页面并立即前往「待删队列」补传";
          setDeleteNowError(
            `本机删除未执行，但云端解锁回执同步失败（任务 #${result.jobId}，${outcome.message}）；本批 ${result.claimedPhotoIds.length} 张已隔离避免冲突，${storageHint}`,
            result.jobId,
          );
        }
      } else if (result.kind === "aborted_unexecuted") {
        applyClaimProtection(result.protectedPhotoIds);
        const claimedSet = new Set(result.claimedPhotoIds);
        const claimReleasedIds = batchIds.filter((id) => !claimedSet.has(id));
        await syncCloudReleasedPhotoStates(claimReleasedIds);
        if (activeDaySeqRef.current !== opSeq || commitResultIdRef.current !== opCommitId) return;

        const resolvedExternally =
          result.abortStatus !== "aborted" &&
          inspectStoredRecovery(result.jobId).status === "absent";
        if (result.abortStatus === "aborted" || resolvedExternally) {
          setCommitResult((prev) =>
            prev && prev.commitId === opCommitId
              ? { ...prev, pendingDeleteIds: [...result.claimedPhotoIds, ...untriedIds] }
              : prev,
          );
          setDeleteNowError(
            resolvedExternally
              ? `本机删除未执行，任务 #${result.jobId} 已由其他页面完成释放`
              : `本机删除未执行，照片已安全释放（${result.message}）`,
          );
        } else {
          recordUnconfirmedJob(
            {
              jobId: result.jobId,
              kind: "abort_unconfirmed",
              deletedCount: 0,
              lockedPhotoIds: result.claimedPhotoIds,
              message: result.message,
            },
            untriedIds,
          );
          setDeleteNowError(
            `本机删除未执行（任务 #${result.jobId}，${result.message}），任务锁定已保留并隔离本批 ${result.claimedPhotoIds.length} 张照片，请前往「待删队列」核验或对账`,
            result.jobId,
          );
        }
      } else if (result.kind === "existing_receipt_pending") {
        if (inspectStoredRecovery(result.jobId).status !== "absent") {
          recordUnconfirmedJob(
            {
              jobId: result.jobId,
              kind: "existing_receipt_pending",
              deletedCount: 0,
              lockedPhotoIds: batchIds,
              message: "检测到该删除任务已有待同步签名回执",
            },
            untriedIds,
          );
          setDeleteNowError(
            `检测到删除任务 #${result.jobId} 已有待同步签名回执，已隔离本批 ${batchIds.length} 张照片，请前往「待删队列」一键补传。`,
            result.jobId,
          );
        } else {
          setDeleteNowStatus(`删除任务 #${result.jobId} 的待同步回执已由其他页面完成同步`);
        }
      } else if (result.kind === "lock_preserved") {
        applyClaimProtection(result.protectedPhotoIds);
        const claimedSet = new Set(result.claimedPhotoIds);
        const claimReleasedIds = batchIds.filter((id) => !claimedSet.has(id));
        await syncCloudReleasedPhotoStates(claimReleasedIds);
        if (activeDaySeqRef.current !== opSeq || commitResultIdRef.current !== opCommitId) return;

        if (inspectStoredRecovery(result.jobId).status !== "absent") {
          recordUnconfirmedJob(
            {
              jobId: result.jobId,
              kind: "lock_preserved",
              deletedCount: 0,
              lockedPhotoIds: result.claimedPhotoIds,
              message: result.message,
            },
            untriedIds,
          );
          setDeleteNowError(
            `${result.message}（任务 #${result.jobId}，已隔离本批 ${result.claimedPhotoIds.length} 张避免冲突）`,
            result.jobId,
          );
        } else {
          setCommitResult((prev) =>
            prev && prev.commitId === opCommitId ? { ...prev, pendingDeleteIds: untriedIds } : prev,
          );
          setDeleteNowStatus(`删除任务 #${result.jobId} 已由其他页面完成对账解锁`);
        }
      } else {
        // `claim_failed` (job was already created queued in D1, non-EMPTY_DELETE_SET failure)
        if (inspectStoredRecovery(result.jobId).status !== "absent") {
          recordUnconfirmedJob(
            {
              jobId: result.jobId,
              kind: "claim_failed",
              deletedCount: 0,
              lockedPhotoIds: batchIds,
              message: result.message,
            },
            untriedIds,
          );
          setDeleteNowError(
            `${result.message}（任务 #${result.jobId}，已隔离本批 ${batchIds.length} 张避免冲突）`,
            result.jobId,
          );
        } else {
          setDeleteNowStatus(`删除任务 #${result.jobId} 已由其他页面处理`);
        }
      }
    } catch (err) {
      if (activeDaySeqRef.current !== opSeq) return;
      setDeleteNowError(
        err instanceof Error ? err.message : "提交本机删除失败，待删照片仍保留在待删队列中。",
      );
    } finally {
      setDeletingSeq((prev) => (prev === opSeq ? null : prev));
    }
  }, [
    bridgeHealth,
    canUseBridge,
    commitResult,
    dayBusy,
    refreshBridgeStatus,
    session,
    setDeleteNowError,
  ]);

  const activeCalendarIndex = useMemo(
    () => (activeDayKey ? calendarDays.findIndex((d) => d.dayKey === activeDayKey) : -1),
    [activeDayKey, calendarDays],
  );
  // P3-1: Only consult neighborAnchor when `forDayKey === activeDayKey`, and NEVER fall back to
  // an anchor when we already know we are at index 0 (newest day of the entire library!).
  const matchedAnchor =
    neighborAnchor && neighborAnchor.forDayKey === activeDayKey ? neighborAnchor : null;
  const newerDayKey =
    activeCalendarIndex === 0
      ? null
      : activeCalendarIndex > 0
        ? (calendarDays[activeCalendarIndex - 1]?.dayKey ?? null)
        : (matchedAnchor?.newerDayKey ?? null);
  const olderDayKey =
    activeCalendarIndex >= 0 && activeCalendarIndex < calendarDays.length - 1
      ? (calendarDays[activeCalendarIndex + 1]?.dayKey ?? null)
      : activeCalendarIndex === calendarDays.length - 1 && !calendarHasMore
        ? null
        : (matchedAnchor?.olderDayKey ?? null);

  // P3-2: Strictly check `triageStatus === 'done'` (NOT storyBody alone!) and never return an
  // already-known-done olderDayKey!
  const nextUnorganizedDayKey = useMemo(() => {
    if (calendarDays.length === 0 || activeCalendarIndex === -1) {
      if (olderDayKey && !isDayTriageDone(calendarCloudDays[olderDayKey])) {
        return olderDayKey;
      }
      return null;
    }
    const afterCurrent = calendarDays.slice(activeCalendarIndex + 1);
    const candidate = afterCurrent.find(
      (d) => d.dayKey !== activeDayKey && !isDayTriageDone(calendarCloudDays[d.dayKey]),
    );
    if (candidate) return candidate.dayKey;
    if (olderDayKey && !isDayTriageDone(calendarCloudDays[olderDayKey])) {
      return olderDayKey;
    }
    const earlierInWindow = calendarDays.find(
      (d) => d.dayKey !== activeDayKey && !isDayTriageDone(calendarCloudDays[d.dayKey]),
    );
    return earlierInWindow?.dayKey ?? null;
  }, [activeCalendarIndex, activeDayKey, calendarCloudDays, calendarDays, olderDayKey]);

  // P2-2, P3-1, & P2-1: Automatically prune resolved unconfirmed delete jobs AND clear job-scoped
  // `deleteNowError` ONLY when `inspectStoredRecovery(jobId).status === "absent"` (storage read
  // errors or corrupted entries return `"unavailable"` and fail closed!).
  useEffect(() => {
    const reconcileRecovery = () => {
      setCommitResult((prev) => {
        if (!prev || prev.unconfirmedDeleteJobs.length === 0) return prev;
        const remaining = prev.unconfirmedDeleteJobs.filter(
          (j) => inspectStoredRecovery(j.jobId).status !== "absent",
        );
        if (remaining.length === prev.unconfirmedDeleteJobs.length) return prev;
        const derived = summarizeUnconfirmedJobs(remaining);
        return {
          ...prev,
          unconfirmedDeleteJobs: remaining,
          lockedReceiptDeleteIds: derived.lockedReceiptDeleteIds,
          lockedDeleteJobIds: derived.lockedDeleteJobIds,
        };
      });
      setDeleteNowErrorState((prev) =>
        prev && prev.jobId !== null && inspectStoredRecovery(prev.jobId).status === "absent"
          ? null
          : prev,
      );
    };
    const unsubscribe = subscribeSharedRecoveryStore(reconcileRecovery);
    if (typeof window !== "undefined") {
      window.addEventListener("storage", reconcileRecovery);
    }
    return () => {
      unsubscribe();
      if (typeof window !== "undefined") {
        window.removeEventListener("storage", reconcileRecovery);
      }
    };
  }, []);

  return {
    canUseBridge,
    bridgeCanOrganize,
    autoStart,
    setAutoStart,
    storyModel,
    setStoryModel,
    calendarDays,
    calendarCloudDays,
    calendarHasMore,
    calendarLoading,
    calendarLoadingMore,
    loadMoreCalendarDays,
    activeDayKey,
    newerDayKey,
    olderDayKey,
    nextUnorganizedDayKey,
    photos,
    existingCloudDay,
    hasExistingStory,
    isTriageDone,
    loadingPhotos,
    photosError,
    cloudLoadError,
    reloadCurrentDay,
    analysis,
    analyzing,
    analyzeError,
    startAiAnalysis,
    dayContext,
    loadingDayContext,
    burstClusters,
    decisions,
    verdictById,
    togglePhotoDecision,
    setPhotoDecision,
    applyBurstKeepWinner,
    applyBurstKeepAll,
    applyBurstDeleteAll,
    applyAiRecommendations,
    keepAllPhotos,
    summaryCounts,
    storyTitle,
    setStoryTitle: (val: string) => {
      if (dayBusy) return;
      setStoryTitleState(val);
      markUserEdited();
    },
    storyBody,
    setStoryBody: (val: string) => {
      if (dayBusy) return;
      setStoryBodyState(val);
      markUserEdited();
    },
    placeSummary,
    setPlaceSummary: (val: string) => {
      if (dayBusy) return;
      placeSummaryUserEditedRef.current = true;
      setPlaceSummaryState(val);
      markUserEdited();
    },
    keyActivities,
    setKeyActivities: (val: string[]) => {
      if (dayBusy) return;
      setKeyActivitiesState(val);
      markUserEdited();
    },
    moodTags,
    setMoodTags: (val: string[]) => {
      if (dayBusy) return;
      setMoodTagsState(val);
      markUserEdited();
    },
    scenes,
    syncPolicy,
    setSyncPolicy: (val: OrganizeSyncPolicyChoice) => {
      if (dayBusy) return;
      setSyncPolicyState(val);
      markUserEdited();
    },
    userEdited,
    dayBusy,
    committing,
    commitError,
    commitVersionConflict,
    commitResult,
    commitDay,
    deletingNow,
    deleteNowStatus,
    deleteNowError: deleteNowErrorState?.message ?? null,
    executeStagedDeletesNow,
  };
}
