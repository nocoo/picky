import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  LayerCard,
  SegmentControl,
  Spinner,
  Switch,
} from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import {
  BookOpen,
  Calendar,
  ChevronLeft,
  ChevronRight,
  Heart,
  MapPin,
  RefreshCw,
  WandSparkles,
  X,
} from "@nocoo/basalt/icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { InfiniteScrollSentinel } from "../components/InfiniteScrollSentinel.tsx";
import { MasonryGrid, MasonryPhotoCard } from "../components/MasonryPhotoCard.tsx";
import { MasonryPhotoSkeletonGrid } from "../components/PageSkeletons.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import {
  type AlbumPhoto,
  type DaySummary,
  formatCategoryLabel,
  formatDayHeading,
  formatSyncPolicyLabel,
  formatTimeOfDay,
  syncPolicyTone,
} from "../models/album.ts";
import { isValidDayKeyString } from "../models/calendar.ts";
import { photoMasonryWeight } from "../models/masonry.ts";
import type { DesiredMediaSize } from "../models/media-router.ts";
import { type PhotoDayGroup, groupPhotosByDay } from "../models/organize.ts";
import { useBridgeSession } from "../viewmodels/BridgeSessionContext.tsx";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { useBridgePhotoFeed } from "../viewmodels/useBridgePhotoFeed.ts";
import { type CloudDayLookupStatus, useCloudDaysByKeys } from "../viewmodels/useCloudDaysByKeys.ts";
import { useMemoriesTimeline } from "../viewmodels/useMemoriesTimeline.ts";

const GROUP_BY_DAY_STORAGE_KEY = "picky:photos-group-by-day";

function readStoredGroupByDay(): boolean {
  try {
    if (typeof window === "undefined") return true;
    const raw = window.localStorage.getItem(GROUP_BY_DAY_STORAGE_KEY);
    if (raw === "0") return false;
    return true;
  } catch {
    return true;
  }
}

function DayDividerStoryStrip({
  group,
  cloudDay,
  cloudStatus,
  onRetryCloudDay,
  bridgeOnline,
}: {
  readonly group: PhotoDayGroup;
  readonly cloudDay: DaySummary | undefined;
  readonly cloudStatus: CloudDayLookupStatus | undefined;
  readonly onRetryCloudDay: () => void;
  readonly bridgeOnline: boolean;
}) {
  const hasStory = Boolean(
    cloudDay && (cloudDay.storyTitle || cloudDay.storyBody || cloudDay.triageStatus === "done"),
  );
  const photoCountLabel =
    cloudDay && cloudDay.photoCount > group.photos.length
      ? `${group.photos.length} / ${cloudDay.photoCount} 张`
      : `${group.photos.length} 张`;

  return (
    <div className="space-y-basalt-space-lg">
      <div className="flex flex-wrap items-center justify-between gap-x-basalt-layout-sm gap-y-basalt-space-md">
        <div className="flex min-w-0 flex-wrap items-center gap-x-basalt-space-lg gap-y-basalt-space-sm">
          <h2 className="font-basalt-display text-basalt-lg font-semibold tracking-tight text-basalt-foreground">
            {group.heading}
          </h2>
          <span className="font-mono text-basalt-xs tabular-nums text-basalt-muted-foreground">
            {photoCountLabel}
          </span>
          {cloudDay?.placeSummary ? (
            <span className="inline-flex items-center gap-1 text-basalt-xs text-basalt-muted-foreground">
              <MapPin aria-hidden="true" className="size-3.5 shrink-0" />
              <span className="max-w-48 truncate">{cloudDay.placeSummary}</span>
            </span>
          ) : null}
          {cloudDay ? (
            <Badge tone={syncPolicyTone(cloudDay.syncPolicy)} variant="soft">
              {formatSyncPolicyLabel(cloudDay.syncPolicy)}
            </Badge>
          ) : null}
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-basalt-space-md">
          {cloudDay ? (
            <Button asChild size="sm" variant="ghost">
              <Link to={`/day/${group.dayKey}`}>
                <BookOpen aria-hidden="true" className="mr-1.5 size-3.5" />
                单日剧场
              </Link>
            </Button>
          ) : null}
          <Button asChild size="sm" variant={hasStory ? "secondary" : "default"}>
            <Link to={`/organize/${group.dayKey}`}>
              <WandSparkles aria-hidden="true" className="mr-1.5 size-3.5" />
              {hasStory ? "编辑故事" : "AI 整理"}
            </Link>
          </Button>
        </div>
      </div>

      {hasStory && cloudDay ? (
        <LayerCard
          padding="sm"
          className="flex flex-col gap-basalt-space-md sm:flex-row sm:items-start sm:justify-between"
        >
          <div className="min-w-0 flex-1 space-y-basalt-space-sm">
            <div className="flex flex-wrap items-center gap-basalt-space-md">
              <Link
                to={`/day/${group.dayKey}`}
                className="text-basalt-base font-semibold text-basalt-foreground transition-colors hover:text-basalt-primary"
              >
                {cloudDay.storyTitle ?? group.dayKey}
              </Link>
              {cloudDay.triageStatus === "done" ? (
                <Badge tone="success" variant="soft">
                  已整理
                </Badge>
              ) : null}
              {cloudDay.keyActivities.slice(0, 3).map((act) => (
                <Badge key={act} tone="neutral" variant="soft">
                  {act}
                </Badge>
              ))}
              {cloudDay.moodTags.slice(0, 2).map((mood) => (
                <Badge key={mood} tone="info" variant="soft">
                  {mood}
                </Badge>
              ))}
            </div>
            {cloudDay.storyBody ? (
              <p className="line-clamp-2 text-basalt-sm leading-basalt-relaxed text-basalt-muted-foreground">
                {cloudDay.storyBody}
              </p>
            ) : null}
          </div>
        </LayerCard>
      ) : cloudStatus === "error" ? (
        <div className="flex flex-wrap items-center justify-between gap-basalt-space-lg rounded-basalt-md border border-dashed border-basalt-danger/50 bg-basalt-danger/5 px-basalt-card py-basalt-space-md">
          <span className="text-basalt-xs text-basalt-danger">云端状态查询失败</span>
          <Button size="sm" variant="ghost" onClick={onRetryCloudDay}>
            重试
          </Button>
        </div>
      ) : cloudStatus === "loading" ? (
        <div className="flex items-center gap-basalt-space-md rounded-basalt-md border border-dashed border-basalt-border/60 bg-basalt-muted/20 px-basalt-card py-basalt-space-md text-basalt-xs text-basalt-muted-foreground">
          <Spinner size="sm" />
          <span>加载中</span>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-basalt-space-lg rounded-basalt-md border border-dashed border-basalt-border/80 bg-basalt-muted/25 px-basalt-card py-basalt-space-md">
          <span className="inline-flex items-center gap-1.5 text-basalt-xs text-basalt-muted-foreground">
            <WandSparkles aria-hidden="true" className="size-3.5" />
            {bridgeOnline ? "未整理" : "未归档"}
          </span>
          <Link
            to={`/organize/${group.dayKey}`}
            className="text-basalt-xs font-medium text-basalt-primary hover:underline"
          >
            去整理 →
          </Link>
        </div>
      )}
    </div>
  );
}

export function PhotosView() {
  const compact = useCompactViewport();
  const [searchParams, setSearchParams] = useSearchParams();
  const rawDayParam = searchParams.get("day");
  const anchorDay = isValidDayKeyString(rawDayParam) ? rawDayParam : null;

  const { bridgeOnline, forceOfflinePreview } = useBridgeSession();
  const [groupByDay, setGroupByDay] = useState<boolean>(readStoredGroupByDay);
  const effectiveGroupByDay = anchorDay !== null ? true : groupByDay;

  // P3-3: Keep lightbox photoId & desiredSize in ONE atomic state so navigating next/prev
  // resets resolution to HD in the exact same render (zero extra original-resolution fetch!).
  const [lightboxState, setLightboxState] = useState<{
    readonly photoId: string;
    readonly size: DesiredMediaSize;
  } | null>(null);
  const lightboxPhotoId = lightboxState?.photoId ?? null;
  const lightboxSize: DesiredMediaSize = lightboxState?.size ?? "hd";

  const bridgeFeed = useBridgePhotoFeed({ enabled: true, untilDay: anchorDay });
  const cloudFallback = useMemoriesTimeline({ untilDay: anchorDay });

  const clearAnchorDay = useCallback(() => {
    const next = new URLSearchParams(searchParams);
    next.delete("day");
    setSearchParams(next, { replace: false });
  }, [searchParams, setSearchParams]);

  const toggleGroupByDay = useCallback((next: boolean) => {
    setGroupByDay(next);
    try {
      window.localStorage.setItem(GROUP_BY_DAY_STORAGE_KEY, next ? "1" : "0");
    } catch {
      // Ignore storage quota / private mode errors.
    }
  }, []);

  const activePhotos: readonly AlbumPhoto[] = useMemo(() => {
    if (bridgeFeed.active) return bridgeFeed.photos;
    return cloudFallback.days.flatMap((day) => day.highlights);
  }, [bridgeFeed.active, bridgeFeed.photos, cloudFallback.days]);

  const cloudAnchorDay = useMemo(
    () => (anchorDay ? (cloudFallback.days.find((d) => d.dayKey === anchorDay) ?? null) : null),
    [anchorDay, cloudFallback.days],
  );

  const dayGroups: readonly (PhotoDayGroup & { readonly isCloudOnly?: boolean })[] = useMemo(() => {
    const base = groupPhotosByDay(activePhotos);
    if (
      bridgeFeed.active &&
      anchorDay &&
      !base.some((g) => g.dayKey === anchorDay) &&
      cloudAnchorDay &&
      cloudAnchorDay.highlights.length > 0
    ) {
      return [
        {
          dayKey: anchorDay,
          heading: formatDayHeading(anchorDay),
          photos: cloudAnchorDay.highlights,
          isCloudOnly: true,
        },
        ...base,
      ];
    }
    return base;
  }, [activePhotos, anchorDay, bridgeFeed.active, cloudAnchorDay]);

  const visibleBridgeDayKeys = useMemo(
    () => dayGroups.filter((g) => !g.isCloudOnly).map((g) => g.dayKey),
    [dayGroups],
  );

  // Hydrate cloud story cards for EVERY day currently present in the local Apple Photos waterfall.
  const {
    daysByKey: cloudDaysByKey,
    statusByKey: cloudStatusByKey,
    refreshKeys: refreshCloudDays,
  } = useCloudDaysByKeys(bridgeFeed.active ? visibleBridgeDayKeys : []);

  // Merge offline timeline days (and any cloud-only anchor day) into one uniform lookup map.
  const mergedDaysByKey = useMemo(() => {
    if (bridgeFeed.active) {
      if (cloudAnchorDay && !cloudDaysByKey[cloudAnchorDay.dayKey]) {
        return { ...cloudDaysByKey, [cloudAnchorDay.dayKey]: cloudAnchorDay };
      }
      return cloudDaysByKey;
    }
    const map: Record<string, DaySummary> = {};
    for (const day of cloudFallback.days) {
      map[day.dayKey] = day;
    }
    return map;
  }, [bridgeFeed.active, cloudAnchorDay, cloudDaysByKey, cloudFallback.days]);

  const pendingAdvanceIndexRef = useRef<number | null>(null);

  // Close the full-library lightbox cleanly whenever Bridge goes offline, switches library,
  // completes a snapshot reset/refresh, or the full-library feed becomes inactive.
  useEffect(() => {
    setLightboxState(null);
    pendingAdvanceIndexRef.current = null;
  }, [bridgeFeed.active, bridgeFeed.bridgeIdentity, bridgeFeed.resetGeneration]);

  const lightboxIndex = useMemo(
    () =>
      bridgeFeed.active && lightboxPhotoId
        ? bridgeFeed.photos.findIndex((p) => p.localId === lightboxPhotoId)
        : -1,
    [bridgeFeed.active, bridgeFeed.photos, lightboxPhotoId],
  );
  const lightboxPhoto = lightboxIndex >= 0 ? bridgeFeed.photos[lightboxIndex] : null;

  useEffect(() => {
    if (lightboxPhotoId !== null && lightboxIndex < 0) {
      setLightboxState(null);
      pendingAdvanceIndexRef.current = null;
    }
  }, [lightboxIndex, lightboxPhotoId]);

  const bridgeLoadMore = bridgeFeed.loadMore;

  useEffect(() => {
    if (
      lightboxIndex >= 0 &&
      bridgeFeed.hasMore &&
      !bridgeFeed.loadingMore &&
      !bridgeFeed.error &&
      lightboxIndex >= bridgeFeed.photos.length - 6
    ) {
      bridgeLoadMore();
    }
  }, [
    bridgeFeed.error,
    bridgeFeed.hasMore,
    bridgeFeed.loadingMore,
    bridgeFeed.photos.length,
    bridgeLoadMore,
    lightboxIndex,
  ]);

  useEffect(() => {
    const pendingIdx = pendingAdvanceIndexRef.current;
    if (pendingIdx === null) return;
    if (lightboxIndex < 0) {
      pendingAdvanceIndexRef.current = null;
      return;
    }
    if (bridgeFeed.photos.length > pendingIdx + 1) {
      const next = bridgeFeed.photos[pendingIdx + 1];
      pendingAdvanceIndexRef.current = null;
      if (next) setLightboxState({ photoId: next.localId, size: "hd" });
    } else if (!bridgeFeed.loading && !bridgeFeed.loadingMore) {
      pendingAdvanceIndexRef.current = null;
    }
  }, [
    bridgeFeed.error,
    bridgeFeed.hasMore,
    bridgeFeed.loading,
    bridgeFeed.loadingMore,
    bridgeFeed.photos,
    lightboxIndex,
  ]);

  const advanceLightboxPrev = useCallback(() => {
    if (lightboxIndex <= 0) return;
    pendingAdvanceIndexRef.current = null;
    const prev = bridgeFeed.photos[lightboxIndex - 1];
    if (prev) setLightboxState({ photoId: prev.localId, size: "hd" });
  }, [bridgeFeed.photos, lightboxIndex]);

  const advanceLightboxNext = useCallback(() => {
    if (lightboxIndex < 0) return;
    const immediateNext = bridgeFeed.photos[lightboxIndex + 1];
    if (immediateNext) {
      pendingAdvanceIndexRef.current = null;
      setLightboxState({ photoId: immediateNext.localId, size: "hd" });
      return;
    }
    if (bridgeFeed.hasMore) {
      pendingAdvanceIndexRef.current = lightboxIndex;
      if (bridgeFeed.error) {
        bridgeFeed.retryLoadMore();
      } else {
        bridgeFeed.loadMore();
      }
    }
  }, [bridgeFeed, lightboxIndex]);

  useEffect(() => {
    if (lightboxIndex < 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing) return;
      const target = e.target;
      if (
        target instanceof HTMLElement &&
        (target.isContentEditable ||
          target.closest(
            'input, textarea, select, [role="radiogroup"], [role="slider"], [role="tablist"]',
          ) !== null)
      ) {
        return;
      }
      if (e.key === "ArrowLeft" && lightboxIndex > 0) {
        e.preventDefault();
        advanceLightboxPrev();
      } else if (e.key === "ArrowRight") {
        e.preventDefault();
        advanceLightboxNext();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [advanceLightboxNext, advanceLightboxPrev, lightboxIndex]);

  const bridgeHasAnchorDay = useMemo(
    () =>
      Boolean(
        bridgeFeed.active && anchorDay && bridgeFeed.photos.some((p) => p.dayKey === anchorDay),
      ),
    [anchorDay, bridgeFeed.active, bridgeFeed.photos],
  );

  const handleRefreshAll = () => {
    if (bridgeFeed.active) {
      bridgeFeed.refresh();
      refreshCloudDays();
      if (anchorDay) {
        cloudFallback.refresh();
      }
    } else {
      cloudFallback.refresh();
    }
  };

  const renderPhotoCard = useCallback(
    (photo: AlbumPhoto, showDateInMeta: boolean, isCloudOnlyGroup = false) => {
      const useBridgeLightbox = bridgeFeed.active && !isCloudOnlyGroup;
      const badges = photo.isFavorite ? (
        <Badge tone="danger" variant="soft">
          <Heart aria-hidden="true" className="mr-0.5 size-3" />
          收藏
        </Badge>
      ) : null;
      const timeText = formatTimeOfDay(photo.creationTs, photo.captureTzOffset);
      return (
        <MasonryPhotoCard
          photo={photo}
          onSelect={
            useBridgeLightbox ? (id) => setLightboxState({ photoId: id, size: "hd" }) : undefined
          }
          href={useBridgeLightbox ? undefined : `/day/${photo.dayKey}`}
          topLeftBadges={badges}
          metaLeft={
            <span className="font-mono tabular-nums">
              {showDateInMeta ? `${photo.dayKey} ${timeText}` : timeText}
            </span>
          }
          metaRight={
            photo.isScreenshot ? <span>{formatCategoryLabel("screenshot")}</span> : undefined
          }
          caption={photo.filename}
        />
      );
    },
    [bridgeFeed.active],
  );

  const isLoadingInitial = bridgeFeed.active
    ? (bridgeFeed.loading && bridgeFeed.photos.length === 0) ||
      (anchorDay !== null && dayGroups.length === 0 && cloudFallback.loading)
    : cloudFallback.loading && cloudFallback.days.length === 0;

  const isEmpty = !isLoadingInitial && dayGroups.length === 0 && activePhotos.length === 0;

  const statusSummary = bridgeFeed.active
    ? bridgeFeed.totalCount > 0
      ? `${bridgeFeed.photos.length.toLocaleString()} / ${bridgeFeed.totalCount.toLocaleString()} 张`
      : undefined
    : `云端 ${cloudFallback.days.length} / ${cloudFallback.filteredTotalDays} 天`;

  const scrolledAnchorRef = useRef<string | null>(null);
  useEffect(() => {
    if (!anchorDay) {
      scrolledAnchorRef.current = null;
      return;
    }
    if (scrolledAnchorRef.current === anchorDay) return;
    if (!dayGroups.some((g) => g.dayKey === anchorDay)) return;
    scrolledAnchorRef.current = anchorDay;
    const el = document.querySelector(`[data-day-key="${anchorDay}"]`);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }, [anchorDay, dayGroups]);

  return (
    <div className="space-y-basalt-layout-lg">
      {!compact ? (
        <PageHeader
          title="照片瀑布流"
          description={statusSummary}
          actions={
            <div className="flex flex-wrap items-center gap-basalt-space-md">
              {anchorDay ? (
                <div className="flex items-center gap-1 rounded-basalt-md border border-basalt-primary/40 bg-basalt-primary/10 py-0.5 pr-1 pl-2.5 text-basalt-xs font-medium text-basalt-foreground">
                  <Calendar aria-hidden="true" className="size-3.5 text-basalt-primary" />
                  <span className="font-mono tabular-nums">{anchorDay}</span>
                  <Button
                    size="icon-sm"
                    variant="ghost"
                    aria-label="回到最新照片"
                    onClick={clearAnchorDay}
                    className="size-5 text-basalt-muted-foreground hover:text-basalt-foreground"
                  >
                    <X aria-hidden="true" className="size-3" />
                  </Button>
                </div>
              ) : null}
              <div className="flex items-center gap-basalt-space-md rounded-basalt-md border border-basalt-border/70 bg-basalt-card px-3 py-1.5">
                <Switch
                  id="photos-group-by-day"
                  checked={effectiveGroupByDay}
                  disabled={anchorDay !== null}
                  onCheckedChange={toggleGroupByDay}
                />
                <label
                  htmlFor="photos-group-by-day"
                  className="cursor-pointer select-none text-basalt-sm font-medium text-basalt-foreground"
                >
                  按天分组
                </label>
              </div>
              <Button asChild size="sm" variant="secondary">
                <Link to={anchorDay ? `/organize/${anchorDay}` : "/organize"}>
                  <WandSparkles aria-hidden="true" className="mr-1.5 size-3.5" />
                  每日整理
                </Link>
              </Button>
              <Button
                size="icon-sm"
                variant="secondary"
                aria-label="刷新"
                onClick={handleRefreshAll}
              >
                <RefreshCw aria-hidden="true" className="size-3.5" />
              </Button>
            </div>
          }
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
          <div className="flex items-center gap-basalt-space-md">
            {anchorDay ? (
              <Button
                size="sm"
                variant="secondary"
                aria-label={`回到最新照片（当前 ${anchorDay}）`}
                onClick={clearAnchorDay}
              >
                <Calendar aria-hidden="true" className="mr-1 size-3.5" />
                <span className="font-mono">{anchorDay}</span>
                <X aria-hidden="true" className="ml-1 size-3" />
              </Button>
            ) : (
              <>
                <Switch
                  id="photos-group-by-day-mobile"
                  checked={effectiveGroupByDay}
                  onCheckedChange={toggleGroupByDay}
                />
                <label
                  htmlFor="photos-group-by-day-mobile"
                  className="cursor-pointer select-none text-basalt-sm font-medium text-basalt-foreground"
                >
                  按天分组
                </label>
              </>
            )}
          </div>
          <div className="flex items-center gap-basalt-space-md">
            <Button asChild size="sm" variant="secondary">
              <Link to={anchorDay ? `/organize/${anchorDay}` : "/organize"}>
                <WandSparkles aria-hidden="true" className="mr-1 size-3.5" />
                每日整理
              </Link>
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              onClick={handleRefreshAll}
              aria-label="刷新照片流"
            >
              <RefreshCw aria-hidden="true" className="size-3.5" />
            </Button>
          </div>
        </div>
      )}

      {bridgeFeed.active && bridgeFeed.error && bridgeFeed.photos.length === 0 ? (
        <Banner
          tone="danger"
          title="读取本机照片失败"
          description={bridgeFeed.error}
          action={<Banner.Action onClick={bridgeFeed.retryLoadMore}>重试</Banner.Action>}
        />
      ) : !bridgeFeed.active && cloudFallback.error ? (
        <Banner
          tone="danger"
          title="加载云端预览失败"
          description={cloudFallback.error}
          action={<Banner.Action onClick={cloudFallback.refresh}>重试</Banner.Action>}
        />
      ) : null}

      {bridgeFeed.active && anchorDay && !bridgeHasAnchorDay && cloudFallback.error ? (
        <Banner
          tone="warning"
          size="sm"
          title={`加载 ${anchorDay} 云端归档失败`}
          description={cloudFallback.error}
          action={<Banner.Action onClick={cloudFallback.refresh}>重试</Banner.Action>}
        />
      ) : null}

      {isLoadingInitial ? (
        <MasonryPhotoSkeletonGrid count={18} />
      ) : isEmpty ? (
        <LayerCard>
          <LayerCard.Empty
            title="暂无照片"
            description={anchorDay ? `${anchorDay} 及之前无照片` : undefined}
            icon={<Calendar aria-hidden="true" className="size-5" />}
            action={
              anchorDay ? (
                <Button size="sm" variant="secondary" onClick={clearAnchorDay}>
                  查看全部最新
                </Button>
              ) : undefined
            }
          />
        </LayerCard>
      ) : effectiveGroupByDay ? (
        <div className="space-y-basalt-layout-lg">
          {dayGroups.map((group, idx) => (
            <section
              key={group.dayKey}
              data-day-key={group.dayKey}
              aria-label={`${group.dayKey} 照片分组`}
              className={
                idx === 0
                  ? group.dayKey === anchorDay
                    ? "space-y-basalt-layout scroll-mt-4 rounded-basalt-lg border border-basalt-primary/35 bg-basalt-primary/[0.03] p-basalt-card"
                    : "space-y-basalt-layout scroll-mt-4"
                  : "space-y-basalt-layout scroll-mt-4 border-t border-dashed border-basalt-border pt-basalt-layout-lg"
              }
            >
              <DayDividerStoryStrip
                group={group}
                cloudDay={mergedDaysByKey[group.dayKey]}
                cloudStatus={
                  bridgeFeed.active && !group.isCloudOnly
                    ? cloudStatusByKey[group.dayKey]
                    : "loaded"
                }
                onRetryCloudDay={() => refreshCloudDays([group.dayKey])}
                bridgeOnline={bridgeOnline && !forceOfflinePreview && !group.isCloudOnly}
              />
              <MasonryGrid
                items={group.photos}
                variant="gallery"
                getKey={(photo) => photo.localId}
                getWeight={(photo) => photoMasonryWeight(photo)}
                renderItem={(photo) => renderPhotoCard(photo, false, Boolean(group.isCloudOnly))}
              />
            </section>
          ))}
        </div>
      ) : (
        <MasonryGrid
          items={activePhotos}
          variant="gallery"
          getKey={(photo) => photo.localId}
          getWeight={(photo) => photoMasonryWeight(photo)}
          renderItem={(photo) => renderPhotoCard(photo, true)}
        />
      )}

      {bridgeFeed.active ? (
        bridgeFeed.photos.length > 0 || bridgeFeed.hasMore || Boolean(bridgeFeed.error) ? (
          <InfiniteScrollSentinel
            hasMore={bridgeFeed.hasMore}
            loading={bridgeFeed.loadingMore}
            error={bridgeFeed.photos.length > 0 ? bridgeFeed.error : null}
            itemCount={bridgeFeed.photos.length}
            onLoadMore={bridgeFeed.loadMore}
            onRetry={bridgeFeed.retryLoadMore}
            loadingLabel="加载中..."
            loadMoreLabel={`加载更多（剩余 ${Math.max(0, bridgeFeed.totalCount - bridgeFeed.photos.length).toLocaleString()} 张）`}
            endLabel={`共 ${bridgeFeed.totalCount.toLocaleString()} 张`}
          />
        ) : null
      ) : (
        <InfiniteScrollSentinel
          hasMore={cloudFallback.hasMore}
          loading={cloudFallback.loadingMore}
          error={cloudFallback.days.length > 0 ? cloudFallback.error : null}
          itemCount={cloudFallback.days.length}
          onLoadMore={cloudFallback.loadMore}
          onRetry={cloudFallback.retryLoadMore}
          loadingLabel="加载中..."
          loadMoreLabel={`加载更多（剩余 ${Math.max(0, cloudFallback.filteredTotalDays - cloudFallback.days.length)} 天）`}
          endLabel={`共 ${cloudFallback.filteredTotalDays} 天`}
        />
      )}

      {/* Full-Library Lightbox Dialog */}
      <Dialog
        open={lightboxPhoto !== null}
        onOpenChange={(open) => {
          if (!open) {
            pendingAdvanceIndexRef.current = null;
            setLightboxState(null);
          }
        }}
      >
        <DialogContent size="xl">
          {lightboxPhoto ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex flex-wrap items-center gap-basalt-space-lg">
                  <span className="font-mono">{lightboxPhoto.filename}</span>
                  {lightboxPhoto.isFavorite ? (
                    <Badge tone="danger" variant="soft">
                      <Heart aria-hidden="true" className="mr-0.5 size-3" />
                      收藏
                    </Badge>
                  ) : null}
                  {lightboxPhoto.isScreenshot ? (
                    <Badge tone="neutral" variant="soft">
                      截图
                    </Badge>
                  ) : null}
                </DialogTitle>
                <DialogDescription>
                  {lightboxPhoto.dayKey}{" "}
                  {formatTimeOfDay(lightboxPhoto.creationTs, lightboxPhoto.captureTzOffset)} ·{" "}
                  {lightboxPhoto.pixelWidth}×{lightboxPhoto.pixelHeight}
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-basalt-layout">
                <div className="relative overflow-hidden rounded-basalt-md bg-basalt-background">
                  <PhotoFrame
                    photo={lightboxPhoto}
                    desiredSize={lightboxSize}
                    loading="eager"
                    className="flex max-h-[58vh] min-h-64 items-center justify-center"
                    imgClassName="max-h-[58vh] w-auto max-w-full object-contain"
                    showSourceBadge
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-basalt-space-lg">
                  <div className="flex flex-wrap items-center gap-basalt-space-md">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={lightboxIndex <= 0}
                      onClick={advanceLightboxPrev}
                    >
                      <ChevronLeft aria-hidden="true" className="mr-1 size-3.5" />
                      上一张
                    </Button>
                    <span className="font-mono text-basalt-sm tabular-nums text-basalt-muted-foreground">
                      {lightboxIndex + 1} /{" "}
                      {(bridgeFeed.totalCount || bridgeFeed.photos.length).toLocaleString()}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={
                        lightboxIndex >= bridgeFeed.photos.length - 1 && !bridgeFeed.hasMore
                      }
                      aria-busy={
                        lightboxIndex >= bridgeFeed.photos.length - 1 && bridgeFeed.loadingMore
                          ? true
                          : undefined
                      }
                      onClick={advanceLightboxNext}
                    >
                      {lightboxIndex >= bridgeFeed.photos.length - 1 && bridgeFeed.loadingMore ? (
                        <Spinner size="sm" className="mr-1.5" />
                      ) : null}
                      下一张
                      <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
                    </Button>
                    <Button asChild size="sm" variant="ghost">
                      <Link to={`/organize/${lightboxPhoto.dayKey}`}>
                        <WandSparkles aria-hidden="true" className="mr-1 size-3.5" />
                        整理这一天
                      </Link>
                    </Button>
                    {mergedDaysByKey[lightboxPhoto.dayKey] ? (
                      <Button asChild size="sm" variant="ghost">
                        <Link to={`/day/${lightboxPhoto.dayKey}`}>打开当日剧场</Link>
                      </Button>
                    ) : null}
                  </div>

                  {bridgeOnline && !forceOfflinePreview ? (
                    <SegmentControl
                      appearance="surface"
                      aria-label="灯箱清晰度选择"
                      value={lightboxSize}
                      onValueChange={(val) =>
                        setLightboxState((prev) =>
                          prev ? { ...prev, size: val as DesiredMediaSize } : null,
                        )
                      }
                      options={[
                        { value: "hd", label: "Bridge 2048px" },
                        { value: "original", label: "Apple 原图" },
                      ]}
                    />
                  ) : null}
                </div>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
