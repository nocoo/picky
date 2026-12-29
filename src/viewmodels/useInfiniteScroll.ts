import { useCallback, useEffect, useRef, useState } from "react";

export interface UseInfiniteScrollOptions {
  readonly enabled: boolean;
  readonly hasMore: boolean;
  readonly loading: boolean;
  readonly onLoadMore: () => void;
  readonly rootMargin?: string;
  /** Changing this value (e.g. item count) re-checks whether the sentinel stays within prefetch range. */
  readonly itemCount?: number;
}

const DEFAULT_ROOT_MARGIN = "0px 0px 640px 0px";
const PREFETCH_FALLBACK_PX = 640;

function resolveScrollRoot(sentinel: HTMLElement): HTMLElement | null {
  const island = sentinel.closest<HTMLElement>("[data-basalt-island]");
  if (!island || typeof window === "undefined") return null;
  const overflowY = window.getComputedStyle(island).overflowY;
  return overflowY === "auto" || overflowY === "scroll" ? island : null;
}

export function useInfiniteScroll({
  enabled,
  hasMore,
  loading,
  onLoadMore,
  rootMargin = DEFAULT_ROOT_MARGIN,
  itemCount = 0,
}: UseInfiniteScrollOptions) {
  const [sentinelEl, setSentinelEl] = useState<HTMLDivElement | null>(null);
  const [layoutEpoch, setLayoutEpoch] = useState(0);
  const onLoadMoreRef = useRef(onLoadMore);
  onLoadMoreRef.current = onLoadMore;

  const sentinelRef = useCallback((node: HTMLDivElement | null) => {
    setSentinelEl(node);
  }, []);

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return;
    const media = window.matchMedia("(max-width: 767px)");
    const bump = () => setLayoutEpoch((n) => n + 1);
    media.addEventListener("change", bump);
    return () => media.removeEventListener("change", bump);
  }, []);

  useEffect(() => {
    if (!enabled || !hasMore || loading || !sentinelEl) return;
    const root = resolveScrollRoot(sentinelEl);
    let triggered = false;

    const triggerOnce = () => {
      if (triggered) return;
      triggered = true;
      onLoadMoreRef.current();
    };

    if (typeof IntersectionObserver !== "undefined") {
      const observer = new IntersectionObserver(
        (entries) => {
          if (entries.some((entry) => entry.isIntersecting)) {
            triggerOnce();
          }
        },
        { root, rootMargin, threshold: 0 },
      );
      observer.observe(sentinelEl);
      return () => observer.disconnect();
    }

    // Fallback for environments without IntersectionObserver.
    const checkViewport = () => {
      const rect = sentinelEl.getBoundingClientRect();
      const rootBottom = root
        ? root.getBoundingClientRect().bottom
        : typeof window !== "undefined"
          ? window.innerHeight
          : 0;
      if (rect.height > 0 || rect.top > 0) {
        if (rect.top <= rootBottom + PREFETCH_FALLBACK_PX) {
          triggerOnce();
        }
      }
    };
    const scrollTarget: HTMLElement | Window = root ?? window;
    scrollTarget.addEventListener("scroll", checkViewport, { passive: true });
    checkViewport();
    return () => scrollTarget.removeEventListener("scroll", checkViewport);
  }, [enabled, hasMore, loading, sentinelEl, rootMargin, layoutEpoch, itemCount]);

  return { sentinelRef };
}
