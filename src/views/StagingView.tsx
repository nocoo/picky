import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  Badge,
  Button,
  LayerCard,
  SegmentControl,
  StatCard,
  StatGrid,
} from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import { SectionRule } from "@nocoo/basalt/components/section-rule";
import {
  Clock,
  Cloud,
  Laptop,
  Play,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Trash2,
  X,
} from "@nocoo/basalt/icons";
import { useMemo, useState } from "react";
import { Link } from "react-router";
import { InfiniteScrollSentinel } from "../components/InfiniteScrollSentinel.tsx";
import { MasonryGrid, MasonryPhotoCard } from "../components/MasonryPhotoCard.tsx";
import { StagingPhotosSkeleton } from "../components/PageSkeletons.tsx";
import {
  formatBytes,
  formatCategoryLabel,
  formatDayHeading,
  formatTimeOfDay,
} from "../models/album.ts";
import {
  MAX_DELETE_JOB_BATCH_SIZE,
  type StagedPhoto,
  formatDeleteJobStatus,
} from "../models/curation.ts";
import { photoMasonryWeight } from "../models/masonry.ts";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { useStagingQueue } from "../viewmodels/useStagingQueue.ts";

function formatTimestamp(tsSec: number): string {
  const dt = new Date(tsSec * 1000);
  const mm = String(dt.getMonth() + 1).padStart(2, "0");
  const dd = String(dt.getDate()).padStart(2, "0");
  const hh = String(dt.getHours()).padStart(2, "0");
  const mi = String(dt.getMinutes()).padStart(2, "0");
  return `${mm}-${dd} ${hh}:${mi}`;
}

export function StagingView() {
  const compact = useCompactViewport();
  const {
    data,
    loading,
    loadingMoreHistory,
    loadMoreHistoryError,
    error,
    busyAction,
    executablePhotos,
    libraryBuckets,
    activeLibraryId,
    activeLibraryPhotos,
    setSelectedLibraryId,
    nextBatchPhotoIds,
    pendingReceiptsCount,
    needsReconcileReceipts,
    terminalConflictReceipts,
    resumableJobIds,
    canExecuteLocally,
    canExecuteSelectedLibraryLocally,
    canExecuteJobLocally,
    bridgeLibraryId,
    bridgeUpgradeRequired,
    restorePhoto,
    restoreAllUnassigned,
    queueForMacLater,
    cancelQueuedJob,
    executeUnassignedNow,
    executeQueuedJobNow,
    resumeClaimedJob,
    abortClaimedJob,
    reconcileRunningJob,
    retryPendingReceipts,
    dismissTerminalReceipt,
    loadMoreHistory,
    refresh,
  } = useStagingQueue();

  const [confirmOpen, setConfirmOpen] = useState(false);
  const [frozenBatchIds, setFrozenBatchIds] = useState<readonly string[]>([]);

  const groupedByDay = useMemo(() => {
    const map = new Map<string, StagedPhoto[]>();
    for (const photo of data?.stagedPhotos ?? []) {
      const list = map.get(photo.dayKey) ?? [];
      list.push(photo);
      map.set(photo.dayKey, list);
    }
    return Array.from(map.entries());
  }, [data?.stagedPhotos]);

  const summary = data?.summary;
  const executableCount = summary?.executableCount ?? executablePhotos.length;
  const protectedStagedCount = summary?.protectedStagedCount ?? 0;
  const unownedStagedCount = summary?.unownedStagedCount ?? 0;
  const activeJobs = (data?.deleteJobs ?? []).filter(
    (j) => j.status === "queued" || j.status === "running",
  );
  const nextBatchCount = nextBatchPhotoIds.length;
  const hasOverflowBatch = activeLibraryPhotos.length > MAX_DELETE_JOB_BATCH_SIZE;
  const libraryOptions = useMemo(
    () =>
      libraryBuckets.map((b, idx) => ({
        value: b.libraryId,
        label: `${b.libraryId === bridgeLibraryId ? "当前图库" : `图库 ${idx + 1}`} · ${b.libraryId.slice(0, 8)} (${b.photos.length})`,
      })),
    [bridgeLibraryId, libraryBuckets],
  );

  const openConfirmDialog = () => {
    if (nextBatchPhotoIds.length === 0) return;
    setFrozenBatchIds([...nextBatchPhotoIds]);
    setConfirmOpen(true);
  };

  return (
    <div className="space-y-basalt-layout-lg">
      {!compact ? (
        <PageHeader
          title="待删队列"
          actions={
            <Button size="icon-sm" variant="secondary" aria-label="刷新" onClick={refresh}>
              <RefreshCw aria-hidden="true" className="size-3.5" />
            </Button>
          }
        />
      ) : (
        <div className="flex items-center justify-end">
          <Button size="icon-sm" variant="secondary" aria-label="刷新" onClick={refresh}>
            <RefreshCw aria-hidden="true" className="size-3.5" />
          </Button>
        </div>
      )}

      {pendingReceiptsCount > 0 ? (
        <Banner
          tone="warning"
          title={`有 ${pendingReceiptsCount} 条本机删除回执尚未同步至云端`}
          description="点击重试补写云端状态。"
          action={
            <Banner.Action onClick={() => void retryPendingReceipts()}>重试同步回执</Banner.Action>
          }
        />
      ) : null}

      {needsReconcileReceipts.map((entry) => {
        const matchingJob = (data?.deleteJobs ?? []).find(
          (j) => j.id === entry.jobId && j.status === "running",
        );
        return (
          <Banner
            key={`reconcile-${entry.jobId}`}
            tone="warning"
            title={`任务 #${entry.jobId} 的本地回执遇到保护或快照冲突，需按本机图库对账`}
            description="由于照片在删除执行后发生了保护状态或同步快照更新，无法直接重放旧回执；请通过 Mac Bridge 按 Apple Photos 实际状态完成对账。"
            action={
              matchingJob && canExecuteLocally ? (
                <Banner.Action onClick={() => void reconcileRunningJob(matchingJob)}>
                  立即对账任务 #{entry.jobId}
                </Banner.Action>
              ) : (
                <Banner.Action onClick={refresh}>刷新任务状态</Banner.Action>
              )
            }
          />
        );
      })}

      {terminalConflictReceipts.map((entry) => (
        <Banner
          key={`conflict-${entry.jobId}`}
          tone="danger"
          title={`任务 #${entry.jobId} 的本地缓存回执与云端终态存在冲突`}
          description={`本地回执状态：${entry.receipt?.status === "completed" ? `已删除 ${entry.receipt.deletedIds?.length ?? 0} 张` : "执行失败"}；云端提示：${entry.receipt?.terminalConflictMessage ?? "状态已变更"}。核对下方历史记录后可清除此本地缓存。`}
          action={
            <Banner.Action onClick={() => void dismissTerminalReceipt(entry.jobId)}>
              核验终态并清除回执
            </Banner.Action>
          }
        />
      ))}

      {bridgeUpgradeRequired ? (
        <Banner
          tone="warning"
          title="Mac Bridge 需升级至 v0.4.0+ 并授予照片权限"
          description="可先排入云端队列，升级后本机执行。"
        />
      ) : null}

      {protectedStagedCount > 0 ? (
        <Banner
          tone="info"
          size="sm"
          title={`${protectedStagedCount} 张待删照片已自动保护`}
          description="已从删除批次自动排除。"
        />
      ) : null}

      {unownedStagedCount > 0 ? (
        <Banner
          tone="warning"
          size="sm"
          title={`${unownedStagedCount} 张待删照片缺少来源图库`}
          description="请在原 Mac 连接 Bridge 重新同步绑定。"
        />
      ) : null}

      <StatGrid columns={4}>
        <StatCard
          title="可执行待删"
          value={summary?.totalCount ?? 0}
          loading={loading && !summary}
          subtitle={`未入队 ${executableCount} · 锁定 ${summary?.lockedInJobCount ?? 0}`}
          icon={<Trash2 aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="预计释放"
          value={formatBytes(summary?.estimatedBytes ?? 0)}
          loading={loading && !summary}
          subtitle={
            summary && summary.unknownBytesCount > 0
              ? `另有 ${summary.unknownBytesCount} 张未计体积`
              : undefined
          }
          icon={<Clock aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="活动任务"
          value={activeJobs.length}
          loading={loading && !summary}
          icon={<Cloud aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="本机通道"
          value={canExecuteLocally ? "已就绪" : "离线排队"}
          loading={loading && !summary}
          icon={<Laptop aria-hidden="true" className="size-4" />}
        />
      </StatGrid>

      {error ? (
        <Banner
          tone="danger"
          title="加载失败"
          description={error}
          action={<Banner.Action onClick={refresh}>重试</Banner.Action>}
        />
      ) : null}

      {/* Primary Execution Card */}
      <LayerCard className="flex flex-col gap-basalt-layout lg:flex-row lg:items-center lg:justify-between">
        <div className="min-w-0 flex-1 space-y-basalt-space-md">
          <div className="flex flex-wrap items-center gap-basalt-space-md">
            <h2 className="text-basalt-base font-semibold text-basalt-foreground">
              {canExecuteSelectedLibraryLocally
                ? "批量移入最近删除"
                : canExecuteLocally && activeLibraryId && bridgeLibraryId !== activeLibraryId
                  ? "图库不一致 · 仅云端排队"
                  : "云端待删排队"}
            </h2>
            <Badge tone="info" variant="soft">
              <ShieldCheck aria-hidden="true" className="mr-1 size-3" />
              最近删除保留 30 天
            </Badge>
          </div>
          {libraryBuckets.length > 1 && activeLibraryId ? (
            <SegmentControl
              appearance="surface"
              aria-label="按来源 Apple Photos 图库选择提交批次"
              value={activeLibraryId}
              onValueChange={setSelectedLibraryId}
              options={libraryOptions}
            />
          ) : null}
          <p className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
            {nextBatchCount > 0
              ? hasOverflowBatch
                ? `待提交 ${activeLibraryPhotos.length} 张 · 本批 ${nextBatchCount} 张（上限 ${MAX_DELETE_JOB_BATCH_SIZE}）`
                : `待提交 ${nextBatchCount} 张`
              : "暂无待提交照片"}
          </p>
        </div>

        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button
            size="sm"
            variant="secondary"
            disabled={
              (data?.stagedPhotos.filter(
                (p) => p.deleteJobId === null && p.assetStatus === "active",
              ).length ?? 0) === 0 || busyAction !== null
            }
            loading={busyAction === "restore-all"}
            onClick={() => void restoreAllUnassigned()}
          >
            <RotateCcw aria-hidden="true" className="mr-1.5 size-3.5" />
            全部保留
          </Button>

          {canExecuteSelectedLibraryLocally ? (
            <>
              <Button
                variant="destructive"
                disabled={nextBatchCount === 0 || busyAction !== null}
                loading={busyAction === "execute-now"}
                onClick={openConfirmDialog}
              >
                <Trash2 aria-hidden="true" className="mr-1.5 size-4" />
                移入最近删除 ({nextBatchCount})
              </Button>
              <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      移入 {frozenBatchIds.length} 张照片至「最近删除」？
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      macOS 将弹出一次系统确认，移入后保留 30 天可恢复，并同步清理云端缓存。
                    </AlertDialogDescription>
                  </AlertDialogHeader>
                  <AlertDialogFooter>
                    <AlertDialogCancel>取消</AlertDialogCancel>
                    <AlertDialogAction
                      onClick={() => {
                        const batchToRun = [...frozenBatchIds];
                        setConfirmOpen(false);
                        void executeUnassignedNow(batchToRun);
                      }}
                    >
                      确认由 Mac Bridge 执行
                    </AlertDialogAction>
                  </AlertDialogFooter>
                </AlertDialogContent>
              </AlertDialog>
            </>
          ) : (
            <Button
              disabled={nextBatchCount === 0 || busyAction !== null}
              loading={busyAction === "queue-cloud"}
              onClick={() => void queueForMacLater([...nextBatchPhotoIds])}
            >
              <Cloud aria-hidden="true" className="mr-1.5 size-4" />
              创建云端待删任务 ({nextBatchCount})
            </Button>
          )}
        </div>
      </LayerCard>

      {/* Delete Jobs History & Queued / Running Cross-Device Recovery */}
      {(data?.deleteJobs.length ?? 0) > 0 ? (
        <SectionRule
          title="删除任务记录与跨端队列"
          actions={
            <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
              显示 {data?.deleteJobs.length ?? 0} 条（全部活动任务 + 历史记录）
            </span>
          }
        >
          <div className="space-y-basalt-layout-sm">
            {(data?.deleteJobs ?? []).map((job) => {
              const badge = formatDeleteJobStatus(job.status);
              return (
                <LayerCard
                  key={job.id}
                  padding="sm"
                  className="flex flex-col gap-basalt-space-lg sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="min-w-0 flex-1 space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-basalt-sm font-semibold">任务 #{job.id}</span>
                      <Badge tone={badge.tone} variant="soft">
                        {badge.label}
                      </Badge>
                      {job.status === "running" && job.protectionInvalidated ? (
                        <Badge tone="danger" variant="soft">
                          保护状态变更 · 需对账
                        </Badge>
                      ) : null}
                      <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                        {job.photoCount} 张 · {formatBytes(job.estimatedBytes)} · 发起于{" "}
                        {formatTimestamp(job.requestedAt)}
                      </span>
                    </div>
                    {job.errorMessage ? (
                      <p className="text-basalt-xs text-basalt-danger">{job.errorMessage}</p>
                    ) : null}
                  </div>

                  {job.status === "queued" ? (
                    <div className="flex shrink-0 items-center gap-2">
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={busyAction !== null}
                        loading={busyAction === `cancel:${job.id}`}
                        onClick={() => void cancelQueuedJob(job.id)}
                      >
                        <X aria-hidden="true" className="mr-1 size-3.5" />
                        取消排队
                      </Button>
                      {canExecuteJobLocally(job) ? (
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busyAction !== null}
                          loading={busyAction === `execute:${job.id}`}
                          onClick={() => void executeQueuedJobNow(job)}
                        >
                          <Play aria-hidden="true" className="mr-1 size-3.5" />
                          立即在当前 Mac 执行
                        </Button>
                      ) : canExecuteLocally && job.sourceLibraryId ? (
                        <Badge tone="warning" variant="soft">
                          需切换至图库 {job.sourceLibraryId.slice(0, 8)}
                        </Badge>
                      ) : null}
                    </div>
                  ) : job.status === "running" ? (
                    <div className="flex shrink-0 flex-wrap items-center gap-2">
                      {job.phase === "claimed" &&
                      resumableJobIds.has(job.id) &&
                      canExecuteJobLocally(job) ? (
                        <Button
                          size="sm"
                          variant="destructive"
                          disabled={busyAction !== null}
                          loading={busyAction === `resume:${job.id}`}
                          onClick={() => void resumeClaimedJob(job)}
                        >
                          <Play aria-hidden="true" className="mr-1 size-3.5" />
                          继续本机执行
                        </Button>
                      ) : null}
                      {job.phase === "claimed" ? (
                        <Button
                          size="sm"
                          variant="ghost"
                          disabled={busyAction !== null}
                          loading={busyAction === `abort:${job.id}`}
                          onClick={() => void abortClaimedJob(job)}
                        >
                          <X aria-hidden="true" className="mr-1 size-3.5" />
                          中止未执行认领
                        </Button>
                      ) : (
                        <Button
                          size="sm"
                          variant="secondary"
                          disabled={!canExecuteLocally || busyAction !== null}
                          loading={busyAction === `reconcile:${job.id}`}
                          onClick={() => void reconcileRunningJob(job)}
                        >
                          <RefreshCw aria-hidden="true" className="mr-1 size-3.5" />
                          查询本机结果 / 对账
                        </Button>
                      )}
                    </div>
                  ) : null}
                </LayerCard>
              );
            })}
          </div>
          <InfiniteScrollSentinel
            hasMore={Boolean(data?.pagination?.hasMoreHistory)}
            loading={loadingMoreHistory}
            error={loadMoreHistoryError}
            itemCount={data?.deleteJobs.length ?? 0}
            onLoadMore={() => void loadMoreHistory()}
            onRetry={() => void loadMoreHistory()}
            loadingLabel="正在加载更多历史任务..."
            loadMoreLabel="加载更多历史任务"
          />
        </SectionRule>
      ) : null}

      {/* Staged Photos Grouped by Day */}
      <SectionRule
        title="待删暂存照片清单"
        actions={
          <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
            共 {data?.stagedPhotos.length ?? 0} 张
          </span>
        }
      >
        {loading && !data ? (
          <StagingPhotosSkeleton />
        ) : groupedByDay.length === 0 ? (
          <LayerCard>
            <LayerCard.Empty
              title="待删队列为空"
              icon={<Trash2 aria-hidden="true" className="size-5" />}
              action={
                <Button asChild size="sm" variant="secondary">
                  <Link to="/curation">前往连拍审片</Link>
                </Button>
              }
            />
          </LayerCard>
        ) : (
          <div className="space-y-basalt-layout-lg">
            {groupedByDay.map(([dayKey, photos]) => (
              <div key={dayKey} className="space-y-basalt-layout-sm">
                <div className="flex items-center justify-between gap-basalt-space-lg">
                  <Link
                    to={`/day/${dayKey}`}
                    className="text-basalt-base font-semibold text-basalt-foreground hover:text-basalt-primary hover:underline"
                  >
                    {formatDayHeading(dayKey)}
                  </Link>
                  <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
                    {photos.length} 张待删
                  </span>
                </div>
                <MasonryGrid
                  items={photos}
                  variant="action"
                  getKey={(photo) => photo.localId}
                  getWeight={(photo) => photoMasonryWeight(photo, 0.65)}
                  renderItem={(photo) => {
                    const isLocked = photo.deleteJobId !== null;
                    const isProtected = photo.isProtected === true;
                    const isMissing = photo.assetStatus !== "active";
                    const badges =
                      isLocked || isProtected || isMissing ? (
                        <>
                          {isLocked ? (
                            <Badge tone="warning" variant="soft">
                              任务 #{photo.deleteJobId} 锁定中
                            </Badge>
                          ) : null}
                          {isProtected ? (
                            <Badge tone="info" variant="soft">
                              已受保护 · 跳过删除
                            </Badge>
                          ) : null}
                          {isMissing ? (
                            <Badge tone="neutral" variant="soft">
                              资产缺失 · 不可执行
                            </Badge>
                          ) : null}
                        </>
                      ) : null;

                    return (
                      <MasonryPhotoCard
                        photo={photo}
                        href={`/day/${photo.dayKey}`}
                        topLeftBadges={badges}
                        metaLeft={
                          <span className="font-mono tabular-nums">
                            {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)}
                          </span>
                        }
                        metaRight={<span>{formatCategoryLabel(photo.effectiveCategory)}</span>}
                        caption={photo.captionZh ?? photo.filename}
                        subMeta={
                          <span>
                            {photo.filename} · {formatBytes(photo.origBytes)}
                          </span>
                        }
                        footer={
                          <Button
                            size="sm"
                            variant="secondary"
                            className="w-full justify-center whitespace-nowrap"
                            disabled={isLocked || isMissing || busyAction !== null}
                            loading={busyAction === `restore:${photo.localId}`}
                            onClick={() => void restorePhoto(photo)}
                          >
                            <RotateCcw aria-hidden="true" className="mr-1 size-3.5 shrink-0" />
                            {isLocked ? "请先取消任务" : isMissing ? "资产不可用" : "恢复保留"}
                          </Button>
                        }
                      />
                    );
                  }}
                />
              </div>
            ))}
          </div>
        )}
      </SectionRule>
    </div>
  );
}
