import type { AlbumPhoto } from "./album.ts";

export type MasonryVariant = "gallery" | "action" | "days";

export interface MasonrySpec {
  readonly minCardWidth: number;
  readonly minCols: number;
  readonly maxCols: number;
  readonly gapPx: number;
}

export const MASONRY_SPECS: Record<MasonryVariant, MasonrySpec> = {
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

export const MIN_MASONRY_ASPECT_RATIO = 0.42;
export const MAX_MASONRY_ASPECT_RATIO = 2.4;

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
    return Math.min(
      MAX_MASONRY_ASPECT_RATIO,
      Math.max(MIN_MASONRY_ASPECT_RATIO, pixelWidth / pixelHeight),
    );
  }
  return 4 / 3;
}

export function photoMasonryWeight(
  photo: Pick<AlbumPhoto, "pixelWidth" | "pixelHeight">,
  extra = 0.42,
): number {
  return 1 / computeMasonryAspectRatio(photo.pixelWidth, photo.pixelHeight) + extra;
}

/**
 * Distributes a small set of photos (e.g. 2-4 cover highlights or person samples) into balanced
 * shortest-height waterfall columns while preserving each photo's full portrait/landscape aspect.
 */
export function distributeMiniWaterfallColumns<
  T extends Pick<AlbumPhoto, "pixelWidth" | "pixelHeight">,
>(items: readonly T[], columnCount = 2): readonly (readonly T[])[] {
  const safeCols = Math.max(1, Math.min(columnCount, items.length || 1));
  const columns: T[][] = Array.from({ length: safeCols }, () => []);
  const heights = new Array<number>(safeCols).fill(0);

  for (const item of items) {
    let shortestCol = 0;
    let shortestHeight = heights[0] ?? 0;
    for (let c = 1; c < safeCols; c += 1) {
      const h = heights[c] ?? 0;
      if (h < shortestHeight) {
        shortestHeight = h;
        shortestCol = c;
      }
    }
    columns[shortestCol]?.push(item);
    const ratio = computeMasonryAspectRatio(item.pixelWidth, item.pixelHeight);
    heights[shortestCol] = shortestHeight + 1 / ratio;
  }

  return columns;
}
