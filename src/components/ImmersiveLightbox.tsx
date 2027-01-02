import { Spinner } from "@nocoo/basalt";
import { ChevronLeft, ChevronRight, Eye, EyeOff, X, ZoomIn, ZoomOut } from "@nocoo/basalt/icons";
import {
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type SyntheticEvent,
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import {
  LIGHTBOX_DISMISS_DOWN_PX,
  LIGHTBOX_SLIDE_GAP_PX,
  type LightboxDragAxis,
  type LightboxWheelState,
  clampPanOffset,
  computeFilmstripWindow,
  computeRubberBandOffset,
  computeZoomPanBounds,
  createInitialWheelState,
  resolveDragAxis,
  resolveHorizontalSwipeOutcome,
  resolveWheelHorizontalStep,
} from "../models/lightbox.ts";
import type {
  DesiredMediaSize,
  MediaRoutablePhoto,
  ResolvedMediaMode,
} from "../models/media-router.ts";
import { PhotoFrame } from "./PhotoFrame.tsx";

export type LightboxPhotoItem = MediaRoutablePhoto & {
  readonly filename?: string;
  readonly captionZh?: string | null;
  readonly pixelWidth?: number;
  readonly pixelHeight?: number;
  readonly dayKey?: string;
  readonly creationTs?: number;
  readonly captureTzOffset?: number;
};

export interface ImmersiveLightboxProps<T extends LightboxPhotoItem> {
  readonly open: boolean;
  readonly photos: readonly T[];
  readonly currentIndex: number;
  readonly totalCount?: number;
  readonly hasMore?: boolean;
  readonly loadingMore?: boolean;
  readonly desiredSize?: DesiredMediaSize;
  readonly showResolutionSwitch?: boolean;
  readonly onDesiredSizeChange?: (size: DesiredMediaSize) => void;
  readonly onClose: () => void;
  readonly onPrev: () => void;
  readonly onNext: () => void;
  readonly onSelectIndex: (index: number) => void;
  readonly onKeyDown?: (event: KeyboardEvent, photo: T) => void;
  readonly renderTopMeta?: (photo: T) => ReactNode;
  readonly renderBottomBar?: (photo: T) => ReactNode;
  readonly renderFilmstripOverlay?: (photo: T, index: number, isActive: boolean) => ReactNode;
  readonly getFilmstripItemClassName?: (photo: T, index: number, isActive: boolean) => string;
  readonly dialogLabel?: string;
  readonly showFilmstrip?: boolean;
}

interface ActivePointerDrag {
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly startTs: number;
  axis: LightboxDragAxis | null;
  offsetX: number;
  offsetY: number;
  moved: boolean;
  readonly panStartX: number;
  readonly panStartY: number;
}

interface PendingFlipAnimation {
  readonly expectedIndex: number;
  readonly fromDelta: -1 | 1;
  readonly dragOffsetX: number;
}

const SLIDE_ANIMATION_MS = 240;
const DOUBLE_CLICK_DELAY_MS = 210;
const FOCUSABLE_SELECTOR =
  'button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

function isTextInputTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT";
}

function isRadioGroupTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(target.closest('[role="radiogroup"]'));
}

function isButtonOrLinkTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest('button, a[href], summary, [role="button"], [role="link"], [role="radio"]'),
  );
}

function isChromeTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  return Boolean(
    target.closest(
      '[data-lightbox-chrome="true"], button, a[href], input, textarea, select, [role="radiogroup"]',
    ),
  );
}

function prefersReducedMotion(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return false;
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

function setElementInert(el: HTMLElement, value: boolean) {
  (el as HTMLElement & { inert?: boolean }).inert = value;
  if (value) {
    el.setAttribute("inert", "");
  } else {
    el.removeAttribute("inert");
  }
}

function getVisibleFocusableElements(root: HTMLElement): HTMLElement[] {
  const all = Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
  return all.filter((el) => {
    if (el.closest("[inert]") || el.closest('[aria-hidden="true"]')) return false;
    const tabIdx = el.getAttribute("tabindex");
    if (tabIdx !== null && Number(tabIdx) < 0) return false;
    return true;
  });
}

function formatDegradedSourceLabel(
  desiredSize: DesiredMediaSize,
  resolvedMode: ResolvedMediaMode | null,
  expectBridge: boolean,
): string | null {
  if (!resolvedMode || resolvedMode === "bridge") return null;
  if (resolvedMode === "r2_thumb") return "已降级 R2 512px";
  if (resolvedMode === "r2_hd" && (expectBridge || desiredSize === "original")) {
    return "已降级 R2 高清";
  }
  if (resolvedMode === "local_only_placeholder") return "仅存本机";
  return null;
}

interface FilmstripProps {
  readonly photos: readonly LightboxPhotoItem[];
  readonly currentIndex: number;
  readonly onSelectIndex: (index: number) => void;
  readonly renderOverlay?: (
    photo: LightboxPhotoItem,
    index: number,
    isActive: boolean,
  ) => ReactNode;
  readonly getItemClassName?: (
    photo: LightboxPhotoItem,
    index: number,
    isActive: boolean,
  ) => string;
}

const LightboxFilmstrip = memo(function LightboxFilmstrip({
  photos,
  currentIndex,
  onSelectIndex,
  renderOverlay,
  getItemClassName,
}: FilmstripProps) {
  const activeThumbRef = useRef<HTMLButtonElement | null>(null);

  const range = useMemo(
    () => computeFilmstripWindow(currentIndex, photos.length, 18),
    [currentIndex, photos.length],
  );

  const items = useMemo(() => {
    if (photos.length <= 1) return [];
    const slice: Array<{ readonly photo: LightboxPhotoItem; readonly index: number }> = [];
    for (let i = range.start; i < range.end; i += 1) {
      const p = photos[i];
      if (p) slice.push({ photo: p, index: i });
    }
    return slice;
  }, [photos, range.end, range.start]);

  useEffect(() => {
    const el = activeThumbRef.current;
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({
        inline: "center",
        block: "nearest",
        behavior: prefersReducedMotion() ? "auto" : "smooth",
      });
    }
  }, [currentIndex]);

  if (items.length === 0) return null;

  return (
    <div
      aria-label="照片胶片条"
      className="flex max-w-full items-center gap-2 overflow-x-auto px-2 py-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
    >
      {items.map(({ photo, index }) => {
        const isItemActive = index === currentIndex;
        const customClass = getItemClassName?.(photo, index, isItemActive) ?? "";
        return (
          <button
            key={photo.localId}
            ref={isItemActive ? activeThumbRef : undefined}
            type="button"
            aria-label={`跳转到第 ${index + 1} 张 ${photo.filename ?? photo.localId}`}
            aria-current={isItemActive ? "true" : undefined}
            onClick={() => onSelectIndex(index)}
            className={`relative shrink-0 cursor-pointer overflow-hidden rounded-basalt-sm border-2 bg-[hsl(0_0%_100%/0.06)] transition-all focus-visible:outline-2 focus-visible:outline-white ${
              isItemActive
                ? "h-11 w-11 scale-105 border-white ring-1 ring-white/45 sm:h-12 sm:w-12"
                : "h-9 w-9 border-white/15 opacity-70 hover:border-white/45 hover:opacity-100 sm:h-10 sm:w-10"
            } ${customClass}`}
          >
            <PhotoFrame
              photo={photo}
              desiredSize="thumb"
              compactPlaceholder
              className="size-full"
              imgClassName="size-full object-cover"
            />
            {renderOverlay?.(photo, index, isItemActive)}
          </button>
        );
      })}
    </div>
  );
});

export function ImmersiveLightbox<T extends LightboxPhotoItem>({
  open,
  photos,
  currentIndex,
  totalCount,
  hasMore = false,
  loadingMore = false,
  desiredSize = "hd",
  showResolutionSwitch = false,
  onDesiredSizeChange,
  onClose,
  onPrev,
  onNext,
  onSelectIndex,
  onKeyDown,
  renderTopMeta,
  renderBottomBar,
  renderFilmstripOverlay,
  getFilmstripItemClassName,
  dialogLabel,
  showFilmstrip = true,
}: ImmersiveLightboxProps<T>) {
  const isActive = open && currentIndex >= 0 && currentIndex < photos.length;
  const currentPhoto = isActive ? (photos[currentIndex] ?? null) : null;
  const effectiveTotal = Math.max(totalCount ?? photos.length, photos.length);
  const canPrev = currentIndex > 0;
  const canNext = currentIndex < photos.length - 1 || hasMore;

  const dialogRef = useRef<HTMLDivElement | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);
  const trackRef = useRef<HTMLDivElement | null>(null);
  const zoomWrapperRef = useRef<HTMLDivElement | null>(null);
  const headerRef = useRef<HTMLElement | null>(null);
  const footerRef = useRef<HTMLElement | null>(null);
  const prevBtnRef = useRef<HTMLButtonElement | null>(null);
  const nextBtnRef = useRef<HTMLButtonElement | null>(null);
  const hdRadioRef = useRef<HTMLButtonElement | null>(null);
  const origRadioRef = useRef<HTMLButtonElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  const [chromeVisible, setChromeVisible] = useState(true);
  const [zoomed, setZoomed] = useState(false);
  const [resolvedSource, setResolvedSource] = useState<{
    readonly photoId: string;
    readonly desiredSize: DesiredMediaSize;
    readonly mode: ResolvedMediaMode;
  } | null>(null);

  const setCenterZoomWrapperRef = useCallback((node: HTMLDivElement | null) => {
    const prev = zoomWrapperRef.current;
    if (prev && prev !== node) {
      prev.style.transition = "none";
      prev.style.transform = "translate3d(0px, 0px, 0px) scale(1)";
    }
    zoomWrapperRef.current = node;
  }, []);

  const zoomedRef = useRef(zoomed);
  zoomedRef.current = zoomed;
  const panRef = useRef<{ readonly x: number; readonly y: number }>({ x: 0, y: 0 });
  const dragRef = useRef<ActivePointerDrag | null>(null);
  const naturalDimsRef = useRef<{
    readonly photoId: string;
    readonly width: number;
    readonly height: number;
  } | null>(null);
  const wheelStateRef = useRef<LightboxWheelState>(createInitialWheelState());
  const pendingFlipRef = useRef<PendingFlipAnimation | null>(null);
  const flipRafRef = useRef<number | null>(null);
  const singleTapTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const lastTapRef = useRef<{ readonly photoId: string; readonly ts: number } | null>(null);

  // Synchronously tracks rapid multi-step keyboard/wheel navigation within a single React render batch.
  const logicalIndexRef = useRef(currentIndex);
  const currentIndexRef = useRef(currentIndex);
  currentIndexRef.current = currentIndex;
  const photosRef = useRef(photos);
  photosRef.current = photos;
  const hasMoreRef = useRef(hasMore);
  hasMoreRef.current = hasMore;
  const currentPhotoRef = useRef(currentPhoto);
  currentPhotoRef.current = currentPhoto;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const onNextRef = useRef(onNext);
  onNextRef.current = onNext;
  const onSelectIndexRef = useRef(onSelectIndex);
  onSelectIndexRef.current = onSelectIndex;
  const onKeyDownRef = useRef(onKeyDown);
  onKeyDownRef.current = onKeyDown;
  void onPrev;

  const clearTapState = useCallback(() => {
    if (singleTapTimerRef.current) {
      clearTimeout(singleTapTimerRef.current);
      singleTapTimerRef.current = null;
    }
    lastTapRef.current = null;
  }, []);

  const resetTrackTransform = useCallback((animate: boolean) => {
    if (flipRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(flipRafRef.current);
      flipRafRef.current = null;
    }
    const track = trackRef.current;
    if (track) {
      track.style.transition =
        animate && !prefersReducedMotion()
          ? `transform ${SLIDE_ANIMATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`
          : "none";
      track.style.transform = "translate3d(0px, 0px, 0px)";
    }
    const dialog = dialogRef.current;
    if (dialog) {
      dialog.style.backgroundColor = "rgba(6, 7, 10, 1)";
    }
  }, []);

  const abortActiveDrag = useCallback(() => {
    const activeDrag = dragRef.current;
    dragRef.current = null;
    if (activeDrag) {
      const stageEl = stageRef.current;
      if (
        stageEl &&
        typeof stageEl.hasPointerCapture === "function" &&
        stageEl.hasPointerCapture(activeDrag.pointerId)
      ) {
        try {
          stageEl.releasePointerCapture(activeDrag.pointerId);
        } catch {
          // Ignore release errors.
        }
      }
    }
    if (dialogRef.current) {
      dialogRef.current.style.backgroundColor = "rgba(6, 7, 10, 1)";
    }
  }, []);

  const computeCurrentPanBounds = useCallback(() => {
    const stageEl = stageRef.current;
    const photo = currentPhotoRef.current;
    if (!stageEl || !photo) return { maxPanX: 0, maxPanY: 0 };
    const wrapperEl = zoomWrapperRef.current;
    const imgEl = wrapperEl?.querySelector("img");
    const renderedWidth = imgEl && imgEl.clientWidth > 0 ? imgEl.clientWidth : undefined;
    const renderedHeight = imgEl && imgEl.clientHeight > 0 ? imgEl.clientHeight : undefined;
    const dims =
      naturalDimsRef.current?.photoId === photo.localId
        ? { width: naturalDimsRef.current.width, height: naturalDimsRef.current.height }
        : imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0
          ? { width: imgEl.naturalWidth, height: imgEl.naturalHeight }
          : { width: photo.pixelWidth ?? 0, height: photo.pixelHeight ?? 0 };
    return computeZoomPanBounds({
      stageWidth: stageEl.clientWidth,
      stageHeight: stageEl.clientHeight,
      availableWidth:
        wrapperEl && wrapperEl.clientWidth > 0 ? wrapperEl.clientWidth : stageEl.clientWidth,
      availableHeight:
        wrapperEl && wrapperEl.clientHeight > 0 ? wrapperEl.clientHeight : stageEl.clientHeight,
      renderedWidth,
      renderedHeight,
      imageWidth: dims.width,
      imageHeight: dims.height,
      zoom: 2,
    });
  }, []);

  const applyZoomTransform = useCallback(
    (isZoomed: boolean, nextPan: { readonly x: number; readonly y: number }, animate: boolean) => {
      panRef.current = nextPan;
      const wrapper = zoomWrapperRef.current;
      if (!wrapper) return;
      wrapper.style.transition =
        animate && !prefersReducedMotion()
          ? "transform 200ms cubic-bezier(0.22, 1, 0.36, 1)"
          : "none";
      wrapper.style.transform = isZoomed
        ? `translate3d(${nextPan.x}px, ${nextPan.y}px, 0) scale(2)`
        : "translate3d(0px, 0px, 0) scale(1)";
    },
    [],
  );

  const reclampZoomPan = useCallback(() => {
    if (!zoomedRef.current) return;
    const clamped = clampPanOffset(panRef.current, computeCurrentPanBounds());
    applyZoomTransform(true, clamped, false);
  }, [applyZoomTransform, computeCurrentPanBounds]);

  // Modal lifecycle: lock body scroll, inert background siblings, focus dialog & restore focus.
  useEffect(() => {
    if (!isActive) {
      clearTapState();
      abortActiveDrag();
      pendingFlipRef.current = null;
      setZoomed(false);
      panRef.current = { x: 0, y: 0 };
      setChromeVisible(true);
      setResolvedSource(null);
      wheelStateRef.current = createInitialWheelState();
      return;
    }

    previousFocusRef.current =
      document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";

    const dialogEl = dialogRef.current;
    const savedSiblings: Array<{
      readonly el: HTMLElement;
      readonly prevInert: boolean;
      readonly prevAriaHidden: string | null;
    }> = [];
    for (const child of Array.from(document.body.children)) {
      if (!(child instanceof HTMLElement)) continue;
      if (dialogEl && (child === dialogEl || child.contains(dialogEl))) continue;
      savedSiblings.push({
        el: child,
        prevInert:
          Boolean((child as HTMLElement & { inert?: boolean }).inert) ||
          child.hasAttribute("inert"),
        prevAriaHidden: child.getAttribute("aria-hidden"),
      });
      setElementInert(child, true);
      child.setAttribute("aria-hidden", "true");
    }

    dialogEl?.focus({ preventScroll: true });

    return () => {
      clearTapState();
      if (flipRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(flipRafRef.current);
        flipRafRef.current = null;
      }
      document.body.style.overflow = prevOverflow;
      for (const saved of savedSiblings) {
        setElementInert(saved.el, saved.prevInert);
        if (saved.prevAriaHidden === null) {
          saved.el.removeAttribute("aria-hidden");
        } else {
          saved.el.setAttribute("aria-hidden", saved.prevAriaHidden);
        }
      }
      const toRestore = previousFocusRef.current;
      previousFocusRef.current = null;
      if (toRestore && toRestore.isConnected) {
        toRestore.focus({ preventScroll: true });
      }
    };
  }, [abortActiveDrag, clearTapState, isActive]);

  // Pure-immersive chrome accessibility: make hidden chrome strictly inert and return focus to dialog.
  useEffect(() => {
    if (!isActive) return;
    const chromeNodes = [
      headerRef.current,
      footerRef.current,
      prevBtnRef.current,
      nextBtnRef.current,
    ];
    for (const node of chromeNodes) {
      if (!node) continue;
      setElementInert(node, !chromeVisible);
    }
    if (!chromeVisible) {
      const activeEl = document.activeElement;
      if (
        activeEl instanceof HTMLElement &&
        chromeNodes.some((node) => node !== null && node.contains(activeEl))
      ) {
        dialogRef.current?.focus({ preventScroll: true });
      }
    }
    reclampZoomPan();
  }, [chromeVisible, isActive, reclampZoomPan]);

  // Keep zoomed pan clamped when stage resizes (e.g. window resize or mobile orientation change).
  useEffect(() => {
    if (!isActive) return;
    const stageEl = stageRef.current;
    if (!stageEl || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => reclampZoomPan());
    observer.observe(stageEl);
    return () => observer.disconnect();
  }, [isActive, reclampZoomPan]);

  // Immediate-commit FLIP slide transition: parent state updates at t=0 so triage shortcuts and
  // rapid multi-step navigation ALWAYS target the new photo with zero stale animation window.
  useLayoutEffect(() => {
    if (!isActive) return;
    if (flipRafRef.current !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(flipRafRef.current);
      flipRafRef.current = null;
    }
    logicalIndexRef.current = currentIndex;
    clearTapState();
    abortActiveDrag();
    setZoomed(false);
    applyZoomTransform(false, { x: 0, y: 0 }, false);

    const flip = pendingFlipRef.current;
    pendingFlipRef.current = null;
    const track = trackRef.current;
    const stageWidth = stageRef.current?.clientWidth ?? 0;

    if (
      flip &&
      flip.expectedIndex === currentIndex &&
      track &&
      stageWidth > 0 &&
      !prefersReducedMotion()
    ) {
      const startX = flip.fromDelta * (stageWidth + LIGHTBOX_SLIDE_GAP_PX) + flip.dragOffsetX;
      track.style.transition = "none";
      track.style.transform = `translate3d(${startX}px, 0px, 0px)`;
      // Force layout flush so the transition from startX -> 0px runs reliably.
      void track.offsetWidth;
      if (typeof requestAnimationFrame === "function") {
        flipRafRef.current = requestAnimationFrame(() => {
          flipRafRef.current = null;
          if (!trackRef.current) return;
          trackRef.current.style.transition = `transform ${SLIDE_ANIMATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
          trackRef.current.style.transform = "translate3d(0px, 0px, 0px)";
        });
      } else {
        track.style.transition = `transform ${SLIDE_ANIMATION_MS}ms cubic-bezier(0.22, 1, 0.36, 1)`;
        track.style.transform = "translate3d(0px, 0px, 0px)";
      }
    } else {
      resetTrackTransform(false);
    }
  }, [
    abortActiveDrag,
    applyZoomTransform,
    clearTapState,
    currentIndex,
    isActive,
    resetTrackTransform,
  ]);

  const activePhotoId = currentPhoto?.localId ?? null;
  const onCenterResolvedModeChange = useCallback(
    (mode: ResolvedMediaMode | null) => {
      if (!activePhotoId) return;
      setResolvedSource((prev) => {
        if (!mode) {
          return prev && prev.photoId === activePhotoId && prev.desiredSize === desiredSize
            ? null
            : prev;
        }
        if (
          prev &&
          prev.photoId === activePhotoId &&
          prev.desiredSize === desiredSize &&
          prev.mode === mode
        ) {
          return prev;
        }
        return { photoId: activePhotoId, desiredSize, mode };
      });
    },
    [activePhotoId, desiredSize],
  );

  const navigateByDelta = useCallback(
    (delta: -1 | 1, dragOffsetX = 0) => {
      clearTapState();
      if (dragOffsetX === 0) {
        abortActiveDrag();
      }
      const base = logicalIndexRef.current;
      const target = base + delta;
      const loadedLen = photosRef.current.length;

      if (target < 0) {
        resetTrackTransform(true);
        return;
      }

      if (target >= loadedLen) {
        resetTrackTransform(true);
        if (delta > 0 && hasMoreRef.current) {
          onNextRef.current();
        }
        return;
      }

      logicalIndexRef.current = target;
      if (target === currentIndexRef.current) {
        pendingFlipRef.current = null;
        resetTrackTransform(true);
      } else {
        pendingFlipRef.current = { expectedIndex: target, fromDelta: delta, dragOffsetX };
      }
      onSelectIndexRef.current(target);
    },
    [abortActiveDrag, clearTapState, resetTrackTransform],
  );

  const jumpToIndex = useCallback(
    (index: number) => {
      clearTapState();
      abortActiveDrag();
      pendingFlipRef.current = null;
      resetTrackTransform(false);
      logicalIndexRef.current = index;
      onSelectIndexRef.current(index);
    },
    [abortActiveDrag, clearTapState, resetTrackTransform],
  );

  const toggleZoom = useCallback(() => {
    clearTapState();
    abortActiveDrag();
    resetTrackTransform(false);
    setZoomed((prev) => {
      const next = !prev;
      applyZoomTransform(next, { x: 0, y: 0 }, true);
      return next;
    });
  }, [abortActiveDrag, applyZoomTransform, clearTapState, resetTrackTransform]);

  // Non-passive wheel listener for macOS Magic Trackpad horizontal swipe + browser Back prevention.
  useEffect(() => {
    if (!isActive) return;
    const stageEl = stageRef.current;
    if (!stageEl) return;

    const handleWheel = (event: WheelEvent) => {
      if (isChromeTarget(event.target)) return;

      const absX = Math.abs(event.deltaX);
      const absY = Math.abs(event.deltaY);
      if (zoomedRef.current) {
        if (absX >= 1 && absX > absY * 1.2) {
          event.preventDefault();
          const bounds = computeCurrentPanBounds();
          const nextPan = clampPanOffset(
            { x: panRef.current.x - event.deltaX, y: panRef.current.y - event.deltaY },
            bounds,
          );
          applyZoomTransform(true, nextPan, false);
        }
        return;
      }

      const cur = logicalIndexRef.current;
      const result = resolveWheelHorizontalStep({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        nowMs: performance.now(),
        state: wheelStateRef.current,
        canPrev: cur > 0,
        canNext: cur < photosRef.current.length - 1 || hasMoreRef.current,
      });
      wheelStateRef.current = result.nextState;

      if (result.consumedHorizontal) {
        event.preventDefault();
      }
      if (result.step === "prev") {
        navigateByDelta(-1);
      } else if (result.step === "next") {
        navigateByDelta(1);
      }
    };

    stageEl.addEventListener("wheel", handleWheel, { passive: false });
    return () => stageEl.removeEventListener("wheel", handleWheel);
  }, [applyZoomTransform, computeCurrentPanBounds, isActive, navigateByDelta]);

  // Global keyboard navigation, Tab focus trap, and view-level triage shortcuts.
  useEffect(() => {
    if (!isActive) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;

      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }

      if (event.key === "Tab") {
        const dialogEl = dialogRef.current;
        if (!dialogEl) return;
        const focusables = getVisibleFocusableElements(dialogEl);
        if (focusables.length === 0) {
          event.preventDefault();
          dialogEl.focus({ preventScroll: true });
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        if (!first || !last) {
          event.preventDefault();
          dialogEl.focus({ preventScroll: true });
          return;
        }
        const activeEl = document.activeElement;
        if (event.shiftKey) {
          if (activeEl === first || activeEl === dialogEl || !dialogEl.contains(activeEl)) {
            event.preventDefault();
            last.focus({ preventScroll: true });
          }
        } else if (activeEl === last || !dialogEl.contains(activeEl)) {
          event.preventDefault();
          first.focus({ preventScroll: true });
        }
        return;
      }

      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (isTextInputTarget(event.target)) return;

      // Respect WAI-ARIA radiogroup arrow keys for the resolution switcher.
      if (
        isRadioGroupTarget(event.target) &&
        (event.key === "ArrowLeft" || event.key === "ArrowRight")
      ) {
        return;
      }

      if (event.key === "ArrowLeft") {
        event.preventDefault();
        event.stopPropagation();
        navigateByDelta(-1);
        return;
      }

      if (event.key === "ArrowRight") {
        event.preventDefault();
        event.stopPropagation();
        navigateByDelta(1);
        return;
      }

      // Let focused buttons/links handle Space/Enter natively without double-triggering shortcuts.
      if ((event.key === " " || event.key === "Enter") && isButtonOrLinkTarget(event.target)) {
        return;
      }

      const lower = event.key.toLowerCase();
      if (!event.shiftKey && lower === "z") {
        event.preventDefault();
        toggleZoom();
        return;
      }
      if (!event.shiftKey && lower === "i") {
        event.preventDefault();
        setChromeVisible((v) => !v);
        return;
      }

      const photo = currentPhotoRef.current;
      if (photo && onKeyDownRef.current) {
        onKeyDownRef.current(event, photo);
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isActive, navigateByDelta, toggleZoom]);

  const handlePointerDown = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    if (isChromeTarget(event.target)) return;

    if (typeof event.currentTarget.setPointerCapture === "function") {
      try {
        event.currentTarget.setPointerCapture(event.pointerId);
      } catch {
        // Ignore capture failure on synthetic test events.
      }
    }

    if (trackRef.current) {
      trackRef.current.style.transition = "none";
    }

    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startTs: performance.now(),
      axis: null,
      offsetX: 0,
      offsetY: 0,
      moved: false,
      panStartX: panRef.current.x,
      panStartY: panRef.current.y,
    };
  }, []);

  const handlePointerMove = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>) => {
      const current = dragRef.current;
      if (!current || current.pointerId !== event.pointerId) return;

      const rawDx = event.clientX - current.startX;
      const rawDy = event.clientY - current.startY;
      if (!current.moved && Math.hypot(rawDx, rawDy) >= 6) {
        current.moved = true;
        clearTapState();
      }

      if (zoomedRef.current) {
        if (!current.moved) return;
        const bounds = computeCurrentPanBounds();
        const nextPan = clampPanOffset(
          { x: current.panStartX + rawDx, y: current.panStartY + rawDy },
          bounds,
        );
        applyZoomTransform(true, nextPan, false);
        return;
      }

      const axis = current.axis ?? resolveDragAxis(rawDx, rawDy);
      if (!axis) return;
      current.axis = axis;

      const curIdx = logicalIndexRef.current;
      const canGoPrev = curIdx > 0;
      const canGoNext = curIdx < photosRef.current.length - 1 || hasMoreRef.current;

      if (axis === "horizontal") {
        const dampedX = computeRubberBandOffset(rawDx, canGoPrev, canGoNext);
        current.offsetX = dampedX;
        current.offsetY = 0;
        if (trackRef.current) {
          trackRef.current.style.transition = "none";
          trackRef.current.style.transform = `translate3d(${dampedX}px, 0px, 0px)`;
        }
      } else {
        const downwardY = rawDy > 0 ? rawDy : rawDy * 0.2;
        current.offsetX = 0;
        current.offsetY = downwardY;
        if (trackRef.current) {
          trackRef.current.style.transition = "none";
          trackRef.current.style.transform = `translate3d(0px, ${downwardY}px, 0px)`;
        }
        if (dialogRef.current) {
          const fade = downwardY > 0 ? Math.max(0.45, 1 - downwardY / 380) : 1;
          dialogRef.current.style.backgroundColor = `rgba(6, 7, 10, ${fade.toFixed(3)})`;
        }
      }
    },
    [applyZoomTransform, clearTapState, computeCurrentPanBounds],
  );

  const handleTap = useCallback(() => {
    const photo = currentPhotoRef.current;
    if (!photo) return;
    const photoId = photo.localId;
    const now = performance.now();
    const prev = lastTapRef.current;

    if (prev && prev.photoId === photoId && now - prev.ts <= DOUBLE_CLICK_DELAY_MS) {
      clearTapState();
      toggleZoom();
      return;
    }

    if (singleTapTimerRef.current) {
      clearTimeout(singleTapTimerRef.current);
    }
    lastTapRef.current = { photoId, ts: now };
    singleTapTimerRef.current = setTimeout(() => {
      singleTapTimerRef.current = null;
      if (currentPhotoRef.current?.localId !== photoId) return;
      setChromeVisible((v) => !v);
    }, DOUBLE_CLICK_DELAY_MS);
  }, [clearTapState, toggleZoom]);

  const finishPointerDrag = useCallback(
    (event: ReactPointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const current = dragRef.current;
      if (!current || current.pointerId !== event.pointerId) return;
      dragRef.current = null;

      if (
        typeof event.currentTarget.hasPointerCapture === "function" &&
        event.currentTarget.hasPointerCapture(event.pointerId)
      ) {
        try {
          event.currentTarget.releasePointerCapture(event.pointerId);
        } catch {
          // Ignore release errors.
        }
      }

      if (zoomedRef.current) {
        if (!cancelled && !current.moved) {
          handleTap();
        }
        return;
      }

      if (cancelled) {
        resetTrackTransform(true);
        return;
      }

      if (!current.moved) {
        handleTap();
        return;
      }

      if (current.axis === "vertical") {
        if (current.offsetY >= LIGHTBOX_DISMISS_DOWN_PX) {
          resetTrackTransform(false);
          onCloseRef.current();
        } else {
          resetTrackTransform(true);
        }
        return;
      }

      if (current.axis === "horizontal") {
        const rawDx = event.clientX - current.startX;
        const curIdx = logicalIndexRef.current;
        const outcome = resolveHorizontalSwipeOutcome({
          dx: rawDx,
          elapsedMs: performance.now() - current.startTs,
          stageWidth: stageRef.current?.clientWidth || 1000,
          canPrev: curIdx > 0,
          canNext: curIdx < photosRef.current.length - 1 || hasMoreRef.current,
        });
        if (outcome === "prev") {
          navigateByDelta(-1, current.offsetX);
        } else if (outcome === "next") {
          navigateByDelta(1, current.offsetX);
        } else {
          resetTrackTransform(true);
        }
      }
    },
    [handleTap, navigateByDelta, resetTrackTransform],
  );

  const handleCenterImageLoad = useCallback(
    (photoId: string) => (event: SyntheticEvent<HTMLImageElement>) => {
      const { naturalWidth, naturalHeight } = event.currentTarget;
      if (naturalWidth > 0 && naturalHeight > 0) {
        naturalDimsRef.current = { photoId, width: naturalWidth, height: naturalHeight };
        reclampZoomPan();
      }
    },
    [reclampZoomPan],
  );

  const handleResolutionKeyDown = useCallback(
    (event: React.KeyboardEvent<HTMLDivElement>) => {
      if (!onDesiredSizeChange) return;
      if (
        event.key === "ArrowLeft" ||
        event.key === "ArrowRight" ||
        event.key === "ArrowUp" ||
        event.key === "ArrowDown"
      ) {
        event.preventDefault();
        event.stopPropagation();
        const next: DesiredMediaSize = desiredSize === "hd" ? "original" : "hd";
        onDesiredSizeChange(next);
        (next === "hd" ? hdRadioRef : origRadioRef).current?.focus({ preventScroll: true });
      }
    },
    [desiredSize, onDesiredSizeChange],
  );

  // Build flat 3-slide list keyed by photo.localId so advancing slides reconciles the
  // pre-decoded neighbor <img> in place with ZERO unmount flash.
  const visibleSlides = useMemo(() => {
    if (!isActive) return [];
    const slides: Array<{ readonly photo: T; readonly slotOffset: -1 | 0 | 1 }> = [];
    if (currentIndex > 0) {
      const prev = photos[currentIndex - 1];
      if (prev) slides.push({ photo: prev, slotOffset: -1 });
    }
    const cur = photos[currentIndex];
    if (cur) slides.push({ photo: cur, slotOffset: 0 });
    if (currentIndex < photos.length - 1) {
      const next = photos[currentIndex + 1];
      if (next) slides.push({ photo: next, slotOffset: 1 });
    }
    return slides;
  }, [currentIndex, isActive, photos]);

  const filmstripOverlayAdapter = useMemo(
    () =>
      renderFilmstripOverlay
        ? (photo: LightboxPhotoItem, index: number, active: boolean) =>
            renderFilmstripOverlay(photo as T, index, active)
        : undefined,
    [renderFilmstripOverlay],
  );

  const filmstripClassAdapter = useMemo(
    () =>
      getFilmstripItemClassName
        ? (photo: LightboxPhotoItem, index: number, active: boolean) =>
            getFilmstripItemClassName(photo as T, index, active)
        : undefined,
    [getFilmstripItemClassName],
  );

  if (!isActive || !currentPhoto) return null;

  const activeResolvedMode: ResolvedMediaMode | null =
    resolvedSource &&
    resolvedSource.photoId === currentPhoto.localId &&
    resolvedSource.desiredSize === desiredSize
      ? resolvedSource.mode
      : null;
  const degradedLabel = formatDegradedSourceLabel(
    desiredSize,
    activeResolvedMode,
    showResolutionSwitch,
  );

  const content = (
    <div
      ref={dialogRef}
      role="dialog"
      aria-modal="true"
      aria-label={dialogLabel ?? currentPhoto.filename ?? "全屏预览"}
      tabIndex={-1}
      data-immersive-lightbox="true"
      data-chrome-visible={chromeVisible ? "true" : "false"}
      style={{ backgroundColor: "rgba(6, 7, 10, 1)" }}
      className="fixed inset-0 z-50 flex flex-col overflow-hidden pt-basalt-safe-top pr-basalt-safe-right pb-basalt-safe-bottom pl-basalt-safe-left text-white outline-none select-none"
    >
      {/* Top HUD bar: participates in flex flow when visible so it NEVER occludes photos on compact screens */}
      <header
        ref={headerRef}
        data-lightbox-chrome="true"
        aria-hidden={!chromeVisible}
        className={
          chromeVisible
            ? "z-30 flex shrink-0 flex-wrap items-center justify-between gap-2 px-3 py-2 sm:flex-nowrap sm:gap-3 sm:px-6 sm:py-3"
            : "pointer-events-none absolute inset-x-0 top-0 z-30 flex items-center justify-between gap-3 px-6 py-3 opacity-0"
        }
      >
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1 text-xs text-white/85">
          <span className="shrink-0 rounded-full border border-white/15 bg-[hsl(0_0%_100%/0.1)] px-3 py-1 font-mono text-xs font-medium tabular-nums text-white">
            {currentIndex + 1} / {effectiveTotal.toLocaleString()}
          </span>
          {renderTopMeta ? (
            renderTopMeta(currentPhoto)
          ) : (
            <span className="truncate font-mono text-white/90">
              {currentPhoto.filename ?? currentPhoto.localId}
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {degradedLabel ? (
            <span className="rounded-full border border-basalt-warning-solid/40 bg-basalt-warning-solid/20 px-2 py-1 text-basalt-xs font-medium text-white">
              {degradedLabel}
            </span>
          ) : null}

          {showResolutionSwitch && onDesiredSizeChange ? (
            <div
              role="radiogroup"
              aria-label="灯箱清晰度选择"
              onKeyDown={handleResolutionKeyDown}
              className="inline-flex items-center rounded-full border border-white/15 bg-[hsl(0_0%_100%/0.1)] p-1"
            >
              {(
                [
                  { value: "hd", label: "2048px", ref: hdRadioRef },
                  { value: "original", label: "原图", ref: origRadioRef },
                ] as const
              ).map((opt) => {
                const selected = desiredSize === opt.value;
                return (
                  <button
                    key={opt.value}
                    ref={opt.ref}
                    type="button"
                    role="radio"
                    aria-checked={selected}
                    tabIndex={selected ? 0 : -1}
                    onClick={() => onDesiredSizeChange(opt.value)}
                    className={`cursor-pointer rounded-full px-3 py-1 text-xs font-medium transition-colors focus-visible:outline-2 focus-visible:outline-white ${
                      selected
                        ? "bg-[hsl(0_0%_100%)] text-[hsl(0_0%_0%)]"
                        : "text-white/75 hover:text-white"
                    }`}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          ) : null}

          <button
            type="button"
            aria-label={zoomed ? "还原缩放" : "放大 2 倍"}
            aria-pressed={zoomed}
            title={zoomed ? "还原缩放 (Z)" : "放大 2 倍 (Z)"}
            onClick={toggleZoom}
            className={`flex size-8 cursor-pointer items-center justify-center rounded-full border transition-colors focus-visible:outline-2 focus-visible:outline-white sm:size-9 ${
              zoomed
                ? "border-white/40 bg-[hsl(0_0%_100%)] text-[hsl(0_0%_0%)]"
                : "border-white/15 bg-[hsl(0_0%_100%/0.1)] text-white/85 hover:border-white/30 hover:bg-[hsl(0_0%_100%/0.2)] hover:text-white"
            }`}
          >
            {zoomed ? (
              <ZoomOut aria-hidden="true" className="size-4" />
            ) : (
              <ZoomIn aria-hidden="true" className="size-4" />
            )}
          </button>

          <button
            type="button"
            aria-label={chromeVisible ? "纯享模式" : "显示界面"}
            title="纯享模式 (I)"
            onClick={() => setChromeVisible((v) => !v)}
            className="flex size-8 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-[hsl(0_0%_100%/0.1)] text-white/85 transition-colors hover:border-white/30 hover:bg-[hsl(0_0%_100%/0.2)] hover:text-white focus-visible:outline-2 focus-visible:outline-white sm:size-9"
          >
            {chromeVisible ? (
              <EyeOff aria-hidden="true" className="size-4" />
            ) : (
              <Eye aria-hidden="true" className="size-4" />
            )}
          </button>

          <button
            type="button"
            aria-label="关闭预览"
            title="关闭预览 (Esc)"
            onClick={onClose}
            className="flex size-8 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-[hsl(0_0%_100%/0.1)] text-white/90 transition-colors hover:border-white/30 hover:bg-[hsl(0_0%_100%/0.2)] hover:text-white focus-visible:outline-2 focus-visible:outline-white sm:size-9"
          >
            <X aria-hidden="true" className="size-4" />
          </button>
        </div>
      </header>

      {/* Main photo stage: fills 100% of unobstructed space (or 100vw x 100dvh in pure mode) */}
      <div
        ref={stageRef}
        data-lightbox-stage="true"
        onPointerDown={handlePointerDown}
        onPointerMove={handlePointerMove}
        onPointerUp={(e) => finishPointerDrag(e, false)}
        onPointerCancel={(e) => finishPointerDrag(e, true)}
        className={`relative min-h-0 flex-1 touch-none overflow-hidden ${
          zoomed ? "cursor-grab active:cursor-grabbing" : "cursor-default"
        }`}
      >
        <div
          ref={trackRef}
          data-lightbox-track="true"
          className="relative size-full will-change-transform motion-reduce:transition-none"
        >
          {visibleSlides.map(({ photo, slotOffset }) => {
            const isCenter = slotOffset === 0;
            return (
              <div
                key={photo.localId}
                data-lightbox-slide={slotOffset}
                aria-hidden={!isCenter}
                style={{
                  transform: `translate3d(calc(${slotOffset * 100}% + ${slotOffset * LIGHTBOX_SLIDE_GAP_PX}px), 0, 0)`,
                }}
                className={`absolute inset-0 flex items-center justify-center overflow-hidden ${
                  chromeVisible ? "px-2 sm:px-14" : "p-0"
                }`}
              >
                <div
                  ref={isCenter ? setCenterZoomWrapperRef : undefined}
                  data-lightbox-zoom-wrapper={photo.localId}
                  className="flex size-full items-center justify-center will-change-transform motion-reduce:transition-none"
                >
                  <PhotoFrame
                    photo={photo}
                    desiredSize={isCenter ? desiredSize : "hd"}
                    loading="eager"
                    onImageLoad={isCenter ? handleCenterImageLoad(photo.localId) : undefined}
                    onResolvedModeChange={isCenter ? onCenterResolvedModeChange : undefined}
                    className="flex size-full items-center justify-center bg-transparent"
                    imgClassName="pointer-events-none max-h-full max-w-full object-contain select-none"
                  />
                </div>
              </div>
            );
          })}
        </div>

        {/* Left floating navigation chevron */}
        {photos.length > 1 ? (
          <button
            ref={prevBtnRef}
            type="button"
            data-lightbox-chrome="true"
            aria-hidden={!chromeVisible}
            disabled={!canPrev}
            aria-label="上一张"
            onClick={() => navigateByDelta(-1)}
            className={`absolute top-1/2 left-2 z-20 flex size-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-[hsl(0_0%_0%/0.68)] text-white/90 transition-all hover:border-white/30 hover:bg-[hsl(0_0%_0%/0.85)] hover:text-white focus-visible:outline-2 focus-visible:outline-white disabled:pointer-events-none disabled:opacity-0 sm:left-4 sm:size-11 ${
              chromeVisible ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            <ChevronLeft aria-hidden="true" className="size-5" />
          </button>
        ) : null}

        {/* Right floating navigation chevron */}
        {photos.length > 1 || hasMore ? (
          <button
            ref={nextBtnRef}
            type="button"
            data-lightbox-chrome="true"
            aria-hidden={!chromeVisible}
            disabled={!canNext}
            aria-label="下一张"
            aria-busy={currentIndex >= photos.length - 1 && loadingMore ? true : undefined}
            onClick={() => navigateByDelta(1)}
            className={`absolute top-1/2 right-2 z-20 flex size-10 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full border border-white/15 bg-[hsl(0_0%_0%/0.68)] text-white/90 transition-all hover:border-white/30 hover:bg-[hsl(0_0%_0%/0.85)] hover:text-white focus-visible:outline-2 focus-visible:outline-white disabled:pointer-events-none disabled:opacity-0 sm:right-4 sm:size-11 ${
              chromeVisible ? "opacity-100" : "pointer-events-none opacity-0"
            }`}
          >
            {currentIndex >= photos.length - 1 && loadingMore ? (
              <Spinner size="sm" />
            ) : (
              <ChevronRight aria-hidden="true" className="size-5" />
            )}
          </button>
        ) : null}
      </div>

      {/* Bottom dock: flex shrink-0 when visible so triage controls & filmstrip NEVER overlap the photo */}
      <footer
        ref={footerRef}
        data-lightbox-chrome="true"
        aria-hidden={!chromeVisible}
        className={
          chromeVisible
            ? "z-30 flex shrink-0 flex-col items-center gap-2 px-3 pt-2 pb-3 sm:px-6 sm:pb-4"
            : "pointer-events-none absolute inset-x-0 bottom-0 z-30 flex flex-col items-center gap-2 px-6 pb-4 opacity-0"
        }
      >
        {renderBottomBar ? (
          <div className="flex w-full max-w-5xl flex-col items-center gap-2">
            {renderBottomBar(currentPhoto)}
          </div>
        ) : null}

        {showFilmstrip && photos.length > 1 ? (
          <LightboxFilmstrip
            photos={photos}
            currentIndex={currentIndex}
            onSelectIndex={jumpToIndex}
            renderOverlay={filmstripOverlayAdapter}
            getItemClassName={filmstripClassAdapter}
          />
        ) : null}
      </footer>
    </div>
  );

  if (typeof document === "undefined") return content;
  return createPortal(content, document.body);
}
