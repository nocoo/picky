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
          <div className="space-y-basalt-space-sm p-basalt-card-sm">
            <div className="flex items-center justify-between gap-basalt-space-md">
              <Skeleton width={48} height={12} />
              <Skeleton width={32} height={12} />
            </div>
            <Skeleton width="84%" height={12} />
            <Skeleton width="62%" height={12} />
          </div>
          {withFooter ? (
            <LayerCard.Footer className="block">
              {footerMode === "single" ? (
                <Skeleton variant="block" width="100%" height={28} className="rounded-basalt-sm" />
              ) : footerMode === "readonly" ? (
                <div className="flex items-center justify-between gap-basalt-space-md py-basalt-space-sm">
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
            <div className="min-w-0 flex-1 space-y-basalt-space-lg">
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
        <LayerCard>
          <Skeleton
            variant="block"
            width="100%"
            height="auto"
            className="rounded-none"
            style={{ aspectRatio: String(item.ratio) }}
          />
          <LayerCard.Body className="space-y-basalt-space-lg">
            <div className="flex items-center justify-between gap-basalt-space-md">
              <Skeleton width="66%" height={18} />
              <Skeleton width={52} height={18} className="shrink-0 rounded-basalt-full" />
            </div>
            <Skeleton width="52%" height={14} />
            <div className="space-y-basalt-space-md">
              <Skeleton width="100%" height={14} />
              <Skeleton width="84%" height={14} />
            </div>
            <div className="flex items-center gap-basalt-space-sm">
              <Skeleton width={48} height={18} className="rounded-basalt-full" />
              <Skeleton width={52} height={18} className="rounded-basalt-full" />
            </div>
          </LayerCard.Body>
          <LayerCard.Footer className="justify-between gap-basalt-space-md">
            <Skeleton width={44} height={14} />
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
          <div className="flex shrink-0 flex-col items-start gap-basalt-space-lg lg:items-end">
            <Skeleton width={208} height={14} />
            <Skeleton variant="block" width={240} height={34} className="rounded-basalt-md" />
          </div>
        </LayerCard.Body>
        <LayerCard.Well className="space-y-basalt-space-lg">
          <Skeleton width="100%" height={14} />
          <Skeleton width="92%" height={14} />
          <Skeleton width="74%" height={14} />
        </LayerCard.Well>
        <LayerCard.Footer className="justify-between gap-basalt-layout-sm">
          <div className="flex items-center gap-basalt-space-md">
            <Skeleton width={64} height={20} className="rounded-basalt-full" />
            <Skeleton width={56} height={20} className="rounded-basalt-full" />
            <Skeleton width={56} height={20} className="rounded-basalt-full" />
          </div>
          <Skeleton variant="block" width={144} height={28} className="rounded-basalt-sm" />
        </LayerCard.Footer>
      </LayerCard>

      <div className="space-y-basalt-layout">
        <div className="flex items-center justify-between gap-basalt-space-lg">
          <Skeleton width={192} height={22} />
          <Skeleton width={96} height={14} />
        </div>
        <LayerCard padding="sm" className="space-y-basalt-space-md">
          <Skeleton width="66%" height={14} />
          <Skeleton width="44%" height={12} />
        </LayerCard>
        <MasonryPhotoSkeletonGrid count={6} />
      </div>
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
              <div className="min-w-0 flex-1 space-y-basalt-space-md">
                <div className="flex items-center justify-between gap-basalt-space-lg">
                  <Skeleton width={96} height={20} />
                  <Skeleton
                    variant="block"
                    width={80}
                    height={28}
                    className="shrink-0 rounded-basalt-sm"
                  />
                </div>
                <div className="flex flex-wrap gap-basalt-space-md">
                  <Skeleton width={76} height={20} className="rounded-basalt-full" />
                  <Skeleton width={76} height={20} className="rounded-basalt-full" />
                  <Skeleton width={64} height={20} className="rounded-basalt-full" />
                </div>
                <Skeleton width={144} height={14} />
              </div>
            </div>
            <div className="grid grid-cols-4 gap-basalt-space-md">
              {Array.from({ length: 4 }).map((__, photoIdx) => (
                <Skeleton
                  key={photoIdx}
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-basalt-sm"
                  style={{ aspectRatio: "1" }}
                />
              ))}
            </div>
          </LayerCard.Body>
        </LayerCard>
      ))}
    </div>
  );
}

export function CurationDarkroomSkeleton() {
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
        <div className="h-[380px] w-full md:h-[460px]">
          <Skeleton variant="block" width="100%" height="100%" className="rounded-none" />
        </div>
        <LayerCard.Body className="border-t border-basalt-border">
          <div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-basalt-space-lg">
            {Array.from({ length: 6 }).map((_, idx) => (
              <div
                key={idx}
                className="overflow-hidden rounded-basalt-sm border-2 border-basalt-border"
              >
                <Skeleton
                  variant="block"
                  width="100%"
                  height="auto"
                  className="rounded-none"
                  style={{ aspectRatio: "4 / 3" }}
                />
                <div className="flex items-center justify-between gap-basalt-space-sm px-basalt-space-lg py-basalt-space-md">
                  <Skeleton width={38} height={14} />
                  <Skeleton variant="block" width={48} height={28} className="rounded-basalt-sm" />
                </div>
              </div>
            ))}
          </div>
        </LayerCard.Body>
        <LayerCard.Footer className="justify-between gap-basalt-layout-sm">
          <div className="flex items-center gap-basalt-space-md">
            <Skeleton variant="block" width={64} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={76} height={28} className="rounded-basalt-sm" />
            <Skeleton variant="block" width={104} height={28} className="rounded-basalt-sm" />
          </div>
          <Skeleton variant="block" width={192} height={34} className="rounded-basalt-md" />
        </LayerCard.Footer>
      </LayerCard>
    </div>
  );
}

export function JsonResponseSkeleton() {
  return (
    <LayerCard aria-busy="true" aria-label="正在加载响应">
      <LayerCard.Header divided className="py-basalt-panel-y">
        <Skeleton width={112} height={20} />
        <Skeleton
          variant="block"
          width={56}
          height={28}
          className="-my-basalt-space-sm rounded-basalt-sm"
        />
      </LayerCard.Header>
      <LayerCard.Body className="space-y-basalt-space-lg">
        {JSON_LINE_WIDTHS.map((widthPct, idx) => (
          <div key={idx} className="flex items-center gap-basalt-layout-sm">
            <Skeleton width={20} height={14} className="shrink-0" />
            <Skeleton width={widthPct} height={14} />
          </div>
        ))}
      </LayerCard.Body>
    </LayerCard>
  );
}
