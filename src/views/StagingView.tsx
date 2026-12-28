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
  Skeleton,
  StatCard,
  StatGrid,
} from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { Empty } from "@nocoo/basalt/components/empty";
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
import { PhotoFrame } from "../components/PhotoFrame.tsx";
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
    <div className="space-y-basalt-layout">
      {!compact ? (
        <PageHeader
          title="待删队列"
          description="所有审片标记待删的照片都会先在此安全暂存，经 Mac Bridge 统一发起一次系统确认并移入 Apple Photos「最近删除」。"
          actions={
            <Button size="sm" variant="secondary" onClick={refresh}>
              <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
              刷新
            </Button>
          }
        />
      ) : (
        <div className="flex items-center justify-end">
          <Button size="sm" variant="secondary" onClick={refresh}>
            <RefreshCw aria-hidden="true" className="mr-1.5 size-3.5" />
            刷新
          </Button>
        </div>
      )}

      <Banner
        tone="info"
        icon={<ShieldCheck aria-hidden="true" className="size-4" />}
        title="Fail-Closed 安全删除保障（保留 30 天可恢复期）"
        description="删除操作严格走官方 PhotoKit 单次批量确认，不会永久粉碎文件，照片会移入系统「最近删除」保留 30 天；收藏、已编辑及文档票据资产在云端与 Mac Bridge 双端均被硬性拦截。"
      />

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
          title="Mac Bridge 需升级至 v0.4.0+ 并开启完整 Apple Photos 访问权限"
          description="当前本机通道不支持 Protocol v3 在线删除授权消费与毫秒级回执签名或权限受限，暂不可执行本地删除；仍可先将待删清单安全排入云端队列。"
        />
      ) : null}

      {protectedStagedCount > 0 ? (
        <Banner
          tone="info"
          title={`有 ${protectedStagedCount} 张待删照片已触发自动保护`}
          description="这些照片在同步后被标记为收藏、已编辑或文档，已自动排除在删除执行批次外，可随时移出待删清单。"
        />
      ) : null}

      {unownedStagedCount > 0 ? (
        <Banner
          tone="warning"
          title={`有 ${unownedStagedCount} 张待删照片缺少来源图库归属记录`}
          description="为防止跨图库误删，缺少来源图库标识的照片暂不可创建删除任务；请在原 Mac 连接 Bridge 重新同步一次即可绑定归属。"
        />
      ) : null}

      <StatGrid columns={4}>
        <StatCard
          title="可执行待删"
          value={summary?.totalCount ?? 0}
          loading={loading && !summary}
          subtitle={`未入队 ${executableCount} 张 · 锁定 ${summary?.lockedInJobCount ?? 0} 张`}
          icon={<Trash2 aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="预计释放空间"
          value={formatBytes(summary?.estimatedBytes ?? 0)}
          loading={loading && !summary}
          subtitle={
            summary && summary.unknownBytesCount > 0
              ? `另有 ${summary.unknownBytesCount} 张原图体积待本机同步`
              : "仅统计未受保护的可执行照片"
          }
          icon={<Clock aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="活动中云端任务"
          value={activeJobs.length}
          loading={loading && !summary}
          subtitle="跨端提交，回到 Mac 后可执行或对账"
          icon={<Cloud aria-hidden="true" className="size-4" />}
        />
        <StatCard
          title="本机执行通道"
          value={canExecuteLocally ? "已就绪" : "离线排队"}
          loading={loading && !summary}
          subtitle={canExecuteLocally ? "Mac Bridge 在线直连 PhotoKit" : "可先入云端待删队列"}
          icon={<Laptop aria-hidden="true" className="size-4" />}
        />
      </StatGrid>

      {error ? (
        <Banner
          tone="danger"
          title="加载待删队列失败"
          description={error}
          action={<Banner.Action onClick={refresh}>重试</Banner.Action>}
        />
      ) : null}

      {/* Primary Execution Card */}
      <LayerCard className="flex flex-col gap-basalt-space-md md:flex-row md:items-center md:justify-between">
        <div className="space-y-2">
          <h2 className="text-basalt-lg font-semibold text-basalt-foreground">
            {canExecuteSelectedLibraryLocally
              ? "Mac Bridge 已在线：可一键安全移入系统「最近删除」"
              : canExecuteLocally && activeLibraryId && bridgeLibraryId !== activeLibraryId
                ? "当前选中图库与 Mac Bridge 打开的图库不一致：可先入云端队列"
                : "当前处于纯云端模式：可先将待删清单入队"}
          </h2>
          {libraryBuckets.length > 1 && activeLibraryId ? (
            <SegmentControl
              appearance="surface"
              legend="按来源 Apple Photos 图库选择提交批次"
              value={activeLibraryId}
              onValueChange={setSelectedLibraryId}
              options={libraryOptions}
            />
          ) : null}
          <p className="text-basalt-sm text-basalt-muted-foreground">
            {nextBatchCount > 0
              ? hasOverflowBatch
                ? `当前所选图库共 ${activeLibraryPhotos.length} 张未入队待删照片，单批上限 ${MAX_DELETE_JOB_BATCH_SIZE} 张，本次将提交前 ${nextBatchCount} 张。`
                : `当前所选图库有 ${nextBatchCount} 张未入队可执行照片，提交前将冻结明确的照片清单。`
              : "当前没有未入队的可执行待删照片。"}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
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
            全部恢复保留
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
                移入 Apple Photos 最近删除 ({nextBatchCount})
              </Button>
              <AlertDialog open={confirmOpen} onOpenChange={setConfirmOpen}>
                <AlertDialogContent>
                  <AlertDialogHeader>
                    <AlertDialogTitle>
                      确认提交已冻结的 {frozenBatchIds.length} 张照片至系统「最近删除」？
                    </AlertDialogTitle>
                    <AlertDialogDescription>
                      本次仅执行当前已确认的 {frozenBatchIds.length}{" "}
                      张照片（不受其他设备后续新增待删影响）。macOS
                      照片服务将弹出一次系统确认对话框；确认后照片会进入「最近删除」保留 30
                      天并自动同步至 iCloud，同时清理对应的云端 R2 预览缓存与检索索引。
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
        <section className="space-y-basalt-space-sm">
          <SectionRule
            title="删除任务记录与跨端队列"
            actions={
              <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                显示 {data?.deleteJobs.length ?? 0} 条（全部活动任务 + 历史记录）
              </span>
            }
          />
          <div className="space-y-basalt-space-sm">
            {(data?.deleteJobs ?? []).map((job) => {
              const badge = formatDeleteJobStatus(job.status);
              return (
                <LayerCard
                  key={job.id}
                  padding="sm"
                  className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between"
                >
                  <div className="space-y-1">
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
                    <div className="flex items-center gap-2">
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
                    <div className="flex flex-wrap items-center gap-2">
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
          {data?.pagination?.hasMoreHistory ? (
            <div className="flex justify-center pt-1">
              <Button
                size="sm"
                variant="secondary"
                loading={loadingMoreHistory}
                onClick={() => void loadMoreHistory()}
              >
                加载更多历史任务
              </Button>
            </div>
          ) : null}
        </section>
      ) : null}

      {/* Staged Photos Grouped by Day */}
      <section className="space-y-basalt-space-md">
        <SectionRule
          title="待删暂存照片清单"
          actions={
            <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">
              共 {data?.stagedPhotos.length ?? 0} 张
            </span>
          }
        />

        {loading && !data ? (
          <div className="grid grid-cols-2 gap-basalt-space-md md:grid-cols-4">
            {Array.from({ length: 4 }).map((_, i) => (
              <Skeleton key={i} className="h-44 rounded-lg" />
            ))}
          </div>
        ) : groupedByDay.length === 0 ? (
          <LayerCard>
            <Empty
              title="待删队列为空"
              description="前往「精选整理」对连拍组或美食/截图进行审片，标记待删的照片将在此汇总。"
              icon={<Trash2 aria-hidden="true" className="size-5" />}
              action={
                <Button asChild size="sm" variant="secondary">
                  <Link to="/curation">前往精选整理</Link>
                </Button>
              }
            />
          </LayerCard>
        ) : (
          <div className="space-y-basalt-layout">
            {groupedByDay.map(([dayKey, photos]) => (
              <div key={dayKey} className="space-y-basalt-space-sm">
                <div className="flex items-center justify-between">
                  <Link
                    to={`/day/${dayKey}`}
                    className="text-basalt-base font-semibold text-basalt-foreground hover:text-basalt-primary hover:underline"
                  >
                    {formatDayHeading(dayKey)}
                  </Link>
                  <span className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                    {photos.length} 张待删
                  </span>
                </div>
                <div className="grid grid-cols-2 gap-basalt-space-md sm:grid-cols-3 lg:grid-cols-4">
                  {photos.map((photo) => {
                    const isLocked = photo.deleteJobId !== null;
                    const isProtected = photo.isProtected === true;
                    const isMissing = photo.assetStatus !== "active";
                    return (
                      <LayerCard
                        key={photo.localId}
                        padding="none"
                        className="flex flex-col overflow-hidden"
                      >
                        <div className="relative aspect-[4/3] w-full">
                          <PhotoFrame
                            photo={photo}
                            desiredSize="thumb"
                            className="size-full"
                            showSourceBadge
                          />
                          <div className="pointer-events-none absolute top-2 left-2 flex flex-wrap gap-1">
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
                          </div>
                        </div>
                        <div className="flex flex-1 flex-col justify-between gap-2 p-basalt-space-sm">
                          <div className="space-y-0.5">
                            <div className="flex items-center justify-between text-basalt-xs text-basalt-muted-foreground">
                              <span className="font-mono tabular-nums">
                                {formatTimeOfDay(photo.creationTs, photo.captureTzOffset)}
                              </span>
                              <span>{formatCategoryLabel(photo.effectiveCategory)}</span>
                            </div>
                            <p className="line-clamp-1 text-basalt-sm text-basalt-foreground">
                              {photo.captionZh ?? photo.filename}
                            </p>
                            <p className="text-basalt-xs tabular-nums text-basalt-muted-foreground">
                              {photo.filename} · {formatBytes(photo.origBytes)}
                            </p>
                          </div>
                          <Button
                            size="sm"
                            variant="secondary"
                            disabled={isLocked || isMissing || busyAction !== null}
                            loading={busyAction === `restore:${photo.localId}`}
                            onClick={() => void restorePhoto(photo)}
                          >
                            <RotateCcw aria-hidden="true" className="mr-1 size-3.5" />
                            {isLocked ? "请先取消任务" : isMissing ? "资产不可用" : "恢复保留"}
                          </Button>
                        </div>
                      </LayerCard>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
