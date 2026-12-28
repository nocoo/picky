import {
  Badge,
  Button,
  Input,
  LayerCard,
  SegmentControl,
  Skeleton,
  StatCard,
  StatGrid,
} from "@nocoo/basalt";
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
import { Link } from "react-router";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import {
  type DaySummary,
  formatCategoryLabel,
  formatDayHeading,
  formatSyncPolicyLabel,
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

function DayTimelineCard({ day }: { day: DaySummary }) {
  const highlights = day.highlights.slice(0, 4);
  return (
    <LayerCard className="overflow-hidden transition-colors hover:border-basalt-ring/40">
      <div className="grid grid-cols-1 gap-basalt-space-md md:grid-cols-[1fr_280px]">
        <div className="flex min-w-0 flex-col justify-between gap-basalt-space-sm">
          <div className="space-y-basalt-space-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Link
                to={`/day/${day.dayKey}`}
                className="font-mono text-basalt-sm font-semibold text-basalt-primary hover:underline"
              >
                {day.dayKey}
              </Link>
              <span className="text-basalt-sm text-basalt-muted-foreground">
                {formatDayHeading(day.dayKey)}
              </span>
              <Badge tone={syncPolicyTone(day.syncPolicy)} variant="soft">
                {formatSyncPolicyLabel(day.syncPolicy)}
              </Badge>
              {day.pendingCurationCount > 0 ? (
                <Badge tone="warning" variant="soft">
                  {day.pendingCurationCount} 组待整理
                </Badge>
              ) : null}
            </div>

            <Link to={`/day/${day.dayKey}`} className="group block">
              <h3 className="text-basalt-lg font-semibold text-basalt-foreground transition-colors group-hover:text-basalt-primary">
                {day.storyTitle ?? `${day.dayKey} 的生活记录`}
              </h3>
            </Link>

            {day.placeSummary ? (
              <div className="flex items-center gap-1.5 text-basalt-sm text-basalt-muted-foreground">
                <MapPin aria-hidden="true" className="size-3.5 shrink-0" />
                <span className="truncate">{day.placeSummary}</span>
              </div>
            ) : null}

            {day.storyBody ? (
              <p className="line-clamp-2 text-basalt-base text-basalt-muted-foreground">
                {day.storyBody}
              </p>
            ) : null}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
            <div className="flex flex-wrap items-center gap-1.5">
              {day.keyActivities.slice(0, 3).map((act) => (
                <Badge key={act} tone="neutral" variant="soft">
                  {act}
                </Badge>
              ))}
              {day.moodTags.slice(0, 2).map((mood) => (
                <Badge key={mood} tone="info" variant="soft">
                  {mood}
                </Badge>
              ))}
            </div>
            <div className="flex items-center gap-3">
              <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                {day.photoCount} 张照片
              </span>
              <Button asChild size="sm" variant="ghost">
                <Link to={`/day/${day.dayKey}`}>
                  进入单日剧场
                  <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
                </Link>
              </Button>
            </div>
          </div>
        </div>

        <Link
          to={`/day/${day.dayKey}`}
          aria-label={`打开 ${day.dayKey} 单日剧场`}
          className="grid aspect-[16/10] grid-cols-2 gap-1.5 overflow-hidden rounded-[var(--basalt-nested-radius)] md:aspect-auto md:h-44"
        >
          {highlights.length > 0 ? (
            highlights.map((photo, idx) => (
              <PhotoFrame
                key={photo.localId}
                photo={photo}
                desiredSize="thumb"
                className={
                  highlights.length === 1
                    ? "col-span-2 row-span-2 rounded-sm"
                    : highlights.length === 3 && idx === 0
                      ? "row-span-2 rounded-sm"
                      : "rounded-sm"
                }
              />
            ))
          ) : (
            <div className="col-span-2 flex items-center justify-center rounded-sm bg-basalt-muted/40 text-basalt-xs text-basalt-muted-foreground">
              暂无封面照片
            </div>
          )}
        </Link>
      </div>
    </LayerCard>
  );
}

export function MemoriesView() {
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
  } = useMemoriesTimeline();

  const isSearching = searchInput.trim().length > 0;
  const otdCards =
    onThisDay && onThisDay.exactMatches.length > 0
      ? { title: `历史上的今天 (${onThisDay.monthDay})`, items: onThisDay.exactMatches }
      : onThisDay && onThisDay.nearbyMatches.length > 0
        ? { title: `近期同期回忆 (${onThisDay.monthDay} ±3天)`, items: onThisDay.nearbyMatches }
        : null;

  return (
    <div className="space-y-basalt-layout">
      {!compact ? (
        <PageHeader
          title="时光回忆"
          description="按天还原生活轨迹与故事；本机 Mac Bridge 在线直出原图，离线自动降级云端 R2 预览。"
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
              ? `高清 ${stats.hdPreviewPhotos} · 缩略 ${stats.thumbOnlyPhotos} · 仅本机 ${stats.localOnlyPhotos}`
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
        className="flex flex-col gap-basalt-space-sm lg:flex-row lg:items-center lg:justify-between"
      >
        <div className="relative flex-1">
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
        <SegmentControl
          appearance="surface"
          legend="云端预览策略筛选"
          value={policyFilter}
          onValueChange={(val) => setPolicyFilter(val as TimelinePolicyFilter)}
          options={POLICY_FILTER_OPTIONS}
        />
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
            <div className="grid grid-cols-2 gap-basalt-space-md md:grid-cols-4">
              {Array.from({ length: 4 }).map((_, i) => (
                <Skeleton key={i} className="h-44 rounded-md" />
              ))}
            </div>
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
            <div className="space-y-basalt-space-lg">
              {searchResult.days.length > 0 ? (
                <div className="grid grid-cols-1 gap-basalt-space-md md:grid-cols-2">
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
                        <p className="truncate text-basalt-base font-medium text-basalt-foreground">
                          {d.storyTitle ?? d.placeSummary ?? d.dayKey}
                        </p>
                      </div>
                      <Button asChild size="sm" variant="ghost">
                        <Link to={`/day/${d.dayKey}`}>打开</Link>
                      </Button>
                    </LayerCard>
                  ))}
                </div>
              ) : null}

              <div className="grid grid-cols-2 gap-basalt-space-md sm:grid-cols-3 lg:grid-cols-4">
                {searchResult.photos.map((photo) => (
                  <LayerCard key={photo.localId} padding="none" className="overflow-hidden">
                    <Link to={`/day/${photo.dayKey}`} className="block">
                      <PhotoFrame
                        photo={photo}
                        desiredSize="thumb"
                        className="aspect-[4/3]"
                        showSourceBadge
                      />
                      <div className="space-y-1 p-basalt-space-sm">
                        <div className="flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
                          <span className="font-mono">{photo.dayKey}</span>
                          <span>{formatCategoryLabel(photo.effectiveCategory)}</span>
                        </div>
                        <p className="line-clamp-2 text-basalt-sm text-basalt-foreground">
                          {photo.captionZh ?? photo.filename}
                        </p>
                      </div>
                    </Link>
                  </LayerCard>
                ))}
              </div>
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
              <div className="grid grid-cols-1 gap-basalt-space-md md:grid-cols-3">
                {otdCards.items.slice(0, 3).map((d) => (
                  <LayerCard key={d.dayKey} padding="none" className="overflow-hidden">
                    <Link to={`/day/${d.dayKey}`} className="block">
                      <div className="aspect-[16/9] w-full">
                        {d.highlights[0] ? (
                          <PhotoFrame
                            photo={d.highlights[0]}
                            desiredSize="thumb"
                            className="size-full"
                          />
                        ) : (
                          <div className="flex size-full items-center justify-center bg-basalt-muted/40 text-basalt-xs text-basalt-muted-foreground">
                            暂无预览
                          </div>
                        )}
                      </div>
                      <div className="space-y-1 p-basalt-space-md">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-mono text-basalt-xs font-semibold text-basalt-primary">
                            {d.dayKey}
                          </span>
                          <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                            {d.photoCount} 张
                          </span>
                        </div>
                        <p className="line-clamp-1 text-basalt-base font-medium text-basalt-foreground">
                          {d.storyTitle ?? d.placeSummary ?? d.dayKey}
                        </p>
                      </div>
                    </Link>
                  </LayerCard>
                ))}
              </div>
            </section>
          ) : null}

          <section className="space-y-basalt-space-md">
            <SectionRule
              title="每日时光流"
              actions={
                <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                  {filteredTotalDays > days.length
                    ? `已加载 ${days.length} / 共 ${filteredTotalDays} 天`
                    : `共 ${filteredTotalDays} 天`}
                </span>
              }
            />
            {loading && days.length === 0 ? (
              <div className="space-y-basalt-space-md">
                {Array.from({ length: 3 }).map((_, idx) => (
                  <Skeleton key={idx} className="h-44 w-full rounded-lg" />
                ))}
              </div>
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
            ) : (
              <div className="space-y-basalt-space-md">
                {days.map((day) => (
                  <DayTimelineCard key={day.dayKey} day={day} />
                ))}
                {hasMore ? (
                  <div className="flex justify-center pt-2">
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
