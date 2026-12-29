import { Badge, Button, Input, LayerCard, SegmentControl, StatCard, StatGrid } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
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
  WandSparkles,
  X,
} from "@nocoo/basalt/icons";
import { Link } from "react-router";
import { InfiniteScrollSentinel } from "../components/InfiniteScrollSentinel.tsx";
import { MasonryGrid, MasonryPhotoCard } from "../components/MasonryPhotoCard.tsx";
import { MasonryDaySkeletonGrid, SearchResultSkeleton } from "../components/PageSkeletons.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import {
  type DaySummary,
  formatCategoryLabel,
  formatDayHeading,
  formatSyncPolicyLabel,
  syncPolicyTone,
} from "../models/album.ts";
import { computeMasonryAspectRatio, photoMasonryWeight } from "../models/masonry.ts";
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
        <Button asChild size="sm" variant="ghost" className="shrink-0 whitespace-nowrap px-2">
          <Link to={`/organize/${day.dayKey}`}>
            <WandSparkles aria-hidden="true" className="mr-1 size-3.5" />
            重新整理
          </Link>
        </Button>
        <Button asChild size="sm" variant="ghost" className="shrink-0 whitespace-nowrap px-2">
          <Link to={`/day/${day.dayKey}`}>
            进入剧场
            <ChevronRight aria-hidden="true" className="ml-0.5 size-3.5" />
          </Link>
        </Button>
      </LayerCard.Footer>
    </LayerCard>
  );
}

export function StoriesView() {
  const compact = useCompactViewport();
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

  const otdCards =
    onThisDay && onThisDay.exactMatches.length > 0
      ? { title: `历史上的今天 (${onThisDay.monthDay})`, items: onThisDay.exactMatches }
      : onThisDay && onThisDay.nearbyMatches.length > 0
        ? { title: `近期同期回忆 (${onThisDay.monthDay} ±3天)`, items: onThisDay.nearbyMatches }
        : null;

  return (
    <div className="space-y-basalt-layout-lg">
      {!compact ? (
        <PageHeader
          title="每日故事"
          description="按天归档生活故事、场景轨迹与历史上的今天；已同步云端 D1 与 R2，支持随时全文检索。"
          actions={
            <div className="flex items-center gap-basalt-space-md">
              <Button asChild size="sm" variant="default">
                <Link to="/organize">
                  <WandSparkles aria-hidden="true" className="mr-1.5 size-3.5" />
                  整理新的一天
                </Link>
              </Button>
              <Button size="sm" variant="secondary" onClick={refresh}>
                <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
                刷新
              </Button>
            </div>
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
          title="云端归档照片"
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
              <Link to="/curation">去审片</Link>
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
          title="无法加载每日故事"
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
                    返回全部故事
                  </Button>
                }
              />
            </LayerCard>
          ) : searchResult ? (
            <div className="space-y-basalt-layout">
              {searchResult.days.length > 0 ? (
                <div
                  className={
                    searchResult.days.length === 1
                      ? "grid max-w-xl grid-cols-1 gap-basalt-layout-sm"
                      : "grid grid-cols-1 gap-basalt-layout-sm md:grid-cols-2 xl:grid-cols-3"
                  }
                >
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
                <span className="inline-flex items-center gap-1.5 text-basalt-xs text-basalt-muted-foreground">
                  <Clock aria-hidden="true" className="size-3.5" />
                  同期回忆速览
                </span>
              }
            >
              <div
                className={
                  otdCards.items.length === 1
                    ? "grid max-w-xl grid-cols-1 gap-basalt-layout-sm"
                    : "grid grid-cols-1 gap-basalt-layout-sm md:grid-cols-2 xl:grid-cols-3"
                }
              >
                {otdCards.items.slice(0, 3).map((day) => (
                  <LayerCard
                    key={day.dayKey}
                    className="group transition-colors hover:ring-basalt-ring/50"
                  >
                    <Link to={`/day/${day.dayKey}`} className="block">
                      <LayerCard.Body className="flex items-center gap-basalt-layout-sm">
                        {day.highlights[0] ? (
                          <div className="size-16 shrink-0 overflow-hidden rounded-basalt-sm bg-basalt-muted/40">
                            <PhotoFrame
                              photo={day.highlights[0]}
                              desiredSize="thumb"
                              compactPlaceholder
                              className="size-full"
                              imgClassName="size-full object-cover"
                            />
                          </div>
                        ) : null}
                        <div className="min-w-0 flex-1 space-y-basalt-space-sm">
                          <div className="flex items-center gap-basalt-space-md">
                            <span className="font-mono text-basalt-xs font-semibold text-basalt-primary">
                              {formatDayHeading(day.dayKey)}
                            </span>
                            <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                              {day.photoCount} 张
                            </span>
                          </div>
                          <p className="line-clamp-1 text-basalt-base font-semibold text-basalt-foreground group-hover:text-basalt-primary">
                            {day.storyTitle ?? `${day.dayKey} 的回忆`}
                          </p>
                          {day.storyBody ? (
                            <p className="line-clamp-1 text-basalt-sm text-basalt-muted-foreground">
                              {day.storyBody}
                            </p>
                          ) : null}
                        </div>
                      </LayerCard.Body>
                    </Link>
                  </LayerCard>
                ))}
              </div>
            </SectionRule>
          ) : null}

          <SectionRule
            title="每日故事时间线"
            actions={
              <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                已载入 {days.length} / {filteredTotalDays} 天
              </span>
            }
          >
            {loading && days.length === 0 ? (
              <MasonryDaySkeletonGrid count={10} />
            ) : days.length === 0 ? (
              <LayerCard>
                <LayerCard.Empty
                  title="当前筛选下暂无每日故事"
                  description="切换云端同步策略筛选，或前往「每日整理」用 AI 一键生成每日故事并同步云端。"
                  icon={<Calendar aria-hidden="true" className="size-5" />}
                  action={
                    policyFilter !== "all" ? (
                      <Button size="sm" variant="secondary" onClick={() => setPolicyFilter("all")}>
                        显示全部日期
                      </Button>
                    ) : (
                      <Button asChild size="sm" variant="default">
                        <Link to="/organize">去整理第一天</Link>
                      </Button>
                    )
                  }
                />
              </LayerCard>
            ) : (
              <div className="space-y-basalt-layout">
                <MasonryGrid
                  items={days}
                  variant="days"
                  getKey={(day) => day.dayKey}
                  getWeight={(day) => dayCardWeight(day)}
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
    </div>
  );
}
