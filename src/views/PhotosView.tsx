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
} from "@nocoo/basalt/icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { InfiniteScrollSentinel } from "../components/InfiniteScrollSentinel.tsx";
import { MasonryGrid, MasonryPhotoCard } from "../components/MasonryPhotoCard.tsx";
import { MasonryPhotoSkeletonGrid } from "../components/PageSkeletons.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import {
  type AlbumPhoto,
  type DaySummary,
  formatCategoryLabel,
  formatSyncPolicyLabel,
  formatTimeOfDay,
  syncPolicyTone,
} from "../models/album.ts";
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
              {hasStory ? "重新整理与编辑故事" : "AI 整理并生成故事"}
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
                {cloudDay.storyTitle ?? `${group.dayKey} 的生活记录`}
              </Link>
              {cloudDay.triageStatus === "done" ? (
                <Badge tone="success" variant="soft">
                  已整理同步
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
        <div className="flex flex-wrap items-center justify-between gap-basalt-space-lg rounded-basalt-md border border-dashed border-basalt-danger/50 bg-basalt-danger/5 px-basalt-card py-basalt-space-lg">
          <p className="text-basalt-sm text-basalt-danger">
            暂时无法查询这一天的云端故事状态，可重试查询或直接进入整理工作台。
          </p>
          <Button size="sm" variant="ghost" onClick={onRetryCloudDay}>
            重试查询
          </Button>
        </div>
      ) : cloudStatus === "loading" ? (
        <div className="flex items-center gap-basalt-space-md rounded-basalt-md border border-dashed border-basalt-border/60 bg-basalt-muted/20 px-basalt-card py-basalt-space-lg text-basalt-sm text-basalt-muted-foreground">
          <Spinner size="sm" />
          <span>正在核对云端每日故事状态...</span>
        </div>
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-basalt-space-lg rounded-basalt-md border border-dashed border-basalt-border/80 bg-basalt-muted/25 px-basalt-card py-basalt-space-lg">
          <p className="text-basalt-sm text-basalt-muted-foreground">
            {bridgeOnline
              ? "这一天尚未生成每日故事 · 可一键启动 AI 筛选废片、连拍去重并生成故事同步到云端。"
              : "这一天尚未归档云端故事 · 连接本机 Mac Bridge 后可一键 AI 整理并同步。"}
          </p>
          <Link
            to={`/organize/${group.dayKey}`}
            className="text-basalt-sm font-medium text-basalt-primary hover:underline"
          >
            打开整理工作台 →
          </Link>
        </div>
      )}
    </div>
  );
}

export function PhotosView() {
  const compact = useCompactViewport();
  const { bridgeOnline, forceOfflinePreview } = useBridgeSession();
  const [groupByDay, setGroupByDay] = useState<boolean>(readStoredGroupByDay);
  // P3-3: Keep lightbox photoId & desiredSize in ONE atomic state so navigating next/prev
  // resets resolution to HD in the exact same render (zero extra original-resolution fetch!).
  const [lightboxState, setLightboxState] = useState<{
    readonly photoId: string;
    readonly size: DesiredMediaSize;
  } | null>(null);
  const lightboxPhotoId = lightboxState?.photoId ?? null;
  const lightboxSize: DesiredMediaSize = lightboxState?.size ?? "hd";

  const bridgeFeed = useBridgePhotoFeed({ enabled: true });
  const cloudFallback = useMemoriesTimeline();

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

  const dayGroups = useMemo(() => groupPhotosByDay(activePhotos), [activePhotos]);
  const visibleDayKeys = useMemo(() => dayGroups.map((g) => g.dayKey), [dayGroups]);

  // Hydrate cloud story cards for EVERY day currently present in the local Apple Photos waterfall.
  const {
    daysByKey: cloudDaysByKey,
    statusByKey: cloudStatusByKey,
    refreshKeys: refreshCloudDays,
  } = useCloudDaysByKeys(bridgeFeed.active ? visibleDayKeys : []);

  // Merge offline timeline days into the same lookup map so both online and offline render uniformly.
  const mergedDaysByKey = useMemo(() => {
    if (bridgeFeed.active) return cloudDaysByKey;
    const map: Record<string, DaySummary> = {};
    for (const day of cloudFallback.days) {
      map[day.dayKey] = day;
    }
    return map;
  }, [bridgeFeed.active, cloudDaysByKey, cloudFallback.days]);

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

  const handleRefreshAll = () => {
    if (bridgeFeed.active) {
      bridgeFeed.refresh();
      refreshCloudDays();
    } else {
      cloudFallback.refresh();
    }
  };

  const renderPhotoCard = useCallback(
    (photo: AlbumPhoto, showDateInMeta: boolean) => {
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
            bridgeFeed.active ? (id) => setLightboxState({ photoId: id, size: "hd" }) : undefined
          }
          href={bridgeFeed.active ? undefined : `/day/${photo.dayKey}`}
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
    ? bridgeFeed.loading && bridgeFeed.photos.length === 0
    : cloudFallback.loading && cloudFallback.days.length === 0;

  const isEmpty = !isLoadingInitial && activePhotos.length === 0;

  const statusSummary = bridgeFeed.active
    ? bridgeFeed.totalCount > 0
      ? `本机 Apple Photos 全库直连 · 已载入 ${bridgeFeed.photos.length.toLocaleString()} / ${bridgeFeed.totalCount.toLocaleString()} 张`
      : "本机 Apple Photos 全库直连"
    : `云端 R2 降级模式 · 已载入 ${cloudFallback.days.length} / ${cloudFallback.filteredTotalDays} 天精选预览`;

  return (
    <div className="space-y-basalt-layout-lg">
      {!compact ? (
        <PageHeader
          title="照片瀑布流"
          description={statusSummary}
          actions={
            <div className="flex flex-wrap items-center gap-basalt-space-lg">
              <div className="flex items-center gap-basalt-space-md rounded-basalt-md border border-basalt-border/70 bg-basalt-card px-3 py-1.5">
                <Switch
                  id="photos-group-by-day"
                  checked={groupByDay}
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
                <Link to="/organize">
                  <WandSparkles aria-hidden="true" className="mr-1.5 size-3.5" />
                  每日整理
                </Link>
              </Button>
              <Button size="sm" variant="secondary" onClick={handleRefreshAll}>
                <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
                刷新
              </Button>
            </div>
          }
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
          <div className="flex items-center gap-basalt-space-md">
            <Switch
              id="photos-group-by-day-mobile"
              checked={groupByDay}
              onCheckedChange={toggleGroupByDay}
            />
            <label
              htmlFor="photos-group-by-day-mobile"
              className="cursor-pointer select-none text-basalt-sm font-medium text-basalt-foreground"
            >
              按天分组
            </label>
          </div>
          <div className="flex items-center gap-basalt-space-md">
            <Button asChild size="sm" variant="secondary">
              <Link to="/organize">
                <WandSparkles aria-hidden="true" className="mr-1 size-3.5" />
                每日整理
              </Link>
            </Button>
            <Button size="sm" variant="ghost" onClick={handleRefreshAll} aria-label="刷新照片流">
              <RefreshCw aria-hidden="true" className="size-3.5" />
            </Button>
          </div>
        </div>
      )}

      {bridgeFeed.active && bridgeFeed.error && bridgeFeed.photos.length === 0 ? (
        <Banner
          tone="danger"
          title="无法读取本机 Apple Photos 全库"
          description={bridgeFeed.error}
          action={<Banner.Action onClick={bridgeFeed.retryLoadMore}>重试</Banner.Action>}
        />
      ) : !bridgeFeed.active && cloudFallback.error ? (
        <Banner
          tone="danger"
          title="无法加载云端照片预览"
          description={cloudFallback.error}
          action={<Banner.Action onClick={cloudFallback.refresh}>重试</Banner.Action>}
        />
      ) : null}

      {isLoadingInitial ? (
        <MasonryPhotoSkeletonGrid count={18} />
      ) : isEmpty ? (
        <LayerCard>
          <LayerCard.Empty
            title="暂无可展示的照片"
            description={
              bridgeFeed.active
                ? "本机 Apple Photos 图库暂无照片，或在系统隐私设置中授予 PickyBridge 完整相册权限。"
                : "当前离线且云端尚未归档照片，连接本机 Mac Bridge 后可直连全库并整理同步。"
            }
            icon={<Calendar aria-hidden="true" className="size-5" />}
          />
        </LayerCard>
      ) : groupByDay ? (
        <div className="space-y-basalt-layout-lg">
          {dayGroups.map((group, idx) => (
            <section
              key={group.dayKey}
              aria-label={`${group.dayKey} 照片分组`}
              className={
                idx === 0
                  ? "space-y-basalt-layout"
                  : "space-y-basalt-layout border-t border-dashed border-basalt-border pt-basalt-layout-lg"
              }
            >
              <DayDividerStoryStrip
                group={group}
                cloudDay={mergedDaysByKey[group.dayKey]}
                cloudStatus={bridgeFeed.active ? cloudStatusByKey[group.dayKey] : "loaded"}
                onRetryCloudDay={() => refreshCloudDays([group.dayKey])}
                bridgeOnline={bridgeOnline && !forceOfflinePreview}
              />
              <MasonryGrid
                items={group.photos}
                variant="gallery"
                getKey={(photo) => photo.localId}
                getWeight={(photo) => photoMasonryWeight(photo)}
                renderItem={(photo) => renderPhotoCard(photo, false)}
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
        <InfiniteScrollSentinel
          hasMore={bridgeFeed.hasMore}
          loading={bridgeFeed.loadingMore}
          error={bridgeFeed.photos.length > 0 ? bridgeFeed.error : null}
          itemCount={bridgeFeed.photos.length}
          onLoadMore={bridgeFeed.loadMore}
          onRetry={bridgeFeed.retryLoadMore}
          loadingLabel={`正在载入更多本机照片（已载入 ${bridgeFeed.photos.length.toLocaleString()} / ${bridgeFeed.totalCount.toLocaleString()}）...`}
          loadMoreLabel={`继续加载（剩余 ${Math.max(0, bridgeFeed.totalCount - bridgeFeed.photos.length).toLocaleString()} 张）`}
          endLabel={`已浏览全部 ${bridgeFeed.totalCount.toLocaleString()} 张本机 Apple Photos`}
        />
      ) : (
        <InfiniteScrollSentinel
          hasMore={cloudFallback.hasMore}
          loading={cloudFallback.loadingMore}
          error={cloudFallback.days.length > 0 ? cloudFallback.error : null}
          itemCount={cloudFallback.days.length}
          onLoadMore={cloudFallback.loadMore}
          onRetry={cloudFallback.retryLoadMore}
          loadingLabel="正在加载更多日期的云端照片..."
          loadMoreLabel={`加载更多日期（剩余 ${Math.max(0, cloudFallback.filteredTotalDays - cloudFallback.days.length)} 天）`}
          endLabel={`已显示全部 ${cloudFallback.filteredTotalDays} 天云端归档照片`}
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
