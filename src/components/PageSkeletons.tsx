import { LayerCard, Skeleton } from "@nocoo/basalt";
import type { MasonryVariant } from "../models/masonry.ts";
import { MasonryGrid } from "./MasonryPhotoCard.tsx";

const PHOTO_SKELETON_RATIOS = [1.33, 0.78, 1.0, 1.5, 0.85, 1.33, 0.75, 1.4, 0.95, 1.25] as const;
const DAY_SKELETON_RATIOS = [1.45, 1.25, 1.6, 1.18, 1.5, 1.33] as const;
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
}: {
  count?: number;
  withFooter?: boolean;
  footerMode?: SkeletonFooterMode;
  variant?: MasonryVariant;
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
      getWeight={(item) => 1 / item.ratio + (withFooter ? 0.65 : 0.42)}
      renderItem={(item) => (
        <LayerCard padding="none" className="overflow-hidden">
          <Skeleton
            variant="block"
            width="100%"
            height="auto"
            className="rounded-none"
            style={{ aspectRatio: String(item.ratio) }}
          />
          <div className="space-y-1.5 p-2">
            <div className="flex items-center justify-between gap-1.5">
              <Skeleton width={48} height={12} />
              <Skeleton width={32} height={12} />
            </div>
            <Skeleton width="84%" height={12} />
            <Skeleton width="62%" height={12} />
          </div>
          {withFooter ? (
            <div className="border-t border-basalt-border/50 px-2 py-1.5">
              {footerMode === "single" ? (
                <Skeleton variant="block" width="100%" height={28} className="rounded-md" />
              ) : footerMode === "readonly" ? (
                <div className="flex items-center justify-between gap-1.5 py-1">
                  <Skeleton width="62%" height={12} />
                  <Skeleton width={44} height={20} className="rounded-md" />
                </div>
              ) : (
                <div className="flex items-center justify-between gap-1">
                  <Skeleton variant="block" width={44} height={28} className="rounded-md" />
                  <Skeleton variant="block" width={28} height={28} className="rounded-md" />
                  <Skeleton variant="block" width={44} height={28} className="rounded-md" />
                </div>
              )}
            </div>
          ) : null}
        </LayerCard>
      )}
    />
  );
}

export function SearchResultSkeleton() {
  return (
    <div className="space-y-basalt-space-md" aria-busy="true" aria-label="正在检索回忆">
      <div className="grid grid-cols-1 gap-3 md:grid-cols-2 xl:grid-cols-3">
        {Array.from({ length: 3 }).map((_, idx) => (
          <LayerCard key={idx} padding="sm" className="flex items-center justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center gap-2">
                <Skeleton width={84} height={14} />
                <Skeleton width={56} height={20} className="rounded-full" />
              </div>
              <Skeleton width="76%" height={14} />
            </div>
            <Skeleton variant="block" width={48} height={28} className="shrink-0 rounded-md" />
          </LayerCard>
        ))}
      </div>
      <MasonryPhotoSkeletonGrid count={8} />
    </div>
  );
}

export function StagingPhotosSkeleton() {
  return (
    <div className="space-y-basalt-space-sm" aria-busy="true" aria-label="正在加载待删照片清单">
      <div className="flex items-center justify-between gap-2">
        <Skeleton width={160} height={18} />
        <Skeleton width={56} height={14} />
      </div>
      <MasonryPhotoSkeletonGrid count={12} variant="action" withFooter footerMode="single" />
    </div>
  );
}

export function MasonryDaySkeletonGrid({ count = 10 }: { count?: number }) {
  const items = Array.from({ length: count }, (_, idx) => ({
    id: `day-skel-${idx}`,
    ratio: DAY_SKELETON_RATIOS[idx % DAY_SKELETON_RATIOS.length] ?? 1.4,
  }));

  return (
    <MasonryGrid
      items={items}
      variant="days"
      ariaBusy
      ariaLabel="正在加载每日回忆卡片"
      getKey={(item) => item.id}
      getWeight={(item) => 1 / item.ratio + 0.85}
      renderItem={(item) => (
        <LayerCard padding="none" className="overflow-hidden">
          <Skeleton
            variant="block"
            width="100%"
            height="auto"
            className="rounded-none"
            style={{ aspectRatio: String(item.ratio) }}
          />
          <div className="space-y-2 p-2.5">
            <div className="flex items-center justify-between gap-1.5">
              <Skeleton width="66%" height={16} />
              <Skeleton width={52} height={18} className="shrink-0 rounded-full" />
            </div>
            <Skeleton width="52%" height={12} />
            <div className="space-y-1.5 pt-0.5">
              <Skeleton width="100%" height={12} />
              <Skeleton width="84%" height={12} />
            </div>
            <div className="flex items-center gap-1 pt-0.5">
              <Skeleton width={48} height={18} className="rounded-full" />
              <Skeleton width={52} height={18} className="rounded-full" />
            </div>
          </div>
          <div className="flex items-center justify-between border-t border-basalt-border/50 px-2.5 py-2">
            <Skeleton width={44} height={12} />
            <Skeleton variant="block" width={88} height={26} className="rounded-md" />
          </div>
        </LayerCard>
      )}
    />
  );
}

export function DayTheaterSkeleton() {
  return (
    <div className="space-y-basalt-space-lg" aria-busy="true" aria-label="正在加载单日剧场">
      <LayerCard className="space-y-basalt-space-md">
        <div className="flex flex-col gap-basalt-space-md lg:flex-row lg:items-start lg:justify-between">
          <div className="min-w-0 flex-1 space-y-2">
            <div className="flex items-center gap-2">
              <Skeleton width={96} height={20} className="rounded-full" />
              <Skeleton width={112} height={14} />
            </div>
            <Skeleton width="64%" height={24} />
            <Skeleton width="46%" height={14} />
          </div>
          <div className="flex shrink-0 flex-col items-start gap-2 lg:items-end">
            <Skeleton width={208} height={14} />
            <Skeleton variant="block" width={240} height={34} className="rounded-md" />
          </div>
        </div>
        <LayerCard.Well className="space-y-2 p-basalt-space-md">
          <Skeleton width="100%" height={14} />
          <Skeleton width="92%" height={14} />
          <Skeleton width="74%" height={14} />
        </LayerCard.Well>
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-1.5">
            <Skeleton width={64} height={20} className="rounded-full" />
            <Skeleton width={56} height={20} className="rounded-full" />
            <Skeleton width={56} height={20} className="rounded-full" />
          </div>
          <Skeleton variant="block" width={144} height={32} className="rounded-md" />
        </div>
      </LayerCard>

      <div className="space-y-basalt-space-sm">
        <div className="flex items-center justify-between gap-2 py-1">
          <Skeleton width={192} height={18} />
          <Skeleton width={96} height={14} />
        </div>
        <Skeleton width="66%" height={14} />
        <MasonryPhotoSkeletonGrid count={6} />
      </div>
    </div>
  );
}

export function PeopleSkeletonGrid({ count = 3 }: { count?: number }) {
  return (
    <div
      className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3"
      aria-busy="true"
      aria-label="正在加载人物列表"
    >
      {Array.from({ length: count }).map((_, idx) => (
        <LayerCard key={idx} className="flex flex-col justify-between gap-basalt-space-md">
          <div className="flex items-start gap-3">
            <Skeleton variant="block" width={64} height={64} className="shrink-0 rounded-md" />
            <div className="min-w-0 flex-1 space-y-2">
              <div className="flex items-center justify-between gap-2">
                <Skeleton width={96} height={20} />
                <Skeleton variant="block" width={80} height={28} className="shrink-0 rounded-md" />
              </div>
              <div className="flex flex-wrap gap-1.5">
                <Skeleton width={76} height={20} className="rounded-full" />
                <Skeleton width={76} height={20} className="rounded-full" />
                <Skeleton width={64} height={20} className="rounded-full" />
              </div>
              <Skeleton width={144} height={14} />
            </div>
          </div>
          <div className="grid grid-cols-4 gap-1.5">
            {Array.from({ length: 4 }).map((__, photoIdx) => (
              <Skeleton
                key={photoIdx}
                variant="block"
                width="100%"
                height="auto"
                className="rounded-sm"
                style={{ aspectRatio: "1" }}
              />
            ))}
          </div>
        </LayerCard>
      ))}
    </div>
  );
}

export function CurationDarkroomSkeleton() {
  return (
    <div className="space-y-basalt-space-md" aria-busy="true" aria-label="正在加载连拍审片台">
      <LayerCard padding="sm" className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <Skeleton width={64} height={20} className="rounded-full" />
          <Skeleton width={96} height={16} />
          <Skeleton width={144} height={16} />
          <Skeleton width={112} height={20} className="rounded-full" />
        </div>
        <div className="flex items-center gap-2">
          <Skeleton variant="block" width={64} height={28} className="rounded-md" />
          <Skeleton width={40} height={14} />
          <Skeleton variant="block" width={64} height={28} className="rounded-md" />
        </div>
      </LayerCard>

      <LayerCard padding="none" className="overflow-hidden">
        <div className="h-[380px] w-full md:h-[460px]">
          <Skeleton variant="block" width="100%" height="100%" className="rounded-none" />
        </div>
        <div className="space-y-basalt-space-sm border-t border-basalt-border p-basalt-space-md">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-2">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div key={idx} className="overflow-hidden rounded-md border border-basalt-border">
                <Skeleton
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-none"
                  style={{ aspectRatio: "4 / 3" }}
                />
                <div className="flex items-center justify-between gap-1 px-2 py-1.5">
                  <Skeleton width={38} height={14} />
                  <Skeleton variant="block" width={48} height={24} className="rounded-md" />
                </div>
              </div>
            ))}
          </div>
          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-basalt-border/50 pt-3">
            <div className="flex items-center gap-1.5">
              <Skeleton variant="block" width={64} height={30} className="rounded-md" />
              <Skeleton variant="block" width={76} height={30} className="rounded-md" />
              <Skeleton variant="block" width={104} height={30} className="rounded-md" />
            </div>
            <Skeleton variant="block" width={192} height={34} className="rounded-md" />
          </div>
        </div>
      </LayerCard>
    </div>
  );
}

export function JsonResponseSkeleton() {
  return (
    <LayerCard
      padding="none"
      className="overflow-hidden"
      aria-busy="true"
      aria-label="正在加载响应"
    >
      <div className="flex items-center justify-between border-b border-basalt-border/60 px-3.5 py-2.5">
        <Skeleton width={112} height={16} />
        <Skeleton variant="block" width={56} height={24} className="rounded-md" />
      </div>
      <div className="space-y-2.5 p-4">
        {JSON_LINE_WIDTHS.map((widthPct, idx) => (
          <div key={idx} className="flex items-center gap-3">
            <Skeleton width={20} height={14} className="shrink-0" />
            <Skeleton width={widthPct} height={14} />
          </div>
        ))}
      </div>
    </LayerCard>
  );
}
