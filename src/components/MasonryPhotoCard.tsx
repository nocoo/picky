import { LayerCard } from "@nocoo/basalt";
import {
  type CSSProperties,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { Link } from "react-router";
import type { AlbumPhoto } from "../models/album.ts";
import { PhotoFrame } from "./PhotoFrame.tsx";

export type MasonryVariant = "gallery" | "action" | "days";

interface MasonrySpec {
  readonly minCardWidth: number;
  readonly minCols: number;
  readonly maxCols: number;
  readonly gapPx: number;
}

const MASONRY_SPECS: Record<MasonryVariant, MasonrySpec> = {
  gallery: { minCardWidth: 150, minCols: 2, maxCols: 6, gapPx: 10 },
  action: { minCardWidth: 150, minCols: 1, maxCols: 6, gapPx: 10 },
  days: { minCardWidth: 215, minCols: 1, maxCols: 5, gapPx: 12 },
};

export function resolveContainerColumnCount(
  variant: MasonryVariant,
  containerWidth: number,
): number {
  const spec = MASONRY_SPECS[variant];
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) {
    return Math.min(spec.maxCols, variant === "days" ? 4 : 6);
  }
  const fit = Math.floor((containerWidth + spec.gapPx) / (spec.minCardWidth + spec.gapPx));
  return Math.max(spec.minCols, Math.min(spec.maxCols, fit));
}

export interface MasonryPlacement {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly column: number;
}

export function computeMasonryPositions(
  itemCount: number,
  columnCount: number,
  containerWidth: number,
  gapPx: number,
  getHeight: (index: number, colWidth: number) => number,
): { readonly placements: readonly MasonryPlacement[]; readonly totalHeight: number } {
  const safeCols = Math.max(1, columnCount);
  const colWidth = Math.max(1, (containerWidth - gapPx * (safeCols - 1)) / safeCols);
  const colHeights = new Array<number>(safeCols).fill(0);
  const placements: MasonryPlacement[] = [];

  for (let i = 0; i < itemCount; i += 1) {
    let shortestCol = 0;
    let shortestY = colHeights[0] ?? 0;
    for (let c = 1; c < safeCols; c += 1) {
      const h = colHeights[c] ?? 0;
      if (h < shortestY) {
        shortestY = h;
        shortestCol = c;
      }
    }
    const y = shortestY > 0 ? shortestY + gapPx : 0;
    const x = shortestCol * (colWidth + gapPx);
    const height = Math.max(1, getHeight(i, colWidth));
    placements.push({ x, y, width: colWidth, column: shortestCol });
    colHeights[shortestCol] = y + height;
  }

  let totalHeight = 0;
  for (const h of colHeights) {
    if (h > totalHeight) totalHeight = h;
  }
  return { placements, totalHeight };
}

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
 * - Observes actual container width via ResizeObserver (re-binding cleanly across empty <-> non-empty
 *   transitions) so dragging Basalt's resizable sidebar recomputes columns without unmounting cards
 *   or losing keyboard focus.
 * - Keeps sparse collections (<= column count) in a clean horizontal CSS grid.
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
  const itemElementsRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const itemObserverRef = useRef<ResizeObserver | null>(null);

  const [containerWidth, setContainerWidth] = useState<number>(0);
  const [measuredHeights, setMeasuredHeights] = useState<Record<string, number>>({});

  useLayoutEffect(() => {
    if (!hasItems) {
      setContainerWidth(0);
      return;
    }
    const el = containerRef.current;
    if (!el) return;
    const measureContainer = () => {
      const next = Math.round(el.getBoundingClientRect().width || el.clientWidth);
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

  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver((entries) => {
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
      const h = Math.ceil(node.getBoundingClientRect().height);
      if (h > 0) {
        setMeasuredHeights((prev) => (prev[key] === h ? prev : { ...prev, [key]: h }));
      }
    }
  }, []);

  const keys = useMemo(() => items.map((item, idx) => getKey(item, idx)), [getKey, items]);

  const cols = resolveContainerColumnCount(variant, containerWidth);
  const useAbsoluteMasonry = containerWidth > 0 && items.length > cols && cols > 1;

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
                top: 0,
                left: 0,
                width: `${placement.width}px`,
                transform: `translate3d(${placement.x}px, ${placement.y}px, 0)`,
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

export function computeMasonryAspectRatio(
  pixelWidth: number | null | undefined,
  pixelHeight: number | null | undefined,
): number {
  if (
    typeof pixelWidth === "number" &&
    typeof pixelHeight === "number" &&
    pixelWidth > 0 &&
    pixelHeight > 0
  ) {
    return Math.min(1.65, Math.max(0.66, pixelWidth / pixelHeight));
  }
  return 4 / 3;
}

export function photoMasonryWeight(
  photo: Pick<AlbumPhoto, "pixelWidth" | "pixelHeight">,
  extra = 0.42,
): number {
  return 1 / computeMasonryAspectRatio(photo.pixelWidth, photo.pixelHeight) + extra;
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
        imgClassName="size-full object-cover transition-transform duration-300 group-hover:scale-[1.03]"
        showSourceBadge={showSourceBadge}
      />
      {topLeftBadges ? (
        <div className="pointer-events-none absolute top-1.5 left-1.5 flex flex-wrap items-center gap-1">
          {topLeftBadges}
        </div>
      ) : null}
    </div>
  );

  const bodyBlock = (
    <div className="space-y-1 p-2">
      <div className="flex items-center justify-between gap-1.5 text-basalt-xs text-basalt-muted-foreground">
        <div className="min-w-0 truncate">{metaLeft}</div>
        {metaRight ? <div className="shrink-0 whitespace-nowrap">{metaRight}</div> : null}
      </div>
      {caption ? (
        <p className="line-clamp-2 text-basalt-xs leading-snug text-basalt-foreground">{caption}</p>
      ) : null}
      {subMeta ? (
        <div className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-basalt-xs tabular-nums text-basalt-muted-foreground">
          {subMeta}
        </div>
      ) : null}
    </div>
  );

  return (
    <LayerCard
      padding="none"
      className="group overflow-hidden transition-colors hover:border-basalt-ring/50"
    >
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
          {footer ? (
            <div className="border-t border-basalt-border/50 px-2 py-1.5">{footer}</div>
          ) : null}
        </>
      )}
    </LayerCard>
  );
}
