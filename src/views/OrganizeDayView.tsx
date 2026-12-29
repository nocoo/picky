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
  CloudUpload,
  Eye,
  Heart,
  MapPin,
  Plus,
  RotateCcw,
  Shield,
  Sparkles,
  Trash2,
  WandSparkles,
  X,
} from "@nocoo/basalt/icons";
import { type SyntheticEvent, useCallback, useEffect, useMemo, useState } from "react";
import { Link, useNavigate, useParams } from "react-router";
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
import {
  type DayOrganizePhotoVerdict,
  type OrganizePhotoDecision,
  STORY_MODEL_OPTIONS,
  type StoryModelId,
} from "../models/organize.ts";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { type OrganizeSyncPolicyChoice, useOrganizeDay } from "../viewmodels/useOrganizeDay.ts";

type PhotoBoardFilter = "all" | "delete" | "keep" | "protected";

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

function OrganizePhotoTile({
  photo,
  decision,
  verdict,
  disabled,
  onToggle,
  onInspect,
}: {
  readonly photo: AlbumPhoto;
  readonly decision: OrganizePhotoDecision;
  readonly verdict: DayOrganizePhotoVerdict | undefined;
  readonly disabled: boolean;
  readonly onToggle: () => void;
  readonly onInspect: () => void;
}) {
  const isDelete = decision === "stage_delete";
  const isProtected = decision === "protected";
  const isRescued = !isDelete && !isProtected && verdict?.recommendedAction === "delete";
  const timeStr = formatTimeOfDay(photo.creationTs, photo.captureTzOffset);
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
      : "ring-1 ring-basalt-border/70 hover:ring-basalt-primary/60";

  return (
    <div
      className={`group relative flex flex-col overflow-hidden rounded-basalt-md bg-basalt-card transition-all ${ringClass}`}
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
          imgClassName={`size-full object-contain transition-opacity ${isDelete ? "opacity-65" : "opacity-100"}`}
          onImageLoad={handleImageLoad}
        />

        {/* Top-left decision status pill */}
        <div className="pointer-events-none absolute top-2 left-2 flex flex-wrap items-center gap-1">
          {isDelete ? (
            <Badge tone="danger" variant="solid">
              <Trash2 aria-hidden="true" className="mr-0.5 size-3" />
              建议清理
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
              已勾回保留
            </Badge>
          ) : (
            <Badge tone="success" variant="soft">
              <Check aria-hidden="true" className="mr-0.5 size-3" />
              保留
            </Badge>
          )}
        </div>

        {/* Bottom quick action hover bar */}
        {!isProtected && !disabled ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-basalt-foreground/85 via-basalt-foreground/45 to-transparent px-2.5 pt-5 pb-1.5 text-basalt-xs font-medium text-basalt-background opacity-0 transition-opacity group-hover:opacity-100">
            {isDelete ? "勾回保留" : "移入待删"}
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

      {/* Compact metadata & AI reason footer */}
      <div className="space-y-1 px-2.5 py-2">
        <div className="flex items-center justify-between gap-2 text-basalt-xs text-basalt-muted-foreground">
          <span className="font-mono tabular-nums">{timeStr}</span>
          <span className="truncate">
            {verdict
              ? verdict.clusterId
                ? `连拍 · ${formatCategoryLabel(verdict.effectiveCategory)}`
                : formatCategoryLabel(verdict.effectiveCategory)
              : photo.isScreenshot
                ? "截屏"
                : photo.filename}
          </span>
        </div>
        {verdict?.reason ? (
          <p
            title={verdict.reason}
            className={`line-clamp-2 text-basalt-xs leading-snug ${
              isDelete ? "font-medium text-basalt-danger" : "text-basalt-muted-foreground"
            }`}
          >
            {verdict.reason}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function OrganizeDayView() {
  const { dayKey: routeDayKey } = useParams<{ dayKey?: string }>();
  const navigate = useNavigate();
  const compact = useCompactViewport();
  const org = useOrganizeDay(routeDayKey);

  const [filter, setFilter] = useState<PhotoBoardFilter>("all");
  const [inspectPhotoId, setInspectPhotoId] = useState<string | null>(null);
  const [newTagInput, setNewTagInput] = useState("");
  const [showScenes, setShowScenes] = useState(true);

  // Sync resolved initial dayKey back into URL so bookmarks & refresh stay pinned to this day.
  useEffect(() => {
    if (!routeDayKey && org.activeDayKey) {
      navigate(`/organize/${org.activeDayKey}`, { replace: true });
    }
  }, [navigate, org.activeDayKey, routeDayKey]);

  // Reset filter & inspect lightbox when switching days.
  useEffect(() => {
    setFilter("all");
    setInspectPhotoId(null);
  }, [org.activeDayKey]);

  const deletePhotos = useMemo(
    () => org.photos.filter((p) => org.decisions[p.localId] === "stage_delete"),
    [org.decisions, org.photos],
  );
  const keepPhotos = useMemo(
    () => org.photos.filter((p) => (org.decisions[p.localId] ?? "keep") === "keep"),
    [org.decisions, org.photos],
  );
  const protectedPhotos = useMemo(
    () => org.photos.filter((p) => org.decisions[p.localId] === "protected"),
    [org.decisions, org.photos],
  );

  const inspectPhoto = useMemo(
    () => (inspectPhotoId ? (org.photos.find((p) => p.localId === inspectPhotoId) ?? null) : null),
    [inspectPhotoId, org.photos],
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

      {org.commitResult ? (
        <LayerCard
          padding="sm"
          className={
            org.commitResult.cloud.triageStatus === "done"
              ? "border-basalt-success/50 bg-basalt-success/5"
              : "border-basalt-warning/50 bg-basalt-warning/5"
          }
        >
          <div className="flex flex-col gap-basalt-space-lg md:flex-row md:items-center md:justify-between">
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
                  {org.commitResult.cloud.humanKeepCount ?? org.commitResult.cloud.keepCount}）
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
                        .join("、")} · ${org.commitResult.lockedReceiptDeleteIds.length} 张锁定`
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

            <div className="flex flex-wrap items-center gap-basalt-space-md">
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
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant={filter === "all" ? "default" : "ghost"}
                  onClick={() => setFilter("all")}
                >
                  全部 {org.summaryCounts.total}
                </Button>
                <Button
                  size="sm"
                  variant={filter === "delete" ? "destructive" : "ghost"}
                  onClick={() => setFilter("delete")}
                >
                  建议清理 {org.summaryCounts.deleteCount}
                </Button>
                <Button
                  size="sm"
                  variant={filter === "keep" ? "secondary" : "ghost"}
                  onClick={() => setFilter("keep")}
                >
                  保留 {org.summaryCounts.keepCount}
                </Button>
                <Button
                  size="sm"
                  variant={filter === "protected" ? "secondary" : "ghost"}
                  onClick={() => setFilter("protected")}
                >
                  受保护 {org.summaryCounts.protectedCount}
                </Button>
              </div>

              <div className="flex flex-wrap items-center gap-basalt-space-md">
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
                {org.summaryCounts.deleteCount > 0 ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={org.dayBusy}
                    onClick={org.keepAllPhotos}
                  >
                    <Check aria-hidden="true" className="mr-1 size-3.5" />
                    全部保留
                  </Button>
                ) : null}
              </div>
            </LayerCard>

            {/* Priority Review Zone: AI Suggested Deletes (1-click rescue back to Keep!) */}
            {(filter === "all" || filter === "delete") && deletePhotos.length > 0 ? (
              <section
                aria-label="AI 建议清理区"
                className="space-y-basalt-space-lg rounded-basalt-lg border border-dashed border-basalt-danger/45 bg-basalt-danger/[0.03] p-basalt-card"
              >
                <div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
                  <div className="flex items-center gap-2">
                    <Trash2 aria-hidden="true" className="size-4 text-basalt-danger" />
                    <h2 className="text-basalt-base font-semibold text-basalt-foreground">
                      建议清理（{deletePhotos.length}）
                    </h2>
                  </div>
                  <span className="text-basalt-xs text-basalt-muted-foreground">点击勾回保留</span>
                </div>

                <MasonryGrid
                  items={deletePhotos}
                  variant="action"
                  getKey={(photo) => photo.localId}
                  getWeight={(photo) => photoMasonryWeight(photo, 0.32)}
                  renderItem={(photo) => (
                    <OrganizePhotoTile
                      photo={photo}
                      decision="stage_delete"
                      verdict={org.verdictById.get(photo.localId)}
                      disabled={org.dayBusy}
                      onToggle={() => org.togglePhotoDecision(photo.localId)}
                      onInspect={() => setInspectPhotoId(photo.localId)}
                    />
                  )}
                />
              </section>
            ) : filter === "delete" ? (
              <LayerCard>
                <LayerCard.Empty
                  title="无待清理照片"
                  icon={<Sparkles aria-hidden="true" className="size-5" />}
                />
              </LayerCard>
            ) : null}

            {/* Kept & Protected Photos Grid */}
            {filter === "all" || filter === "keep" || filter === "protected" ? (
              <section aria-label="保留与受保护照片" className="space-y-basalt-space-lg">
                <div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
                  <h2 className="text-basalt-base font-semibold text-basalt-foreground">
                    {filter === "protected"
                      ? `受保护照片（${protectedPhotos.length} 张）`
                      : filter === "keep"
                        ? `保留照片（${keepPhotos.length} 张）`
                        : `保留与受保护（${keepPhotos.length + protectedPhotos.length} 张）`}
                  </h2>
                  {org.summaryCounts.rescuedCount > 0 ? (
                    <Badge tone="success" variant="soft">
                      已手动勾回 {org.summaryCounts.rescuedCount} 张
                    </Badge>
                  ) : null}
                </div>

                <MasonryGrid
                  items={
                    filter === "protected"
                      ? protectedPhotos
                      : filter === "keep"
                        ? keepPhotos
                        : [...keepPhotos, ...protectedPhotos]
                  }
                  variant="action"
                  getKey={(photo) => photo.localId}
                  getWeight={(photo) => photoMasonryWeight(photo, 0.32)}
                  renderItem={(photo) => (
                    <OrganizePhotoTile
                      photo={photo}
                      decision={org.decisions[photo.localId] ?? "keep"}
                      verdict={org.verdictById.get(photo.localId)}
                      disabled={org.dayBusy}
                      onToggle={() => org.togglePhotoDecision(photo.localId)}
                      onInspect={() => setInspectPhotoId(photo.localId)}
                    />
                  )}
                />
              </section>
            ) : null}
          </div>

          {/* Right Sticky Panel: Story Editor + Cloud Sync One-Click Commit */}
          <aside className="xl:sticky xl:top-0">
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

      {/* High-Res Photo Inspect Modal */}
      <Dialog
        open={inspectPhoto !== null}
        onOpenChange={(open) => {
          if (!open) setInspectPhotoId(null);
        }}
      >
        <DialogContent size="xl">
          {inspectPhoto ? (
            <>
              <DialogHeader>
                <DialogTitle className="font-mono">{inspectPhoto.filename}</DialogTitle>
                <DialogDescription>
                  {inspectPhoto.dayKey}{" "}
                  {formatTimeOfDay(inspectPhoto.creationTs, inspectPhoto.captureTzOffset)} ·{" "}
                  {inspectPhoto.pixelWidth}×{inspectPhoto.pixelHeight}
                </DialogDescription>
              </DialogHeader>
              <div className="space-y-basalt-layout">
                <div className="overflow-hidden rounded-basalt-md bg-basalt-background">
                  <PhotoFrame
                    photo={inspectPhoto}
                    desiredSize="hd"
                    loading="eager"
                    className="flex max-h-[60vh] min-h-64 items-center justify-center"
                    imgClassName="max-h-[60vh] w-auto max-w-full object-contain"
                    showSourceBadge
                  />
                </div>
                <div className="flex flex-wrap items-center justify-between gap-basalt-space-md">
                  <p className="text-basalt-sm text-basalt-muted-foreground">
                    {org.verdictById.get(inspectPhoto.localId)?.reason ?? "未运行 AI 质检"}
                  </p>
                  {org.decisions[inspectPhoto.localId] !== "protected" ? (
                    <Button
                      size="sm"
                      disabled={org.dayBusy}
                      variant={
                        org.decisions[inspectPhoto.localId] === "stage_delete"
                          ? "default"
                          : "destructive"
                      }
                      onClick={() => org.togglePhotoDecision(inspectPhoto.localId)}
                    >
                      {org.decisions[inspectPhoto.localId] === "stage_delete"
                        ? "勾回保留这张"
                        : "标记为待清理"}
                    </Button>
                  ) : (
                    <Badge tone="info" variant="soft">
                      受保护照片
                    </Badge>
                  )}
                </div>
              </div>
            </>
          ) : null}
        </DialogContent>
      </Dialog>
    </div>
  );
}
