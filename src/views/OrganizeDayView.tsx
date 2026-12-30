import {
  Badge,
  Button,
  Input,
  Kbd,
  LayerCard,
  SegmentControl,
  Spinner,
  Switch,
  Textarea,
} from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@nocoo/basalt/components/select";
import {
  BookOpen,
  Calendar,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Clock,
  Cloud,
  CloudDrizzle,
  CloudFog,
  CloudLightning,
  CloudRain,
  CloudSnow,
  CloudSun,
  CloudUpload,
  Eye,
  Heart,
  Layers,
  MapPin,
  Plus,
  RotateCcw,
  Shield,
  Sparkles,
  Star,
  Sun,
  Sunrise,
  Sunset,
  Trash2,
  WandSparkles,
  X,
} from "@nocoo/basalt/icons";
import { type SyntheticEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
import { ImmersiveLightbox } from "../components/ImmersiveLightbox.tsx";
import { MasonryGrid } from "../components/MasonryPhotoCard.tsx";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import {
  type AlbumPhoto,
  formatCategoryLabel,
  formatDayHeading,
  formatTimeOfDay,
} from "../models/album.ts";
import { resolveCalendarDayStatus } from "../models/calendar.ts";
import { MAX_DELETE_JOB_BATCH_SIZE } from "../models/curation.ts";
import { computeMasonryAspectRatio, photoMasonryWeight } from "../models/masonry.ts";
import type { DesiredMediaSize } from "../models/media-router.ts";
import {
  type DayContextInfo,
  type DayOrganizeClusterDraft,
  type DayOrganizePhotoVerdict,
  type OrganizePhotoDecision,
  STORY_MODEL_OPTIONS,
  type StoryModelId,
  buildOrganizeTimelineBlocks,
} from "../models/organize.ts";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { type OrganizeSyncPolicyChoice, useOrganizeDay } from "../viewmodels/useOrganizeDay.ts";

type PhotoBoardFilter = "all" | "burst" | "delete" | "keep" | "protected";

const SYNC_POLICY_OPTIONS = [
  { value: "hd_preview", label: "高清预览" },
  { value: "thumb_only", label: "仅缩略图" },
  { value: "none", label: "仅元数据" },
  { value: "inherit", label: "继承默认" },
] as const;

const COMPACT_MODEL_OPTIONS = STORY_MODEL_OPTIONS.map((m) => ({
  value: m.id,
  label: m.id === "auto/gpt-6.1-terra" ? "Terra" : m.id === "auto/gpt-6-luna" ? "Luna" : "Neon",
}));

function WeatherGlyph({ iconKey }: { readonly iconKey: string }) {
  switch (iconKey) {
    case "sun":
      return <Sun aria-hidden="true" className="size-3.5 shrink-0 text-basalt-warning" />;
    case "cloud-sun":
      return <CloudSun aria-hidden="true" className="size-3.5 shrink-0 text-basalt-warning" />;
    case "fog":
      return (
        <CloudFog aria-hidden="true" className="size-3.5 shrink-0 text-basalt-muted-foreground" />
      );
    case "drizzle":
      return <CloudDrizzle aria-hidden="true" className="size-3.5 shrink-0 text-basalt-info" />;
    case "rain":
      return <CloudRain aria-hidden="true" className="size-3.5 shrink-0 text-basalt-info" />;
    case "snow":
      return <CloudSnow aria-hidden="true" className="size-3.5 shrink-0 text-basalt-info" />;
    case "storm":
      return <CloudLightning aria-hidden="true" className="size-3.5 shrink-0 text-basalt-danger" />;
    default:
      return (
        <Cloud aria-hidden="true" className="size-3.5 shrink-0 text-basalt-muted-foreground" />
      );
  }
}

function formatTempC(value: number): string {
  const rounded = Math.round(value);
  return `${rounded}°`;
}

function formatDaylightDuration(minutes: number): string {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}h${String(m).padStart(2, "0")}m`;
}

function DayContextStrip({
  context,
  loading,
  hasPhotos,
}: {
  readonly context: DayContextInfo | null;
  readonly loading: boolean;
  readonly hasPhotos: boolean;
}) {
  if (!context && !loading) return null;

  if (!context) {
    return (
      <LayerCard padding="sm" aria-label="当日背景信息">
        <div className="flex items-center gap-2 text-basalt-xs text-basalt-muted-foreground">
          <Spinner size="sm" />
          <span>解析地点与气象...</span>
        </div>
      </LayerCard>
    );
  }

  const { calendar, weather, solar, places, gpsPhotoCount, timezoneOffsetSec } = context;
  const showSolarTerm =
    calendar.solarTerm && !(calendar.solarTerm === "清明" && calendar.festivals.includes("清明节"));

  return (
    <LayerCard padding="sm" aria-label="当日背景信息" className="space-y-2">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-1.5 text-basalt-xs text-basalt-foreground">
        <span className="inline-flex items-center gap-1.5 font-medium">
          <Calendar aria-hidden="true" className="size-3.5 shrink-0 text-basalt-muted-foreground" />
          <span>
            {calendar.weekday} · 农历{calendar.lunarDate}
          </span>
        </span>

        {showSolarTerm ? (
          <Badge tone="warning" variant="soft">
            <Sparkles aria-hidden="true" className="mr-0.5 size-3" />
            {calendar.solarTerm}
          </Badge>
        ) : null}

        {calendar.festivals.map((fest) => (
          <Badge key={fest} tone="info" variant="soft">
            {fest}
          </Badge>
        ))}

        {weather ? (
          <span className="inline-flex items-center gap-1.5">
            <WeatherGlyph iconKey={weather.iconKey} />
            <span>{weather.condition}</span>
            <span className="font-mono tabular-nums text-basalt-muted-foreground">
              {formatTempC(weather.tempMinC)}~{formatTempC(weather.tempMaxC)}C
            </span>
            {weather.precipitationMm !== null && weather.precipitationMm >= 0.1 ? (
              <span className="font-mono tabular-nums text-basalt-info">
                {weather.precipitationMm.toFixed(1)}mm
              </span>
            ) : null}
          </span>
        ) : null}

        {solar ? (
          <span className="inline-flex items-center gap-2 font-mono tabular-nums text-basalt-muted-foreground">
            <span className="inline-flex items-center gap-1 text-basalt-foreground">
              <Sunrise aria-hidden="true" className="size-3.5 text-basalt-warning" />
              {solar.sunrise}
            </span>
            <span className="inline-flex items-center gap-1 text-basalt-foreground">
              <Sunset aria-hidden="true" className="size-3.5 text-basalt-warning" />
              {solar.sunset}
            </span>
            <span>({formatDaylightDuration(solar.daylightMinutes)})</span>
          </span>
        ) : null}
      </div>

      {places.length > 0 ? (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1 border-t border-basalt-border/50 pt-2 text-basalt-xs">
          <MapPin aria-hidden="true" className="size-3.5 shrink-0 text-basalt-primary" />
          {places.map((stop, idx) => (
            <span key={stop.id} className="inline-flex items-center gap-1.5">
              {idx > 0 ? (
                <span aria-hidden="true" className="text-basalt-muted-foreground/70">
                  →
                </span>
              ) : null}
              <span className="inline-flex items-center gap-1 rounded-basalt-sm bg-basalt-muted/50 px-2 py-0.5 text-basalt-foreground">
                <span className="font-mono tabular-nums text-basalt-muted-foreground">
                  {formatTimeOfDay(stop.firstTs, stop.tzOffsetSec ?? timezoneOffsetSec)}
                </span>
                <span className="font-medium">{stop.label}</span>
                <span className="font-mono tabular-nums text-basalt-muted-foreground">
                  ({stop.photoIds.length})
                </span>
              </span>
            </span>
          ))}
        </div>
      ) : hasPhotos && gpsPhotoCount === 0 ? (
        <div className="flex items-center gap-1.5 border-t border-basalt-border/50 pt-2 text-basalt-xs text-basalt-muted-foreground">
          <MapPin aria-hidden="true" className="size-3.5 shrink-0" />
          <span>无 GPS 定位</span>
        </div>
      ) : null}
    </LayerCard>
  );
}

function OrganizePhotoTile({
  photo,
  decision,
  verdict,
  placeLabel,
  tzOffsetSec,
  burstPosition,
  isBurstWinner,
  isBurstAlt,
  disabled,
  onToggle,
  onInspect,
}: {
  readonly photo: AlbumPhoto;
  readonly decision: OrganizePhotoDecision;
  readonly verdict: DayOrganizePhotoVerdict | undefined;
  readonly placeLabel?: string | null;
  readonly tzOffsetSec?: number;
  readonly burstPosition?: string | null;
  readonly isBurstWinner?: boolean;
  readonly isBurstAlt?: boolean;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly onInspect: () => void;
}) {
  const isDelete = decision === "stage_delete";
  const isProtected = decision === "protected";
  const isRescued = !isDelete && !isProtected && verdict?.recommendedAction === "delete";
  const timeStr = formatTimeOfDay(photo.creationTs, tzOffsetSec ?? photo.captureTzOffset);
  const metadataRatio = computeMasonryAspectRatio(photo.pixelWidth, photo.pixelHeight);
  const [measuredRatio, setMeasuredRatio] = useState<{
    readonly localId: string;
    readonly ratio: number;
  } | null>(null);
  const aspectRatio =
    measuredRatio?.localId === photo.localId ? measuredRatio.ratio : metadataRatio;

  const handleImageLoad = useCallback(
    (event: SyntheticEvent<HTMLImageElement>) => {
      const { naturalWidth, naturalHeight } = event.currentTarget;
      if (naturalWidth <= 0 || naturalHeight <= 0) return;
      const actualRatio = computeMasonryAspectRatio(naturalWidth, naturalHeight);
      if (Math.abs(actualRatio - metadataRatio) > 0.03) {
        setMeasuredRatio((prev) =>
          prev?.localId === photo.localId && Math.abs(prev.ratio - actualRatio) <= 0.01
            ? prev
            : { localId: photo.localId, ratio: actualRatio },
        );
      }
    },
    [metadataRatio, photo.localId],
  );

  const ringClass = isDelete
    ? "ring-2 ring-basalt-danger/80 bg-basalt-danger/5"
    : isRescued
      ? "ring-2 ring-basalt-success/75 bg-basalt-success/5"
      : isBurstWinner
        ? "ring-2 ring-basalt-warning/70 bg-basalt-card"
        : "ring-1 ring-basalt-border/70 hover:ring-basalt-primary/60";

  return (
    <div
      data-photo-id={photo.localId}
      data-decision={decision}
      className={`group relative flex flex-col overflow-hidden rounded-basalt-md bg-basalt-card transition-colors ${ringClass}`}
    >
      <button
        type="button"
        disabled={isProtected || disabled}
        onClick={onToggle}
        aria-pressed={isDelete}
        aria-label={
          isProtected
            ? `${photo.filename} 受保护，不可标记删除`
            : isDelete
              ? `点击勾回保留 ${photo.filename}`
              : `点击标记清理 ${photo.filename}`
        }
        style={{ aspectRatio: String(aspectRatio) }}
        className={`relative block w-full overflow-hidden bg-basalt-muted/40 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring ${
          isProtected || disabled ? "cursor-default" : "cursor-pointer"
        }`}
      >
        <PhotoFrame
          photo={photo}
          desiredSize="thumb"
          compactPlaceholder
          className="size-full"
          imgClassName={`size-full object-contain transition-opacity ${isDelete ? "opacity-55" : "opacity-100"}`}
          onImageLoad={handleImageLoad}
        />

        {/* Top-left decision status pill */}
        <div className="pointer-events-none absolute top-2 left-2 flex flex-wrap items-center gap-1">
          {isDelete ? (
            <Badge tone="danger" variant="solid">
              <Trash2 aria-hidden="true" className="mr-0.5 size-3" />
              待清理
            </Badge>
          ) : isProtected ? (
            <Badge tone="info" variant="soft">
              {photo.isFavorite ? (
                <Heart aria-hidden="true" className="mr-0.5 size-3" />
              ) : (
                <Shield aria-hidden="true" className="mr-0.5 size-3" />
              )}
              {photo.isFavorite
                ? "收藏保护"
                : verdict?.effectiveCategory === "document"
                  ? "文档保护"
                  : "受保护"}
            </Badge>
          ) : isRescued ? (
            <Badge tone="success" variant="solid">
              <Check aria-hidden="true" className="mr-0.5 size-3" />
              已勾回
            </Badge>
          ) : (
            <Badge tone="success" variant="soft">
              <Check aria-hidden="true" className="mr-0.5 size-3" />
              保留
            </Badge>
          )}
        </div>

        {/* Bottom-left burst member badges (winner star + index) */}
        {isBurstWinner || isBurstAlt || burstPosition ? (
          <div className="pointer-events-none absolute bottom-2 left-2 flex items-center gap-1">
            {isBurstWinner ? (
              <Badge tone="warning" variant="solid">
                <Star aria-hidden="true" className="mr-0.5 size-3" />
                推荐
              </Badge>
            ) : isBurstAlt ? (
              <Badge tone="info" variant="soft">
                备选
              </Badge>
            ) : null}
            {burstPosition ? (
              <span className="rounded-basalt-sm bg-basalt-foreground/75 px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums text-basalt-background">
                {burstPosition}
              </span>
            ) : null}
          </div>
        ) : null}

        {/* Bottom-right hover toggle hint */}
        {!isProtected && !disabled ? (
          <div className="pointer-events-none absolute right-2 bottom-2 rounded-basalt-sm bg-basalt-foreground/80 px-2 py-0.5 text-basalt-xs font-medium text-basalt-background opacity-0 transition-opacity group-hover:opacity-100">
            {isDelete ? "点击保留" : "点击标删"}
          </div>
        ) : null}
      </button>

      {/* Corner lightbox inspect button */}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onInspect();
        }}
        aria-label={`查看大图 ${photo.filename}`}
        className="absolute top-2 right-2 flex size-8 cursor-pointer items-center justify-center rounded-basalt-sm bg-basalt-foreground/75 text-basalt-background transition-colors hover:bg-basalt-foreground focus-visible:outline-2 focus-visible:outline-basalt-ring"
      >
        <Eye aria-hidden="true" className="size-3.5" />
      </button>

      {/* Compact metadata, resolved place & AI reason footer */}
      <div className="space-y-1 px-2.5 py-2">
        <div className="flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
          <span className="shrink-0 font-mono tabular-nums">{timeStr}</span>
          {placeLabel ? (
            <span title={placeLabel} className="inline-flex min-w-0 items-center gap-0.5 truncate">
              <MapPin aria-hidden="true" className="size-3 shrink-0 text-basalt-primary/80" />
              <span className="truncate">{placeLabel}</span>
            </span>
          ) : (
            <span className="truncate">
              {verdict
                ? formatCategoryLabel(verdict.effectiveCategory)
                : photo.isScreenshot
                  ? "截屏"
                  : photo.filename}
            </span>
          )}
        </div>
        {verdict?.reason ? (
          <p
            title={verdict.reason}
            className={`line-clamp-2 text-basalt-xs font-normal leading-snug ${
              isDelete ? "text-basalt-danger" : "text-basalt-muted-foreground"
            }`}
          >
            {verdict.reason}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function BurstClusterSection({
  burstIndex,
  segmentIndex,
  totalSegments,
  cluster,
  photos,
  allClusterPhotos,
  decisions,
  verdictById,
  photoPlaces,
  photoTimeZones,
  enableWindowing,
  disabled,
  onTogglePhoto,
  onInspectPhoto,
  onKeepWinner,
  onKeepAll,
  onDeleteAll,
}: {
  readonly burstIndex: number;
  readonly segmentIndex: number;
  readonly totalSegments: number;
  readonly cluster: DayOrganizeClusterDraft;
  readonly photos: readonly AlbumPhoto[];
  readonly allClusterPhotos: readonly AlbumPhoto[];
  readonly decisions: Readonly<Record<string, OrganizePhotoDecision>>;
  readonly verdictById: ReadonlyMap<string, DayOrganizePhotoVerdict>;
  readonly photoPlaces: Readonly<Record<string, string>>;
  readonly photoTimeZones: Readonly<Record<string, number>>;
  readonly enableWindowing: boolean;
  readonly disabled: boolean;
  readonly onTogglePhoto: (localId: string) => void;
  readonly onInspectPhoto: (localId: string) => void;
  readonly onKeepWinner: (clusterId: string) => void;
  readonly onKeepAll: (clusterId: string) => void;
  readonly onDeleteAll: (clusterId: string) => void;
}) {
  const firstPhoto = photos[0];
  const timeStr = firstPhoto
    ? formatTimeOfDay(
        firstPhoto.creationTs,
        photoTimeZones[firstPhoto.localId] ?? firstPhoto.captureTzOffset,
      )
    : "";
  const spanLabel = cluster.spanSec >= 1 ? ` · ${Math.round(cluster.spanSec)}s` : "";
  const clusterOrderById = useMemo(
    () => new Map(allClusterPhotos.map((p, i) => [p.localId, i + 1])),
    [allClusterPhotos],
  );

  let keptCount = 0;
  let deleteCount = 0;
  let hasDeletable = false;
  for (const p of allClusterPhotos) {
    const dec = decisions[p.localId] ?? "keep";
    if (dec === "stage_delete") {
      deleteCount += 1;
      hasDeletable = true;
    } else {
      keptCount += 1;
      if (dec !== "protected") hasDeletable = true;
    }
  }

  const baseTitle =
    cluster.kind === "system_burst" ? `系统连拍 #${burstIndex}` : `连拍组 #${burstIndex}`;
  const segmentSuffix = totalSegments > 1 ? ` (${segmentIndex}/${totalSegments})` : "";

  return (
    <section
      aria-label={`连拍组 #${burstIndex}${segmentSuffix}`}
      data-burst-cluster-id={cluster.id}
      className="space-y-basalt-space-md rounded-basalt-lg border border-basalt-primary/35 bg-basalt-primary/[0.025] p-basalt-card"
    >
      <div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
        <div className="flex flex-wrap items-center gap-2">
          <span className="inline-flex items-center gap-1.5 text-basalt-sm font-semibold text-basalt-foreground">
            <Layers aria-hidden="true" className="size-4 text-basalt-primary" />
            {baseTitle}
            {segmentSuffix}
          </span>
          <span className="font-mono text-basalt-xs tabular-nums text-basalt-muted-foreground">
            {timeStr} · {allClusterPhotos.length} 张{spanLabel}
          </span>
          <Badge tone={deleteCount > 0 ? "warning" : "success"} variant="soft">
            留 {keptCount} / 删 {deleteCount}
          </Badge>
          {cluster.distinctMulti !== null &&
          cluster.distinctMulti !== undefined &&
          cluster.distinctMulti >= 0.6 ? (
            <Badge tone="neutral" variant="soft">
              多张有差异
            </Badge>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {cluster.winnerPhotoId ? (
            <Button
              size="sm"
              variant="secondary"
              disabled={disabled}
              onClick={() => onKeepWinner(cluster.id)}
            >
              <Star aria-hidden="true" className="mr-1 size-3.5" />
              仅留推荐
            </Button>
          ) : null}
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled || deleteCount === 0}
            onClick={() => onKeepAll(cluster.id)}
          >
            <Check aria-hidden="true" className="mr-1 size-3.5" />
            全留
          </Button>
          <Button
            size="sm"
            variant="ghost"
            disabled={disabled || !hasDeletable}
            onClick={() => onDeleteAll(cluster.id)}
          >
            <Trash2 aria-hidden="true" className="mr-1 size-3.5" />
            全删
          </Button>
        </div>
      </div>

      <MasonryGrid
        items={photos}
        variant="action"
        enableWindowing={enableWindowing}
        getKey={(photo) => photo.localId}
        getWeight={(photo) => photoMasonryWeight(photo, 0.32)}
        renderItem={(photo) => {
          const verdict = verdictById.get(photo.localId);
          const pos = clusterOrderById.get(photo.localId) ?? 1;
          return (
            <OrganizePhotoTile
              photo={photo}
              decision={decisions[photo.localId] ?? "keep"}
              verdict={verdict}
              placeLabel={photoPlaces[photo.localId] ?? photo.placeLabel}
              tzOffsetSec={photoTimeZones[photo.localId] ?? photo.captureTzOffset}
              burstPosition={`${pos}/${allClusterPhotos.length}`}
              isBurstWinner={cluster.winnerPhotoId === photo.localId}
              isBurstAlt={verdict?.clusterRole === "burst_distinct_alt"}
              disabled={disabled}
              onToggle={() => onTogglePhoto(photo.localId)}
              onInspect={() => onInspectPhoto(photo.localId)}
            />
          );
        }}
      />
    </section>
  );
}

export function OrganizeDayView() {
  const { dayKey: routeDayKey } = useParams<{ dayKey?: string }>();
  const navigate = useNavigate();
  const compact = useCompactViewport();
  const org = useOrganizeDay(routeDayKey);

  const [filter, setFilter] = useState<PhotoBoardFilter>("all");
  // P1-2: Freeze filtered photo IDs & order upon entering "delete" / "keep" / "protected" filter
  // so toggling any photo updates strictly in place with zero DOM removal or waterfall reflow!
  const [frozenFilterIds, setFrozenFilterIds] = useState<{
    readonly filter: "delete" | "keep" | "protected";
    readonly ids: readonly string[];
  } | null>(null);
  const [inspectState, setInspectState] = useState<{
    readonly photoId: string;
    readonly size: DesiredMediaSize;
  } | null>(null);
  const openInspectPhoto = useCallback((photoId: string) => {
    setInspectState({ photoId, size: "hd" });
  }, []);
  const [newTagInput, setNewTagInput] = useState("");
  const [showScenes, setShowScenes] = useState(true);

  const computeSubsetIds = useCallback(
    (target: "delete" | "keep" | "protected"): readonly string[] => {
      return org.photos
        .filter((p) => {
          const dec = org.decisions[p.localId] ?? "keep";
          if (target === "delete") return dec === "stage_delete";
          if (target === "protected") return dec === "protected";
          return dec === "keep";
        })
        .map((p) => p.localId);
    },
    [org.decisions, org.photos],
  );

  const selectFilter = useCallback(
    (next: PhotoBoardFilter) => {
      setFilter(next);
      if (next === "delete" || next === "keep" || next === "protected") {
        setFrozenFilterIds({ filter: next, ids: computeSubsetIds(next) });
      } else {
        setFrozenFilterIds(null);
      }
    },
    [computeSubsetIds],
  );

  // Sync resolved initial dayKey back into URL so bookmarks & refresh stay pinned to this day.
  useEffect(() => {
    if (!routeDayKey && org.activeDayKey) {
      navigate(`/organize/${org.activeDayKey}`, { replace: true });
    }
  }, [navigate, org.activeDayKey, routeDayKey]);

  // Reset filter & inspect lightbox when switching days.
  useEffect(() => {
    setFilter("all");
    setFrozenFilterIds(null);
    setInspectState(null);
  }, [org.activeDayKey]);

  const latestComputeSubsetIdsRef = useRef(computeSubsetIds);
  latestComputeSubsetIdsRef.current = computeSubsetIds;

  // Refresh frozen filter membership when AI analysis or day photos replace (never on single toggles!).
  useEffect(() => {
    setFrozenFilterIds((prev) =>
      prev ? { filter: prev.filter, ids: latestComputeSubsetIdsRef.current(prev.filter) } : null,
    );
  }, [org.analysis, org.photos]);

  const timelineBlocks = useMemo(
    () => buildOrganizeTimelineBlocks(org.photos, org.burstClusters),
    [org.burstClusters, org.photos],
  );
  const burstBlocks = useMemo(
    () => timelineBlocks.filter((b) => b.kind === "burst"),
    [timelineBlocks],
  );
  const photoPlaces = org.dayContext?.photoPlaces ?? {};
  const photoTimeZones = org.dayContext?.photoTimeZones ?? {};
  const shouldWindowGrid = org.photos.length > 240;

  const photoById = useMemo(() => new Map(org.photos.map((p) => [p.localId, p])), [org.photos]);
  const frozenFilteredPhotos = useMemo(() => {
    if (filter !== "delete" && filter !== "keep" && filter !== "protected") return [];
    const ids =
      frozenFilterIds && frozenFilterIds.filter === filter
        ? frozenFilterIds.ids
        : computeSubsetIds(filter);
    return ids.map((id) => photoById.get(id)).filter((p): p is AlbumPhoto => p !== undefined);
  }, [computeSubsetIds, filter, frozenFilterIds, photoById]);

  const inspectPhotos = useMemo((): readonly AlbumPhoto[] => {
    if (filter === "all") return org.photos;
    if (filter === "burst") {
      // Follow visible burst timeline block.photos order so preview matches the rendered grid.
      const seen = new Set<string>();
      const out: AlbumPhoto[] = [];
      for (const block of burstBlocks) {
        for (const p of block.photos) {
          if (!seen.has(p.localId)) {
            seen.add(p.localId);
            out.push(p);
          }
        }
      }
      return out;
    }
    return frozenFilteredPhotos;
  }, [burstBlocks, filter, frozenFilteredPhotos, org.photos]);

  const inspectIndex = useMemo(
    () => (inspectState ? inspectPhotos.findIndex((p) => p.localId === inspectState.photoId) : -1),
    [inspectPhotos, inspectState],
  );
  const inspectPhoto = inspectIndex >= 0 ? (inspectPhotos[inspectIndex] ?? null) : null;
  const inspectSize: DesiredMediaSize = inspectState?.size ?? "hd";

  // Close inspect lightbox cleanly if active photo leaves current list (e.g. reload/filter change).
  useEffect(() => {
    if (inspectState !== null && inspectIndex < 0) {
      setInspectState(null);
    }
  }, [inspectIndex, inspectState]);

  const burstMetaByPhotoId = useMemo(() => {
    const map = new Map<
      string,
      {
        readonly cluster: DayOrganizeClusterDraft;
        readonly burstIndex: number;
        readonly position: number;
        readonly total: number;
        readonly memberIds: ReadonlySet<string>;
      }
    >();
    const seenClusters = new Set<string>();
    for (const block of burstBlocks) {
      if (seenClusters.has(block.cluster.id)) continue;
      seenClusters.add(block.cluster.id);
      const memberIds = new Set(block.allClusterPhotos.map((p) => p.localId));
      block.allClusterPhotos.forEach((p, idx) => {
        map.set(p.localId, {
          cluster: block.cluster,
          burstIndex: block.burstIndex,
          position: idx + 1,
          total: block.allClusterPhotos.length,
          memberIds,
        });
      });
    }
    return map;
  }, [burstBlocks]);

  const activeInspectBurst = inspectPhoto
    ? (burstMetaByPhotoId.get(inspectPhoto.localId) ?? null)
    : null;

  const selectInspectIndex = useCallback(
    (index: number) => {
      const target = inspectPhotos[index];
      if (target) {
        setInspectState({ photoId: target.localId, size: "hd" });
      }
    },
    [inspectPhotos],
  );

  const handleInspectPrev = useCallback(() => {
    if (inspectIndex <= 0) return;
    selectInspectIndex(inspectIndex - 1);
  }, [inspectIndex, selectInspectIndex]);

  const handleInspectNext = useCallback(() => {
    if (inspectIndex < 0 || inspectIndex >= inspectPhotos.length - 1) return;
    selectInspectIndex(inspectIndex + 1);
  }, [inspectIndex, inspectPhotos.length, selectInspectIndex]);

  const handleLightboxKeyDown = useCallback(
    (event: KeyboardEvent, photo: AlbumPhoto) => {
      if (event.shiftKey || org.dayBusy) return;
      const lower = event.key.toLowerCase();
      if (lower === "k") {
        event.preventDefault();
        org.setPhotoDecision(photo.localId, "keep");
      } else if (lower === "x") {
        event.preventDefault();
        org.setPhotoDecision(photo.localId, "stage_delete");
      } else if (event.key === " ") {
        event.preventDefault();
        org.togglePhotoDecision(photo.localId);
      }
    },
    [org],
  );

  const goToDay = (targetDay: string) => {
    if (!targetDay || targetDay === org.activeDayKey) return;
    navigate(`/organize/${targetDay}`);
  };

  const handleAddActivityTag = () => {
    const trimmed = newTagInput.trim();
    if (!trimmed) return;
    if (!org.keyActivities.includes(trimmed)) {
      org.setKeyActivities([...org.keyActivities, trimmed]);
    }
    setNewTagInput("");
  };

  const activeModelMeta = STORY_MODEL_OPTIONS.find((m) => m.id === org.storyModel);

  return (
    <div className="space-y-basalt-layout">
      {!compact ? (
        <PageHeader
          title={org.activeDayKey ? `每日整理 · ${formatDayHeading(org.activeDayKey)}` : "每日整理"}
          actions={
            <div className="flex flex-wrap items-center gap-basalt-space-md">
              <div className="flex items-center gap-basalt-space-md rounded-basalt-md border border-basalt-border/70 bg-basalt-card px-3 py-1.5">
                <Switch
                  id="organize-auto-start"
                  checked={org.autoStart}
                  onCheckedChange={org.setAutoStart}
                />
                <label
                  htmlFor="organize-auto-start"
                  className="cursor-pointer select-none text-basalt-sm font-medium text-basalt-foreground"
                >
                  自动分析
                </label>
              </div>
              <SegmentControl
                appearance="surface"
                aria-label="选择故事生成模型"
                value={org.storyModel}
                onValueChange={(val) => org.setStoryModel(val as StoryModelId)}
                options={COMPACT_MODEL_OPTIONS}
              />
              <Button
                size="sm"
                variant="secondary"
                disabled={
                  !org.bridgeCanOrganize ||
                  org.loadingPhotos ||
                  org.dayBusy ||
                  org.photos.length === 0
                }
                onClick={org.startAiAnalysis}
              >
                {org.analyzing ? (
                  <Spinner size="sm" className="mr-1.5" />
                ) : (
                  <WandSparkles aria-hidden="true" className="mr-1.5 size-3.5" />
                )}
                {org.analysis || org.hasExistingStory ? "重跑 AI" : "AI 分析"}
              </Button>
            </div>
          }
        />
      ) : (
        <div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
          <div className="flex items-center gap-basalt-space-md">
            <Switch
              id="organize-auto-start-mobile"
              checked={org.autoStart}
              onCheckedChange={org.setAutoStart}
            />
            <label
              htmlFor="organize-auto-start-mobile"
              className="cursor-pointer select-none text-basalt-sm font-medium text-basalt-foreground"
            >
              自动分析
            </label>
          </div>
          <Button
            size="sm"
            variant="secondary"
            disabled={
              !org.bridgeCanOrganize || org.loadingPhotos || org.dayBusy || org.photos.length === 0
            }
            onClick={org.startAiAnalysis}
          >
            {org.analyzing ? (
              <Spinner size="sm" className="mr-1.5" />
            ) : (
              <WandSparkles aria-hidden="true" className="mr-1.5 size-3.5" />
            )}
            {org.analysis || org.hasExistingStory ? "重跑 AI" : "AI 分析"}
          </Button>
        </div>
      )}

      {/* Day selector & navigation strip */}
      <LayerCard
        padding="sm"
        className="flex flex-wrap items-center justify-between gap-basalt-space-lg"
      >
        <div className="flex flex-wrap items-center gap-basalt-space-md">
          <Button
            size="sm"
            variant="outline"
            disabled={!org.newerDayKey || org.committing || org.deletingNow}
            onClick={() => org.newerDayKey && goToDay(org.newerDayKey)}
          >
            <ChevronLeft aria-hidden="true" className="mr-1 size-3.5" />
            较新一天
          </Button>
          <div className="flex items-center gap-basalt-space-md">
            <Calendar aria-hidden="true" className="size-4 text-basalt-muted-foreground" />
            <Select
              disabled={org.committing || org.deletingNow}
              value={org.activeDayKey ?? ""}
              onValueChange={goToDay}
            >
              <SelectTrigger
                size="sm"
                aria-label="选择整理日期"
                className="min-w-52 font-mono tabular-nums"
              >
                <SelectValue placeholder="选择日期" />
              </SelectTrigger>
              <SelectContent>
                {org.activeDayKey &&
                !org.calendarDays.some((d) => d.dayKey === org.activeDayKey) ? (
                  <SelectItem value={org.activeDayKey} className="font-mono tabular-nums">
                    {org.activeDayKey}
                  </SelectItem>
                ) : null}
                {org.calendarDays.map((day) => {
                  const cloud = org.calendarCloudDays[day.dayKey];
                  const status = resolveCalendarDayStatus(day.photoCount, cloud);
                  return (
                    <SelectItem
                      key={day.dayKey}
                      value={day.dayKey}
                      className="font-mono tabular-nums"
                    >
                      {day.dayKey} · {day.photoCount} 张 ·{" "}
                      {status === "done"
                        ? "已整理"
                        : status === "in_progress"
                          ? "进行中"
                          : "待整理"}
                    </SelectItem>
                  );
                })}
              </SelectContent>
            </Select>
          </div>
          <Button
            size="sm"
            variant="outline"
            disabled={!org.olderDayKey || org.committing || org.deletingNow}
            onClick={() => org.olderDayKey && goToDay(org.olderDayKey)}
          >
            较早一天
            <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
          </Button>
          {org.calendarHasMore ? (
            <Button
              size="sm"
              variant="ghost"
              disabled={org.calendarLoadingMore}
              onClick={() => void org.loadMoreCalendarDays()}
            >
              {org.calendarLoadingMore ? <Spinner size="sm" className="mr-1" /> : null}
              更多日期
            </Button>
          ) : null}
        </div>

        <div className="flex flex-wrap items-center gap-basalt-space-md text-basalt-xs text-basalt-muted-foreground">
          {(() => {
            const activeStatus = resolveCalendarDayStatus(
              Math.max(org.photos.length, 1),
              org.existingCloudDay ?? undefined,
            );
            if (activeStatus === "done") {
              return (
                <Badge tone="success" variant="soft">
                  <CheckCircle2 aria-hidden="true" className="mr-1 size-3" />
                  已整理
                </Badge>
              );
            }
            if (activeStatus === "in_progress") {
              return (
                <Badge tone="warning" variant="soft">
                  <Clock aria-hidden="true" className="mr-1 size-3" />
                  进行中
                </Badge>
              );
            }
            return (
              <Badge tone="neutral" variant="soft">
                <CircleDashed aria-hidden="true" className="mr-1 size-3" />
                待整理
              </Badge>
            );
          })()}
          {activeModelMeta ? <span className="font-mono">{activeModelMeta.label}</span> : null}
        </div>
      </LayerCard>

      {org.canUseBridge && org.activeDayKey ? (
        <DayContextStrip
          context={org.dayContext}
          loading={org.loadingDayContext && org.photos.length > 0}
          hasPhotos={org.photos.length > 0}
        />
      ) : null}

      {!org.canUseBridge ? (
        <Banner
          tone="warning"
          title="Mac Bridge 离线"
          description="请确认 PickyBridge.app 在线且未开启模拟离线。"
        />
      ) : null}

      {org.photosError ? (
        <Banner
          tone="danger"
          title="读取当天照片失败"
          description={org.photosError}
          action={<Banner.Action onClick={org.reloadCurrentDay}>重新加载</Banner.Action>}
        />
      ) : null}

      {org.cloudLoadError ? (
        <Banner
          tone="danger"
          title="云端状态读取失败"
          description={org.cloudLoadError}
          action={<Banner.Action onClick={org.reloadCurrentDay}>重试</Banner.Action>}
        />
      ) : null}

      {org.analyzeError ? (
        <Banner
          tone="danger"
          title="AI 分析失败"
          description={org.analyzeError}
          action={<Banner.Action onClick={org.startAiAnalysis}>重试</Banner.Action>}
        />
      ) : null}

      {org.analyzing ? (
        <LayerCard padding="sm" className="border-basalt-primary/40 bg-basalt-primary/5">
          <div className="flex items-center gap-basalt-space-md text-basalt-sm text-basalt-foreground">
            <Spinner size="sm" />
            <span className="font-medium">
              AI 分析中 · {org.photos.length} 张 · {activeModelMeta?.label ?? org.storyModel}
            </span>
          </div>
        </LayerCard>
      ) : null}

      {org.analysis?.warnings && org.analysis.warnings.length > 0 ? (
        <Banner
          tone="warning"
          size="sm"
          title="分析提示"
          description={org.analysis.warnings.join(" ")}
        />
      ) : null}

      {org.loadingPhotos || (org.calendarLoading && !org.activeDayKey) ? (
        <LayerCard>
          <LayerCard.Body className="flex items-center justify-center gap-3 py-16 text-basalt-sm text-basalt-muted-foreground">
            <Spinner size="sm" />
            <span>加载中...</span>
          </LayerCard.Body>
        </LayerCard>
      ) : org.photos.length === 0 ? (
        <LayerCard>
          <LayerCard.Empty
            title={org.activeDayKey ? `${org.activeDayKey} 无照片` : "请选择日期"}
            icon={<Calendar aria-hidden="true" className="size-5" />}
            action={
              <Button asChild size="sm" variant="secondary">
                <Link to="/">返回日历</Link>
              </Button>
            }
          />
        </LayerCard>
      ) : (
        <div className="grid grid-cols-1 items-start gap-basalt-layout-lg xl:grid-cols-[minmax(0,1fr)_390px]">
          {/* Left Stage: One-Click Photo Decision Board */}
          <div className="min-w-0 space-y-basalt-layout">
            <LayerCard
              padding="sm"
              className="flex flex-wrap items-center justify-between gap-basalt-space-md"
            >
              <div className="flex flex-wrap items-center gap-1.5 tabular-nums">
                <Button
                  size="sm"
                  variant={filter === "all" ? "default" : "ghost"}
                  onClick={() => selectFilter("all")}
                >
                  全部 {org.summaryCounts.total}
                </Button>
                {org.burstClusters.length > 0 ? (
                  <Button
                    size="sm"
                    variant={filter === "burst" ? "secondary" : "ghost"}
                    onClick={() => selectFilter("burst")}
                  >
                    <Layers aria-hidden="true" className="mr-1 size-3.5" />
                    连拍组 {org.burstClusters.length}
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant={filter === "delete" ? "destructive" : "ghost"}
                  onClick={() => selectFilter("delete")}
                >
                  待清理 {org.summaryCounts.deleteCount}
                </Button>
                <Button
                  size="sm"
                  variant={filter === "keep" ? "secondary" : "ghost"}
                  onClick={() => selectFilter("keep")}
                >
                  保留 {org.summaryCounts.keepCount}
                </Button>
                <Button
                  size="sm"
                  variant={filter === "protected" ? "secondary" : "ghost"}
                  onClick={() => selectFilter("protected")}
                >
                  受保护 {org.summaryCounts.protectedCount}
                </Button>
              </div>

              {/* P3-3: Keep toolbar action count invariant across decision toggles so height never shifts */}
              <div className="flex shrink-0 items-center gap-1.5">
                {org.analysis ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={org.dayBusy}
                    onClick={org.applyAiRecommendations}
                  >
                    <RotateCcw aria-hidden="true" className="mr-1 size-3.5" />
                    恢复 AI 推荐
                  </Button>
                ) : null}
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={org.dayBusy || org.summaryCounts.deleteCount === 0}
                  onClick={org.keepAllPhotos}
                >
                  <Check aria-hidden="true" className="mr-1 size-3.5" />
                  全部保留
                </Button>
              </div>
            </LayerCard>

            {/* Unified In-Place Chronological Flow (all) & Burst-Only View */}
            {filter === "all" ? (
              <div aria-label="当日照片工作台" className="space-y-basalt-layout">
                {timelineBlocks.map((block) =>
                  block.kind === "burst" ? (
                    <BurstClusterSection
                      key={block.key}
                      burstIndex={block.burstIndex}
                      segmentIndex={block.segmentIndex}
                      totalSegments={block.totalSegments}
                      cluster={block.cluster}
                      photos={block.photos}
                      allClusterPhotos={block.allClusterPhotos}
                      decisions={org.decisions}
                      verdictById={org.verdictById}
                      photoPlaces={photoPlaces}
                      photoTimeZones={photoTimeZones}
                      enableWindowing={shouldWindowGrid}
                      disabled={org.dayBusy}
                      onTogglePhoto={org.togglePhotoDecision}
                      onInspectPhoto={openInspectPhoto}
                      onKeepWinner={org.applyBurstKeepWinner}
                      onKeepAll={org.applyBurstKeepAll}
                      onDeleteAll={org.applyBurstDeleteAll}
                    />
                  ) : (
                    <MasonryGrid
                      key={block.key}
                      items={block.photos}
                      variant="action"
                      enableWindowing={shouldWindowGrid}
                      getKey={(photo) => photo.localId}
                      getWeight={(photo) => photoMasonryWeight(photo, 0.32)}
                      renderItem={(photo) => (
                        <OrganizePhotoTile
                          photo={photo}
                          decision={org.decisions[photo.localId] ?? "keep"}
                          verdict={org.verdictById.get(photo.localId)}
                          placeLabel={photoPlaces[photo.localId] ?? photo.placeLabel}
                          tzOffsetSec={photoTimeZones[photo.localId] ?? photo.captureTzOffset}
                          disabled={org.dayBusy}
                          onToggle={() => org.togglePhotoDecision(photo.localId)}
                          onInspect={() => openInspectPhoto(photo.localId)}
                        />
                      )}
                    />
                  ),
                )}
              </div>
            ) : filter === "burst" ? (
              burstBlocks.length > 0 ? (
                <div aria-label="连拍组列表" className="space-y-basalt-layout">
                  {burstBlocks.map((block) => (
                    <BurstClusterSection
                      key={block.key}
                      burstIndex={block.burstIndex}
                      segmentIndex={block.segmentIndex}
                      totalSegments={block.totalSegments}
                      cluster={block.cluster}
                      photos={block.photos}
                      allClusterPhotos={block.allClusterPhotos}
                      decisions={org.decisions}
                      verdictById={org.verdictById}
                      photoPlaces={photoPlaces}
                      photoTimeZones={photoTimeZones}
                      enableWindowing={shouldWindowGrid}
                      disabled={org.dayBusy}
                      onTogglePhoto={org.togglePhotoDecision}
                      onInspectPhoto={openInspectPhoto}
                      onKeepWinner={org.applyBurstKeepWinner}
                      onKeepAll={org.applyBurstKeepAll}
                      onDeleteAll={org.applyBurstDeleteAll}
                    />
                  ))}
                </div>
              ) : (
                <LayerCard>
                  <LayerCard.Empty
                    title="当日无连拍组"
                    icon={<Layers aria-hidden="true" className="size-5" />}
                  />
                </LayerCard>
              )
            ) : frozenFilteredPhotos.length === 0 ? (
              <LayerCard>
                <LayerCard.Empty
                  title={
                    filter === "delete"
                      ? "无待清理照片"
                      : filter === "protected"
                        ? "无受保护照片"
                        : "无保留照片"
                  }
                  icon={<Sparkles aria-hidden="true" className="size-5" />}
                />
              </LayerCard>
            ) : (
              <MasonryGrid
                items={frozenFilteredPhotos}
                variant="action"
                enableWindowing={shouldWindowGrid}
                getKey={(photo) => photo.localId}
                getWeight={(photo) => photoMasonryWeight(photo, 0.32)}
                renderItem={(photo) => (
                  <OrganizePhotoTile
                    photo={photo}
                    decision={org.decisions[photo.localId] ?? "keep"}
                    verdict={org.verdictById.get(photo.localId)}
                    placeLabel={photoPlaces[photo.localId] ?? photo.placeLabel}
                    tzOffsetSec={photoTimeZones[photo.localId] ?? photo.captureTzOffset}
                    disabled={org.dayBusy}
                    onToggle={() => org.togglePhotoDecision(photo.localId)}
                    onInspect={() => openInspectPhoto(photo.localId)}
                  />
                )}
              />
            )}
          </div>

          {/* Right Sticky Panel: Post-Commit Status + Story Editor + Cloud Sync One-Click Commit */}
          {/* P3-2: Keeping commitResult in the right panel guarantees clearing it on first post-commit
              photo toggle NEVER shifts the left photo waterfall vertically on desktop or mobile! */}
          <aside className="space-y-basalt-layout xl:sticky xl:top-0">
            {org.commitResult ? (
              <LayerCard
                padding="sm"
                className={
                  org.commitResult.cloud.triageStatus === "done"
                    ? "border-basalt-success/50 bg-basalt-success/5"
                    : "border-basalt-warning/50 bg-basalt-warning/5"
                }
              >
                <div className="space-y-basalt-space-md">
                  <div className="space-y-1.5">
                    <div className="flex items-center gap-2 text-basalt-sm font-semibold text-basalt-foreground">
                      <CheckCircle2
                        aria-hidden="true"
                        className={
                          org.commitResult.cloud.triageStatus === "done"
                            ? "size-4 text-basalt-success"
                            : "size-4 text-basalt-warning"
                        }
                      />
                      <span>
                        {org.commitResult.cloud.triageStatus === "done"
                          ? `${org.commitResult.dayKey} 已同步`
                          : `${org.commitResult.dayKey} 已保存（${org.commitResult.cloud.pendingCurationCount} 组待确认）`}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-basalt-xs tabular-nums text-basalt-muted-foreground">
                      <span className="inline-flex items-center gap-1">
                        <Check aria-hidden="true" className="size-3 text-basalt-success" />
                        保留 {org.commitResult.cloud.appliedKeepIds.length}（共{" "}
                        {org.commitResult.cloud.humanKeepCount ?? org.commitResult.cloud.keepCount}
                        ）
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Trash2 aria-hidden="true" className="size-3 text-basalt-danger" />
                        待删 {org.commitResult.cloud.appliedDeleteIds.length}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <CloudUpload aria-hidden="true" className="size-3" />
                        上传 {org.commitResult.bridge.uploadedMedia}
                      </span>
                      {(() => {
                        const humanStaged =
                          org.commitResult.cloud.humanStagedDeleteCount ??
                          org.commitResult.cloud.stagedDeleteCount;
                        const aiOnlyStaged = Math.max(
                          0,
                          org.commitResult.cloud.stagedDeleteCount - humanStaged,
                        );
                        return (
                          <>
                            {humanStaged > 0 ? <span>待删队列 {humanStaged}</span> : null}
                            {aiOnlyStaged > 0 ? <span>AI 待确认 {aiOnlyStaged}</span> : null}
                          </>
                        );
                      })()}
                      {(org.commitResult.cloud.undecidedCount ?? 0) > 0 ? (
                        <span>未确认 {org.commitResult.cloud.undecidedCount}</span>
                      ) : null}
                      {org.commitResult.cloud.skippedProtectedCount > 0 ? (
                        <span className="inline-flex items-center gap-1">
                          <Shield aria-hidden="true" className="size-3" />
                          受保护跳过 {org.commitResult.cloud.skippedProtectedCount}
                        </span>
                      ) : null}
                    </div>
                    {org.commitResult.bridgeSkippedProtectedIds.length > 0 ? (
                      <p className="inline-flex items-center gap-1 text-basalt-xs font-medium text-basalt-warning">
                        <Shield aria-hidden="true" className="size-3.5 shrink-0" />
                        {org.commitResult.bridgeSkippedProtectedIds.length} 张本机已保护，已跳过
                      </p>
                    ) : null}
                    {org.commitResult.unconfirmedDeleteJobs.length > 0 ? (
                      <p className="text-basalt-xs font-medium text-basalt-warning">
                        {org.commitResult.lockedReceiptDeleteIds.length > 0
                          ? `未确认任务 ${org.commitResult.unconfirmedDeleteJobs
                              .map((j) => `#${j.jobId}`)
                              .join(
                                "、",
                              )} · ${org.commitResult.lockedReceiptDeleteIds.length} 张锁定`
                          : `未确认任务 ${org.commitResult.unconfirmedDeleteJobs
                              .map((j) => `#${j.jobId}`)
                              .join("、")} · 待补传回执`}
                      </p>
                    ) : null}
                    {org.deleteNowStatus ? (
                      <p className="text-basalt-xs font-medium text-basalt-success">
                        {org.deleteNowStatus}
                      </p>
                    ) : null}
                    {org.deleteNowError ? (
                      <p className="text-basalt-xs font-medium text-basalt-danger">
                        {org.deleteNowError}
                      </p>
                    ) : null}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {org.commitResult.pendingDeleteIds.length > 0 ? (
                      <Button
                        size="sm"
                        variant="destructive"
                        disabled={org.dayBusy}
                        onClick={() => void org.executeStagedDeletesNow()}
                      >
                        {org.deletingNow ? (
                          <Spinner size="sm" className="mr-1.5" />
                        ) : (
                          <Trash2 aria-hidden="true" className="mr-1.5 size-3.5" />
                        )}
                        {org.commitResult.pendingDeleteIds.length > MAX_DELETE_JOB_BATCH_SIZE
                          ? `立即删除（本批 ${MAX_DELETE_JOB_BATCH_SIZE}/${org.commitResult.pendingDeleteIds.length}）`
                          : `立即删除（${org.commitResult.pendingDeleteIds.length}）`}
                      </Button>
                    ) : null}
                    {org.commitResult.pendingDeleteIds.length > 0 ||
                    org.commitResult.lockedReceiptDeleteIds.length > 0 ||
                    org.commitResult.unconfirmedDeleteJobs.length > 0 ? (
                      <Button asChild size="sm" variant="outline">
                        <Link to="/staging">待删队列</Link>
                      </Button>
                    ) : null}
                    <Button asChild size="sm" variant="secondary">
                      <Link to={`/day/${org.commitResult.dayKey}`}>
                        <BookOpen aria-hidden="true" className="mr-1.5 size-3.5" />
                        单日剧场
                      </Link>
                    </Button>
                    {org.nextUnorganizedDayKey ? (
                      <Button
                        size="sm"
                        variant="default"
                        onClick={() => {
                          if (org.nextUnorganizedDayKey) goToDay(org.nextUnorganizedDayKey);
                        }}
                      >
                        下一天
                        <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
                      </Button>
                    ) : null}
                  </div>
                </div>
              </LayerCard>
            ) : null}
            <LayerCard>
              <LayerCard.Body className="space-y-basalt-layout-sm">
                <div className="flex items-center justify-between gap-2">
                  <h2 className="text-basalt-base font-semibold text-basalt-foreground">
                    每日故事
                  </h2>
                  {org.analysis ? (
                    <Badge tone="info" variant="soft">
                      {(org.analysis.durationMs / 1000).toFixed(1)}s
                    </Badge>
                  ) : null}
                </div>

                {/* Live decision counter pills */}
                <div className="grid grid-cols-3 gap-2 rounded-basalt-md bg-basalt-muted/40 p-2.5 text-center">
                  <div>
                    <div className="font-mono text-basalt-lg font-bold tabular-nums text-basalt-success">
                      {org.summaryCounts.keepCount + org.summaryCounts.protectedCount}
                    </div>
                    <div className="inline-flex items-center gap-1 text-basalt-xs text-basalt-muted-foreground">
                      <Check aria-hidden="true" className="size-3 text-basalt-success" />
                      保留
                    </div>
                  </div>
                  <div>
                    <div className="font-mono text-basalt-lg font-bold tabular-nums text-basalt-danger">
                      {org.summaryCounts.deleteCount}
                    </div>
                    <div className="inline-flex items-center gap-1 text-basalt-xs text-basalt-muted-foreground">
                      <Trash2 aria-hidden="true" className="size-3 text-basalt-danger" />
                      待删
                    </div>
                  </div>
                  <div>
                    <div className="font-mono text-basalt-lg font-bold tabular-nums text-basalt-foreground">
                      {org.summaryCounts.protectedCount}
                    </div>
                    <div className="inline-flex items-center gap-1 text-basalt-xs text-basalt-muted-foreground">
                      <Shield aria-hidden="true" className="size-3" />
                      保护
                    </div>
                  </div>
                </div>

                <div className="space-y-basalt-space-md">
                  <label
                    htmlFor="organize-story-title"
                    className="block text-basalt-xs font-medium text-basalt-muted-foreground"
                  >
                    标题
                  </label>
                  <Input
                    id="organize-story-title"
                    disabled={org.dayBusy}
                    value={org.storyTitle}
                    onChange={(e) => org.setStoryTitle(e.target.value)}
                    placeholder="故事标题"
                  />
                </div>

                <div className="space-y-basalt-space-md">
                  <label
                    htmlFor="organize-story-place"
                    className="flex items-center gap-1 text-basalt-xs font-medium text-basalt-muted-foreground"
                  >
                    <MapPin aria-hidden="true" className="size-3.5" />
                    地点
                  </label>
                  <Input
                    id="organize-story-place"
                    disabled={org.dayBusy}
                    value={org.placeSummary}
                    onChange={(e) => org.setPlaceSummary(e.target.value)}
                    placeholder="地点"
                  />
                </div>

                <div className="space-y-basalt-space-md">
                  <label
                    htmlFor="organize-story-body"
                    className="block text-basalt-xs font-medium text-basalt-muted-foreground"
                  >
                    正文
                  </label>
                  <Textarea
                    id="organize-story-body"
                    disabled={org.dayBusy}
                    rows={5}
                    value={org.storyBody}
                    onChange={(e) => org.setStoryBody(e.target.value)}
                    placeholder="当日故事..."
                  />
                </div>

                {/* Editable Activity & Mood Tags */}
                <div className="space-y-basalt-space-md">
                  <span className="block text-basalt-xs font-medium text-basalt-muted-foreground">
                    标签
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {org.keyActivities.map((tag) => (
                      <Badge key={`act-${tag}`} tone="neutral" variant="soft" className="gap-1">
                        {tag}
                        <button
                          type="button"
                          disabled={org.dayBusy}
                          aria-label={`移除活动标签 ${tag}`}
                          onClick={() =>
                            org.setKeyActivities(org.keyActivities.filter((t) => t !== tag))
                          }
                          className="cursor-pointer opacity-70 hover:opacity-100 disabled:cursor-default disabled:opacity-40"
                        >
                          <X aria-hidden="true" className="size-3" />
                        </button>
                      </Badge>
                    ))}
                    {org.moodTags.map((mood) => (
                      <Badge key={`mood-${mood}`} tone="info" variant="soft" className="gap-1">
                        {mood}
                        <button
                          type="button"
                          disabled={org.dayBusy}
                          aria-label={`移除氛围标签 ${mood}`}
                          onClick={() => org.setMoodTags(org.moodTags.filter((m) => m !== mood))}
                          className="cursor-pointer opacity-70 hover:opacity-100 disabled:cursor-default disabled:opacity-40"
                        >
                          <X aria-hidden="true" className="size-3" />
                        </button>
                      </Badge>
                    ))}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Input
                      aria-label="添加活动标签"
                      disabled={org.dayBusy}
                      value={newTagInput}
                      onChange={(e) => setNewTagInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          handleAddActivityTag();
                        }
                      }}
                      placeholder="添加标签..."
                      className="h-8 text-basalt-xs"
                    />
                    <Button
                      size="icon-sm"
                      variant="outline"
                      disabled={org.dayBusy}
                      aria-label="添加标签"
                      onClick={handleAddActivityTag}
                    >
                      <Plus aria-hidden="true" className="size-3.5" />
                    </Button>
                  </div>
                </div>

                {/* Collapsible AI Scene Chapters Preview */}
                {org.scenes.length > 0 ? (
                  <div className="space-y-basalt-space-md border-t border-basalt-border/60 pt-basalt-space-lg">
                    <button
                      type="button"
                      onClick={() => setShowScenes((s) => !s)}
                      className="flex w-full cursor-pointer items-center justify-between text-basalt-xs font-semibold text-basalt-foreground"
                    >
                      <span>场景（{org.scenes.length}）</span>
                      <span className="text-basalt-muted-foreground">
                        {showScenes ? "收起" : "展开"}
                      </span>
                    </button>
                    {showScenes ? (
                      <div className="space-y-2">
                        {org.scenes.map((scene) => (
                          <div
                            key={scene.id}
                            className="rounded-basalt-sm bg-basalt-muted/35 px-2.5 py-2 text-basalt-xs"
                          >
                            <div className="flex items-center justify-between gap-2 font-medium text-basalt-foreground">
                              <span className="truncate">{scene.title}</span>
                              <span className="shrink-0 font-mono tabular-nums text-basalt-muted-foreground">
                                {scene.timeRange || `${scene.photoIds.length} 张`}
                              </span>
                            </div>
                            {scene.summary ? (
                              <p className="mt-1 line-clamp-2 text-basalt-muted-foreground">
                                {scene.summary}
                              </p>
                            ) : null}
                          </div>
                        ))}
                      </div>
                    ) : null}
                  </div>
                ) : null}

                {/* Sync policy selector */}
                <div className="space-y-basalt-space-md border-t border-basalt-border/60 pt-basalt-space-lg">
                  <span className="block text-basalt-xs font-medium text-basalt-muted-foreground">
                    同步策略
                  </span>
                  <SegmentControl
                    appearance="surface"
                    aria-label="选择云端同步策略"
                    value={org.syncPolicy}
                    onValueChange={(val) => org.setSyncPolicy(val as OrganizeSyncPolicyChoice)}
                    options={SYNC_POLICY_OPTIONS}
                  />
                </div>

                {org.commitError ? (
                  <Banner
                    tone="danger"
                    size="sm"
                    title={org.commitVersionConflict ? "检测到并发更新冲突" : "同步失败"}
                    description={org.commitError}
                    action={
                      org.commitVersionConflict ? (
                        <Banner.Action onClick={org.reloadCurrentDay}>刷新</Banner.Action>
                      ) : undefined
                    }
                  />
                ) : null}

                <Button
                  size="md"
                  variant="default"
                  disabled={
                    !org.bridgeCanOrganize ||
                    org.loadingPhotos ||
                    org.cloudLoadError !== null ||
                    org.dayBusy
                  }
                  onClick={() => void org.commitDay()}
                  className="w-full justify-center"
                >
                  {org.committing ? (
                    <Spinner size="sm" className="mr-1.5" />
                  ) : (
                    <CloudUpload aria-hidden="true" className="mr-1.5 size-4" />
                  )}
                  {org.committing ? "同步中..." : org.userEdited ? "保存并同步" : "一键同步"}
                </Button>
              </LayerCard.Body>
            </LayerCard>
          </aside>
        </div>
      )}

      {/* Full-Screen Immersive Triage Lightbox */}
      <ImmersiveLightbox
        open={inspectPhoto !== null}
        photos={inspectPhotos}
        currentIndex={inspectIndex}
        desiredSize={inspectSize}
        showResolutionSwitch={org.canUseBridge}
        onDesiredSizeChange={(size) => setInspectState((prev) => (prev ? { ...prev, size } : null))}
        onClose={() => setInspectState(null)}
        onPrev={handleInspectPrev}
        onNext={handleInspectNext}
        onSelectIndex={selectInspectIndex}
        onKeyDown={handleLightboxKeyDown}
        renderTopMeta={(photo) => {
          const decision = org.decisions[photo.localId] ?? "keep";
          const verdict = org.verdictById.get(photo.localId);
          const isDelete = decision === "stage_delete";
          const isProtected = decision === "protected";
          const isRescued = !isDelete && !isProtected && verdict?.recommendedAction === "delete";
          const place = photoPlaces[photo.localId] ?? photo.placeLabel;
          const burst = burstMetaByPhotoId.get(photo.localId);
          const isBurstWinner = burst?.cluster.winnerPhotoId === photo.localId;
          const isBurstAlt = verdict?.clusterRole === "burst_distinct_alt";

          return (
            <>
              <span className="max-w-44 truncate font-mono text-white/95 sm:max-w-64">
                {photo.filename}
              </span>
              <span className="hidden font-mono tabular-nums text-white/65 md:inline">
                {photo.dayKey}{" "}
                {formatTimeOfDay(
                  photo.creationTs,
                  photoTimeZones[photo.localId] ?? photo.captureTzOffset,
                )}{" "}
                · {photo.pixelWidth}×{photo.pixelHeight}
              </span>
              {place ? (
                <span className="inline-flex items-center gap-1 rounded-full bg-white/10 px-2 py-0.5 text-white/90">
                  <MapPin aria-hidden="true" className="size-3 text-basalt-primary" />
                  {place}
                </span>
              ) : null}
              {isDelete ? (
                <Badge tone="danger" variant="solid">
                  <Trash2 aria-hidden="true" className="mr-0.5 size-3" />
                  待清理
                </Badge>
              ) : isProtected ? (
                <Badge tone="info" variant="soft">
                  {photo.isFavorite ? (
                    <Heart aria-hidden="true" className="mr-0.5 size-3" />
                  ) : (
                    <Shield aria-hidden="true" className="mr-0.5 size-3" />
                  )}
                  {photo.isFavorite
                    ? "收藏保护"
                    : verdict?.effectiveCategory === "document"
                      ? "文档保护"
                      : "受保护"}
                </Badge>
              ) : isRescued ? (
                <Badge tone="success" variant="solid">
                  <Check aria-hidden="true" className="mr-0.5 size-3" />
                  已勾回
                </Badge>
              ) : (
                <Badge tone="success" variant="soft">
                  <Check aria-hidden="true" className="mr-0.5 size-3" />
                  保留
                </Badge>
              )}
              {burst ? (
                <span className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full border border-white/15 bg-white/10 px-2 py-0.5 font-mono tabular-nums text-white/90">
                  <Layers aria-hidden="true" className="size-3 shrink-0 text-basalt-primary" />
                  连拍 #{burst.burstIndex} · {burst.position}/{burst.total}
                </span>
              ) : null}
              {isBurstWinner ? (
                <Badge tone="warning" variant="solid">
                  <Star aria-hidden="true" className="mr-0.5 size-3" />
                  推荐
                </Badge>
              ) : isBurstAlt ? (
                <Badge tone="info" variant="soft">
                  备选
                </Badge>
              ) : null}
            </>
          );
        }}
        renderBottomBar={(photo) => {
          const decision = org.decisions[photo.localId] ?? "keep";
          const verdict = org.verdictById.get(photo.localId);
          const isDelete = decision === "stage_delete";
          const isProtected = decision === "protected";
          const burst = burstMetaByPhotoId.get(photo.localId);

          let burstKept = 0;
          let burstDeleted = 0;
          let burstHasDeletable = false;
          if (burst) {
            for (const memberId of burst.memberIds) {
              const memberDec = org.decisions[memberId] ?? "keep";
              if (memberDec === "stage_delete") {
                burstDeleted += 1;
                burstHasDeletable = true;
              } else {
                burstKept += 1;
                if (memberDec !== "protected") burstHasDeletable = true;
              }
            }
          }

          return (
            <>
              {verdict?.reason ? (
                <p
                  className={`max-w-3xl truncate text-center text-xs ${
                    isDelete ? "text-red-300" : "text-white/75"
                  }`}
                >
                  {formatCategoryLabel(verdict.effectiveCategory)} · {verdict.reason}
                </p>
              ) : null}

              <div
                aria-label="预览筛选操作"
                className="flex max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto rounded-full border border-white/15 bg-black/75 px-2.5 py-1.5 shadow-2xl backdrop-blur-xl [scrollbar-width:none] sm:flex-wrap sm:justify-center [&::-webkit-scrollbar]:hidden"
              >
                {/* Single-photo keep / delete triage */}
                {!isProtected ? (
                  <>
                    <button
                      type="button"
                      disabled={org.dayBusy}
                      aria-pressed={!isDelete}
                      onClick={() => org.setPhotoDecision(photo.localId, "keep")}
                      className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-default disabled:opacity-45 ${
                        !isDelete
                          ? "bg-emerald-500 text-black shadow-sm"
                          : "bg-white/10 text-white/90 hover:bg-white/20"
                      }`}
                    >
                      <Check aria-hidden="true" className="size-3.5" />
                      <span>保留</span>
                      <Kbd className="border-current/25 bg-black/15 text-[10px] text-current">
                        K
                      </Kbd>
                    </button>
                    <button
                      type="button"
                      disabled={org.dayBusy}
                      aria-pressed={isDelete}
                      onClick={() => org.setPhotoDecision(photo.localId, "stage_delete")}
                      className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors disabled:cursor-default disabled:opacity-45 ${
                        isDelete
                          ? "bg-red-500 text-white shadow-sm"
                          : "bg-white/10 text-white/90 hover:bg-red-500/35"
                      }`}
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                      <span>待清理</span>
                      <Kbd className="border-current/25 bg-black/15 text-[10px] text-current">
                        X
                      </Kbd>
                    </button>
                  </>
                ) : (
                  <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-sky-500/20 px-3 py-1.5 text-xs font-medium text-sky-200">
                    {photo.isFavorite ? (
                      <Heart aria-hidden="true" className="size-3.5" />
                    ) : (
                      <Shield aria-hidden="true" className="size-3.5" />
                    )}
                    {photo.isFavorite
                      ? "收藏保护"
                      : verdict?.effectiveCategory === "document"
                        ? "文档保护"
                        : "受保护"}
                  </span>
                )}

                {/* Burst-group triage buttons preserved inside full-screen preview */}
                {burst ? (
                  <>
                    <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-white/15" />
                    <span className="hidden shrink-0 font-mono text-[11px] tabular-nums text-white/65 sm:inline">
                      本组 留{burstKept}/删{burstDeleted}
                    </span>
                    {burst.cluster.winnerPhotoId ? (
                      <button
                        type="button"
                        disabled={org.dayBusy}
                        onClick={() => org.applyBurstKeepWinner(burst.cluster.id)}
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-amber-400/20 px-2.5 py-1.5 text-xs font-medium text-amber-200 transition-colors hover:bg-amber-400/30 disabled:cursor-default disabled:opacity-45"
                      >
                        <Star aria-hidden="true" className="size-3.5" />
                        <span>仅留推荐</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={org.dayBusy || burstDeleted === 0}
                      onClick={() => org.applyBurstKeepAll(burst.cluster.id)}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-white/10 px-2.5 py-1.5 text-xs font-medium text-white/90 transition-colors hover:bg-white/20 disabled:cursor-default disabled:opacity-40"
                    >
                      <Check aria-hidden="true" className="size-3.5" />
                      <span>全留</span>
                    </button>
                    <button
                      type="button"
                      disabled={org.dayBusy || !burstHasDeletable}
                      onClick={() => org.applyBurstDeleteAll(burst.cluster.id)}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-white/10 px-2.5 py-1.5 text-xs font-medium text-white/90 transition-colors hover:bg-red-500/35 disabled:cursor-default disabled:opacity-40"
                    >
                      <Trash2 aria-hidden="true" className="size-3.5" />
                      <span>全删</span>
                    </button>
                  </>
                ) : null}

                {/* Day-level reset triage actions */}
                {org.analysis || org.summaryCounts.deleteCount > 0 ? (
                  <>
                    <span aria-hidden="true" className="mx-0.5 h-4 w-px shrink-0 bg-white/15" />
                    {org.analysis ? (
                      <button
                        type="button"
                        disabled={org.dayBusy}
                        onClick={org.applyAiRecommendations}
                        className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-white/75 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-default disabled:opacity-40"
                      >
                        <RotateCcw aria-hidden="true" className="size-3.5" />
                        <span>恢复 AI 推荐</span>
                      </button>
                    ) : null}
                    <button
                      type="button"
                      disabled={org.dayBusy || org.summaryCounts.deleteCount === 0}
                      onClick={org.keepAllPhotos}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full px-2.5 py-1.5 text-xs font-medium text-white/75 transition-colors hover:bg-white/10 hover:text-white disabled:cursor-default disabled:opacity-40"
                    >
                      <Check aria-hidden="true" className="size-3.5" />
                      <span>全部保留</span>
                    </button>
                  </>
                ) : null}
              </div>
            </>
          );
        }}
        getFilmstripItemClassName={(photo, _index, isItemActive) => {
          const decision = org.decisions[photo.localId] ?? "keep";
          const inActiveBurst = Boolean(activeInspectBurst?.memberIds.has(photo.localId));
          if (isItemActive) {
            return decision === "stage_delete"
              ? "border-red-400"
              : decision === "protected"
                ? "border-sky-400"
                : "border-white";
          }
          if (decision === "stage_delete") {
            return inActiveBurst
              ? "border-red-400/75 opacity-45 ring-1 ring-amber-300/60"
              : "border-red-400/60 opacity-45";
          }
          if (inActiveBurst) {
            return "border-amber-300/80 opacity-95";
          }
          return "";
        }}
        renderFilmstripOverlay={(photo) => {
          const decision = org.decisions[photo.localId] ?? "keep";
          const burst = burstMetaByPhotoId.get(photo.localId);
          const isWinner = burst?.cluster.winnerPhotoId === photo.localId;
          return (
            <>
              <span
                aria-hidden="true"
                className={`pointer-events-none absolute inset-x-0 bottom-0 h-1 ${
                  decision === "stage_delete"
                    ? "bg-red-500"
                    : decision === "protected"
                      ? "bg-sky-400"
                      : "bg-emerald-400"
                }`}
              />
              {isWinner ? (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute top-0.5 right-0.5 flex size-3.5 items-center justify-center rounded-full bg-amber-400 text-black"
                >
                  <Star className="size-2.5 fill-current" />
                </span>
              ) : null}
            </>
          );
        }}
      />
    </div>
  );
}
