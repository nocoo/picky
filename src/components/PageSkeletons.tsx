import { LayerCard, Skeleton } from "@nocoo/basalt";
import type { MasonryVariant } from "../models/masonry.ts";
import { MasonryGrid } from "./MasonryPhotoCard.tsx";

const PHOTO_SKELETON_RATIOS = [1.33, 0.78, 1.0, 1.5, 0.85, 1.33, 0.75, 1.4, 0.95, 1.25] as const;
const DAY_SKELETON_RATIOS = [1.45, 1.25, 1.6, 1.18, 1.5, 1.33] as const;
const PEOPLE_WATERFALL_COLUMNS: readonly (readonly number[])[] = [
  [1.33, 0.85],
  [0.82, 1.33],
];
const JSON_LINE_WIDTHS = [
  "24%",
  "60%",
  "80%",
  "66%",
  "84%",
  "50%",
  "74%",
  "42%",
  "78%",
  "58%",
  "34%",
  "20%",
] as const;

export type SkeletonFooterMode = "actions" | "single" | "readonly";

export function MasonryPhotoSkeletonGrid({
  count = 12,
  withFooter = false,
  footerMode = "actions",
  variant,
  captionLines = 2,
  withSubMeta = false,
}: {
  count?: number;
  withFooter?: boolean;
  footerMode?: SkeletonFooterMode;
  variant?: MasonryVariant;
  captionLines?: 1 | 2;
  withSubMeta?: boolean;
}) {
  const resolvedVariant: MasonryVariant = variant ?? (withFooter ? "action" : "gallery");
  const items = Array.from({ length: count }, (_, idx) => ({
    id: `photo-skel-${idx}`,
    ratio: PHOTO_SKELETON_RATIOS[idx % PHOTO_SKELETON_RATIOS.length] ?? 1.33,
  }));

  return (
    <MasonryGrid
      items={items}
      variant={resolvedVariant}
      ariaBusy
      ariaLabel="正在加载照片卡片"
      getKey={(item) => item.id}
      getWeight={(item) =>
        1 / item.ratio + (withFooter ? 0.65 : captionLines === 1 && !withSubMeta ? 0.34 : 0.42)
      }
      renderItem={(item) => (
        <LayerCard padding="none">
          <Skeleton
            variant="block"
            width="100%"
            height="auto"
            className="rounded-none"
            style={{ aspectRatio: String(item.ratio) }}
          />
          <div className="space-y-basalt-space-sm p-basalt-card-sm">
            <div className="flex items-center justify-between gap-basalt-space-lg">
              <Skeleton width={48} height={12} />
              <Skeleton width={32} height={12} />
            </div>
            <Skeleton width="84%" height={12} />
            {captionLines >= 2 ? <Skeleton width="62%" height={12} /> : null}
            {withSubMeta ? <Skeleton width="72%" height={12} /> : null}
          </div>
          {withFooter ? (
            <LayerCard.Footer className="block">
              {footerMode === "single" ? (
                <Skeleton variant="block" width="100%" height={28} className="rounded-basalt-sm" />
              ) : footerMode === "readonly" ? (
                <div className="flex items-center justify-between gap-basalt-space-lg py-basalt-space-sm">
                  <Skeleton width="62%" height={12} />
                  <Skeleton width={44} height={20} className="rounded-basalt-sm" />
                </div>
              ) : (
                <div className="flex items-center justify-between gap-basalt-space-sm">
                  <Skeleton variant="block" width={44} height={28} className="rounded-basalt-sm" />
                  <Skeleton variant="block" width={28} height={28} className="rounded-basalt-sm" />
                  <Skeleton variant="block" width={44} height={28} className="rounded-basalt-sm" />
                </div>
              )}
            </LayerCard.Footer>
          ) : null}
        </LayerCard>
      )}
    />
  );
}

export function GroupedPhotosSkeleton({ groups = 2 }: { groups?: number }) {
  return (
    <div
      className="space-y-basalt-layout-lg"
      aria-busy="true"
      aria-label="正在加载按天分组照片流"
      data-grouped-photos-skeleton="true"
    >
      {Array.from({ length: groups }).map((_, idx) => (
        <section
          key={idx}
          className={
            idx === 0
              ? "space-y-basalt-layout"
              : "space-y-basalt-layout border-t border-dashed border-basalt-border pt-basalt-layout-lg"
          }
        >
          <div className="space-y-basalt-space-lg">
            <div className="flex flex-wrap items-center justify-between gap-x-basalt-layout-sm gap-y-basalt-space-lg">
              <div className="flex flex-wrap items-center gap-x-basalt-space-lg gap-y-basalt-space-sm">
                <Skeleton width={148} height={20} />
                <Skeleton width={42} height={14} />
                <Skeleton width={58} height={20} className="rounded-basalt-full" />
              </div>
              <div className="flex items-center gap-basalt-space-lg">
                <Skeleton variant="block" width={76} height={28} className="rounded-basalt-sm" />
                <Skeleton variant="block" width={76} height={28} className="rounded-basalt-sm" />
              </div>
            </div>
            <div className="flex items-center justify-between gap-basalt-space-lg rounded-basalt-md border border-dashed border-basalt-border/70 bg-basalt-muted/20 px-basalt-card py-basalt-space-lg">
              <Skeleton width="42%" height={14} />
              <Skeleton width={52} height={14} />
            </div>
          </div>
          <MasonryPhotoSkeletonGrid count={idx === 0 ? 12 : 6} variant="gallery" captionLines={1} />
        </section>
      ))}
    </div>
  );
}

export function SearchResultSkeleton() {
  return (
    <div className="space-y-basalt-layout" aria-busy="true" aria-label="正在检索回忆">
      <div className="grid grid-cols-1 gap-basalt-layout-sm md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 3 }).map((_, idx) => (
          <LayerCard
            key={idx}
            padding="sm"
            className="flex items-center justify-between gap-basalt-layout-sm"
          >
            <div className="min-w-0 flex-1 space-y-basalt-space-sm">
              <div className="flex items-center gap-basalt-space-lg">
                <Skeleton width={84} height={14} />
                <Skeleton width={56} height={20} className="rounded-basalt-full" />
              </div>
              <Skeleton width="76%" height={14} />
            </div>
            <Skeleton
              variant="block"
              width={48}
              height={28}
              className="shrink-0 rounded-basalt-sm"
            />
          </LayerCard>
        ))}
      </div>
      <MasonryPhotoSkeletonGrid count={8} />
    </div>
  );
}

export function StagingPhotosSkeleton() {
  return (
    <div className="space-y-basalt-layout-sm" aria-busy="true" aria-label="正在加载待删照片清单">
      <div className="flex items-center justify-between gap-basalt-space-lg">
        <Skeleton width={160} height={18} />
        <Skeleton width={56} height={14} />
      </div>
      <MasonryPhotoSkeletonGrid
        count={12}
        variant="action"
        withFooter
        footerMode="single"
        captionLines={1}
        withSubMeta
      />
    </div>
  );
}

export function MasonryDaySkeletonGrid({ count = 10 }: { count?: number }) {
  const items = Array.from({ length: count }, (_, idx) => ({
    id: `day-skel-${idx}`,
    idx,
    ratio: DAY_SKELETON_RATIOS[idx % DAY_SKELETON_RATIOS.length] ?? 1.4,
    isMosaic: idx % 3 !== 2,
  }));

  return (
    <MasonryGrid
      items={items}
      variant="days"
      ariaBusy
      ariaLabel="正在加载每日回忆卡片"
      getKey={(item) => item.id}
      getWeight={(item) => (item.isMosaic ? 0.85 : 1 / item.ratio) + 0.85}
      renderItem={(item) => (
        <LayerCard>
          {item.isMosaic ? (
            <div className="grid w-full grid-cols-2 items-start gap-1 bg-basalt-muted/25 p-1">
              <div className="flex min-w-0 flex-col gap-1">
                <Skeleton
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-basalt-xs"
                  style={{ aspectRatio: "1.33" }}
                />
                <Skeleton
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-basalt-xs"
                  style={{ aspectRatio: "0.85" }}
                />
              </div>
              <div className="flex min-w-0 flex-col gap-1">
                <Skeleton
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-basalt-xs"
                  style={{ aspectRatio: "0.85" }}
                />
                <Skeleton
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-basalt-xs"
                  style={{ aspectRatio: "1.33" }}
                />
              </div>
            </div>
          ) : (
            <Skeleton
              variant="block"
              width="100%"
              height="auto"
              className="rounded-none"
              style={{ aspectRatio: String(item.ratio) }}
            />
          )}
          <LayerCard.Body className="space-y-basalt-space-lg">
            <div className="flex items-center justify-between gap-basalt-space-lg">
              <Skeleton width="66%" height={18} />
              <Skeleton width={52} height={18} className="shrink-0 rounded-basalt-full" />
            </div>
            <Skeleton width="52%" height={14} />
            <div className="space-y-basalt-space-lg">
              <Skeleton width="100%" height={14} />
              <Skeleton width="84%" height={14} />
            </div>
            <div className="flex items-center gap-basalt-space-sm">
              <Skeleton width={48} height={18} className="rounded-basalt-full" />
              <Skeleton width={52} height={18} className="rounded-basalt-full" />
            </div>
          </LayerCard.Body>
          <LayerCard.Footer className="justify-between gap-basalt-space-lg">
            <Skeleton variant="block" width={84} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={88} height={28} className="rounded-basalt-sm" />
          </LayerCard.Footer>
        </LayerCard>
      )}
    />
  );
}

export function DayTheaterSkeleton() {
  return (
    <div className="space-y-basalt-layout-lg" aria-busy="true" aria-label="正在加载单日剧场">
      <LayerCard>
        <LayerCard.Body className="flex flex-col gap-basalt-layout lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1 space-y-basalt-space-lg">
            <div className="flex items-center gap-basalt-space-lg">
              <Skeleton width={96} height={20} className="rounded-basalt-full" />
              <Skeleton width={112} height={14} />
            </div>
            <Skeleton width="64%" height={24} />
            <Skeleton width="46%" height={14} />
          </div>
          <div className="flex min-w-0 max-w-full shrink-0 flex-col items-start gap-basalt-space-lg lg:items-end">
            <Skeleton width={180} height={14} className="max-w-full" />
            <Skeleton
              variant="block"
              width={240}
              height={32}
              className="max-w-full rounded-basalt-md"
            />
          </div>
        </LayerCard.Body>
        <LayerCard.Well className="space-y-basalt-space-lg">
          <Skeleton width="100%" height={14} />
          <Skeleton width="92%" height={14} />
          <Skeleton width="74%" height={14} />
        </LayerCard.Well>
        <LayerCard.Footer className="justify-between gap-basalt-layout-sm">
          <div className="flex flex-wrap items-center gap-basalt-space-lg">
            <Skeleton width={64} height={20} className="rounded-basalt-full" />
            <Skeleton width={56} height={20} className="rounded-basalt-full" />
            <Skeleton width={56} height={20} className="rounded-basalt-full" />
          </div>
          <Skeleton variant="block" width={144} height={28} className="rounded-basalt-sm" />
        </LayerCard.Footer>
      </LayerCard>

      <div className="space-y-basalt-layout">
        <div className="flex items-center justify-between gap-basalt-space-lg border-b border-basalt-border/60 pb-basalt-space-lg">
          <Skeleton width={192} height={20} />
          <Skeleton width={96} height={14} />
        </div>
        <LayerCard padding="sm" className="space-y-basalt-space-lg">
          <Skeleton width="66%" height={14} />
          <Skeleton width="44%" height={12} />
        </LayerCard>
        <MasonryPhotoSkeletonGrid count={6} />
      </div>
    </div>
  );
}

export function OrganizeDaySkeleton() {
  const tileItems = Array.from({ length: 8 }, (_, idx) => ({
    id: `org-skel-${idx}`,
    ratio: PHOTO_SKELETON_RATIOS[idx % PHOTO_SKELETON_RATIOS.length] ?? 1.33,
  }));

  return (
    <div
      className="grid grid-cols-1 items-start gap-basalt-layout-lg xl:grid-cols-[minmax(0,1fr)_390px]"
      aria-busy="true"
      aria-label="正在加载每日整理工作台"
      data-organize-day-skeleton="true"
    >
      <div className="min-w-0 space-y-basalt-layout">
        <LayerCard
          padding="sm"
          className="flex flex-wrap items-center justify-between gap-basalt-space-lg"
        >
          <div className="flex flex-wrap items-center gap-2">
            <Skeleton variant="block" width={64} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={72} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={68} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={64} height={28} className="rounded-basalt-sm" />
          </div>
          <Skeleton variant="block" width={80} height={28} className="rounded-basalt-sm" />
        </LayerCard>

        <MasonryGrid
          items={tileItems}
          variant="action"
          getKey={(item) => item.id}
          getWeight={(item) => 1 / item.ratio + 0.32}
          renderItem={(item) => (
            <div className="overflow-hidden rounded-basalt-md border-2 border-basalt-border/60 bg-basalt-card">
              <Skeleton
                variant="block"
                width="100%"
                height="auto"
                className="rounded-none"
                style={{ aspectRatio: String(item.ratio) }}
              />
              <div className="flex items-center justify-between gap-2 px-3 py-2">
                <Skeleton width={40} height={12} />
                <Skeleton width={56} height={12} />
              </div>
            </div>
          )}
        />
      </div>

      <LayerCard className="min-w-0">
        <LayerCard.Body className="space-y-basalt-layout-sm">
          <div className="flex items-center justify-between gap-2">
            <Skeleton width={72} height={18} />
            <Skeleton width={44} height={20} className="rounded-basalt-full" />
          </div>

          <div className="grid grid-cols-3 gap-2 rounded-basalt-md bg-basalt-muted/40 p-3">
            {Array.from({ length: 3 }).map((_, idx) => (
              <div key={idx} className="flex min-w-0 flex-col items-center gap-2 py-1">
                <Skeleton width={28} height={20} />
                <Skeleton width={36} height={12} />
              </div>
            ))}
          </div>

          <div className="space-y-basalt-space-lg">
            <Skeleton width={36} height={12} />
            <Skeleton variant="block" width="100%" height={36} className="rounded-basalt-md" />
          </div>
          <div className="space-y-basalt-space-lg">
            <Skeleton width={44} height={12} />
            <Skeleton variant="block" width="100%" height={36} className="rounded-basalt-md" />
          </div>
          <div className="space-y-basalt-space-lg">
            <Skeleton width={36} height={12} />
            <Skeleton variant="block" width="100%" height={92} className="rounded-basalt-md" />
          </div>
          <div className="flex flex-wrap gap-2">
            <Skeleton width={54} height={20} className="rounded-basalt-full" />
            <Skeleton width={62} height={20} className="rounded-basalt-full" />
            <Skeleton width={48} height={20} className="rounded-basalt-full" />
          </div>
          <div className="space-y-basalt-space-lg border-t border-basalt-border/60 pt-basalt-space-lg">
            <Skeleton width={52} height={12} />
            <Skeleton variant="block" width="100%" height={32} className="rounded-basalt-md" />
          </div>
          <Skeleton variant="block" width="100%" height={38} className="rounded-basalt-md" />
        </LayerCard.Body>
      </LayerCard>
    </div>
  );
}

export function PeopleSkeletonGrid({ count = 3 }: { count?: number }) {
  return (
    <div
      className="grid grid-cols-1 gap-basalt-layout md:grid-cols-2 xl:grid-cols-3"
      aria-busy="true"
      aria-label="正在加载人物列表"
    >
      {Array.from({ length: count }).map((_, idx) => (
        <LayerCard key={idx}>
          <LayerCard.Body className="flex flex-1 flex-col justify-between gap-basalt-card">
            <div className="flex items-start gap-basalt-layout-sm">
              <Skeleton
                variant="block"
                width={64}
                height={64}
                className="shrink-0 rounded-basalt-md"
              />
              <div className="min-w-0 flex-1 space-y-basalt-space-lg">
                <div className="flex items-center justify-between gap-basalt-space-lg">
                  <Skeleton width={96} height={20} />
                  <Skeleton
                    variant="block"
                    width={80}
                    height={28}
                    className="shrink-0 rounded-basalt-sm"
                  />
                </div>
                <div className="flex flex-wrap gap-basalt-space-lg">
                  <Skeleton width={76} height={20} className="rounded-basalt-full" />
                  <Skeleton width={76} height={20} className="rounded-basalt-full" />
                  <Skeleton width={64} height={20} className="rounded-basalt-full" />
                </div>
                <Skeleton width={144} height={14} className="max-w-full" />
              </div>
            </div>
            <div className="grid grid-cols-2 items-start gap-basalt-space-lg">
              {PEOPLE_WATERFALL_COLUMNS.map((col, colIdx) => (
                <div key={colIdx} className="flex min-w-0 flex-col gap-basalt-space-lg">
                  {col.map((ratio, photoIdx) => (
                    <Skeleton
                      key={photoIdx}
                      variant="block"
                      width="100%"
                      height="auto"
                      className="rounded-basalt-sm"
                      style={{ aspectRatio: String(ratio) }}
                    />
                  ))}
                </div>
              ))}
            </div>
          </LayerCard.Body>
        </LayerCard>
      ))}
    </div>
  );
}

export function CurationDarkroomSkeleton() {
  const filmstripItems = Array.from({ length: 6 }, (_, idx) => ({
    id: `curation-skel-${idx}`,
    ratio: PHOTO_SKELETON_RATIOS[idx % PHOTO_SKELETON_RATIOS.length] ?? 1.33,
  }));

  return (
    <div className="space-y-basalt-layout" aria-busy="true" aria-label="正在加载连拍审片台">
      <LayerCard
        padding="sm"
        className="flex flex-wrap items-center justify-between gap-basalt-layout-sm"
      >
        <div className="flex flex-wrap items-center gap-basalt-space-lg">
          <Skeleton width={64} height={20} className="rounded-basalt-full" />
          <Skeleton width={96} height={16} />
          <Skeleton width={144} height={16} />
          <Skeleton width={112} height={20} className="rounded-basalt-full" />
        </div>
        <div className="flex items-center gap-basalt-space-lg">
          <Skeleton variant="block" width={64} height={28} className="rounded-basalt-sm" />
          <Skeleton width={40} height={14} />
          <Skeleton variant="block" width={64} height={28} className="rounded-basalt-sm" />
        </div>
      </LayerCard>

      <LayerCard>
        <div className="h-96 w-full border-b border-basalt-border md:h-112">
          <Skeleton variant="block" width="100%" height="100%" className="rounded-none" />
        </div>
        <LayerCard.Body>
          <MasonryGrid
            items={filmstripItems}
            variant="action"
            getKey={(item) => item.id}
            getWeight={(item) => 1 / item.ratio + 0.35}
            renderItem={(item) => (
              <div className="overflow-hidden rounded-basalt-sm border-2 border-basalt-border">
                <Skeleton
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-none"
                  style={{ aspectRatio: String(item.ratio) }}
                />
                <div className="flex items-center justify-between gap-basalt-space-sm bg-basalt-card px-basalt-space-lg py-basalt-space-lg">
                  <Skeleton width={38} height={14} />
                  <Skeleton variant="block" width={48} height={28} className="rounded-basalt-sm" />
                </div>
              </div>
            )}
          />
        </LayerCard.Body>
        <LayerCard.Footer className="justify-between gap-basalt-layout-sm">
          <div className="flex flex-wrap items-center gap-basalt-space-lg">
            <Skeleton variant="block" width={64} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={76} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={104} height={28} className="rounded-basalt-sm" />
          </div>
          <Skeleton
            variant="block"
            width={192}
            height={34}
            className="max-w-full rounded-basalt-md"
          />
        </LayerCard.Footer>
      </LayerCard>
    </div>
  );
}

export function JsonResponseSkeleton() {
  return (
    <div
      aria-busy="true"
      aria-label="正在加载响应"
      className="flex min-w-0 flex-col overflow-hidden rounded-basalt-lg border border-basalt-border/80 bg-basalt-card shadow-basalt-card"
    >
      <div className="flex items-center justify-between gap-basalt-space-lg border-b border-basalt-border px-basalt-panel-x py-basalt-panel-y">
        <div className="flex items-center gap-basalt-row-gap">
          <Skeleton variant="block" width={16} height={16} className="shrink-0 rounded-basalt-xs" />
          <Skeleton width={112} height={16} />
        </div>
        <Skeleton
          variant="block"
          width={64}
          height={24}
          className="-my-basalt-space-sm rounded-basalt-sm"
        />
      </div>
      <div className="flex py-basalt-panel-y">
        <div className="flex shrink-0 flex-col gap-basalt-space-lg border-r border-basalt-border px-basalt-row-x">
          {JSON_LINE_WIDTHS.map((_, idx) => (
            <Skeleton key={idx} width={20} height={14} />
          ))}
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-basalt-space-lg px-basalt-panel-x">
          {JSON_LINE_WIDTHS.map((widthPct, idx) => (
            <Skeleton key={idx} width={widthPct} height={14} />
          ))}
        </div>
      </div>
    </div>
  );
}
