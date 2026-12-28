import { Badge, Button, Input, LayerCard, SegmentControl, StatCard, StatGrid } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { Empty } from "@nocoo/basalt/components/empty";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import {
  Calendar,
  ChevronRight,
  Clock,
  Image,
  MapPin,
  RefreshCw,
  Search,
  Sparkles,
  Trash2,
  X,
} from "@nocoo/basalt/icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import {
  MasonryGrid,
  MasonryPhotoCard,
  computeMasonryAspectRatio,
  photoMasonryWeight,
} from "../components/MasonryPhotoCard.tsx";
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
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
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
          imgClassName="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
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
            imgClassName="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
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
            className={idx === 0 ? "row-span-2 size-full" : "size-full"}
            imgClassName="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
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
          className="size-full"
          imgClassName="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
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
    <LayerCard
      padding="none"
      className="group overflow-hidden transition-colors hover:border-basalt-ring/50"
    >
      <Link
        to={`/day/${day.dayKey}`}
        aria-label={`打开 ${day.dayKey} 单日剧场`}
        className="relative block focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
      >
        <DayCoverMosaic day={day} />
        <div className="pointer-events-none absolute top-2.5 left-2.5 flex flex-wrap items-center gap-1.5">
          <span className="rounded-sm bg-basalt-card/90 px-2 py-0.5 font-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground shadow-xs backdrop-blur-xs">
            {day.dayKey}
          </span>
          {day.pendingCurationCount > 0 ? (
            <Badge tone="warning" variant="soft" className="backdrop-blur-xs">
              {day.pendingCurationCount} 组待整理
            </Badge>
          ) : null}
        </div>
        <div className="pointer-events-none absolute top-2.5 right-2.5">
          <span className="rounded-sm bg-basalt-card/90 px-2 py-0.5 text-basalt-xs font-medium tabular-nums text-basalt-foreground shadow-xs backdrop-blur-xs">
            {day.photoCount} 张
          </span>
        </div>
      </Link>

      <div className="space-y-1.5 p-2.5">
        <div className="flex items-start justify-between gap-1.5">
          <Link to={`/day/${day.dayKey}`} className="min-w-0 flex-1">
            <h3 className="line-clamp-1 text-basalt-sm font-semibold text-basalt-foreground transition-colors group-hover:text-basalt-primary">
              {day.storyTitle ?? `${day.dayKey} 的生活记录`}
            </h3>
          </Link>
          <Badge tone={syncPolicyTone(day.syncPolicy)} variant="soft" className="shrink-0">
            {formatSyncPolicyLabel(day.syncPolicy)}
          </Badge>
        </div>

        {day.placeSummary ? (
          <div className="flex items-center gap-1 text-basalt-xs text-basalt-muted-foreground">
            <MapPin aria-hidden="true" className="size-3 shrink-0" />
            <span className="truncate">{day.placeSummary}</span>
          </div>
        ) : null}

        {day.storyBody ? (
          <p className="line-clamp-2 text-basalt-xs leading-relaxed text-basalt-muted-foreground">
            {day.storyBody}
          </p>
        ) : null}

        {day.keyActivities.length > 0 || day.moodTags.length > 0 ? (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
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
      </div>

      <div className="flex items-center justify-between gap-1.5 border-t border-basalt-border/50 px-2.5 py-1.5">
        <span className="truncate text-basalt-xs tabular-nums text-basalt-muted-foreground">
          {day.photoCount} 张照片
        </span>
        <Button asChild size="sm" variant="ghost" className="shrink-0 whitespace-nowrap px-2">
          <Link to={`/day/${day.dayKey}`}>
            进入单日剧场
            <ChevronRight aria-hidden="true" className="ml-0.5 size-3.5" />
          </Link>
        </Button>
      </div>
    </LayerCard>
  );
}

export function MemoriesView() {
  const compact = useCompactViewport();
  const [viewMode, setViewMode] = useState<TimelineViewMode>("days");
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
  } = useMemoriesTimeline();

  const isSearching = searchInput.trim().length > 0;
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
    <div className="space-y-basalt-space-lg">
      {!compact ? (
        <PageHeader
          title="时光回忆"
          description="按天还原生活轨迹与故事；Mac Bridge 在线直出原图，离线自动降级云端 R2 预览。"
          actions={
            <Button size="sm" variant="secondary" onClick={refresh}>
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
        className="flex flex-col gap-3 lg:flex-row lg:items-center lg:justify-between"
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
        <section className="space-y-basalt-space-md">
          <SectionRule
            title={`检索结果：「${searchInput.trim()}」`}
            actions={
              searchResult ? (
                <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                  命中 {searchResult.photos.length} 张照片 · {searchResult.days.length} 天
                </span>
              ) : null
            }
          />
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
            <div className="space-y-basalt-space-md">
              {searchResult.days.length > 0 ? (
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
                  {searchResult.days.map((d) => (
                    <LayerCard
                      key={d.dayKey}
                      padding="sm"
                      className="flex items-center justify-between gap-3"
                    >
                      <div className="min-w-0 space-y-1">
                        <div className="flex items-center gap-2">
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
        </section>
      ) : (
        <>
          {otdCards ? (
            <section className="space-y-basalt-space-sm">
              <SectionRule
                title={otdCards.title}
                actions={
                  <span className="flex items-center gap-1 text-basalt-xs text-basalt-muted-foreground">
                    <Clock aria-hidden="true" className="size-3.5" />
                    跨年份同期回顾
                  </span>
                }
              />
              {otdCards.items.length === 1 && otdCards.items[0] ? (
                <LayerCard
                  padding="none"
                  className="group overflow-hidden transition-colors hover:border-basalt-ring/50"
                >
                  <div className="grid grid-cols-1 md:grid-cols-[240px_1fr]">
                    <Link
                      to={`/day/${otdCards.items[0].dayKey}`}
                      className="relative block overflow-hidden focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
                    >
                      <DayCoverMosaic day={otdCards.items[0]} />
                      <span className="pointer-events-none absolute top-2.5 left-2.5 rounded-sm bg-basalt-card/90 px-2 py-0.5 font-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground backdrop-blur-xs">
                        {otdCards.items[0].dayKey}
                      </span>
                      <span className="pointer-events-none absolute top-2.5 right-2.5 rounded-sm bg-basalt-card/90 px-2 py-0.5 text-basalt-xs tabular-nums text-basalt-foreground backdrop-blur-xs">
                        {otdCards.items[0].photoCount} 张
                      </span>
                    </Link>
                    <div className="flex min-w-0 flex-col justify-between gap-3 p-4">
                      <div className="space-y-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-basalt-xs text-basalt-muted-foreground">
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
                          <p className="flex items-center gap-1.5 text-basalt-xs text-basalt-muted-foreground">
                            <MapPin aria-hidden="true" className="size-3.5 shrink-0" />
                            <span className="truncate">{otdCards.items[0].placeSummary}</span>
                          </p>
                        ) : null}
                        {otdCards.items[0].storyBody ? (
                          <p className="line-clamp-3 text-basalt-sm leading-relaxed text-basalt-muted-foreground">
                            {otdCards.items[0].storyBody}
                          </p>
                        ) : null}
                      </div>
                      <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
                        <div className="flex flex-wrap items-center gap-1.5">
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
                      ? "grid grid-cols-1 gap-3 md:grid-cols-2"
                      : "grid grid-cols-1 gap-3 md:grid-cols-3"
                  }
                >
                  {otdCards.items.slice(0, 3).map((d) => (
                    <LayerCard
                      key={d.dayKey}
                      padding="none"
                      className="group overflow-hidden transition-colors hover:border-basalt-ring/50"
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
                              imgClassName="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
                            />
                          ) : (
                            <div className="flex size-full items-center justify-center bg-basalt-muted/40 text-basalt-xs text-basalt-muted-foreground">
                              暂无预览
                            </div>
                          )}
                          <span className="pointer-events-none absolute top-2 left-2 rounded-sm bg-basalt-card/90 px-2 py-0.5 font-mono text-basalt-xs font-semibold tabular-nums text-basalt-foreground backdrop-blur-xs">
                            {d.dayKey}
                          </span>
                          <span className="pointer-events-none absolute top-2 right-2 rounded-sm bg-basalt-card/90 px-2 py-0.5 text-basalt-xs tabular-nums text-basalt-foreground backdrop-blur-xs">
                            {d.photoCount} 张
                          </span>
                        </div>
                        <div className="space-y-0.5 p-3">
                          <p className="line-clamp-1 text-basalt-sm font-semibold text-basalt-foreground transition-colors group-hover:text-basalt-primary">
                            {d.storyTitle ?? d.placeSummary ?? d.dayKey}
                          </p>
                          {d.placeSummary ? (
                            <p className="truncate text-basalt-xs text-basalt-muted-foreground">
                              {d.placeSummary}
                            </p>
                          ) : null}
                        </div>
                      </Link>
                    </LayerCard>
                  ))}
                </div>
              )}
            </section>
          ) : null}

          <section className="space-y-basalt-space-md">
            <SectionRule
              title="每日时光流"
              actions={
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                    {filteredTotalDays > days.length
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
            />
            {loading && days.length === 0 ? (
              viewMode === "photos" ? (
                <MasonryPhotoSkeletonGrid count={12} />
              ) : (
                <MasonryDaySkeletonGrid count={10} />
              )
            ) : days.length === 0 ? (
              <LayerCard>
                <Empty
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
              <div className="space-y-basalt-space-md">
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
                    <Empty
                      title="暂无可展示的精选照片"
                      description="切换回「故事卡片」视图查看全部日期记录。"
                      icon={<Image aria-hidden="true" className="size-5" />}
                    />
                  </LayerCard>
                )}
                {hasMore ? (
                  <div className="flex justify-center pt-1">
                    <Button variant="secondary" loading={loadingMore} onClick={loadMore}>
                      加载更多日期（剩余 {filteredTotalDays - days.length} 天）
                    </Button>
                  </div>
                ) : null}
              </div>
            ) : (
              <div className="space-y-basalt-space-md">
                <MasonryGrid
                  items={days}
                  variant="days"
                  getKey={(day) => day.dayKey}
                  getWeight={dayCardWeight}
                  renderItem={(day) => <DayMasonryCard day={day} />}
                />
                {hasMore ? (
                  <div className="flex justify-center pt-1">
                    <Button variant="secondary" loading={loadingMore} onClick={loadMore}>
                      加载更多日期（剩余 {filteredTotalDays - days.length} 天）
                    </Button>
                  </div>
                ) : null}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  );
}
