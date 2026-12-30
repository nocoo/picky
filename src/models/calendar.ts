import type { AlbumPhoto, DaySummary, SyncPolicy } from "./album.ts";
import type { BridgeDayCalendarItem } from "./organize.ts";

export type CalendarViewMode = "month" | "year";
export type CalendarDayStatus = "done" | "in_progress" | "unstarted" | "empty";
export type CalendarCollageLayout =
  "single" | "split-x" | "split-y" | "bento-left" | "bento-top" | "grid-2x2";

export type CalendarEmptyIconId =
  | "coffee"
  | "cloud-sun"
  | "feather"
  | "leaf"
  | "aperture"
  | "wind"
  | "book-open"
  | "moon-star"
  | "compass"
  | "sparkles";

export interface CalendarEmptyMotif {
  readonly icon: CalendarEmptyIconId;
  readonly label: string;
  readonly kind: "empty" | "future";
}

export interface CalendarCollageProfile {
  readonly cap: 1 | 2 | 3 | 4;
  readonly splitLayout: "split-x" | "split-y";
  readonly bentoLayout: "bento-left" | "bento-top";
}

export interface CalendarDayEntry {
  readonly dayKey: string;
  readonly photoCount: number;
  readonly coverPhoto: AlbumPhoto | null;
  readonly previewPhotos: readonly AlbumPhoto[];
  readonly previewSource: "bridge" | "cloud";
  readonly status: CalendarDayStatus;
  readonly storyTitle: string | null;
  readonly syncPolicy: SyncPolicy | null;
  readonly pendingCurationCount: number;
}

export interface CloudCalendarResponse {
  readonly scope: "month" | "year";
  readonly year: number;
  readonly month: string | null;
  readonly availableYears: readonly number[];
  readonly days: readonly DaySummary[];
}

export interface CalendarGridCell {
  readonly dayKey: string;
  readonly dayNumber: number;
  readonly inCurrentMonth: boolean;
  readonly isToday: boolean;
}

export interface CalendarStatsSummary {
  readonly totalPhotos: number;
  readonly activeDays: number;
  readonly doneDays: number;
  readonly inProgressDays: number;
  readonly unstartedDays: number;
}

const MONTH_KEY_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const YEAR_KEY_RE = /^\d{4}$/;
const DAY_KEY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export const MIN_CALENDAR_YEAR = 1900;
export const MAX_CALENDAR_YEAR = 2200;
export const WEEKDAY_LABELS = ["一", "二", "三", "四", "五", "六", "日"] as const;

export function isValidDayKeyString(raw: string | null | undefined): raw is string {
  if (!raw) return false;
  const m = DAY_KEY_RE.exec(raw);
  if (!m) return false;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (y < MIN_CALENDAR_YEAR || y > MAX_CALENDAR_YEAR) return false;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  return dt.getUTCFullYear() === y && dt.getUTCMonth() + 1 === mo && dt.getUTCDate() === d;
}

export function formatMonthKey(year: number, month: number): string {
  return `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}`;
}

export function formatDayKey(year: number, month: number, day: number): string {
  return `${formatMonthKey(year, month)}-${String(day).padStart(2, "0")}`;
}

export function parseMonthKey(
  raw: string | null | undefined,
): { year: number; month: number } | null {
  if (!raw) return null;
  const m = MONTH_KEY_RE.exec(raw.trim());
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  if (year < 1900 || year > 2200 || month < 1 || month > 12) return null;
  return { year, month };
}

export function parseYearNumber(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!YEAR_KEY_RE.test(trimmed)) return null;
  const year = Number(trimmed);
  if (year < 1900 || year > 2200) return null;
  return year;
}

export function getTodayParts(now: Date = new Date()): {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly dayKey: string;
} {
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  const day = now.getDate();
  return { year, month, day, dayKey: formatDayKey(year, month, day) };
}

export function stepMonth(
  year: number,
  month: number,
  delta: number,
): { year: number; month: number } {
  const zeroBased = year * 12 + (month - 1) + delta;
  const nextYear = Math.floor(zeroBased / 12);
  const nextMonth = ((zeroBased % 12) + 12) % 12;
  return { year: nextYear, month: nextMonth + 1 };
}

/**
 * Builds a Monday-first 7-column calendar matrix (35 or 42 cells) for a given (year, month).
 */
export function buildMonthGridCells(
  year: number,
  month: number,
  todayKey: string = getTodayParts().dayKey,
): readonly CalendarGridCell[] {
  const firstDay = new Date(year, month - 1, 1);
  // JS getDay(): 0=Sun..6=Sat -> Monday-first index: 0=Mon..6=Sun
  const leadingEmpty = (firstDay.getDay() + 6) % 7;
  const daysInMonth = new Date(year, month, 0).getDate();
  const prevMonthInfo = stepMonth(year, month, -1);
  const daysInPrevMonth = new Date(prevMonthInfo.year, prevMonthInfo.month, 0).getDate();
  const nextMonthInfo = stepMonth(year, month, 1);

  const totalCells = leadingEmpty + daysInMonth <= 35 ? 35 : 42;
  const cells: CalendarGridCell[] = [];

  for (let i = 0; i < totalCells; i += 1) {
    if (i < leadingEmpty) {
      const dayNumber = daysInPrevMonth - leadingEmpty + 1 + i;
      const dayKey = formatDayKey(prevMonthInfo.year, prevMonthInfo.month, dayNumber);
      cells.push({
        dayKey,
        dayNumber,
        inCurrentMonth: false,
        isToday: dayKey === todayKey,
      });
    } else if (i < leadingEmpty + daysInMonth) {
      const dayNumber = i - leadingEmpty + 1;
      const dayKey = formatDayKey(year, month, dayNumber);
      cells.push({
        dayKey,
        dayNumber,
        inCurrentMonth: true,
        isToday: dayKey === todayKey,
      });
    } else {
      const dayNumber = i - (leadingEmpty + daysInMonth) + 1;
      const dayKey = formatDayKey(nextMonthInfo.year, nextMonthInfo.month, dayNumber);
      cells.push({
        dayKey,
        dayNumber,
        inCurrentMonth: false,
        isToday: dayKey === todayKey,
      });
    }
  }
  return cells;
}

function buildBridgePhotoStub(localId: string, dayKey: string, latestTs: number): AlbumPhoto {
  return {
    localId,
    filename: dayKey,
    uti: null,
    origBytes: null,
    creationTs: latestTs,
    captureTzOffset: -new Date(latestTs * 1000).getTimezoneOffset() * 60,
    dayKey,
    monthDay: dayKey.slice(5),
    pixelWidth: 4,
    pixelHeight: 3,
    isLivePhoto: false,
    isScreenshot: false,
    isFavorite: false,
    adjustmentsState: 0,
    burstId: null,
    canDelete: true,
    lat: null,
    lng: null,
    placeLabel: null,
    cloudSyncTier: "none",
    r2ThumbKey: null,
    r2PreviewKey: null,
    assetStatus: "active",
    effectiveCategory: null,
    blurProb: null,
    pflawProb: null,
    qualScore: null,
    captionZh: null,
    sceneTags: [],
    captionModel: null,
    aestheticsScore: null,
    faceCount: 0,
    maxFaceQuality: null,
    ocrText: null,
    decision: "pending",
    decidedBy: null,
  };
}

export function buildBridgeCoverPhoto(item: BridgeDayCalendarItem): AlbumPhoto {
  return buildBridgePhotoStub(item.coverLocalId, item.dayKey, item.latestTs);
}

export function buildBridgePreviewPhotos(item: BridgeDayCalendarItem): readonly AlbumPhoto[] {
  const rawIds =
    Array.isArray(item.previewLocalIds) && item.previewLocalIds.length > 0
      ? item.previewLocalIds
      : [item.coverLocalId];
  const seen = new Set<string>();
  const out: AlbumPhoto[] = [];
  for (const id of rawIds) {
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(buildBridgePhotoStub(id, item.dayKey, item.latestTs));
    if (out.length >= 4) break;
  }
  if (out.length === 0 && item.coverLocalId) {
    out.push(buildBridgeCoverPhoto(item));
  }
  return out;
}

/**
 * Determines the maximum readable collage photo count for a calendar day cell given its
 * measured width & height so small screens stay crisp while larger displays showcase 1-4 photos.
 */
export function resolveCalendarCollageCap(cellWidth: number, cellHeight: number): 1 | 2 | 3 | 4 {
  if (
    !Number.isFinite(cellWidth) ||
    !Number.isFinite(cellHeight) ||
    cellWidth <= 0 ||
    cellHeight <= 0
  ) {
    return 4;
  }
  if (cellWidth < 88 || cellHeight < 70) return 1;
  if (cellWidth < 116 || cellHeight < 86) return 2;
  if (cellWidth < 134 || cellHeight < 98) return 3;
  return 4;
}

export function resolveCalendarCollageProfile(
  cellWidth: number,
  cellHeight: number,
): CalendarCollageProfile {
  const cap = resolveCalendarCollageCap(cellWidth, cellHeight);
  const aspect =
    Number.isFinite(cellWidth) && Number.isFinite(cellHeight) && cellWidth > 0 && cellHeight > 0
      ? cellWidth / cellHeight
      : 1.25;
  return {
    cap,
    splitLayout: aspect >= 0.9 ? "split-x" : "split-y",
    bentoLayout: aspect >= 1.05 ? "bento-left" : "bento-top",
  };
}

/**
 * Picks both the displayed photo count (1..4) and the aspect-matched collage layout based on
 * how many photos the day has and either raw cell dimensions or a precomputed discrete profile.
 */
export function resolveCalendarCollageLayout(params: {
  readonly availablePhotoCount: number;
  readonly cellWidth?: number;
  readonly cellHeight?: number;
  readonly profile?: CalendarCollageProfile;
}): { readonly count: number; readonly layout: CalendarCollageLayout } {
  const { availablePhotoCount, cellWidth = 0, cellHeight = 0, profile } = params;
  if (availablePhotoCount <= 0) {
    return { count: 0, layout: "single" };
  }
  const resolved = profile ?? resolveCalendarCollageProfile(cellWidth, cellHeight);
  const count = Math.min(4, Math.min(availablePhotoCount, resolved.cap));

  if (count <= 1) return { count: 1, layout: "single" };
  if (count === 2) return { count: 2, layout: resolved.splitLayout };
  if (count === 3) return { count: 3, layout: resolved.bentoLayout };
  return { count: 4, layout: "grid-2x2" };
}

export function resolveCalendarDayStatus(
  photoCount: number,
  cloudDay: DaySummary | undefined,
): CalendarDayStatus {
  if (photoCount <= 0) return "empty";
  if (cloudDay?.triageStatus === "done") return "done";
  if (cloudDay && (cloudDay.triageStatus === "in_progress" || Boolean(cloudDay.storyBody))) {
    return "in_progress";
  }
  return "unstarted";
}

export function mergeCalendarDayEntries(
  bridgeItems: readonly BridgeDayCalendarItem[],
  cloudDays: readonly DaySummary[],
  preferBridgeCover: boolean,
): Readonly<Record<string, CalendarDayEntry>> {
  const bridgeByKey = new Map<string, BridgeDayCalendarItem>();
  for (const item of bridgeItems) {
    bridgeByKey.set(item.dayKey, item);
  }
  const cloudByKey = new Map<string, DaySummary>();
  for (const day of cloudDays) {
    cloudByKey.set(day.dayKey, day);
  }

  const allKeys = new Set<string>([...bridgeByKey.keys(), ...cloudByKey.keys()]);
  const merged: Record<string, CalendarDayEntry> = {};

  for (const dayKey of allKeys) {
    const b = bridgeByKey.get(dayKey);
    const c = cloudByKey.get(dayKey);
    const photoCount =
      preferBridgeCover && b ? b.photoCount : Math.max(b?.photoCount ?? 0, c?.photoCount ?? 0);
    if (photoCount <= 0) continue;

    const cloudPreviews: readonly AlbumPhoto[] = (c?.highlights ?? []).slice(0, 4);
    const bridgePreviews: readonly AlbumPhoto[] = b ? buildBridgePreviewPhotos(b) : [];

    // Enrich Bridge preview stubs with any matching cloud R2 fallback keys when available.
    const cloudById = new Map<string, AlbumPhoto>(cloudPreviews.map((p) => [p.localId, p]));
    const enrichedBridgePreviews = bridgePreviews.map(
      (stub) => cloudById.get(stub.localId) ?? stub,
    );

    const useBridge = preferBridgeCover
      ? enrichedBridgePreviews.length > 0
      : cloudPreviews.length === 0 && enrichedBridgePreviews.length > 0;
    const previewPhotos = useBridge ? enrichedBridgePreviews : cloudPreviews;
    const previewSource: "bridge" | "cloud" = useBridge ? "bridge" : "cloud";

    const coverPhoto = previewPhotos[0] ?? null;
    const status = resolveCalendarDayStatus(photoCount, c);

    merged[dayKey] = {
      dayKey,
      photoCount,
      coverPhoto,
      previewPhotos,
      previewSource,
      status,
      storyTitle: c?.storyTitle ?? null,
      syncPolicy: c?.syncPolicy ?? null,
      pendingCurationCount: c?.pendingCurationCount ?? 0,
    };
  }
  return merged;
}

const QUIET_DAY_MOTIFS: readonly Omit<CalendarEmptyMotif, "kind">[] = [
  { icon: "coffee", label: "小憩" },
  { icon: "cloud-sun", label: "晴云" },
  { icon: "feather", label: "轻盈" },
  { icon: "leaf", label: "静好" },
  { icon: "aperture", label: "休镜" },
  { icon: "wind", label: "微风" },
  { icon: "book-open", label: "翻阅" },
  { icon: "moon-star", label: "晚安" },
  { icon: "compass", label: "漫步" },
];

/**
 * Picks a deterministic, lightly stylized motif for empty calendar days.
 * Step 2 mod 9 over UTC epoch days guarantees that every 8-connected neighbor
 * (+1, +6, +7, +8 in a 7-column grid) displays a distinct icon.
 */
export function resolveCalendarEmptyMotif(dayKey: string, todayKey: string): CalendarEmptyMotif {
  if (todayKey && dayKey > todayKey) {
    return { icon: "sparkles", label: "未至", kind: "future" };
  }
  const m = DAY_KEY_RE.exec(dayKey);
  let idx: number;
  if (m) {
    const epochDay = Math.floor(
      Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) / 86_400_000,
    );
    idx =
      (((epochDay * 2) % QUIET_DAY_MOTIFS.length) + QUIET_DAY_MOTIFS.length) %
      QUIET_DAY_MOTIFS.length;
  } else {
    let hash = 0;
    for (let i = 0; i < dayKey.length; i += 1) {
      hash = (hash * 31 + dayKey.charCodeAt(i)) >>> 0;
    }
    idx = hash % QUIET_DAY_MOTIFS.length;
  }
  const chosen = QUIET_DAY_MOTIFS[idx] ?? QUIET_DAY_MOTIFS[0];
  return { icon: chosen.icon, label: chosen.label, kind: "empty" };
}

export function summarizeCalendarEntries(
  entries: Readonly<Record<string, CalendarDayEntry>>,
  prefix?: string,
): CalendarStatsSummary {
  let totalPhotos = 0;
  let activeDays = 0;
  let doneDays = 0;
  let inProgressDays = 0;
  let unstartedDays = 0;

  for (const entry of Object.values(entries)) {
    if (prefix && !entry.dayKey.startsWith(prefix)) continue;
    if (entry.photoCount <= 0 || entry.status === "empty") continue;
    totalPhotos += entry.photoCount;
    activeDays += 1;
    if (entry.status === "done") doneDays += 1;
    else if (entry.status === "in_progress") inProgressDays += 1;
    else if (entry.status === "unstarted") unstartedDays += 1;
  }

  return { totalPhotos, activeDays, doneDays, inProgressDays, unstartedDays };
}
