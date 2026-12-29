import {
  Badge,
  Button,
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  Input,
  LayerCard,
  SegmentControl,
  Spinner,
  StatCard,
  StatGrid,
} from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Clock,
  Heart,
  Image,
  MapPin,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "@nocoo/basalt/icons";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { InfiniteScrollSentinel } from "../components/InfiniteScrollSentinel.tsx";
import { MasonryGrid, MasonryPhotoCard } from "../components/MasonryPhotoCard.tsx";
import {
  MasonryDaySkeletonGrid,
  MasonryPhotoSkeletonGrid,
  SearchResultSkeleton,
} from "../components/PageSkeletons.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import {
  type DaySummary,
  formatCategoryLabel,
  formatDayHeading,
  formatSyncPolicyLabel,
  formatTimeOfDay,
  syncPolicyTone,
} from "../models/album.ts";
import { computeMasonryAspectRatio, photoMasonryWeight } from "../models/masonry.ts";
import type { DesiredMediaSize } from "../models/media-router.ts";
import { useBridgeSession } from "../viewmodels/BridgeSessionContext.tsx";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { useBridgePhotoFeed } from "../viewmodels/useBridgePhotoFeed.ts";
import {
  type TimelinePolicyFilter,
  useMemoriesTimeline,
} from "../viewmodels/useMemoriesTimeline.ts";

const POLICY_FILTER_OPTIONS = [
  { value: "all", label: "全部" },
  { value: "hd_preview", label: "云端高清" },
  { value: "thumb_only", label: "仅缩略图" },
  { value: "none", label: "仅本机" },
] as const;

const TIMELINE_VIEW_OPTIONS = [
  { value: "days", label: "故事卡片" },
  { value: "photos", label: "照片瀑布流" },
] as const;

type TimelineViewMode = "days" | "photos";

function DayCoverMosaic({ day }: { day: DaySummary }) {
  const highlights = day.highlights.slice(0, 4);

  if (highlights.length === 0) {
    return (
      <div className="flex h-32 w-full items-center justify-center bg-basalt-muted/40 text-basalt-xs text-basalt-muted-foreground">
        暂无封面照片
      </div>
    );
  }

  if (highlights.length === 1 && highlights[0]) {
    const hero = highlights[0];
    const ratio = Math.min(
      1.55,
      Math.max(0.85, computeMasonryAspectRatio(hero.pixelWidth, hero.pixelHeight)),
    );
    return (
      <div
        className="w-full overflow-hidden bg-basalt-muted/40"
        style={{ aspectRatio: String(ratio) }}
      >
        <PhotoFrame
          photo={hero}
          desiredSize="preview"
          className="size-full"
          imgClassName="size-full object-cover"
        />
      </div>
    );
  }

  if (highlights.length === 2) {
    return (
      <div className="grid aspect-[16/10] w-full grid-cols-2 gap-0.5 overflow-hidden bg-basalt-border/40">
        {highlights.map((photo) => (
          <PhotoFrame
            key={photo.localId}
            photo={photo}
            desiredSize="thumb"
            className="size-full"
            imgClassName="size-full object-cover"
          />
        ))}
      </div>
    );
  }

  if (highlights.length === 3) {
    return (
      <div className="grid aspect-[16/11] w-full grid-cols-[1.35fr_1fr] grid-rows-2 gap-0.5 overflow-hidden bg-basalt-border/40">
        {highlights.map((photo, idx) => (
          <PhotoFrame
            key={photo.localId}
            photo={photo}
            desiredSize="thumb"
            compactPlaceholder
            className={idx === 0 ? "row-span-2 size-full" : "size-full"}
            imgClassName="size-full object-cover"
          />
        ))}
      </div>
    );
  }

  return (
    <div className="grid aspect-[4/3] w-full grid-cols-2 grid-rows-2 gap-0.5 overflow-hidden bg-basalt-border/40">
      {highlights.map((photo) => (
        <PhotoFrame
          key={photo.localId}
          photo={photo}
          desiredSize="thumb"
          compactPlaceholder
          className="size-full"
          imgClassName="size-full object-cover"
        />
      ))}
    </div>
  );
}

function dayCardWeight(day: DaySummary): number {
  const count = Math.min(4, day.highlights.length);
  let coverHeight = 0.45;
  if (count === 1 && day.highlights[0]) {
    const ratio = Math.min(
      1.55,
      Math.max(
        0.85,
        computeMasonryAspectRatio(day.highlights[0].pixelWidth, day.highlights[0].pixelHeight),
      ),
    );
    coverHeight = 1 / ratio;
  } else if (count === 2) {
    coverHeight = 10 / 16;
  } else if (count === 3) {
    coverHeight = 11 / 16;
  } else if (count >= 4) {
    coverHeight = 3 / 4;
  }
  const bodyWeight = 0.45 + (day.storyBody ? 0.28 : 0) + (day.placeSummary ? 0.1 : 0);
  return coverHeight + bodyWeight;
}

function DayMasonryCard({ day }: { day: DaySummary }) {
  return (
    <LayerCard className="group transition-colors hover:ring-basalt-ring/50">
      <Link
        to={`/day/${day.dayKey}`}
        aria-label={`打开 ${day.dayKey} 单日剧场`}
        className="relative block focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
      >
        <DayCoverMosaic day={day} />
        <div className="pointer-events-none absolute top-basalt-space-lg left-basalt-space-lg flex flex-wrap items-center gap-basalt-space-md">
          <span className="rounded-basalt-sm bg-basalt-card/95 px-2 py-0.5 font-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground">
            {day.dayKey}
          </span>
          {day.pendingCurationCount > 0 ? (
            <Badge tone="warning" variant="soft">
              {day.pendingCurationCount} 组待整理
            </Badge>
          ) : null}
        </div>
        <div className="pointer-events-none absolute top-basalt-space-lg right-basalt-space-lg">
          <span className="rounded-basalt-sm bg-basalt-card/95 px-2 py-0.5 text-basalt-xs font-medium tabular-nums text-basalt-foreground">
            {day.photoCount} 张
          </span>
        </div>
      </Link>

      <LayerCard.Body className="space-y-basalt-space-lg">
        <div className="flex items-start justify-between gap-basalt-space-md">
          <Link to={`/day/${day.dayKey}`} className="min-w-0 flex-1">
            <h3 className="line-clamp-1 text-basalt-lg font-semibold text-basalt-foreground transition-colors group-hover:text-basalt-primary">
              {day.storyTitle ?? `${day.dayKey} 的生活记录`}
            </h3>
          </Link>
          <Badge tone={syncPolicyTone(day.syncPolicy)} variant="soft" className="shrink-0">
            {formatSyncPolicyLabel(day.syncPolicy)}
          </Badge>
        </div>

        {day.placeSummary ? (
          <div className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-muted-foreground">
            <MapPin aria-hidden="true" className="size-basalt-icon shrink-0" />
            <span className="truncate">{day.placeSummary}</span>
          </div>
        ) : null}

        {day.storyBody ? (
          <p className="line-clamp-2 text-basalt-base leading-basalt-relaxed text-basalt-muted-foreground">
            {day.storyBody}
          </p>
        ) : null}

        {day.keyActivities.length > 0 || day.moodTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-basalt-space-sm">
            {day.keyActivities.slice(0, 2).map((act) => (
              <Badge key={act} tone="neutral" variant="soft">
                {act}
              </Badge>
            ))}
            {day.moodTags.slice(0, 1).map((mood) => (
              <Badge key={mood} tone="info" variant="soft">
                {mood}
              </Badge>
            ))}
          </div>
        ) : null}
      </LayerCard.Body>

      <LayerCard.Footer className="justify-between gap-basalt-space-md">
        <span className="truncate text-basalt-sm tabular-nums text-basalt-muted-foreground">
          {day.photoCount} 张照片
        </span>
        <Button asChild size="sm" variant="ghost" className="shrink-0 whitespace-nowrap px-2">
          <Link to={`/day/${day.dayKey}`}>
            进入单日剧场
            <ChevronRight aria-hidden="true" className="ml-0.5 size-3.5" />
          </Link>
        </Button>
      </LayerCard.Footer>
    </LayerCard>
  );
}

export function MemoriesView() {
  const compact = useCompactViewport();
  const { bridgeOnline, forceOfflinePreview } = useBridgeSession();
  const [viewMode, setViewMode] = useState<TimelineViewMode>("days");
  const [lightboxPhotoId, setLightboxPhotoId] = useState<string | null>(null);
  const [lightboxSize, setLightboxSize] = useState<DesiredMediaSize>("hd");
  const {
    days,
    filteredTotalDays,
    hasMore,
    stats,
    onThisDay,
    loading,
    loadingMore,
    error,
    policyFilter,
    setPolicyFilter,
    searchInput,
    setSearchInput,
    searchLoading,
    searchError,
    searchResult,
    refresh,
    loadMore,
    retryLoadMore,
  } = useMemoriesTimeline();

  const isSearching = searchInput.trim().length > 0;
  const bridgeFeed = useBridgePhotoFeed({
    enabled: !isSearching && viewMode === "photos" && policyFilter === "all",
  });
  const archivedDayKeys = useMemo(() => new Set(days.map((d) => d.dayKey)), [days]);
  const pendingAdvanceIndexRef = useRef<number | null>(null);

  // Close the full-library lightbox cleanly whenever Bridge goes offline, switches library,
  // completes a snapshot reset/refresh, or the full-library feed becomes inactive.
  useEffect(() => {
    setLightboxPhotoId(null);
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

  // Never leave a stale lightboxPhotoId behind when the active list drops the selected photo;
  // otherwise a controlled Dialog closed via open={false} could re-open on later scrolling.
  useEffect(() => {
    if (lightboxPhotoId !== null && lightboxIndex < 0) {
      setLightboxPhotoId(null);
      pendingAdvanceIndexRef.current = null;
    }
  }, [lightboxIndex, lightboxPhotoId]);

  useEffect(() => {
    if (!lightboxPhotoId) return;
    setLightboxSize("hd");
  }, [lightboxPhotoId]);

  const bridgeLoadMore = bridgeFeed.loadMore;

  // Pre-fetch the next page smoothly when browsing near the tail inside the Lightbox.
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

  // Complete a deferred "next photo" jump once the appended page arrives.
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
      if (next) setLightboxPhotoId(next.localId);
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
    if (prev) setLightboxPhotoId(prev.localId);
  }, [bridgeFeed.photos, lightboxIndex]);

  const advanceLightboxNext = useCallback(() => {
    if (lightboxIndex < 0) return;
    const immediateNext = bridgeFeed.photos[lightboxIndex + 1];
    if (immediateNext) {
      pendingAdvanceIndexRef.current = null;
      setLightboxPhotoId(immediateNext.localId);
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
      // Only skip inputs/radiogroups/sliders/tabs that genuinely consume arrow keys; keep
      // arrow navigation active when focus sits on Dialog close or prev/next buttons.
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
    refresh();
    if (bridgeFeed.active) {
      bridgeFeed.refresh();
    }
  };

  const otdCards =
    onThisDay && onThisDay.exactMatches.length > 0
      ? { title: `历史上的今天 (${onThisDay.monthDay})`, items: onThisDay.exactMatches }
      : onThisDay && onThisDay.nearbyMatches.length > 0
        ? { title: `近期同期回忆 (${onThisDay.monthDay} ±3天)`, items: onThisDay.nearbyMatches }
        : null;

  const waterfallHighlights = useMemo(
    () =>
      days.flatMap((day) =>
        day.highlights.map((photo) => ({
          day,
          photo,
        })),
      ),
    [days],
  );

  return (
    <div className="space-y-basalt-layout-lg">
      {!compact ? (
        <PageHeader
          title="时光回忆"
          description="按天还原生活轨迹与故事；Mac Bridge 在线直出原图，离线自动降级云端 R2 预览。"
          actions={
            <Button size="sm" variant="secondary" onClick={handleRefreshAll}>
              <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
              刷新
            </Button>
          }
        />
      ) : null}

      <StatGrid columns={4}>
        <StatCard
          title="已归档天数"
          value={stats?.totalDays ?? 0}
          loading={loading && !stats}
          subtitle="按拍摄日聚合故事与场景"
          icon={<Calendar aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="活跃照片"
          value={stats?.totalPhotos ?? 0}
          loading={loading && !stats}
          subtitle={
            stats
              ? `高清 ${stats.hdPreviewPhotos} · 缩略 ${stats.thumbOnlyPhotos} · 本机 ${stats.localOnlyPhotos}`
              : undefined
          }
          icon={<Image aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="待整理连拍组"
          value={stats?.pendingClusters ?? 0}
          loading={loading && !stats}
          subtitle="相似连拍与专题精选"
          icon={<Sparkles aria-hidden="true" className="size-4" />}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link to="/curation">去整理</Link>
            </Button>
          }
        />
        <StatCard
          title="待删队列"
          value={stats?.stagedDeletes ?? 0}
          loading={loading && !stats}
          subtitle="统一移入系统最近删除"
          icon={<Trash2 aria-hidden="true" className="size-4" />}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link to="/staging">查看</Link>
            </Button>
          }
        />
      </StatGrid>

      <LayerCard
        padding="sm"
        className="flex flex-col gap-basalt-layout-sm lg:flex-row lg:items-center lg:justify-between"
      >
        <div className="relative min-w-0 flex-1">
          <Search
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-basalt-muted-foreground"
          />
          <Input
            aria-label="中文全文检索照片与回忆"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
            placeholder="全文检索人物昵称、地点、场景、OCR 或每日故事（支持中文精准词组）..."
            className="pr-9 pl-9"
          />
          {searchInput ? (
            <Button
              aria-label="清空搜索词"
              size="icon-sm"
              variant="ghost"
              className="absolute top-1/2 right-1.5 -translate-y-1/2"
              onClick={() => setSearchInput("")}
            >
              <X aria-hidden="true" className="size-3.5" />
            </Button>
          ) : null}
        </div>
        <div className="shrink-0">
          <SegmentControl
            appearance="surface"
            aria-label="云端预览策略筛选"
            value={policyFilter}
            onValueChange={(val) => setPolicyFilter(val as TimelinePolicyFilter)}
            options={POLICY_FILTER_OPTIONS}
          />
        </div>
      </LayerCard>

      {error ? (
        <Banner
          tone="danger"
          title="无法加载时光回忆"
          description={error}
          action={<Banner.Action onClick={refresh}>重试</Banner.Action>}
        />
      ) : null}

      {isSearching ? (
        <SectionRule
          title={`检索结果：「${searchInput.trim()}」`}
          actions={
            searchResult ? (
              <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                命中 {searchResult.photos.length} 张照片 · {searchResult.days.length} 天
              </span>
            ) : null
          }
        >
          {searchError ? (
            <Banner tone="danger" title="检索失败" description={searchError} />
          ) : searchLoading ? (
            <SearchResultSkeleton />
          ) : searchResult && searchResult.photos.length === 0 ? (
            <LayerCard>
              <LayerCard.Empty
                title="未找到匹配的回忆"
                description="尝试更换关键词、调整云端策略筛选，或在「人物」页设置昵称后重试。"
                icon={<Search aria-hidden="true" className="size-5" />}
                action={
                  <Button size="sm" variant="secondary" onClick={() => setSearchInput("")}>
                    返回全部时间线
                  </Button>
                }
              />
            </LayerCard>
          ) : searchResult ? (
            <div className="space-y-basalt-layout">
              {searchResult.days.length > 0 ? (
                <div className="grid grid-cols-1 gap-basalt-layout-sm md:grid-cols-2 xl:grid-cols-3">
                  {searchResult.days.map((d) => (
                    <LayerCard
                      key={d.dayKey}
                      padding="sm"
                      className="flex items-center justify-between gap-basalt-layout-sm"
                    >
                      <div className="min-w-0 space-y-basalt-space-sm">
                        <div className="flex items-center gap-basalt-space-lg">
                          <Link
                            to={`/day/${d.dayKey}`}
                            className="font-mono text-basalt-sm font-semibold text-basalt-primary hover:underline"
                          >
                            {d.dayKey}
                          </Link>
                          <Badge tone="info" variant="soft">
                            命中 {d.matchedPhotoCount ?? 0} 张
                          </Badge>
                        </div>
                        <p className="truncate text-basalt-sm font-medium text-basalt-foreground">
                          {d.storyTitle ?? d.placeSummary ?? d.dayKey}
                        </p>
                      </div>
                      <Button asChild size="sm" variant="ghost" className="shrink-0">
                        <Link to={`/day/${d.dayKey}`}>打开</Link>
                      </Button>
                    </LayerCard>
                  ))}
                </div>
              ) : null}

              <MasonryGrid
                items={searchResult.photos}
                variant="gallery"
                getKey={(photo) => photo.localId}
                getWeight={(photo) => photoMasonryWeight(photo)}
                renderItem={(photo) => (
                  <MasonryPhotoCard
                    photo={photo}
                    href={`/day/${photo.dayKey}`}
                    metaLeft={<span className="font-mono tabular-nums">{photo.dayKey}</span>}
                    metaRight={<span>{formatCategoryLabel(photo.effectiveCategory)}</span>}
                    caption={photo.captionZh ?? photo.filename}
                  />
                )}
              />
            </div>
          ) : null}
        </SectionRule>
      ) : (
        <>
          {otdCards ? (
            <SectionRule
              title={otdCards.title}
              actions={
                <span className="flex items-center gap-basalt-space-sm text-basalt-sm text-basalt-muted-foreground">
                  <Clock aria-hidden="true" className="size-basalt-icon" />
                  跨年份同期回顾
                </span>
              }
            >
              {otdCards.items.length === 1 && otdCards.items[0] ? (
                <LayerCard
                  padding="none"
                  className="group transition-colors hover:ring-basalt-ring/50"
                >
                  <div className="grid grid-cols-1 md:grid-cols-[240px_1fr]">
                    <Link
                      to={`/day/${otdCards.items[0].dayKey}`}
                      className="relative block overflow-hidden focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
                    >
                      <DayCoverMosaic day={otdCards.items[0]} />
                      <span className="pointer-events-none absolute top-basalt-space-lg left-basalt-space-lg rounded-basalt-sm bg-basalt-card/95 px-2 py-0.5 font-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground">
                        {otdCards.items[0].dayKey}
                      </span>
                      <span className="pointer-events-none absolute top-basalt-space-lg right-basalt-space-lg rounded-basalt-sm bg-basalt-card/95 px-2 py-0.5 text-basalt-xs tabular-nums text-basalt-foreground">
                        {otdCards.items[0].photoCount} 张
                      </span>
                    </Link>
                    <div className="flex min-w-0 flex-col justify-between gap-basalt-layout-sm p-basalt-card">
                      <div className="space-y-basalt-space-lg">
                        <div className="flex flex-wrap items-center gap-basalt-space-lg">
                          <span className="text-basalt-sm text-basalt-muted-foreground">
                            {formatDayHeading(otdCards.items[0].dayKey)}
                          </span>
                          <Badge tone={syncPolicyTone(otdCards.items[0].syncPolicy)} variant="soft">
                            {formatSyncPolicyLabel(otdCards.items[0].syncPolicy)}
                          </Badge>
                        </div>
                        <Link to={`/day/${otdCards.items[0].dayKey}`} className="block">
                          <h3 className="text-basalt-lg font-semibold text-basalt-foreground transition-colors group-hover:text-basalt-primary">
                            {otdCards.items[0].storyTitle ??
                              otdCards.items[0].placeSummary ??
                              otdCards.items[0].dayKey}
                          </h3>
                        </Link>
                        {otdCards.items[0].placeSummary ? (
                          <p className="flex items-center gap-basalt-space-md text-basalt-sm text-basalt-muted-foreground">
                            <MapPin aria-hidden="true" className="size-basalt-icon shrink-0" />
                            <span className="truncate">{otdCards.items[0].placeSummary}</span>
                          </p>
                        ) : null}
                        {otdCards.items[0].storyBody ? (
                          <p className="line-clamp-3 text-basalt-base leading-basalt-relaxed text-basalt-muted-foreground">
                            {otdCards.items[0].storyBody}
                          </p>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-basalt-space-lg pt-basalt-space-sm">
                        <div className="flex flex-wrap items-center gap-basalt-space-md">
                          {otdCards.items[0].keyActivities.slice(0, 3).map((act) => (
                            <Badge key={act} tone="neutral" variant="soft">
                              {act}
                            </Badge>
                          ))}
                          {otdCards.items[0].moodTags.slice(0, 2).map((mood) => (
                            <Badge key={mood} tone="info" variant="soft">
                              {mood}
                            </Badge>
                          ))}
                        </div>
                        <Button asChild size="sm" variant="secondary" className="shrink-0">
                          <Link to={`/day/${otdCards.items[0].dayKey}`}>
                            重温这一天
                            <ChevronRight aria-hidden="true" className="ml-0.5 size-3.5" />
                          </Link>
                        </Button>
                      </div>
                    </div>
                  </div>
                </LayerCard>
              ) : (
                <div
                  className={
                    otdCards.items.length === 2
                      ? "grid grid-cols-1 gap-basalt-layout md:grid-cols-2"
                      : "grid grid-cols-1 gap-basalt-layout md:grid-cols-3"
                  }
                >
                  {otdCards.items.slice(0, 3).map((d) => (
                    <LayerCard
                      key={d.dayKey}
                      padding="none"
                      className="group transition-colors hover:ring-basalt-ring/50"
                    >
                      <Link
                        to={`/day/${d.dayKey}`}
                        className="block focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
                      >
                        <div className="relative aspect-[16/10] w-full overflow-hidden">
                          {d.highlights[0] ? (
                            <PhotoFrame
                              photo={d.highlights[0]}
                              desiredSize="thumb"
                              className="size-full"
                              imgClassName="size-full object-cover"
                            />
                          ) : (
                            <div className="flex size-full items-center justify-center bg-basalt-muted/40 text-basalt-xs text-basalt-muted-foreground">
                              暂无预览
                            </div>
                          )}
                          <span className="pointer-events-none absolute top-basalt-space-lg left-basalt-space-lg rounded-basalt-sm bg-basalt-card/95 px-2 py-0.5 font-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground">
                            {d.dayKey}
                          </span>
                          <span className="pointer-events-none absolute top-basalt-space-lg right-basalt-space-lg rounded-basalt-sm bg-basalt-card/95 px-2 py-0.5 text-basalt-xs tabular-nums text-basalt-foreground">
                            {d.photoCount} 张
                          </span>
                        </div>
                        <div className="space-y-basalt-space-sm p-basalt-card-sm">
                          <p className="line-clamp-1 text-basalt-lg font-semibold text-basalt-foreground transition-colors group-hover:text-basalt-primary">
                            {d.storyTitle ?? d.placeSummary ?? d.dayKey}
                          </p>
                          {d.placeSummary ? (
                            <p className="truncate text-basalt-sm text-basalt-muted-foreground">
                              {d.placeSummary}
                            </p>
                          ) : null}
                        </div>
                      </Link>
                    </LayerCard>
                  ))}
                </div>
              )}
            </SectionRule>
          ) : null}

          <SectionRule
            title="每日时光流"
            actions={
              <div className="flex flex-wrap items-center gap-basalt-layout-sm">
                <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                  {viewMode === "photos" && bridgeFeed.active
                    ? bridgeFeed.loading && bridgeFeed.photos.length === 0
                      ? "正在连接本机 Apple Photos 全库..."
                      : bridgeFeed.error && bridgeFeed.photos.length === 0
                        ? "本机全库连接失败"
                        : bridgeFeed.totalCount === 0
                          ? "本机 Apple Photos 全库 · 0 张"
                          : `本机 Apple Photos 全库 · 已载入 ${bridgeFeed.photos.length.toLocaleString()} / ${bridgeFeed.totalCount.toLocaleString()} 张`
                    : filteredTotalDays > days.length
                      ? `已加载 ${days.length} / 共 ${filteredTotalDays} 天`
                      : `共 ${filteredTotalDays} 天`}
                </span>
                <SegmentControl
                  appearance="surface"
                  aria-label="时光流浏览模式"
                  value={viewMode}
                  onValueChange={(val) => setViewMode(val as TimelineViewMode)}
                  options={TIMELINE_VIEW_OPTIONS}
                />
              </div>
            }
          >
            {viewMode === "photos" && bridgeFeed.active ? (
              bridgeFeed.loading && bridgeFeed.photos.length === 0 ? (
                <MasonryPhotoSkeletonGrid count={18} />
              ) : bridgeFeed.error && bridgeFeed.photos.length === 0 ? (
                <Banner
                  tone="danger"
                  title="无法读取本机 Apple Photos 全库"
                  description={bridgeFeed.error}
                  action={<Banner.Action onClick={bridgeFeed.refresh}>重试</Banner.Action>}
                />
              ) : bridgeFeed.photos.length === 0 ? (
                <LayerCard>
                  <LayerCard.Empty
                    title="本机 Apple Photos 暂无照片"
                    description="请确认系统照片库已完成授权，或切换回「故事卡片」查看云端归档。"
                    icon={<Image aria-hidden="true" className="size-5" />}
                  />
                </LayerCard>
              ) : (
                <div className="space-y-basalt-layout">
                  <MasonryGrid
                    items={bridgeFeed.photos}
                    variant="gallery"
                    getKey={(photo) => photo.localId}
                    getWeight={(photo) => photoMasonryWeight(photo)}
                    renderItem={(photo) => {
                      const badges = photo.isFavorite ? (
                        <Badge tone="danger" variant="soft">
                          <Heart aria-hidden="true" className="mr-0.5 size-3" />
                          收藏
                        </Badge>
                      ) : null;
                      return (
                        <MasonryPhotoCard
                          photo={photo}
                          onSelect={(id) => setLightboxPhotoId(id)}
                          topLeftBadges={badges}
                          metaLeft={
                            <span className="font-mono tabular-nums">
                              {photo.dayKey}{" "}
                              {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)}
                            </span>
                          }
                          metaRight={
                            photo.isScreenshot ? (
                              <span>{formatCategoryLabel("screenshot")}</span>
                            ) : undefined
                          }
                          caption={photo.filename}
                        />
                      );
                    }}
                  />
                  <InfiniteScrollSentinel
                    hasMore={bridgeFeed.hasMore}
                    loading={bridgeFeed.loadingMore}
                    error={bridgeFeed.error}
                    itemCount={bridgeFeed.photos.length}
                    onLoadMore={bridgeFeed.loadMore}
                    onRetry={bridgeFeed.retryLoadMore}
                    loadingLabel={`正在载入更多本机照片（已载入 ${bridgeFeed.photos.length.toLocaleString()} / ${bridgeFeed.totalCount.toLocaleString()}）...`}
                    loadMoreLabel={`继续加载（剩余 ${Math.max(0, bridgeFeed.totalCount - bridgeFeed.photos.length).toLocaleString()} 张）`}
                    endLabel={`已浏览全部 ${bridgeFeed.totalCount.toLocaleString()} 张本机 Apple Photos`}
                  />
                </div>
              )
            ) : loading && days.length === 0 ? (
              viewMode === "photos" ? (
                <MasonryPhotoSkeletonGrid count={12} />
              ) : (
                <MasonryDaySkeletonGrid count={10} />
              )
            ) : days.length === 0 ? (
              <LayerCard>
                <LayerCard.Empty
                  title="当前筛选下暂无回忆记录"
                  description="切换云端同步策略筛选，或在 Mac 本机运行同步任务写入最新照片数据。"
                  icon={<Calendar aria-hidden="true" className="size-5" />}
                  action={
                    policyFilter !== "all" ? (
                      <Button size="sm" variant="secondary" onClick={() => setPolicyFilter("all")}>
                        显示全部日期
                      </Button>
                    ) : undefined
                  }
                />
              </LayerCard>
            ) : viewMode === "photos" ? (
              <div className="space-y-basalt-layout">
                {waterfallHighlights.length > 0 ? (
                  <MasonryGrid
                    items={waterfallHighlights}
                    variant="gallery"
                    getKey={({ day, photo }) => `${day.dayKey}:${photo.localId}`}
                    getWeight={({ photo }) => photoMasonryWeight(photo)}
                    renderItem={({ day, photo }) => (
                      <MasonryPhotoCard
                        photo={photo}
                        href={`/day/${day.dayKey}`}
                        metaLeft={
                          <span className="font-mono tabular-nums">
                            {day.monthDay}{" "}
                            {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)}
                          </span>
                        }
                        metaRight={<span>{formatCategoryLabel(photo.effectiveCategory)}</span>}
                        caption={photo.captionZh ?? day.storyTitle ?? photo.filename}
                      />
                    )}
                  />
                ) : (
                  <LayerCard>
                    <LayerCard.Empty
                      title="暂无可展示的精选照片"
                      description="切换回「故事卡片」视图查看全部日期记录。"
                      icon={<Image aria-hidden="true" className="size-5" />}
                    />
                  </LayerCard>
                )}
                <InfiniteScrollSentinel
                  hasMore={hasMore}
                  loading={loadingMore}
                  error={error}
                  itemCount={days.length}
                  onLoadMore={loadMore}
                  onRetry={retryLoadMore}
                  loadingLabel="正在加载更多日期的照片..."
                  loadMoreLabel={`加载更多日期（剩余 ${Math.max(0, filteredTotalDays - days.length)} 天）`}
                  endLabel={`已加载全部 ${filteredTotalDays} 天云端归档照片`}
                />
              </div>
            ) : (
              <div className="space-y-basalt-layout">
                <MasonryGrid
                  items={days}
                  variant="days"
                  getKey={(day) => day.dayKey}
                  getWeight={dayCardWeight}
                  renderItem={(day) => <DayMasonryCard day={day} />}
                />
                <InfiniteScrollSentinel
                  hasMore={hasMore}
                  loading={loadingMore}
                  error={error}
                  itemCount={days.length}
                  onLoadMore={loadMore}
                  onRetry={retryLoadMore}
                  loadingLabel="正在加载更多每日故事..."
                  loadMoreLabel={`加载更多日期（剩余 ${Math.max(0, filteredTotalDays - days.length)} 天）`}
                  endLabel={`已显示全部 ${filteredTotalDays} 天归档故事`}
                />
              </div>
            )}
          </SectionRule>
        </>
      )}

      {/* Full-Library Lightbox Dialog */}
      <Dialog
        open={lightboxPhoto !== null}
        onOpenChange={(open) => {
          if (!open) {
            pendingAdvanceIndexRef.current = null;
            setLightboxPhotoId(null);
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
                  <div className="flex items-center gap-basalt-space-lg">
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
                    {archivedDayKeys.has(lightboxPhoto.dayKey) ? (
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
                      onValueChange={(val) => setLightboxSize(val as DesiredMediaSize)}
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
