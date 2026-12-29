import { LayerCard } from "@nocoo/basalt";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";
import type { AlbumPhoto } from "../models/album.ts";
import {
  MASONRY_SPECS,
  type MasonryVariant,
  computeMasonryAspectRatio,
  computeMasonryPositions,
  resolveContainerColumnCount,
} from "../models/masonry.ts";
import { PhotoFrame } from "./PhotoFrame.tsx";

function MasonryCell({
  itemKey,
  style,
  registerNode,
  children,
}: {
  readonly itemKey: string;
  readonly style: CSSProperties | undefined;
  readonly registerNode: (key: string, node: HTMLDivElement | null) => void;
  readonly children: ReactNode;
}) {
  const refCallback = useCallback(
    (node: HTMLDivElement | null) => {
      registerNode(itemKey, node);
    },
    [itemKey, registerNode],
  );

  return (
    <div data-masonry-key={itemKey} ref={refCallback} style={style} className="min-w-0">
      {children}
    </div>
  );
}

/**
 * Single-layer DOM waterfall masonry grid:
 * - Preserves exact chronological DOM order for keyboard Tab navigation and screen readers.
 * - Uses native `left`/`top` coordinates (never `transform: translate3d`) so browser `loading="lazy"`
 *   intersection checks and subpixel text rendering remain rock-solid without compositor flicker.
 * - Observes actual container width via ResizeObserver (re-binding cleanly across empty <-> non-empty
 *   transitions) without unmounting cards or losing keyboard focus.
 */
export function MasonryGrid<T>({
  items,
  variant = "gallery",
  getKey,
  getWeight,
  renderItem,
  ariaBusy,
  ariaLabel,
}: {
  readonly items: readonly T[];
  readonly variant?: MasonryVariant;
  readonly getKey: (item: T, index: number) => string;
  readonly getWeight: (item: T, index: number) => number;
  readonly renderItem: (item: T, index: number) => ReactNode;
  readonly ariaBusy?: boolean;
  readonly ariaLabel?: string;
}) {
  const spec = MASONRY_SPECS[variant];
  const hasItems = items.length > 0;
  const containerRef = useRef<HTMLDivElement | null>(null);
  const containerWidthRef = useRef<number>(0);
  const itemElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const itemObserverRef = useRef<ResizeObserver | null>(null);

  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [measuredHeights, setMeasuredHeights] = useState<Record<string, number>>({});

  containerWidthRef.current = containerWidth;

  useLayoutEffect(() => {
    if (!hasItems) {
      containerWidthRef.current = 0;
      setContainerWidth(0);
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    const measureContainer = () => {
      const next = Math.round(el.getBoundingClientRect().width || el.clientWidth);
      containerWidthRef.current = next;
      setContainerWidth((prev) => (prev === next ? prev : next));
    };
    measureContainer();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", measureContainer);
      return () => window.removeEventListener("resize", measureContainer);
    }
    const observer = new ResizeObserver(measureContainer);
    observer.observe(el);
    return () => observer.disconnect();
  }, [hasItems]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
      if (containerWidthRef.current <= 0) return;
      setMeasuredHeights((prev) => {
        let changed = false;
        let next = prev;
        for (const entry of entries) {
          const target = entry.target as HTMLElement;
          const key = target.dataset.masonryKey;
          if (!key) continue;
          const h = Math.ceil(target.getBoundingClientRect().height);
          if (h > 0 && prev[key] !== h) {
            if (!changed) {
              next = { ...prev };
              changed = true;
            }
            next[key] = h;
          }
        }
        return changed ? next : prev;
      });
    });
    itemObserverRef.current = observer;
    for (const el of itemElementsRef.current.values()) {
      observer.observe(el);
    }
    return () => {
      observer.disconnect();
      itemObserverRef.current = null;
    };
  }, []);

  const registerNode = useCallback((key: string, node: HTMLDivElement | null) => {
    const prevNode = itemElementsRef.current.get(key);
    if (prevNode && prevNode !== node) {
      itemObserverRef.current?.unobserve(prevNode);
      itemElementsRef.current.delete(key);
    }
    if (node) {
      itemElementsRef.current.set(key, node);
      itemObserverRef.current?.observe(node);
      if (containerWidthRef.current > 0) {
        const h = Math.ceil(node.getBoundingClientRect().height);
        if (h > 0) {
          setMeasuredHeights((prev) => (prev[key] === h ? prev : { ...prev, [key]: h }));
        }
      }
    }
  }, []);

  const keys = useMemo(() => items.map((item, idx) => getKey(item, idx)), [getKey, items]);

  const cols = resolveContainerColumnCount(variant, containerWidth);
  const useAbsoluteMasonry = containerWidth > 0 && items.length > cols && cols > 1;

  // After container width is first measured, batch-sync initial card heights once synchronously.
  useLayoutEffect(() => {
    if (!useAbsoluteMasonry) return;
    setMeasuredHeights((prev) => {
      let changed = false;
      let next = prev;
      for (const [key, node] of itemElementsRef.current.entries()) {
        const h = Math.ceil(node.getBoundingClientRect().height);
        if (h > 0 && prev[key] !== h) {
          if (!changed) {
            next = { ...prev };
            changed = true;
          }
          next[key] = h;
        }
      }
      return changed ? next : prev;
    });
  }, [cols, containerWidth, useAbsoluteMasonry]);

  const layout = useMemo(() => {
    if (!useAbsoluteMasonry) return null;
    return computeMasonryPositions(
      items.length,
      cols,
      containerWidth,
      spec.gapPx,
      (idx, colWidth) => {
        const key = keys[idx] ?? "";
        const measured = measuredHeights[key];
        if (measured && measured > 0) return measured;
        const item = items[idx];
        if (item === undefined) return colWidth;
        return Math.ceil(colWidth * Math.max(0.25, getWeight(item, idx)));
      },
    );
  }, [
    cols,
    containerWidth,
    getWeight,
    items,
    keys,
    measuredHeights,
    spec.gapPx,
    useAbsoluteMasonry,
  ]);

  if (!hasItems) return null;

  const containerStyle: CSSProperties =
    useAbsoluteMasonry && layout
      ? { position: "relative", height: `${layout.totalHeight}px` }
      : {
          display: "grid",
          gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))`,
          alignItems: "start",
          gap: `${spec.gapPx}px`,
        };

  return (
    <div
      ref={containerRef}
      style={containerStyle}
      aria-busy={ariaBusy || undefined}
      aria-label={ariaLabel}
    >
      {items.map((item, index) => {
        const key = keys[index] ?? String(index);
        const placement = layout?.placements[index];
        const itemStyle: CSSProperties | undefined =
          useAbsoluteMasonry && placement
            ? {
                position: "absolute",
                top: `${placement.y}px`,
                left: `${placement.x}px`,
                width: `${placement.width}px`,
              }
            : undefined;
        return (
          <MasonryCell key={key} itemKey={key} style={itemStyle} registerNode={registerNode}>
            {renderItem(item, index)}
          </MasonryCell>
        );
      })}
    </div>
  );
}

export interface MasonryPhotoCardProps {
  readonly photo: AlbumPhoto;
  readonly href?: string;
  readonly onSelect?: (localId: string) => void;
  readonly topLeftBadges?: ReactNode;
  readonly metaLeft: ReactNode;
  readonly metaRight?: ReactNode;
  readonly caption?: ReactNode;
  readonly subMeta?: ReactNode;
  readonly footer?: ReactNode;
  readonly showSourceBadge?: boolean;
}

export function MasonryPhotoCard({
  photo,
  href,
  onSelect,
  topLeftBadges,
  metaLeft,
  metaRight,
  caption,
  subMeta,
  footer,
  showSourceBadge = true,
}: MasonryPhotoCardProps) {
  const aspectRatio = computeMasonryAspectRatio(photo.pixelWidth, photo.pixelHeight);

  const mediaBlock = (
    <div
      className="relative w-full overflow-hidden bg-basalt-muted/40"
      style={{ aspectRatio: String(aspectRatio) }}
    >
      <PhotoFrame
        photo={photo}
        desiredSize="thumb"
        className="size-full"
        imgClassName="size-full object-cover"
        showSourceBadge={showSourceBadge}
      />
      {topLeftBadges ? (
        <div className="pointer-events-none absolute top-basalt-space-md left-basalt-space-md flex flex-wrap items-center gap-basalt-space-sm">
          {topLeftBadges}
        </div>
      ) : null}
    </div>
  );

  const bodyBlock = (
    <div className="space-y-basalt-space-sm p-basalt-card-sm">
      <div className="flex items-center justify-between gap-basalt-space-md text-basalt-xs text-basalt-muted-foreground">
        <div className="min-w-0 truncate">{metaLeft}</div>
        {metaRight ? <div className="shrink-0 whitespace-nowrap">{metaRight}</div> : null}
      </div>
      {caption ? (
        <p className="line-clamp-2 text-basalt-xs leading-snug text-basalt-foreground">{caption}</p>
      ) : null}
      {subMeta ? (
        <div className="flex flex-wrap items-center gap-x-basalt-space-md gap-y-basalt-space-xs text-basalt-xs tabular-nums text-basalt-muted-foreground">
          {subMeta}
        </div>
      ) : null}
    </div>
  );

  return (
    <LayerCard padding="none" className="group transition-colors hover:ring-basalt-ring/50">
      {href && !footer ? (
        <Link
          to={href}
          className="block focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
        >
          {mediaBlock}
          {bodyBlock}
        </Link>
      ) : onSelect && !footer ? (
        <button
          type="button"
          onClick={() => onSelect(photo.localId)}
          className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
        >
          {mediaBlock}
          {bodyBlock}
        </button>
      ) : (
        <>
          {href ? (
            <Link
              to={href}
              className="block focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
            >
              {mediaBlock}
            </Link>
          ) : onSelect ? (
            <button
              type="button"
              onClick={() => onSelect(photo.localId)}
              className="block w-full text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
            >
              {mediaBlock}
            </button>
          ) : (
            mediaBlock
          )}
          {bodyBlock}
          {footer ? <LayerCard.Footer className="block">{footer}</LayerCard.Footer> : null}
        </>
      )}
    </LayerCard>
  );
}
