import { Badge, Button, LayerCard, SegmentControl } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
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
  WandSparkles,
} from "@nocoo/basalt/icons";
import { useCallback, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ImmersiveLightbox } from "../components/ImmersiveLightbox.tsx";
import { MasonryGrid, MasonryPhotoCard } from "../components/MasonryPhotoCard.tsx";
import { DayTheaterSkeleton } from "../components/PageSkeletons.tsx";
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
import { photoMasonryWeight } from "../models/masonry.ts";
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

function DayPhotoCard({
  photo,
  onSelect,
}: {
  photo: AlbumPhoto;
  onSelect: (localId: string) => void;
}) {
  const badges =
    photo.isFavorite || photo.decision === "stage_delete" ? (
      <>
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
      </>
    ) : null;

  return (
    <MasonryPhotoCard
      photo={photo}
      onSelect={onSelect}
      topLeftBadges={badges}
      metaLeft={
        <span className="font-mono tabular-nums">
          {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)}
        </span>
      }
      metaRight={<span>{formatCategoryLabel(photo.effectiveCategory)}</span>}
      caption={photo.captionZh ?? photo.filename}
    />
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

  // Bind lightbox resolution to the exact photoId so navigating from "original" to another photo
  // resolves synchronously to "hd" in the very same render without triggering hd -> original -> hd remounts.
  const [lightboxSizeOverride, setLightboxSizeOverride] = useState<{
    readonly photoId: string;
    readonly size: DesiredMediaSize;
  } | null>(null);

  const photos = detail?.photos ?? EMPTY_PHOTOS;
  const selectedIndex = useMemo(
    () => (selectedPhotoId ? photos.findIndex((p) => p.localId === selectedPhotoId) : -1),
    [photos, selectedPhotoId],
  );
  const selectedPhoto = selectedIndex >= 0 ? photos[selectedIndex] : null;
  const lightboxSize: DesiredMediaSize =
    selectedPhotoId && lightboxSizeOverride?.photoId === selectedPhotoId
      ? lightboxSizeOverride.size
      : "hd";

  const selectPhotoIndex = useCallback(
    (index: number) => {
      const target = photos[index];
      if (target) {
        setLightboxSizeOverride(null);
        setSelectedPhotoId(target.localId);
      }
    },
    [photos, setSelectedPhotoId],
  );

  const handlePrevPhoto = useCallback(() => {
    if (selectedIndex > 0) selectPhotoIndex(selectedIndex - 1);
  }, [selectPhotoIndex, selectedIndex]);

  const handleNextPhoto = useCallback(() => {
    if (selectedIndex >= 0 && selectedIndex < photos.length - 1) {
      selectPhotoIndex(selectedIndex + 1);
    }
  }, [photos.length, selectPhotoIndex, selectedIndex]);

  const fallbackHeading = dayKey ? formatDayHeading(dayKey) : "单日剧场";

  const dayNavActions = (
    <div className="flex flex-wrap items-center gap-basalt-space-md">
      {detail?.day.dayKey || dayKey ? (
        <Button asChild size="sm" variant="default">
          <Link to={`/organize/${detail?.day.dayKey ?? dayKey}`}>
            <WandSparkles aria-hidden="true" className="mr-1.5 size-3.5" />
            AI 整理
          </Link>
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="secondary"
        disabled={!detail?.navigation.prevDayKey}
        onClick={() =>
          detail?.navigation.prevDayKey && navigate(`/day/${detail.navigation.prevDayKey}`)
        }
      >
        <ChevronLeft aria-hidden="true" className="mr-1 size-3.5" />
        前一天
      </Button>
      <Button
        size="sm"
        variant="secondary"
        disabled={!detail?.navigation.nextDayKey}
        onClick={() =>
          detail?.navigation.nextDayKey && navigate(`/day/${detail.navigation.nextDayKey}`)
        }
      >
        后一天
        <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
      </Button>
    </div>
  );

  if (loading && !detail) {
    return (
      <div className="space-y-basalt-layout-lg">
        {!compact ? (
          <PageHeader
            title={fallbackHeading}
            description="正在载入当日场景时间轴与还原故事..."
            actions={dayNavActions}
          />
        ) : (
          <div className="flex items-center justify-end">{dayNavActions}</div>
        )}
        <DayTheaterSkeleton />
      </div>
    );
  }

  if (error) {
    return (
      <div className="space-y-basalt-layout-lg">
        {!compact ? (
          <PageHeader title={fallbackHeading} description="单日剧场加载遇到异常" />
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
      <div className="space-y-basalt-layout-lg">
        {!compact ? <PageHeader title="单日剧场" /> : null}
        <LayerCard>
          <LayerCard.Empty
            title="暂无归档日期"
            icon={<Calendar aria-hidden="true" className="size-5" />}
          />
        </LayerCard>
      </div>
    );
  }

  const { day, scenes, unassignedPhotos, burstClusters } = detail;
  const activePolicyValue = day.syncPolicy === "inherit" ? "hd_preview" : day.syncPolicy;
  const defaultTzOffset = photos[0]?.captureTzOffset ?? 0;
  const policyDisabled = loading || updatingPolicy || day.dayKey !== resolvedDayKey;

  return (
    <div className="space-y-basalt-layout-lg">
      {!compact ? (
        <PageHeader
          title={formatDayHeading(day.dayKey)}
          description={day.placeSummary ?? `${day.photoCount} 张照片 · ${scenes.length} 个场景章节`}
          actions={dayNavActions}
        />
      ) : (
        <div className="flex items-center justify-end">{dayNavActions}</div>
      )}

      {/* Story + Cloud Sync Policy Controls */}
      <LayerCard>
        <LayerCard.Body className="flex flex-col gap-basalt-layout lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1 space-y-basalt-space-lg">
            <div className="flex flex-wrap items-center gap-basalt-space-lg">
              <Badge tone={syncPolicyTone(day.syncPolicy)} variant="soft">
                云端策略：{formatSyncPolicyLabel(day.syncPolicy)}
              </Badge>
              <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                {day.photoCount} 张照片 · {scenes.length} 个场景
              </span>
              {day.storyModel ? (
                <span className="font-mono text-basalt-xs text-basalt-muted-foreground">
                  {day.storyModel}
                </span>
              ) : null}
            </div>
            <h2 className="font-basalt-display text-basalt-xl font-semibold text-balance text-basalt-foreground">
              {day.storyTitle ?? `${day.dayKey} 的这一天`}
            </h2>
            {day.placeSummary ? (
              <p className="flex items-center gap-basalt-space-md text-basalt-sm text-basalt-muted-foreground">
                <MapPin aria-hidden="true" className="size-basalt-icon shrink-0" />
                <span>{day.placeSummary}</span>
              </p>
            ) : null}
          </div>

          <div className="flex shrink-0 flex-col items-start gap-basalt-space-md lg:items-end">
            <span className="text-basalt-xs text-basalt-muted-foreground">
              云端策略 · 降级即时清理 R2
            </span>
            <SegmentControl
              appearance="surface"
              aria-label="当日云端缓存策略"
              disabled={policyDisabled}
              value={activePolicyValue}
              onValueChange={(next) => void updateSyncPolicy(next as SyncPolicy)}
              options={DAY_SYNC_POLICY_OPTIONS}
            />
          </div>
        </LayerCard.Body>

        {day.storyBody ? (
          <LayerCard.Well>
            <p className="text-basalt-base leading-basalt-relaxed text-pretty text-basalt-foreground">
              {day.storyBody}
            </p>
          </LayerCard.Well>
        ) : null}

        {day.keyActivities.length > 0 || day.moodTags.length > 0 || burstClusters.length > 0 ? (
          <LayerCard.Footer className="justify-between gap-basalt-layout-sm">
            <div className="flex flex-wrap items-center gap-basalt-space-md">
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
              <Button asChild size="sm" variant="secondary" className="shrink-0">
                <Link to={`/curation?day=${day.dayKey}`}>
                  <Sparkles aria-hidden="true" className="mr-1.5 size-3.5" />
                  当日 {burstClusters.length} 组连拍待精选
                </Link>
              </Button>
            ) : null}
          </LayerCard.Footer>
        ) : null}
      </LayerCard>

      {/* Scene Chapters */}
      <div className="space-y-basalt-layout-lg">
        {scenes.map((scene) => {
          const sceneTz = scene.photos[0]?.captureTzOffset ?? defaultTzOffset;
          return (
            <SectionRule
              key={scene.id}
              variant="heading"
              title={
                <span className="flex flex-wrap items-center gap-basalt-space-lg">
                  <span className="font-mono text-basalt-sm tabular-nums text-basalt-primary">
                    {formatTimeOfDay(scene.startTs, sceneTz)}–
                    {formatTimeOfDay(scene.endTs, sceneTz)}
                  </span>
                  <span>{scene.sceneTitle ?? `场景 #${scene.seqIndex + 1}`}</span>
                </span>
              }
              actions={
                <div className="flex items-center gap-basalt-space-lg text-basalt-sm text-basalt-muted-foreground">
                  {scene.placeLabel ? (
                    <span className="flex items-center gap-basalt-space-sm">
                      <MapPin aria-hidden="true" className="size-basalt-icon" />
                      {scene.placeLabel}
                    </span>
                  ) : null}
                  <span className="tabular-nums">{scene.photoCount} 张</span>
                </div>
              }
            >
              {scene.storySnippet || scene.decisionTip ? (
                <LayerCard padding="sm" className="space-y-basalt-space-md">
                  {scene.storySnippet ? (
                    <p className="max-w-[65ch] text-basalt-base leading-basalt-relaxed text-pretty text-basalt-foreground">
                      {scene.storySnippet}
                    </p>
                  ) : null}
                  {scene.decisionTip ? (
                    <p className="flex items-center gap-basalt-space-md text-basalt-sm text-basalt-muted-foreground">
                      <Layers
                        aria-hidden="true"
                        className="size-basalt-icon shrink-0 text-basalt-primary"
                      />
                      <span>精选提示：{scene.decisionTip}</span>
                    </p>
                  ) : null}
                </LayerCard>
              ) : null}
              <MasonryGrid
                items={scene.photos}
                variant="gallery"
                getKey={(photo) => photo.localId}
                getWeight={(photo) => photoMasonryWeight(photo)}
                renderItem={(photo) => (
                  <DayPhotoCard photo={photo} onSelect={(id) => setSelectedPhotoId(id)} />
                )}
              />
            </SectionRule>
          );
        })}

        {unassignedPhotos.length > 0 ? (
          <SectionRule
            title="当日其余照片"
            actions={
              <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                {unassignedPhotos.length} 张
              </span>
            }
          >
            <MasonryGrid
              items={unassignedPhotos}
              variant="gallery"
              getKey={(photo) => photo.localId}
              getWeight={(photo) => photoMasonryWeight(photo)}
              renderItem={(photo) => (
                <DayPhotoCard photo={photo} onSelect={(id) => setSelectedPhotoId(id)} />
              )}
            />
          </SectionRule>
        ) : null}
      </div>

      {/* Full-Screen Immersive Day Lightbox */}
      <ImmersiveLightbox
        open={selectedPhoto !== null}
        photos={photos}
        currentIndex={selectedIndex}
        desiredSize={lightboxSize}
        showResolutionSwitch={bridgeOnline && !forceOfflinePreview}
        onDesiredSizeChange={(size) => {
          if (selectedPhotoId) {
            setLightboxSizeOverride({ photoId: selectedPhotoId, size });
          }
        }}
        onClose={() => {
          setLightboxSizeOverride(null);
          setSelectedPhotoId(null);
        }}
        onPrev={handlePrevPhoto}
        onNext={handleNextPhoto}
        onSelectIndex={selectPhotoIndex}
        renderTopMeta={(photo) => (
          <>
            <span className="max-w-44 truncate font-mono text-white/95 sm:max-w-64">
              {photo.filename}
            </span>
            <span className="hidden font-mono tabular-nums text-white/65 md:inline">
              {photo.dayKey} {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)} ·{" "}
              {photo.pixelWidth}×{photo.pixelHeight} · {formatBytes(photo.origBytes)}
            </span>
            {photo.placeLabel ? (
              <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 text-white/90">
                <MapPin aria-hidden="true" className="size-3 text-basalt-primary" />
                {photo.placeLabel}
              </span>
            ) : null}
            <Badge tone="neutral" variant="soft">
              {formatCategoryLabel(photo.effectiveCategory)}
            </Badge>
            <Badge tone={syncPolicyTone(photo.cloudSyncTier)} variant="soft">
              {formatSyncPolicyLabel(photo.cloudSyncTier)}
            </Badge>
          </>
        )}
        renderBottomBar={(photo) => {
          const namedFaces = (photo.faces ?? []).filter((f) => f.personLabel);
          const hasMeta =
            Boolean(photo.captionZh) ||
            namedFaces.length > 0 ||
            photo.sceneTags.length > 0 ||
            photo.qualScore !== null ||
            photo.blurProb !== null;
          if (!hasMeta) return null;
          return (
            <div className="flex max-w-3xl flex-col items-center gap-1.5 text-center">
              {photo.captionZh ? (
                <p className="line-clamp-2 text-xs leading-relaxed text-white/90">
                  {photo.captionZh}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center justify-center gap-1.5">
                {namedFaces.map((face) => (
                  <Badge key={face.id} tone="info" variant="soft">
                    <Users aria-hidden="true" className="mr-1 size-3" />
                    {face.personLabel}
                  </Badge>
                ))}
                {photo.sceneTags.map((tag) => (
                  <Badge key={tag} tone="neutral" variant="soft">
                    #{tag}
                  </Badge>
                ))}
                {photo.qualScore !== null ? (
                  <Badge tone="neutral" variant="soft">
                    质检分 {photo.qualScore.toFixed(2)}
                  </Badge>
                ) : null}
                {photo.blurProb !== null ? (
                  <Badge tone={photo.blurProb >= 0.5 ? "warning" : "success"} variant="soft">
                    模糊度 {(photo.blurProb * 100).toFixed(0)}%
                  </Badge>
                ) : null}
              </div>
            </div>
          );
        }}
      />
    </div>
  );
}
