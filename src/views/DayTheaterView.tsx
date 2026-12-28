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
  Skeleton,
} from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { Empty } from "@nocoo/basalt/components/empty";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import {
  Calendar,
  ChevronLeft,
  ChevronRight,
  Heart,
  Layers,
  MapPin,
  Sparkles,
  Users,
} from "@nocoo/basalt/icons";
import { useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import {
  type AlbumPhoto,
  type SyncPolicy,
  formatBytes,
  formatCategoryLabel,
  formatDayHeading,
  formatSyncPolicyLabel,
  formatTimeOfDay,
  syncPolicyTone,
} from "../models/album.ts";
import type { DesiredMediaSize } from "../models/media-router.ts";
import { useBridgeSession } from "../viewmodels/BridgeSessionContext.tsx";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { useDayTheater } from "../viewmodels/useDayTheater.ts";

const DAY_SYNC_POLICY_OPTIONS = [
  { value: "hd_preview", label: "云端高清" },
  { value: "thumb_only", label: "仅缩略图" },
  { value: "none", label: "仅存本机" },
] as const;

const EMPTY_PHOTOS: readonly AlbumPhoto[] = [];

function isInteractiveKeyTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.closest(
      'input, textarea, select, button, a, [role="radiogroup"], [role="group"], [role="tablist"], [role="slider"]',
    ) !== null
  );
}

/** Domain-specific media tile button (no Basalt equivalent for full-bleed photo grid cards). */
function PhotoTile({
  photo,
  onSelect,
}: {
  photo: AlbumPhoto;
  onSelect: (localId: string) => void;
}) {
  return (
    <LayerCard
      padding="none"
      className="group overflow-hidden transition-colors hover:border-basalt-ring/40"
    >
      <button
        type="button"
        onClick={() => onSelect(photo.localId)}
        className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
      >
        <div className="relative aspect-[4/3] w-full">
          <PhotoFrame
            photo={photo}
            desiredSize="thumb"
            className="size-full"
            imgClassName="size-full object-cover transition-transform duration-300 group-hover:scale-[1.02]"
            showSourceBadge
          />
          <div className="pointer-events-none absolute top-2 left-2 flex items-center gap-1">
            {photo.isFavorite ? (
              <Badge tone="danger" variant="soft">
                <Heart aria-hidden="true" className="mr-0.5 size-3" />
                收藏
              </Badge>
            ) : null}
            {photo.decision === "stage_delete" ? (
              <Badge tone="warning" variant="soft">
                待删
              </Badge>
            ) : null}
          </div>
        </div>
        <div className="space-y-1 p-basalt-space-sm">
          <div className="flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
            <span className="font-mono tabular-nums">
              {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)}
            </span>
            <span>{formatCategoryLabel(photo.effectiveCategory)}</span>
          </div>
          <p className="line-clamp-2 text-basalt-sm text-basalt-foreground">
            {photo.captionZh ?? photo.filename}
          </p>
        </div>
      </button>
    </LayerCard>
  );
}

export function DayTheaterView() {
  const { dayKey } = useParams<{ dayKey?: string }>();
  const navigate = useNavigate();
  const compact = useCompactViewport();
  const { bridgeOnline, forceOfflinePreview } = useBridgeSession();
  const {
    resolvedDayKey,
    detail,
    loading,
    error,
    updatingPolicy,
    selectedPhotoId,
    setSelectedPhotoId,
    updateSyncPolicy,
    reload,
  } = useDayTheater(dayKey);

  const [lightboxSize, setLightboxSize] = useState<DesiredMediaSize>("hd");

  const photos = detail?.photos ?? EMPTY_PHOTOS;
  const selectedIndex = useMemo(
    () => (selectedPhotoId ? photos.findIndex((p) => p.localId === selectedPhotoId) : -1),
    [photos, selectedPhotoId],
  );
  const selectedPhoto = selectedIndex >= 0 ? photos[selectedIndex] : null;

  useEffect(() => {
    if (!selectedPhotoId) return;
    setLightboxSize("hd");
  }, [selectedPhotoId]);

  useEffect(() => {
    if (selectedIndex < 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || isInteractiveKeyTarget(e.target)) return;
      if (e.key === "ArrowLeft" && selectedIndex > 0) {
        const prev = photos[selectedIndex - 1];
        if (prev) setSelectedPhotoId(prev.localId);
      } else if (e.key === "ArrowRight" && selectedIndex < photos.length - 1) {
        const next = photos[selectedIndex + 1];
        if (next) setSelectedPhotoId(next.localId);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selectedIndex, photos, setSelectedPhotoId]);

  const fallbackHeading = dayKey ? formatDayHeading(dayKey) : "单日剧场";

  if (loading && !detail) {
    return (
      <div className="space-y-basalt-layout">
        {!compact ? (
          <PageHeader
            breadcrumbs={[{ href: "/", label: "时光回忆" }, { label: dayKey ?? "加载中" }]}
            title={fallbackHeading}
            description="正在载入当日场景时间轴与还原故事..."
          />
        ) : null}
        <Skeleton className="h-36 w-full rounded-lg" />
        <div className="grid grid-cols-2 gap-basalt-space-md md:grid-cols-4">
          {Array.from({ length: 8 }).map((_, idx) => (
            <Skeleton key={idx} className="aspect-[4/3] rounded-lg" />
          ))}
        </div>
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-basalt-layout">
        {!compact ? (
          <PageHeader
            breadcrumbs={[{ href: "/", label: "时光回忆" }, { label: dayKey ?? "错误" }]}
            title={fallbackHeading}
            description="单日剧场加载遇到异常"
          />
        ) : null}
        <Banner
          tone="danger"
          title="加载单日剧场失败"
          description={error}
          action={<Banner.Action onClick={() => void reload()}>重试</Banner.Action>}
        />
      </div>
    );
  }

  if (!detail) {
    return (
      <div className="space-y-basalt-layout">
        {!compact ? (
          <PageHeader
            breadcrumbs={[{ href: "/", label: "时光回忆" }, { label: "单日剧场" }]}
            title="单日剧场"
            description="时间轴、地点轨迹、场景章节与每日还原故事"
          />
        ) : null}
        <LayerCard>
          <Empty
            title="尚未归档任何日期"
            description="请先在 Mac 本机运行同步，导入照片与每日故事。"
            icon={<Calendar aria-hidden="true" className="size-5" />}
          />
        </LayerCard>
      </div>
    );
  }

  const { day, scenes, unassignedPhotos, burstClusters, navigation } = detail;
  const activePolicyValue = day.syncPolicy === "inherit" ? "hd_preview" : day.syncPolicy;
  const defaultTzOffset = photos[0]?.captureTzOffset ?? 0;
  const policyDisabled = loading || updatingPolicy || day.dayKey !== resolvedDayKey;

  return (
    <div className="space-y-basalt-layout">
      {!compact ? (
        <PageHeader
          breadcrumbs={[{ href: "/", label: "时光回忆" }, { label: day.dayKey }]}
          title={formatDayHeading(day.dayKey)}
          description={day.placeSummary ?? `${day.photoCount} 张照片 · ${scenes.length} 个场景章节`}
          actions={
            <div className="flex items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                disabled={!navigation.prevDayKey}
                onClick={() => navigation.prevDayKey && navigate(`/day/${navigation.prevDayKey}`)}
              >
                <ChevronLeft aria-hidden="true" className="mr-1 size-3.5" />
                前一天
              </Button>
              <Button
                size="sm"
                variant="secondary"
                disabled={!navigation.nextDayKey}
                onClick={() => navigation.nextDayKey && navigate(`/day/${navigation.nextDayKey}`)}
              >
                后一天
                <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
              </Button>
            </div>
          }
        />
      ) : null}

      {/* Story + Cloud Sync Policy Controls */}
      <LayerCard className="space-y-basalt-space-md">
        <div className="flex flex-col gap-basalt-space-md lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 space-y-basalt-space-xs">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone={syncPolicyTone(day.syncPolicy)} variant="soft">
                云端策略：{formatSyncPolicyLabel(day.syncPolicy)}
              </Badge>
              <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                {day.photoCount} 张照片 · {scenes.length} 个场景
              </span>
              {day.storyModel ? (
                <span className="font-mono text-basalt-xs text-basalt-muted-foreground">
                  {day.storyModel}
                </span>
              ) : null}
            </div>
            <h2 className="text-basalt-xl font-semibold text-basalt-foreground">
              {day.storyTitle ?? `${day.dayKey} 的这一天`}
            </h2>
            {day.placeSummary ? (
              <p className="flex items-center gap-1.5 text-basalt-sm text-basalt-muted-foreground">
                <MapPin aria-hidden="true" className="size-3.5 shrink-0" />
                {day.placeSummary}
              </p>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-col items-start gap-1.5 lg:items-end">
            <span className="text-basalt-xs text-basalt-muted-foreground">
              切换当日云端缓存档位（降级将立即清理 R2 对象）
            </span>
            <SegmentControl
              appearance="surface"
              legend="当日云端缓存策略"
              disabled={policyDisabled}
              value={activePolicyValue}
              onValueChange={(next) => void updateSyncPolicy(next as SyncPolicy)}
              options={DAY_SYNC_POLICY_OPTIONS}
            />
          </div>
        </div>

        {day.storyBody ? (
          <LayerCard.Well className="p-basalt-space-md">
            <p className="text-basalt-base leading-relaxed text-basalt-foreground">
              {day.storyBody}
            </p>
          </LayerCard.Well>
        ) : null}

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {day.keyActivities.map((act) => (
              <Badge key={act} tone="neutral" variant="soft">
                {act}
              </Badge>
            ))}
            {day.moodTags.map((mood) => (
              <Badge key={mood} tone="info" variant="soft">
                {mood}
              </Badge>
            ))}
          </div>
          {burstClusters.length > 0 ? (
            <Button asChild size="sm" variant="secondary">
              <Link to={`/curation?day=${day.dayKey}`}>
                <Sparkles aria-hidden="true" className="mr-1.5 size-3.5" />
                当日 {burstClusters.length} 组连拍待精选
              </Link>
            </Button>
          ) : null}
        </div>
      </LayerCard>

      {/* Scene Chapters */}
      <div className="space-y-basalt-layout">
        {scenes.map((scene) => {
          const sceneTz = scene.photos[0]?.captureTzOffset ?? defaultTzOffset;
          return (
            <section key={scene.id} className="space-y-basalt-space-sm">
              <SectionRule
                variant="heading"
                title={
                  <span className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-basalt-sm tabular-nums text-basalt-primary">
                      {formatTimeOfDay(scene.startTs, sceneTz)}–
                      {formatTimeOfDay(scene.endTs, sceneTz)}
                    </span>
                    <span>{scene.sceneTitle ?? `场景 #${scene.seqIndex + 1}`}</span>
                  </span>
                }
                actions={
                  <div className="flex items-center gap-2 text-basalt-xs text-basalt-muted-foreground">
                    {scene.placeLabel ? (
                      <span className="flex items-center gap-1">
                        <MapPin aria-hidden="true" className="size-3.5" />
                        {scene.placeLabel}
                      </span>
                    ) : null}
                    <span className="tabular-nums">{scene.photoCount} 张</span>
                  </div>
                }
              />
              {scene.storySnippet ? (
                <p className="text-basalt-base text-basalt-muted-foreground">
                  {scene.storySnippet}
                </p>
              ) : null}
              {scene.decisionTip ? (
                <p className="flex items-center gap-1.5 text-basalt-sm text-basalt-muted-foreground">
                  <Layers aria-hidden="true" className="size-3.5 shrink-0 text-basalt-primary" />
                  精选提示：{scene.decisionTip}
                </p>
              ) : null}
              <div className="grid grid-cols-2 gap-basalt-space-md sm:grid-cols-3 lg:grid-cols-4">
                {scene.photos.map((photo) => (
                  <PhotoTile
                    key={photo.localId}
                    photo={photo}
                    onSelect={(id) => setSelectedPhotoId(id)}
                  />
                ))}
              </div>
            </section>
          );
        })}

        {unassignedPhotos.length > 0 ? (
          <section className="space-y-basalt-space-sm">
            <SectionRule
              title="当日其余照片"
              actions={
                <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                  {unassignedPhotos.length} 张
                </span>
              }
            />
            <div className="grid grid-cols-2 gap-basalt-space-md sm:grid-cols-3 lg:grid-cols-4">
              {unassignedPhotos.map((photo) => (
                <PhotoTile
                  key={photo.localId}
                  photo={photo}
                  onSelect={(id) => setSelectedPhotoId(id)}
                />
              ))}
            </div>
          </section>
        ) : null}
      </div>

      {/* Lightbox Dialog */}
      <Dialog
        open={selectedPhoto !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedPhotoId(null);
        }}
      >
        <DialogContent size="xl" className="max-h-[90vh] overflow-y-auto">
          {selectedPhoto ? (
            <>
              <DialogHeader>
                <DialogTitle className="flex flex-wrap items-center gap-2 pr-8">
                  <span className="font-mono text-basalt-base">{selectedPhoto.filename}</span>
                  <Badge tone="neutral" variant="soft">
                    {formatCategoryLabel(selectedPhoto.effectiveCategory)}
                  </Badge>
                  <Badge tone={syncPolicyTone(selectedPhoto.cloudSyncTier)} variant="soft">
                    {formatSyncPolicyLabel(selectedPhoto.cloudSyncTier)}
                  </Badge>
                </DialogTitle>
                <DialogDescription>
                  {selectedPhoto.dayKey}{" "}
                  {formatTimeOfDay(selectedPhoto.creationTs, selectedPhoto.captureTzOffset)} ·{" "}
                  {selectedPhoto.pixelWidth}×{selectedPhoto.pixelHeight} ·{" "}
                  {formatBytes(selectedPhoto.origBytes)}
                  {selectedPhoto.placeLabel ? ` · ${selectedPhoto.placeLabel}` : ""}
                </DialogDescription>
              </DialogHeader>

              <div className="space-y-basalt-space-md">
                <div className="relative overflow-hidden rounded-md bg-basalt-background">
                  <PhotoFrame
                    photo={selectedPhoto}
                    desiredSize={lightboxSize}
                    loading="eager"
                    className="flex max-h-[58vh] min-h-64 items-center justify-center"
                    imgClassName="max-h-[58vh] w-auto max-w-full object-contain"
                    showSourceBadge
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={selectedIndex <= 0}
                      onClick={() => {
                        const prev = photos[selectedIndex - 1];
                        if (prev) setSelectedPhotoId(prev.localId);
                      }}
                    >
                      <ChevronLeft aria-hidden="true" className="mr-1 size-3.5" />
                      上一张
                    </Button>
                    <span className="font-mono text-basalt-xs tabular-nums text-basalt-muted-foreground">
                      {selectedIndex + 1} / {photos.length}
                    </span>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={selectedIndex >= photos.length - 1}
                      onClick={() => {
                        const next = photos[selectedIndex + 1];
                        if (next) setSelectedPhotoId(next.localId);
                      }}
                    >
                      下一张
                      <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
                    </Button>
                  </div>

                  {bridgeOnline && !forceOfflinePreview ? (
                    <SegmentControl
                      appearance="surface"
                      legend="灯箱清晰度选择"
                      value={lightboxSize}
                      onValueChange={(val) => setLightboxSize(val as DesiredMediaSize)}
                      options={[
                        { value: "hd", label: "Bridge 2048px" },
                        { value: "original", label: "Apple 原图" },
                      ]}
                    />
                  ) : null}
                </div>

                {selectedPhoto.captionZh ? (
                  <LayerCard.Well className="p-basalt-space-sm">
                    <p className="text-basalt-base text-basalt-foreground">
                      {selectedPhoto.captionZh}
                    </p>
                  </LayerCard.Well>
                ) : null}

                <div className="flex flex-wrap items-center gap-2">
                  {(selectedPhoto.faces ?? [])
                    .filter((f) => f.personLabel)
                    .map((face) => (
                      <Badge key={face.id} tone="info" variant="soft">
                        <Users aria-hidden="true" className="mr-1 size-3" />
                        {face.personLabel}
                      </Badge>
                    ))}
                  {selectedPhoto.sceneTags.map((tag) => (
                    <Badge key={tag} tone="neutral" variant="soft">
                      #{tag}
                    </Badge>
                  ))}
                  {selectedPhoto.qualScore !== null ? (
                    <Badge tone="neutral" variant="soft">
                      质检分 {selectedPhoto.qualScore.toFixed(2)}
                    </Badge>
                  ) : null}
                  {selectedPhoto.blurProb !== null ? (
                    <Badge
                      tone={selectedPhoto.blurProb >= 0.5 ? "warning" : "success"}
                      variant="soft"
                    >
                      模糊度 {(selectedPhoto.blurProb * 100).toFixed(0)}%
                    </Badge>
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
