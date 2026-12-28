import {
  Badge,
  Button,
  Kbd,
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
  Check,
  ChevronLeft,
  ChevronRight,
  Eye,
  Heart,
  Layers,
  MapPin,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "@nocoo/basalt/icons";
import { type SyntheticEvent, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link, useSearchParams } from "react-router";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import { formatBytes, formatCategoryLabel, formatTimeOfDay } from "../models/album.ts";
import {
  type CurationClusterMember,
  type CurationTab,
  type CurationTopicPhoto,
  computeFittedLoupeTransform,
  formatClusterKindLabel,
} from "../models/curation.ts";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { useCurationWorkbench } from "../viewmodels/useCurationWorkbench.ts";

const EMPTY_MEMBERS: readonly CurationClusterMember[] = [];

function isInteractiveTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return (
    target.isContentEditable ||
    target.closest(
      'input, textarea, select, button, a[href], summary, [role="button"], [role="link"], [role="menuitem"], [role="radiogroup"], [role="group"], [role="tablist"], [role="dialog"]',
    ) !== null
  );
}

function TopicPhotoGrid({
  photos,
  readOnly = false,
  submitting,
  hasMore = false,
  loadingMore = false,
  onLoadMore,
  onDecide,
  onToggleFavorite,
}: {
  photos: readonly CurationTopicPhoto[];
  readOnly?: boolean;
  submitting: boolean;
  hasMore?: boolean;
  loadingMore?: boolean;
  onLoadMore?: () => void;
  onDecide: (
    photoId: string,
    prevDecision: string,
    prevDecidedBy: string | null,
    prevVersion: number,
    nextDecision: "keep" | "stage_delete",
  ) => void;
  onToggleFavorite: (photoId: string, nextFavorite: boolean, expectedVersion: number) => void;
}) {
  if (photos.length === 0) {
    return (
      <LayerCard>
        <Empty
          title={readOnly ? "当前无受保护照片" : "当前专题已全部清理完毕"}
          description={
            readOnly
              ? "收藏、已编辑或识别为重要文档票据的照片会自动出现在此保护区。"
              : "没有需要处理的该类照片。"
          }
          icon={<Sparkles aria-hidden="true" className="size-5" />}
        />
      </LayerCard>
    );
  }

  return (
    <div className="space-y-basalt-space-md">
      <div className="grid grid-cols-1 gap-basalt-space-md sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
        {photos.map((photo) => (
          <LayerCard key={photo.localId} padding="none" className="flex flex-col overflow-hidden">
            <div className="relative aspect-[4/3] w-full">
              <PhotoFrame photo={photo} desiredSize="thumb" className="size-full" showSourceBadge />
              <div className="pointer-events-none absolute top-2 left-2 flex flex-wrap gap-1">
                {photo.isProtected ? (
                  <Badge tone="info" variant="soft">
                    <ShieldCheck aria-hidden="true" className="mr-0.5 size-3" />
                    受保护
                  </Badge>
                ) : null}
                {photo.decision === "stage_delete" ? (
                  <Badge tone="warning" variant="soft">
                    已待删
                  </Badge>
                ) : photo.decision === "keep" ? (
                  <Badge tone="success" variant="soft">
                    已保留
                  </Badge>
                ) : null}
              </div>
            </div>

            <div className="flex flex-1 flex-col justify-between gap-2 p-basalt-space-sm">
              <div className="space-y-1">
                <div className="flex items-center justify-between text-basalt-xs text-basalt-muted-foreground">
                  <Link to={`/day/${photo.dayKey}`} className="font-mono hover:underline">
                    {photo.dayKey} {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)}
                  </Link>
                  <span>{formatCategoryLabel(photo.effectiveCategory)}</span>
                </div>
                <p className="line-clamp-2 text-basalt-sm text-basalt-foreground">
                  {photo.captionZh ?? photo.filename}
                </p>
                <div className="flex flex-wrap gap-1.5 text-basalt-xs tabular-nums text-basalt-muted-foreground">
                  {photo.blurProb !== null ? (
                    <span>模糊 {(photo.blurProb * 100).toFixed(0)}%</span>
                  ) : null}
                  {photo.qualScore !== null ? <span>评分 {photo.qualScore.toFixed(1)}</span> : null}
                  {photo.origBytes ? <span>{formatBytes(photo.origBytes)}</span> : null}
                </div>
              </div>

              {readOnly ? (
                <div className="flex items-center justify-between pt-1 text-basalt-xs text-basalt-muted-foreground">
                  <span>
                    {photo.isFavorite
                      ? "红心收藏自动保护"
                      : photo.effectiveCategory === "document"
                        ? "重要票据文档保护"
                        : photo.adjustmentsState !== 0
                          ? "已编辑照片保护"
                          : "系统只读保护"}
                  </span>
                  {photo.isFavorite ? (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={submitting}
                      onClick={() =>
                        onToggleFavorite(photo.localId, false, photo.decisionVersion ?? 1)
                      }
                    >
                      取消收藏
                    </Button>
                  ) : null}
                </div>
              ) : (
                <div className="flex items-center justify-between gap-1.5 pt-1">
                  <Button
                    size="sm"
                    variant={photo.decision === "keep" ? "secondary" : "ghost"}
                    disabled={submitting}
                    onClick={() =>
                      onDecide(
                        photo.localId,
                        photo.decision,
                        photo.decidedBy,
                        photo.decisionVersion ?? 1,
                        "keep",
                      )
                    }
                  >
                    <Check aria-hidden="true" className="mr-1 size-3.5" />
                    保留
                  </Button>
                  <div className="flex items-center gap-1">
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label="收藏保护该照片"
                      disabled={submitting}
                      onClick={() =>
                        onToggleFavorite(photo.localId, true, photo.decisionVersion ?? 1)
                      }
                    >
                      <Heart aria-hidden="true" className="size-3.5" />
                    </Button>
                    <Button
                      size="sm"
                      variant={photo.decision === "stage_delete" ? "destructive" : "secondary"}
                      disabled={submitting}
                      onClick={() =>
                        onDecide(
                          photo.localId,
                          photo.decision,
                          photo.decidedBy,
                          photo.decisionVersion ?? 1,
                          "stage_delete",
                        )
                      }
                    >
                      <Trash2 aria-hidden="true" className="mr-1 size-3.5" />
                      待删
                    </Button>
                  </div>
                </div>
              )}
            </div>
          </LayerCard>
        ))}
      </div>
      {hasMore && onLoadMore ? (
        <div className="flex justify-center">
          <Button size="sm" variant="secondary" loading={loadingMore} onClick={onLoadMore}>
            加载更多照片
          </Button>
        </div>
      ) : null}
    </div>
  );
}

export function CurationView() {
  const compact = useCompactViewport();
  const [searchParams, setSearchParams] = useSearchParams();
  const dayFilter = searchParams.get("day");

  const {
    queue,
    loading,
    loadingMore,
    error,
    activeTab,
    setActiveTab,
    clusters,
    activeCluster,
    activeClusterIndex,
    selectClusterByIndex,
    focusedIndex,
    setFocusedIndex,
    keepIds,
    loupeEnabled,
    setLoupeEnabled,
    blinkActive,
    setBlinkActive,
    submitting,
    undoStack,
    toggleIndexKeep,
    markPhotoKeep,
    markPhotoStageDelete,
    applyKeepAll,
    applyStageAll,
    resetToAiRecommended,
    confirmCurrentCluster,
    decideTopicPhoto,
    toggleFavorite,
    undoLastAction,
    loadMoreClusters,
    loadMoreTopic,
    refresh,
  } = useCurationWorkbench(dayFilter);

  const stageRef = useRef<HTMLDivElement | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number } | null>(null);
  const [loadedDims, setLoadedDims] = useState<
    Record<string, { readonly naturalWidth: number; readonly naturalHeight: number } | undefined>
  >({});
  // P3-1: Track decode readiness per mounted stage slot + exact HTMLImageElement instance so
  // remounting the SAME URL (e.g. tab switch or focus change) never reuses stale decode state.
  const [slotReady, setSlotReady] = useState<{ focused: boolean; partner: boolean }>({
    focused: false,
    partner: false,
  });
  const slotImgRef = useRef<{ focused: HTMLImageElement | null; partner: HTMLImageElement | null }>(
    {
      focused: null,
      partner: null,
    },
  );

  const members = activeCluster?.members ?? EMPTY_MEMBERS;
  const safeFocusedIndex = members.length > 0 ? Math.min(focusedIndex, members.length - 1) : 0;
  const focusedMember = members[safeFocusedIndex] ?? null;

  const blinkPartnerIndex = useMemo(() => {
    if (members.length < 2) return safeFocusedIndex;
    const winnerIdx = members.findIndex((m) => m.photoId === activeCluster?.winnerPhotoId);
    if (winnerIdx >= 0 && winnerIdx !== safeFocusedIndex) return winnerIdx;
    return safeFocusedIndex === 0 ? 1 : 0;
  }, [activeCluster?.winnerPhotoId, members, safeFocusedIndex]);

  const blinkPartnerMember =
    members.length >= 2 && blinkPartnerIndex !== safeFocusedIndex
      ? (members[blinkPartnerIndex] ?? null)
      : null;

  const focusedPhotoId = focusedMember?.photoId ?? "";
  const partnerPhotoId = blinkPartnerMember?.photoId ?? "";
  const slotPhotoIdRef = useRef<{ focused: string; partner: string }>({
    focused: focusedPhotoId,
    partner: partnerPhotoId,
  });
  slotPhotoIdRef.current = { focused: focusedPhotoId, partner: partnerPhotoId };

  // P2-1: Invalidate decode state independently per stage slot so a fixed partner frame (e.g.
  // winner #1 while focus moves #2 -> #3 in a 3+ member cluster) retains its decoded readiness
  // and natural dimensions without requiring a non-existent reload event.
  useEffect(() => {
    setLoadedDims({});
  }, [activeCluster?.id, activeTab]);

  useEffect(() => {
    slotImgRef.current.focused = null;
    setSlotReady((prev) => (prev.focused ? { ...prev, focused: false } : prev));
  }, [activeCluster?.id, activeTab, focusedPhotoId]);

  useEffect(() => {
    slotImgRef.current.partner = null;
    setSlotReady((prev) => (prev.partner ? { ...prev, partner: false } : prev));
  }, [activeCluster?.id, activeTab, partnerPhotoId]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize({ width: rect.width, height: rect.height });
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [activeCluster?.id, activeTab]);

  const resetSlot = useCallback((slot: "focused" | "partner", photoId: string) => {
    if (slotPhotoIdRef.current[slot] !== photoId) return;
    slotImgRef.current[slot] = null;
    setSlotReady((prev) => (prev[slot] ? { ...prev, [slot]: false } : prev));
    setLoadedDims((prev) =>
      prev[photoId] === undefined ? prev : { ...prev, [photoId]: undefined },
    );
  }, []);

  const handleSlotLoad = useCallback(
    (slot: "focused" | "partner", photoId: string) => (event: SyntheticEvent<HTMLImageElement>) => {
      const img = event.currentTarget;
      slotImgRef.current[slot] = img;
      if (img.naturalWidth > 0 && img.naturalHeight > 0) {
        setLoadedDims((prev) => {
          const cur = prev[photoId];
          if (
            cur &&
            cur.naturalWidth === img.naturalWidth &&
            cur.naturalHeight === img.naturalHeight
          ) {
            return prev;
          }
          return {
            ...prev,
            [photoId]: { naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight },
          };
        });
      }
      const markDecoded = () => {
        if (slotImgRef.current[slot] !== img || !img.isConnected) return;
        setSlotReady((prev) => (prev[slot] ? prev : { ...prev, [slot]: true }));
      };
      const markDecodeFailed = () => {
        if (slotImgRef.current[slot] !== img) return;
        setSlotReady((prev) => (prev[slot] ? { ...prev, [slot]: false } : prev));
      };
      if (typeof img.decode === "function") {
        void img.decode().then(markDecoded, markDecodeFailed);
      } else {
        markDecoded();
      }
    },
    [],
  );

  const resetFocusedSlot = useCallback(
    () => resetSlot("focused", focusedPhotoId),
    [focusedPhotoId, resetSlot],
  );
  const resetPartnerSlot = useCallback(
    () => resetSlot("partner", partnerPhotoId),
    [partnerPhotoId, resetSlot],
  );
  const onFocusedSrcChange = useCallback(
    (_src: string | null) => resetSlot("focused", focusedPhotoId),
    [focusedPhotoId, resetSlot],
  );
  const onPartnerSrcChange = useCallback(
    (_src: string | null) => resetSlot("partner", partnerPhotoId),
    [partnerPhotoId, resetSlot],
  );

  const blinkPartnerReady = Boolean(blinkPartnerMember && slotReady.focused && slotReady.partner);

  // If partner becomes unready (e.g. switching clusters), exit Blink cleanly.
  const effectiveBlinkActive = blinkActive && blinkPartnerReady && Boolean(blinkPartnerMember);

  const displayedMember =
    effectiveBlinkActive && blinkPartnerMember ? blinkPartnerMember : focusedMember;

  const dpr = typeof window !== "undefined" ? window.devicePixelRatio || 1 : 1;

  const focusedLoupe = useMemo(
    () =>
      focusedMember
        ? computeFittedLoupeTransform(
            focusedMember.photo,
            stageSize,
            loadedDims[focusedMember.photoId],
            dpr,
          )
        : { scale: 2, originX: 50, originY: 50, hasFaceTarget: false, isTrueOneToOne: false },
    [dpr, focusedMember, loadedDims, stageSize],
  );

  const partnerLoupe = useMemo(
    () =>
      blinkPartnerMember
        ? computeFittedLoupeTransform(
            blinkPartnerMember.photo,
            stageSize,
            loadedDims[blinkPartnerMember.photoId],
            dpr,
          )
        : focusedLoupe,
    [blinkPartnerMember, dpr, focusedLoupe, loadedDims, stageSize],
  );

  const displayedLoupe = effectiveBlinkActive ? partnerLoupe : focusedLoupe;

  // Darkroom keyboard shortcuts: ignore interactive controls, IME, key repeat, extra modifiers
  // (including Shift on single-key shortcuts per P3-1), and in-flight submissions.
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.defaultPrevented || e.isComposing || e.repeat || isInteractiveTarget(e.target)) {
        return;
      }

      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "z") {
        if (undoStack.length > 0 && !submitting) {
          e.preventDefault();
          void undoLastAction();
        }
        return;
      }

      if (e.metaKey || e.ctrlKey || e.altKey || e.shiftKey || submitting) return;
      if (activeTab !== "clusters" || !activeCluster || members.length === 0) return;

      const key = e.key.toLowerCase();
      if (key >= "1" && key <= "9") {
        const idx = Number(key) - 1;
        if (idx < members.length) {
          e.preventDefault();
          setFocusedIndex(idx);
          setBlinkActive(false);
          toggleIndexKeep(idx);
        }
        return;
      }

      switch (key) {
        case "arrowleft":
          e.preventDefault();
          setBlinkActive(false);
          setFocusedIndex((prev) => Math.max(0, prev - 1));
          break;
        case "arrowright":
          e.preventDefault();
          setBlinkActive(false);
          setFocusedIndex((prev) => Math.min(members.length - 1, prev + 1));
          break;
        case "k":
        case " ":
          if (displayedMember) {
            e.preventDefault();
            markPhotoKeep(displayedMember.photoId);
          }
          break;
        case "x":
          if (displayedMember) {
            e.preventDefault();
            markPhotoStageDelete(displayedMember.photoId, displayedMember.isProtected);
          }
          break;
        case "a":
          e.preventDefault();
          applyKeepAll();
          break;
        case "d":
          e.preventDefault();
          applyStageAll();
          break;
        case "r":
          e.preventDefault();
          resetToAiRecommended();
          break;
        case "z":
          e.preventDefault();
          setLoupeEnabled((v) => !v);
          break;
        case "b":
          if (blinkPartnerMember && blinkPartnerReady) {
            e.preventDefault();
            setBlinkActive((v) => !v);
          }
          break;
        case "f":
          if (displayedMember) {
            e.preventDefault();
            void toggleFavorite(
              displayedMember.photoId,
              !displayedMember.photo.isFavorite,
              displayedMember.photo.decisionVersion ?? 1,
            );
          }
          break;
        case "enter":
          e.preventDefault();
          void confirmCurrentCluster();
          break;
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeCluster,
    activeTab,
    applyKeepAll,
    applyStageAll,
    blinkPartnerMember,
    blinkPartnerReady,
    confirmCurrentCluster,
    displayedMember,
    markPhotoKeep,
    markPhotoStageDelete,
    members.length,
    resetToAiRecommended,
    setBlinkActive,
    setFocusedIndex,
    setLoupeEnabled,
    submitting,
    toggleFavorite,
    toggleIndexKeep,
    undoLastAction,
    undoStack.length,
  ]);

  const summary = queue?.summary;
  const tabOptions = useMemo(
    () => [
      { value: "clusters", label: `连拍审片 (${summary?.pendingClusterCount ?? clusters.length})` },
      { value: "food", label: `美食 (${summary?.foodCount ?? 0})` },
      { value: "screenshot", label: `截图 (${summary?.screenshotCount ?? 0})` },
      { value: "lowQuality", label: `糊片/误触 (${summary?.lowQualityCount ?? 0})` },
      { value: "protectedDocs", label: `自动保护 (${summary?.protectedCount ?? 0})` },
    ],
    [
      clusters.length,
      summary?.foodCount,
      summary?.lowQualityCount,
      summary?.pendingClusterCount,
      summary?.protectedCount,
      summary?.screenshotCount,
    ],
  );

  const plannedKeepCount = activeCluster
    ? activeCluster.members.filter((m) => m.isProtected || keepIds.has(m.photoId)).length
    : 0;
  const plannedStageCount = activeCluster ? activeCluster.members.length - plannedKeepCount : 0;

  const headerActions = (
    <div className="flex flex-wrap items-center gap-2">
      {dayFilter ? (
        <Button size="sm" variant="ghost" disabled={submitting} onClick={() => setSearchParams({})}>
          清除日期筛选 ({dayFilter})
        </Button>
      ) : null}
      <Button
        size="sm"
        variant="secondary"
        disabled={undoStack.length === 0 || submitting}
        onClick={() => void undoLastAction()}
      >
        <RotateCcw aria-hidden="true" className="mr-1.5 size-3.5" />
        撤销 ({undoStack.length})
      </Button>
      <Button size="sm" variant="secondary" disabled={submitting} onClick={refresh}>
        <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
        刷新
      </Button>
    </div>
  );

  return (
    <div className="space-y-basalt-layout">
      {!compact ? (
        <PageHeader
          title="精选整理"
          description="暗房键盘流连拍多留审片：自由保留 0 / 1 / 多张或全部，支持人脸 1:1 放大与 0ms Blink Diff 对比。"
          actions={headerActions}
        />
      ) : (
        <div className="flex items-center justify-end">{headerActions}</div>
      )}

      <StatGrid columns={4}>
        <StatCard
          title="待审连拍组"
          value={summary?.pendingClusterCount ?? 0}
          loading={loading && !summary}
          subtitle={`已审完 ${summary?.resolvedClusterCount ?? 0} 组`}
          icon={<Layers aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="已暂存待删"
          value={summary?.stagedDeleteCount ?? 0}
          loading={loading && !summary}
          subtitle="仅移入最近删除，可随时恢复"
          icon={<Trash2 aria-hidden="true" className="size-4" />}
          action={
            <Button asChild size="sm" variant="ghost">
              <Link to="/staging">去提交</Link>
            </Button>
          }
        />
        <StatCard
          title="预计释放空间"
          value={formatBytes(summary?.estimatedReclaimableBytes ?? 0)}
          loading={loading && !summary}
          subtitle="基于已读取的原图体积"
          icon={<Sparkles aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="自动保护资产"
          value={summary?.protectedCount ?? 0}
          loading={loading && !summary}
          subtitle="收藏 / 已编辑 / 文档票据"
          icon={<ShieldCheck aria-hidden="true" className="size-4" />}
        />
      </StatGrid>

      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentControl
          appearance="surface"
          legend="选择精选整理分区"
          value={activeTab}
          onValueChange={(val) => setActiveTab(val as CurationTab)}
          options={tabOptions}
        />
      </div>

      {error ? (
        <Banner
          tone="danger"
          title="加载精选整理队列失败"
          description={error}
          action={<Banner.Action onClick={refresh}>重试</Banner.Action>}
        />
      ) : null}

      {loading && !queue ? (
        <div className="space-y-basalt-space-md">
          <Skeleton className="h-[460px] w-full rounded-lg" />
          <div className="grid grid-cols-4 gap-basalt-space-sm">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-24 rounded-md" />
            ))}
          </div>
        </div>
      ) : activeTab === "clusters" ? (
        activeCluster && focusedMember && displayedMember ? (
          <div className="space-y-basalt-space-md">
            {/* Cluster Context Header */}
            <LayerCard padding="sm" className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="info" variant="soft">
                  {formatClusterKindLabel(activeCluster.kind)}
                </Badge>
                <Link
                  to={`/day/${activeCluster.dayKey}`}
                  className="font-mono text-basalt-sm font-semibold text-basalt-primary hover:underline"
                >
                  {activeCluster.dayKey}
                </Link>
                <span className="text-basalt-base font-medium text-basalt-foreground">
                  {activeCluster.sceneTitle ?? activeCluster.dayStoryTitle ?? "连拍场景"}
                </span>
                {activeCluster.placeLabel ? (
                  <span className="flex items-center gap-1 text-basalt-xs text-basalt-muted-foreground">
                    <MapPin aria-hidden="true" className="size-3.5" />
                    {activeCluster.placeLabel}
                  </span>
                ) : null}
                <Badge tone="neutral" variant="soft">
                  AI 建议保留 {activeCluster.recommendedKeepCount} / {activeCluster.photoCount} 张
                </Badge>
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={submitting || activeClusterIndex <= 0}
                  onClick={() => selectClusterByIndex(activeClusterIndex - 1)}
                >
                  <ChevronLeft aria-hidden="true" className="mr-1 size-3.5" />
                  上一组
                </Button>
                <span className="font-mono text-basalt-xs tabular-nums text-basalt-muted-foreground">
                  {activeClusterIndex + 1} / {clusters.length}
                </span>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={submitting || activeClusterIndex >= clusters.length - 1}
                  onClick={() => selectClusterByIndex(activeClusterIndex + 1)}
                >
                  下一组
                  <ChevronRight aria-hidden="true" className="ml-1 size-3.5" />
                </Button>
                {queue?.pagination?.hasMoreClusters ? (
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={submitting}
                    loading={loadingMore}
                    onClick={() => void loadMoreClusters()}
                  >
                    加载更多连拍组
                  </Button>
                ) : null}
              </div>
            </LayerCard>

            {/* Darkroom Primary Stage (dual-mounted eager frames with decode gate for true 0ms Blink Diff) */}
            <LayerCard padding="none" className="overflow-hidden">
              <div
                ref={stageRef}
                className="relative flex h-[420px] items-center justify-center overflow-hidden bg-basalt-muted/60 dark:bg-basalt-background md:h-[520px]"
              >
                <div
                  aria-hidden={effectiveBlinkActive}
                  className={`absolute inset-0 flex size-full items-center justify-center ${
                    effectiveBlinkActive ? "pointer-events-none z-0 opacity-0" : "z-10 opacity-100"
                  }`}
                  style={{
                    transform: loupeEnabled ? `scale(${focusedLoupe.scale})` : "scale(1)",
                    transformOrigin: `${focusedLoupe.originX}% ${focusedLoupe.originY}%`,
                    transition: effectiveBlinkActive ? "none" : "transform 180ms ease-out",
                  }}
                >
                  <PhotoFrame
                    key={`${activeCluster.id}:focused:${focusedMember.photoId}`}
                    photo={focusedMember.photo}
                    desiredSize="hd"
                    loading="eager"
                    onImageLoad={handleSlotLoad("focused", focusedMember.photoId)}
                    onImageError={resetFocusedSlot}
                    onImageSrcChange={onFocusedSrcChange}
                    onImageUnmount={resetFocusedSlot}
                    className="flex size-full items-center justify-center bg-transparent"
                    imgClassName="max-h-full max-w-full object-contain select-none"
                    showSourceBadge
                  />
                </div>

                {blinkPartnerMember ? (
                  <div
                    aria-hidden={!effectiveBlinkActive}
                    className={`absolute inset-0 flex size-full items-center justify-center ${
                      effectiveBlinkActive
                        ? "z-10 opacity-100"
                        : "pointer-events-none z-0 opacity-0"
                    }`}
                    style={{
                      transform: loupeEnabled ? `scale(${partnerLoupe.scale})` : "scale(1)",
                      transformOrigin: `${partnerLoupe.originX}% ${partnerLoupe.originY}%`,
                      transition: "none",
                    }}
                  >
                    <PhotoFrame
                      key={`${activeCluster.id}:partner:${blinkPartnerMember.photoId}`}
                      photo={blinkPartnerMember.photo}
                      desiredSize="hd"
                      loading="eager"
                      onImageLoad={handleSlotLoad("partner", blinkPartnerMember.photoId)}
                      onImageError={resetPartnerSlot}
                      onImageSrcChange={onPartnerSrcChange}
                      onImageUnmount={resetPartnerSlot}
                      className="flex size-full items-center justify-center bg-transparent"
                      imgClassName="max-h-full max-w-full object-contain select-none"
                      showSourceBadge
                    />
                  </div>
                ) : null}

                {/* Top-left Status Overlay */}
                <div className="pointer-events-none absolute top-3 left-3 z-20 flex flex-wrap items-center gap-1.5">
                  <Badge tone="neutral" variant="soft" className="backdrop-blur-xs">
                    #{displayedMember.rankOrder} · {displayedMember.photo.filename}
                  </Badge>
                  {displayedMember.isProtected ? (
                    <Badge tone="info" variant="soft" className="backdrop-blur-xs">
                      <ShieldCheck aria-hidden="true" className="mr-1 size-3" />
                      自动保护 · 锁定保留
                    </Badge>
                  ) : keepIds.has(displayedMember.photoId) ? (
                    <Badge tone="success" variant="soft" className="backdrop-blur-xs">
                      <Check aria-hidden="true" className="mr-1 size-3" />
                      已选保留
                    </Badge>
                  ) : (
                    <Badge tone="warning" variant="soft" className="backdrop-blur-xs">
                      <Trash2 aria-hidden="true" className="mr-1 size-3" />
                      待移入最近删除
                    </Badge>
                  )}
                  {effectiveBlinkActive ? (
                    <Badge tone="info" variant="soft" className="backdrop-blur-xs">
                      <Eye aria-hidden="true" className="mr-1 size-3" />
                      Blink Diff 对比帧 (#{blinkPartnerIndex + 1})
                    </Badge>
                  ) : null}
                  {loupeEnabled ? (
                    <Badge tone="info" variant="soft" className="backdrop-blur-xs">
                      {displayedLoupe.isTrueOneToOne
                        ? "1:1 像素放大"
                        : `${displayedLoupe.scale}× 细节放大`}{" "}
                      {displayedLoupe.hasFaceTarget ? "· 自动居中主脸" : "· 居中"}
                    </Badge>
                  ) : null}
                </div>

                {/* Top-right Loupe & Blink Diff Controls */}
                <div className="absolute top-3 right-3 z-20 flex items-center gap-1.5">
                  <Button
                    size="sm"
                    variant={loupeEnabled ? "default" : "secondary"}
                    onClick={() => setLoupeEnabled((v) => !v)}
                  >
                    {loupeEnabled ? (
                      <ZoomOut aria-hidden="true" className="mr-1 size-3.5" />
                    ) : (
                      <ZoomIn aria-hidden="true" className="mr-1 size-3.5" />
                    )}
                    1:1 放大 <Kbd className="ml-1">Z</Kbd>
                  </Button>
                  {blinkPartnerMember ? (
                    <Button
                      size="sm"
                      variant={effectiveBlinkActive ? "default" : "secondary"}
                      disabled={!blinkPartnerReady}
                      onClick={() => setBlinkActive((v) => !v)}
                    >
                      <Eye aria-hidden="true" className="mr-1 size-3.5" />
                      {blinkPartnerReady ? "Blink Diff" : "预加载对比帧"}{" "}
                      <Kbd className="ml-1">B</Kbd>
                    </Button>
                  ) : null}
                  <Button
                    size="sm"
                    variant={displayedMember.photo.isFavorite ? "default" : "secondary"}
                    disabled={submitting}
                    onClick={() =>
                      void toggleFavorite(
                        displayedMember.photoId,
                        !displayedMember.photo.isFavorite,
                        displayedMember.photo.decisionVersion ?? 1,
                      )
                    }
                  >
                    <Heart aria-hidden="true" className="mr-1 size-3.5" />
                    {displayedMember.photo.isFavorite ? "已收藏" : "收藏"}{" "}
                    <Kbd className="ml-1">F</Kbd>
                  </Button>
                </div>
              </div>

              {/* Filmstrip Multi-Keep Selector */}
              <div className="space-y-basalt-space-sm border-t border-basalt-border p-basalt-space-md">
                <div className="grid grid-cols-2 gap-basalt-space-sm sm:grid-cols-3 md:grid-cols-5 lg:grid-cols-6">
                  {members.map((member, idx) => {
                    const isKept = member.isProtected || keepIds.has(member.photoId);
                    const isFocused = idx === safeFocusedIndex;
                    return (
                      <div
                        key={member.photoId}
                        className={`overflow-hidden rounded-md border-2 transition-colors ${
                          isFocused
                            ? "border-basalt-primary"
                            : isKept
                              ? "border-basalt-success/70"
                              : "border-basalt-warning/70 opacity-80"
                        }`}
                      >
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => {
                            setFocusedIndex(idx);
                            setBlinkActive(false);
                          }}
                          className="relative block aspect-[4/3] w-full focus-visible:outline-2 focus-visible:outline-basalt-ring disabled:opacity-60"
                        >
                          <PhotoFrame
                            photo={member.photo}
                            desiredSize="thumb"
                            className="size-full"
                          />
                          <span className="absolute top-1 left-1 rounded bg-basalt-card/90 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-basalt-foreground backdrop-blur-xs">
                            {idx + 1}
                          </span>
                          {member.recommendedKeep ? (
                            <span className="pointer-events-none absolute top-1 right-1">
                              <Badge tone="success" variant="soft" className="backdrop-blur-xs">
                                AI 推荐
                              </Badge>
                            </span>
                          ) : null}
                        </button>
                        <div className="flex items-center justify-between gap-1 bg-basalt-card px-2 py-1.5">
                          <span className="truncate text-basalt-xs tabular-nums text-basalt-muted-foreground">
                            {member.choiceProb !== null
                              ? `${Math.round(member.choiceProb * 100)}%`
                              : member.photo.qualScore !== null
                                ? `分 ${member.photo.qualScore.toFixed(1)}`
                                : `#${idx + 1}`}
                          </span>
                          <Button
                            size="sm"
                            variant={isKept ? "secondary" : "ghost"}
                            disabled={member.isProtected || submitting}
                            onClick={() => toggleIndexKeep(idx)}
                            className="px-2"
                          >
                            {member.isProtected ? "受保护" : isKept ? "保留" : "待删"}
                          </Button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Action & Shortcut Bar */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={submitting}
                      onClick={applyKeepAll}
                    >
                      全留 <Kbd className="ml-1">A</Kbd>
                    </Button>
                    <Button
                      size="sm"
                      variant="secondary"
                      disabled={submitting}
                      onClick={applyStageAll}
                    >
                      全待删 <Kbd className="ml-1">D</Kbd>
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={submitting}
                      onClick={resetToAiRecommended}
                    >
                      恢复 AI 推荐 <Kbd className="ml-1">R</Kbd>
                    </Button>
                    <span className="hidden text-basalt-xs text-basalt-muted-foreground xl:inline">
                      数字键 <Kbd>1</Kbd>–<Kbd>9</Kbd> 多选保留 · <Kbd>←</Kbd>/<Kbd>→</Kbd> 切帧 ·{" "}
                      <Kbd>K</Kbd> 保留 · <Kbd>X</Kbd> 待删
                    </span>
                  </div>

                  <Button loading={submitting} onClick={() => void confirmCurrentCluster()}>
                    <Check aria-hidden="true" className="mr-1.5 size-4" />
                    确认本组（保留 {plannedKeepCount} · 待删 {plannedStageCount}）
                    <Kbd className="ml-2">↵</Kbd>
                  </Button>
                </div>
              </div>
            </LayerCard>
          </div>
        ) : (
          <LayerCard>
            <Empty
              title="所有连拍组均已完成精选整理"
              description="你可以前往「待删队列」统一移入系统最近删除，或在上方切换到「美食 / 截图 / 糊片」专题继续整理。"
              icon={<Sparkles aria-hidden="true" className="size-5" />}
              action={
                <Button asChild size="sm" variant="secondary">
                  <Link to="/staging">前往待删队列</Link>
                </Button>
              }
            />
          </LayerCard>
        )
      ) : (
        <section className="space-y-basalt-space-sm">
          <SectionRule
            title={
              activeTab === "food"
                ? "美食打卡专题清理"
                : activeTab === "screenshot"
                  ? "屏幕截图清理"
                  : activeTab === "lowQuality"
                    ? "严重模糊与误触筛查"
                    : "自动保护资产（只读）"
            }
          />
          <TopicPhotoGrid
            photos={
              activeTab === "food"
                ? (queue?.topics.food ?? [])
                : activeTab === "screenshot"
                  ? (queue?.topics.screenshot ?? [])
                  : activeTab === "lowQuality"
                    ? (queue?.topics.lowQuality ?? [])
                    : (queue?.topics.protectedDocs ?? [])
            }
            readOnly={activeTab === "protectedDocs"}
            submitting={submitting}
            hasMore={
              activeTab === "food"
                ? queue?.pagination?.hasMoreFood
                : activeTab === "screenshot"
                  ? queue?.pagination?.hasMoreScreenshot
                  : activeTab === "lowQuality"
                    ? queue?.pagination?.hasMoreLowQuality
                    : queue?.pagination?.hasMoreProtectedDocs
            }
            loadingMore={loadingMore}
            onLoadMore={() => void loadMoreTopic(activeTab)}
            onDecide={(id, prev, prevBy, prevVer, next) =>
              void decideTopicPhoto(id, prev, prevBy, prevVer, next)
            }
            onToggleFavorite={(id, nextFav, ver) => void toggleFavorite(id, nextFav, ver)}
          />
        </section>
      )}
    </div>
  );
}
