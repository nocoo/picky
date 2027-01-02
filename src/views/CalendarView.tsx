import { Button, LayerCard, SegmentControl, Skeleton } from "@nocoo/basalt";
import { Banner } from "@nocoo/basalt/components/banner";
import { PageHeader } from "@nocoo/basalt/components/page-header";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@nocoo/basalt/components/select";
import {
  Aperture,
  BookOpen,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  CircleDashed,
  Clock,
  CloudSun,
  Coffee,
  Compass,
  Feather,
  Image,
  Leaf,
  MoonStar,
  RefreshCw,
  Sparkles,
  Wind,
} from "@nocoo/basalt/icons";
import { type CSSProperties, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import { PhotoFrame } from "../components/PhotoFrame.tsx";
import type { AlbumPhoto } from "../models/album.ts";
import {
  type CalendarCollageProfile,
  type CalendarDayEntry,
  type CalendarDayStatus,
  type CalendarEmptyIconId,
  type CalendarViewMode,
  WEEKDAY_LABELS,
  buildMonthGridCells,
  formatDayKey,
  formatMonthKey,
  resolveCalendarCollageLayout,
  resolveCalendarCollageProfile,
  resolveCalendarEmptyMotif,
  summarizeCalendarEntries,
} from "../models/calendar.ts";
import { useCompactViewport } from "../viewmodels/ViewportContext.tsx";
import { useCalendarOverview } from "../viewmodels/useCalendarOverview.ts";

const VIEW_MODE_OPTIONS = [
  { value: "month", label: "月" },
  { value: "year", label: "年" },
] as const;

const MONTH_NUMBERS = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] as const;

const EMPTY_CELL_PATTERN_STYLE: CSSProperties = {
  backgroundImage:
    "radial-gradient(circle, hsl(var(--basalt-muted-foreground) / 0.14) 1px, transparent 1px)",
  backgroundSize: "12px 12px",
};

const OUT_OF_MONTH_PATTERN_STYLE: CSSProperties = {
  backgroundImage:
    "repeating-linear-gradient(-45deg, transparent 0 7px, hsl(var(--basalt-border) / 0.42) 7px 8px)",
};

function EmptyDayGlyph({
  icon,
  className,
}: {
  readonly icon: CalendarEmptyIconId;
  readonly className: string;
}) {
  const props = { "aria-hidden": true as const, className, strokeWidth: 1.6 };
  switch (icon) {
    case "coffee":
      return <Coffee {...props} />;
    case "cloud-sun":
      return <CloudSun {...props} />;
    case "feather":
      return <Feather {...props} />;
    case "leaf":
      return <Leaf {...props} />;
    case "aperture":
      return <Aperture {...props} />;
    case "wind":
      return <Wind {...props} />;
    case "book-open":
      return <BookOpen {...props} />;
    case "moon-star":
      return <MoonStar {...props} />;
    case "compass":
      return <Compass {...props} />;
    case "sparkles":
      return <Sparkles {...props} />;
  }
}

function StatusCornerIcon({ status }: { readonly status: CalendarDayStatus }) {
  if (status === "done") {
    return (
      <span
        title="已整理"
        className="inline-flex size-4 items-center justify-center rounded-full bg-basalt-success-solid text-basalt-success-solid-foreground sm:size-5"
      >
        <CheckCircle2 aria-hidden="true" className="size-3 sm:size-3.5" />
      </span>
    );
  }
  if (status === "in_progress") {
    return (
      <span
        title="进行中"
        className="inline-flex size-4 items-center justify-center rounded-full bg-basalt-warning-solid text-basalt-warning-solid-foreground sm:size-5"
      >
        <Clock aria-hidden="true" className="size-3" />
      </span>
    );
  }
  return (
    <span
      title="待整理"
      className="inline-flex size-4 items-center justify-center rounded-full bg-[hsl(0_0%_0%/0.62)] text-white/95 sm:size-5"
    >
      <CircleDashed aria-hidden="true" className="size-3" />
    </span>
  );
}

function DayPhotoCollage({
  photos,
  profile,
  preferCloudOnly,
}: {
  readonly photos: readonly AlbumPhoto[];
  readonly profile: CalendarCollageProfile;
  readonly preferCloudOnly: boolean;
}) {
  const { count, layout } = resolveCalendarCollageLayout({
    availablePhotoCount: photos.length,
    profile,
  });

  if (count <= 0) return null;
  const shown = photos.slice(0, count);

  if (layout === "single") {
    const p0 = shown[0];
    if (!p0) return null;
    return (
      <div
        data-collage-layout="single"
        data-collage-count="1"
        className="pointer-events-none absolute inset-0 z-0"
      >
        <PhotoFrame
          photo={p0}
          desiredSize="thumb"
          preferCloudOnly={preferCloudOnly}
          compactPlaceholder
          className="size-full"
          imgClassName="size-full object-cover"
        />
      </div>
    );
  }

  const gridClass =
    layout === "split-x"
      ? "grid-cols-2 grid-rows-1"
      : layout === "split-y"
        ? "grid-cols-1 grid-rows-2"
        : "grid-cols-2 grid-rows-2";

  return (
    <div
      data-collage-layout={layout}
      data-collage-count={String(shown.length)}
      className={`pointer-events-none absolute inset-0 z-0 grid gap-px bg-[hsl(0_0%_0%/0.55)] ${gridClass}`}
    >
      {shown.map((photo, idx) => {
        const spanClass =
          idx === 0 && layout === "bento-left"
            ? "row-span-2"
            : idx === 0 && layout === "bento-top"
              ? "col-span-2"
              : "";
        return (
          <div key={photo.localId} className={`min-h-0 min-w-0 overflow-hidden ${spanClass}`}>
            <PhotoFrame
              photo={photo}
              desiredSize="thumb"
              preferCloudOnly={preferCloudOnly}
              compactPlaceholder
              className="size-full"
              imgClassName="size-full object-cover"
            />
          </div>
        );
      })}
    </div>
  );
}

const DEFAULT_COLLAGE_PROFILE: CalendarCollageProfile = resolveCalendarCollageProfile(0, 0);

function MonthCalendarGrid({
  year,
  month,
  todayKey,
  entries,
  loading,
}: {
  readonly year: number;
  readonly month: number;
  readonly todayKey: string;
  readonly entries: Readonly<Record<string, CalendarDayEntry>>;
  readonly loading: boolean;
}) {
  const cells = useMemo(() => buildMonthGridCells(year, month, todayKey), [month, todayKey, year]);
  const rowCount = Math.max(5, Math.ceil(cells.length / 7));
  const gridRef = useRef<HTMLDivElement | null>(null);
  const [collageProfile, setCollageProfile] =
    useState<CalendarCollageProfile>(DEFAULT_COLLAGE_PROFILE);

  useEffect(() => {
    const el = gridRef.current;
    if (!el) return;

    const measure = () => {
      if (el.clientWidth <= 0 || el.clientHeight <= 0) return;
      // Subtract 1px gap-px tracks so threshold checks use exact rendered cell width & height.
      const cellW = Math.max(0, (el.clientWidth - 6) / 7);
      const cellH = Math.max(0, (el.clientHeight - (rowCount - 1)) / rowCount);
      if (cellW <= 0 || cellH <= 0) return;
      const next = resolveCalendarCollageProfile(cellW, cellH);
      setCollageProfile((prev) =>
        prev.cap === next.cap &&
        prev.splitLayout === next.splitLayout &&
        prev.bentoLayout === next.bentoLayout
          ? prev
          : next,
      );
    };

    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [rowCount]);

  return (
    <LayerCard padding="none" className="flex grow shrink-0 basis-auto flex-col">
      <div className="grid shrink-0 grid-cols-7 border-b border-basalt-border/70 bg-basalt-muted/30">
        {WEEKDAY_LABELS.map((label) => (
          <div
            key={label}
            className="min-w-0 py-1 text-center text-basalt-xs font-medium text-basalt-muted-foreground sm:py-2"
          >
            周{label}
          </div>
        ))}
      </div>

      <div
        ref={gridRef}
        data-calendar-month-grid="true"
        data-calendar-rows={String(rowCount)}
        style={{ gridTemplateRows: `repeat(${rowCount}, minmax(76px, 1fr))` }}
        className="grid grow shrink-0 basis-auto grid-cols-7 gap-px bg-basalt-border/50"
      >
        {cells.map((cell) => {
          const entry = cell.inCurrentMonth ? entries[cell.dayKey] : undefined;
          const hasPhotos = Boolean(entry && entry.photoCount > 0);

          if (!cell.inCurrentMonth) {
            return (
              <div
                key={cell.dayKey}
                data-calendar-filler="out-of-month"
                style={OUT_OF_MONTH_PATTERN_STYLE}
                className="min-h-0 min-w-0 bg-basalt-background/85 p-1 sm:p-2"
              >
                <span className="font-mono text-basalt-xs tabular-nums text-basalt-muted-foreground/35">
                  {cell.dayNumber}
                </span>
              </div>
            );
          }

          if (loading && !hasPhotos) {
            return (
              <div
                key={cell.dayKey}
                data-calendar-day-skeleton="true"
                className="relative min-h-0 min-w-0 overflow-hidden bg-basalt-card"
              >
                <Skeleton
                  variant="block"
                  width="100%"
                  height="100%"
                  className="size-full rounded-none"
                />
                <span
                  className={
                    cell.isToday
                      ? "pointer-events-none absolute top-1 left-1 z-10 inline-flex size-6 items-center justify-center rounded-full bg-basalt-primary font-mono text-basalt-xs font-bold tabular-nums text-basalt-primary-foreground md:top-2 md:left-2"
                      : "pointer-events-none absolute top-1 left-1 z-10 inline-flex h-5 min-w-5 items-center justify-center rounded-basalt-sm bg-basalt-background/80 px-1 font-mono text-basalt-xs font-medium tabular-nums text-basalt-muted-foreground/80 md:top-2 md:left-2"
                  }
                >
                  {cell.dayNumber}
                </span>
              </div>
            );
          }

          if (!hasPhotos || !entry) {
            const motif = resolveCalendarEmptyMotif(cell.dayKey, todayKey);
            const isFuture = motif.kind === "future";
            const roomy = collageProfile.cap >= 3;
            return (
              <div
                key={cell.dayKey}
                data-empty-day-state={motif.kind}
                data-empty-day-icon={motif.icon}
                style={EMPTY_CELL_PATTERN_STYLE}
                className={`relative flex min-h-0 min-w-0 flex-col overflow-hidden p-1 md:p-2 ${
                  isFuture ? "bg-basalt-muted/35" : "bg-basalt-muted/55"
                }`}
              >
                <div className="relative z-10 flex items-start justify-between">
                  <span
                    className={
                      cell.isToday
                        ? "inline-flex size-6 items-center justify-center rounded-full bg-basalt-primary font-mono text-basalt-xs font-bold tabular-nums text-basalt-primary-foreground"
                        : "inline-flex h-5 min-w-5 items-center justify-center rounded-basalt-sm bg-basalt-background/75 px-1 font-mono text-basalt-xs font-medium tabular-nums text-basalt-muted-foreground/80"
                    }
                  >
                    {cell.dayNumber}
                  </span>
                </div>

                <div
                  aria-hidden="true"
                  className={
                    roomy
                      ? "pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-1 select-none"
                      : "pointer-events-none flex flex-1 items-center justify-center select-none"
                  }
                >
                  <span
                    className={`inline-flex items-center justify-center rounded-full border border-dashed ${
                      roomy ? "size-9" : "size-7"
                    } ${
                      cell.isToday
                        ? "border-basalt-primary/40 bg-basalt-primary/5 text-basalt-primary/70"
                        : isFuture
                          ? "border-basalt-border/65 bg-basalt-background/50 text-basalt-muted-foreground/45"
                          : "border-basalt-border/90 bg-basalt-background/75 text-basalt-muted-foreground/65"
                    }`}
                  >
                    <EmptyDayGlyph icon={motif.icon} className={roomy ? "size-4" : "size-3.5"} />
                  </span>
                  {roomy ? (
                    <span
                      className={`text-basalt-xs font-medium tracking-wide ${
                        cell.isToday
                          ? "text-basalt-primary/75"
                          : isFuture
                            ? "text-basalt-muted-foreground/45"
                            : "text-basalt-muted-foreground/60"
                      }`}
                    >
                      {cell.isToday ? "今日留白" : motif.label}
                    </span>
                  ) : null}
                </div>
              </div>
            );
          }

          const statusLabel =
            entry.status === "done"
              ? "已整理"
              : entry.status === "in_progress"
                ? "进行中"
                : "待整理";
          const collagePhotos =
            entry.previewPhotos.length > 0
              ? entry.previewPhotos
              : entry.coverPhoto
                ? [entry.coverPhoto]
                : [];

          return (
            <Link
              key={cell.dayKey}
              to={`/photos?day=${encodeURIComponent(cell.dayKey)}`}
              aria-label={`${cell.dayKey} · ${entry.photoCount} 张 · ${statusLabel}`}
              className="group relative block min-h-0 min-w-0 overflow-hidden bg-basalt-muted/40 hover:ring-2 hover:ring-inset hover:ring-basalt-primary focus-visible:z-10 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-basalt-ring"
            >
              <DayPhotoCollage
                photos={collagePhotos}
                profile={collageProfile}
                preferCloudOnly={entry.previewSource === "cloud"}
              />

              <div
                aria-hidden="true"
                className="pointer-events-none absolute inset-0 z-[1] bg-gradient-to-b from-black/50 via-transparent to-black/70"
              />

              <div className="relative z-10 flex h-full flex-col justify-between p-1 md:p-2">
                <div className="flex items-start justify-between gap-1">
                  <span
                    className={
                      cell.isToday
                        ? "inline-flex size-5 items-center justify-center rounded-full bg-basalt-primary font-mono text-basalt-xs font-bold tabular-nums text-basalt-primary-foreground sm:size-6"
                        : "inline-flex h-5 min-w-5 items-center justify-center rounded-basalt-sm bg-[hsl(0_0%_0%/0.65)] px-1 font-mono text-basalt-xs font-semibold tabular-nums text-white"
                    }
                  >
                    {cell.dayNumber}
                  </span>
                  <StatusCornerIcon status={entry.status} />
                </div>

                <div className="space-y-1">
                  {entry.storyTitle ? (
                    <p className="hidden truncate text-basalt-xs font-medium text-white drop-shadow-sm md:block">
                      {entry.storyTitle}
                    </p>
                  ) : null}
                  <div className="flex items-center gap-1 font-mono text-basalt-xs font-medium tabular-nums text-white/95 drop-shadow-sm">
                    <Image aria-hidden="true" className="size-3 shrink-0" />
                    <span>{entry.photoCount}</span>
                  </div>
                </div>
              </div>
            </Link>
          );
        })}
      </div>
    </LayerCard>
  );
}

function YearCalendarGrid({
  year,
  todayKey,
  entries,
  loading,
  onSelectMonth,
}: {
  readonly year: number;
  readonly todayKey: string;
  readonly entries: Readonly<Record<string, CalendarDayEntry>>;
  readonly loading: boolean;
  readonly onSelectMonth: (month: number) => void;
}) {
  return (
    <div className="grid flex-1 auto-rows-fr grid-cols-1 gap-basalt-layout sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4">
      {MONTH_NUMBERS.map((m) => {
        const monthPrefix = `${formatMonthKey(year, m)}-`;
        const cells = buildMonthGridCells(year, m, todayKey);
        const monthStats = summarizeCalendarEntries(entries, monthPrefix);
        const monthCovers = Object.values(entries)
          .filter((e) => e.dayKey.startsWith(monthPrefix) && e.coverPhoto !== null)
          .sort((a, b) => b.dayKey.localeCompare(a.dayKey))
          .slice(0, 4);

        const stripColsClass =
          monthCovers.length === 1
            ? "grid-cols-1"
            : monthCovers.length === 2
              ? "grid-cols-2"
              : monthCovers.length === 3
                ? "grid-cols-3"
                : "grid-cols-4";

        return (
          <LayerCard key={m} className="flex flex-col">
            <LayerCard.Body className="flex flex-1 flex-col space-y-basalt-space-lg">
              <div className="flex items-center justify-between gap-2">
                <Button
                  size="sm"
                  variant="ghost"
                  bleed="start"
                  onClick={() => onSelectMonth(m)}
                  className="font-basalt-display font-semibold"
                >
                  {m} 月
                </Button>
                <div className="flex items-center gap-2 font-mono text-basalt-xs tabular-nums text-basalt-muted-foreground">
                  {monthStats.activeDays > 0 ? (
                    <>
                      <span className="inline-flex items-center gap-1 text-basalt-success">
                        <CheckCircle2 aria-hidden="true" className="size-3" />
                        {monthStats.doneDays}/{monthStats.activeDays}
                      </span>
                      <span className="inline-flex items-center gap-1">
                        <Image aria-hidden="true" className="size-3" />
                        {monthStats.totalPhotos}
                      </span>
                    </>
                  ) : (
                    <span>—</span>
                  )}
                </div>
              </div>

              {loading && monthCovers.length === 0 ? (
                <div className="grid h-16 grid-cols-4 gap-1 overflow-hidden rounded-basalt-sm">
                  <Skeleton
                    variant="block"
                    width="100%"
                    height="100%"
                    className="rounded-basalt-sm"
                  />
                  <Skeleton
                    variant="block"
                    width="100%"
                    height="100%"
                    className="rounded-basalt-sm"
                  />
                  <Skeleton
                    variant="block"
                    width="100%"
                    height="100%"
                    className="rounded-basalt-sm"
                  />
                  <Skeleton
                    variant="block"
                    width="100%"
                    height="100%"
                    className="rounded-basalt-sm"
                  />
                </div>
              ) : monthCovers.length > 0 ? (
                <div
                  className={`grid h-16 gap-1 overflow-hidden rounded-basalt-sm ${stripColsClass}`}
                >
                  {monthCovers.map((item) => (
                    <Link
                      key={item.dayKey}
                      to={`/photos?day=${encodeURIComponent(item.dayKey)}`}
                      aria-label={`${item.dayKey} · ${item.photoCount} 张`}
                      className="relative h-full min-w-0 overflow-hidden rounded-basalt-sm bg-basalt-muted/40"
                    >
                      {item.coverPhoto ? (
                        <PhotoFrame
                          photo={item.coverPhoto}
                          desiredSize="thumb"
                          preferCloudOnly={item.previewSource === "cloud"}
                          compactPlaceholder
                          className="size-full"
                          imgClassName="size-full object-cover"
                        />
                      ) : null}
                    </Link>
                  ))}
                </div>
              ) : (
                (() => {
                  const monthMotif = resolveCalendarEmptyMotif(formatDayKey(year, m, 1), todayKey);
                  const isFutureMonth = monthMotif.kind === "future";
                  return (
                    <div
                      aria-hidden="true"
                      data-year-empty-month={String(m)}
                      style={EMPTY_CELL_PATTERN_STYLE}
                      className={`flex h-16 items-center justify-center gap-2 rounded-basalt-sm border border-dashed select-none ${
                        isFutureMonth
                          ? "border-basalt-border/60 bg-basalt-muted/30 text-basalt-muted-foreground/45"
                          : "border-basalt-border/75 bg-basalt-muted/45 text-basalt-muted-foreground/60"
                      }`}
                    >
                      <span className="inline-flex size-7 items-center justify-center rounded-full border border-dashed border-basalt-border/80 bg-basalt-background/70">
                        <EmptyDayGlyph icon={monthMotif.icon} className="size-3.5" />
                      </span>
                      <span className="text-basalt-xs font-medium tracking-wide">
                        {isFutureMonth ? "尚未到来" : "本月留白"}
                      </span>
                    </div>
                  );
                })()
              )}

              <div className="mt-auto space-y-1">
                <div className="grid grid-cols-7 gap-1 text-center text-basalt-xs text-basalt-muted-foreground/70">
                  {WEEKDAY_LABELS.map((w) => (
                    <span key={w} className="min-w-0">
                      {w}
                    </span>
                  ))}
                </div>
                <div className="grid grid-cols-7 gap-1">
                  {cells.map((cell) => {
                    if (!cell.inCurrentMonth) {
                      return <span key={cell.dayKey} className="h-6 min-w-0" />;
                    }
                    const entry = entries[cell.dayKey];
                    if (!entry || entry.photoCount <= 0) {
                      return (
                        <span
                          key={cell.dayKey}
                          className={
                            cell.isToday
                              ? "flex h-6 min-w-0 items-center justify-center rounded-basalt-sm ring-1 ring-basalt-primary font-mono text-basalt-xs tabular-nums text-basalt-primary"
                              : "flex h-6 min-w-0 items-center justify-center font-mono text-basalt-xs tabular-nums text-basalt-muted-foreground/45"
                          }
                        >
                          {cell.dayNumber}
                        </span>
                      );
                    }
                    const toneCls =
                      entry.status === "done"
                        ? "bg-basalt-success/20 text-basalt-success font-semibold hover:bg-basalt-success/30"
                        : entry.status === "in_progress"
                          ? "bg-basalt-warning/25 text-basalt-warning font-semibold hover:bg-basalt-warning/35"
                          : "bg-basalt-primary/15 text-basalt-foreground font-medium hover:bg-basalt-primary/25";
                    const statusLabel =
                      entry.status === "done"
                        ? "已整理"
                        : entry.status === "in_progress"
                          ? "进行中"
                          : "待整理";
                    return (
                      <Link
                        key={cell.dayKey}
                        to={`/photos?day=${encodeURIComponent(cell.dayKey)}`}
                        title={`${cell.dayKey} · ${entry.photoCount} 张 · ${statusLabel}`}
                        aria-label={`${cell.dayKey} · ${entry.photoCount} 张 · ${statusLabel}`}
                        className={`flex h-6 min-w-0 items-center justify-center rounded-basalt-sm font-mono text-basalt-xs tabular-nums transition-colors ${toneCls} ${
                          cell.isToday ? "ring-1 ring-basalt-primary" : ""
                        }`}
                      >
                        {cell.dayNumber}
                      </Link>
                    );
                  })}
                </div>
              </div>
            </LayerCard.Body>
          </LayerCard>
        );
      })}
    </div>
  );
}

export function CalendarView() {
  const compact = useCompactViewport();
  const cal = useCalendarOverview();

  const headerActions = (
    <div className="flex flex-wrap items-center gap-basalt-space-lg">
      <SegmentControl
        appearance="surface"
        aria-label="日历视图切换"
        value={cal.mode}
        onValueChange={(v) => cal.setMode(v as CalendarViewMode)}
        options={VIEW_MODE_OPTIONS}
      />
      <Button size="sm" variant="secondary" onClick={cal.goToday}>
        今天
      </Button>
      <Button size="icon-sm" variant="secondary" aria-label="刷新日历" onClick={cal.refresh}>
        <RefreshCw aria-hidden="true" className="size-3.5" />
      </Button>
    </div>
  );

  return (
    <div
      className={
        cal.mode === "month"
          ? "flex grow shrink-0 basis-auto flex-col gap-basalt-space-lg"
          : "flex shrink-0 flex-col gap-basalt-layout"
      }
    >
      {!compact ? (
        <div className="shrink-0">
          <PageHeader title="照片日历" actions={headerActions} />
        </div>
      ) : (
        <div className="flex shrink-0 items-center justify-end">{headerActions}</div>
      )}

      <LayerCard
        padding="sm"
        className="flex shrink-0 flex-wrap items-center justify-between gap-basalt-space-lg"
      >
        <div className="flex flex-wrap items-center gap-basalt-space-lg">
          <Button
            size="icon-sm"
            variant="outline"
            disabled={!cal.canGoPrev}
            aria-label={cal.mode === "month" ? "上个月" : "上一年"}
            onClick={cal.goPrev}
          >
            <ChevronLeft aria-hidden="true" className="size-4" />
          </Button>

          <Select value={String(cal.year)} onValueChange={(val) => cal.setYear(Number(val))}>
            <SelectTrigger size="sm" aria-label="选择年份" className="w-28 font-mono tabular-nums">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {cal.availableYears.map((y) => (
                <SelectItem key={y} value={String(y)} className="font-mono tabular-nums">
                  {y} 年
                </SelectItem>
              ))}
            </SelectContent>
          </Select>

          {cal.mode === "month" ? (
            <Select value={String(cal.month)} onValueChange={(val) => cal.setMonth(Number(val))}>
              <SelectTrigger
                size="sm"
                aria-label="选择月份"
                className="w-24 font-mono tabular-nums"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {MONTH_NUMBERS.map((m) => (
                  <SelectItem key={m} value={String(m)} className="font-mono tabular-nums">
                    {m} 月
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          ) : null}

          <Button
            size="icon-sm"
            variant="outline"
            disabled={!cal.canGoNext}
            aria-label={cal.mode === "month" ? "下个月" : "下一年"}
            onClick={cal.goNext}
          >
            <ChevronRight aria-hidden="true" className="size-4" />
          </Button>
        </div>

        <div className="flex flex-wrap items-center gap-basalt-layout-sm text-basalt-xs text-basalt-muted-foreground">
          <span className="inline-flex items-center gap-1 tabular-nums">
            <CheckCircle2 aria-hidden="true" className="size-3.5 text-basalt-success" />
            已整理 {cal.stats.doneDays}
          </span>
          <span className="inline-flex items-center gap-1 tabular-nums">
            <Clock aria-hidden="true" className="size-3.5 text-basalt-warning" />
            进行中 {cal.stats.inProgressDays}
          </span>
          <span className="inline-flex items-center gap-1 tabular-nums">
            <CircleDashed aria-hidden="true" className="size-3.5" />
            待整理 {cal.stats.unstartedDays}
          </span>
          <span className="inline-flex items-center gap-1 font-mono tabular-nums text-basalt-foreground">
            <Image aria-hidden="true" className="size-3.5 text-basalt-muted-foreground" />
            {cal.stats.totalPhotos.toLocaleString()}
          </span>
        </div>
      </LayerCard>

      {cal.error ? (
        <div className="shrink-0">
          <Banner
            tone="warning"
            size="sm"
            title={cal.error}
            action={<Banner.Action onClick={cal.refresh}>重试</Banner.Action>}
          />
        </div>
      ) : null}

      {cal.mode === "month" ? (
        <MonthCalendarGrid
          year={cal.year}
          month={cal.month}
          todayKey={cal.todayKey}
          entries={cal.entries}
          loading={cal.loading}
        />
      ) : (
        <YearCalendarGrid
          year={cal.year}
          todayKey={cal.todayKey}
          entries={cal.entries}
          loading={cal.loading}
          onSelectMonth={(m) => cal.openMonth(cal.year, m)}
        />
      )}
    </div>
  );
}
