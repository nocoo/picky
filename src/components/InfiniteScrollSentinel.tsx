import { Button, Spinner } from "@nocoo/basalt";
import { useInfiniteScroll } from "../viewmodels/useInfiniteScroll.ts";

export interface InfiniteScrollSentinelProps {
  readonly enabled?: boolean;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly error?: string | null;
  readonly itemCount: number;
  readonly onLoadMore: () => void;
  readonly onRetry?: () => void;
  readonly loadingLabel?: string;
  readonly loadMoreLabel?: string;
  readonly endLabel?: string;
}

export function InfiniteScrollSentinel({
  enabled = true,
  hasMore,
  loading,
  error = null,
  itemCount,
  onLoadMore,
  onRetry,
  loadingLabel = "正在加载更多...",
  loadMoreLabel = "加载更多",
  endLabel,
}: InfiniteScrollSentinelProps) {
  const { sentinelRef } = useInfiniteScroll({
    enabled: enabled && !error,
    hasMore,
    loading,
    onLoadMore,
    itemCount,
  });

  if (!hasMore && !loading && !error) {
    if (!endLabel || itemCount === 0) return null;
    return (
      <div className="flex items-center justify-center py-basalt-layout-sm">
        <span className="text-basalt-sm tabular-nums text-basalt-muted-foreground">{endLabel}</span>
      </div>
    );
  }

  return (
    <div
      ref={sentinelRef}
      data-slot="infinite-scroll-sentinel"
      className="flex min-h-11 flex-wrap items-center justify-center gap-basalt-space-lg py-basalt-layout-sm"
    >
      {loading ? (
        <div
          role="status"
          className="flex items-center gap-basalt-space-lg text-basalt-sm text-basalt-muted-foreground"
        >
          <Spinner size="sm" />
          <span>{loadingLabel}</span>
        </div>
      ) : error ? (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-center gap-basalt-space-lg"
        >
          <span className="text-basalt-sm text-basalt-danger">{error}</span>
          <Button size="sm" variant="secondary" onClick={onRetry ?? onLoadMore}>
            重试加载
          </Button>
        </div>
      ) : hasMore ? (
        <Button size="sm" variant="ghost" onClick={onLoadMore}>
          {loadMoreLabel}
        </Button>
      ) : null}
    </div>
  );
}
