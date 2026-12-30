export type LightboxDragAxis = "horizontal" | "vertical";
export type LightboxSwipeOutcome = "prev" | "next" | "cancel";
export type LightboxWheelStep = "prev" | "next" | null;

export const LIGHTBOX_SLIDE_GAP_PX = 24;
export const LIGHTBOX_DRAG_LOCK_PX = 8;
export const LIGHTBOX_DRAG_AXIS_RATIO = 1.15;
export const LIGHTBOX_SWIPE_DISTANCE_RATIO = 0.16;
export const LIGHTBOX_SWIPE_MIN_PX = 48;
export const LIGHTBOX_FLICK_MIN_PX = 26;
export const LIGHTBOX_FLICK_VELOCITY_PX_PER_MS = 0.42;
export const LIGHTBOX_DISMISS_DOWN_PX = 110;
export const LIGHTBOX_EDGE_RUBBER_FACTOR = 0.28;

export const LIGHTBOX_WHEEL_THRESHOLD_PX = 56;
export const LIGHTBOX_WHEEL_REACCEL_MIN_MS = 180;
export const LIGHTBOX_WHEEL_IDLE_RESET_MS = 140;
export const LIGHTBOX_WHEEL_AXIS_RATIO = 1.2;

export interface LightboxWheelState {
  readonly accumulatedX: number;
  readonly lastEventTs: number;
  readonly triggeredAtTs: number;
  readonly lockedUntilIdle: boolean;
  readonly lockedSign: -1 | 0 | 1;
  readonly lastAbsDeltaX: number;
  readonly valleyAbsDeltaX: number;
}

export function createInitialWheelState(): LightboxWheelState {
  return {
    accumulatedX: 0,
    lastEventTs: 0,
    triggeredAtTs: 0,
    lockedUntilIdle: false,
    lockedSign: 0,
    lastAbsDeltaX: 0,
    valleyAbsDeltaX: 0,
  };
}

export function resolveDragAxis(
  dx: number,
  dy: number,
  lockThresholdPx = LIGHTBOX_DRAG_LOCK_PX,
): LightboxDragAxis | null {
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return null;
  if (Math.hypot(dx, dy) < lockThresholdPx) return null;
  if (Math.abs(dx) >= Math.abs(dy) * LIGHTBOX_DRAG_AXIS_RATIO) {
    return "horizontal";
  }
  return "vertical";
}

export function computeRubberBandOffset(
  rawDx: number,
  canPrev: boolean,
  canNext: boolean,
  maxOvershootPx = 120,
): number {
  if (!Number.isFinite(rawDx)) return 0;
  if (rawDx > 0 && !canPrev) {
    const damped = rawDx * LIGHTBOX_EDGE_RUBBER_FACTOR;
    return Math.min(maxOvershootPx, damped);
  }
  if (rawDx < 0 && !canNext) {
    const damped = rawDx * LIGHTBOX_EDGE_RUBBER_FACTOR;
    return Math.max(-maxOvershootPx, damped);
  }
  return rawDx;
}

export function resolveHorizontalSwipeOutcome(params: {
  readonly dx: number;
  readonly elapsedMs: number;
  readonly stageWidth: number;
  readonly canPrev: boolean;
  readonly canNext: boolean;
}): LightboxSwipeOutcome {
  const { dx, elapsedMs, stageWidth, canPrev, canNext } = params;
  if (!Number.isFinite(dx) || !Number.isFinite(elapsedMs)) return "cancel";

  const safeWidth = stageWidth > 0 ? stageWidth : 800;
  const distanceThreshold = Math.max(
    LIGHTBOX_SWIPE_MIN_PX,
    safeWidth * LIGHTBOX_SWIPE_DISTANCE_RATIO,
  );
  const absDx = Math.abs(dx);
  const safeElapsed = Math.max(1, elapsedMs);
  const velocity = absDx / safeElapsed;

  const passedDistance = absDx >= distanceThreshold;
  const passedFlick =
    absDx >= LIGHTBOX_FLICK_MIN_PX && velocity >= LIGHTBOX_FLICK_VELOCITY_PX_PER_MS;

  if (!passedDistance && !passedFlick) return "cancel";
  if (dx > 0 && canPrev) return "prev";
  if (dx < 0 && canNext) return "next";
  return "cancel";
}

/**
 * Resolves macOS trackpad two-finger horizontal swipes cleanly:
 * - Captures predominantly horizontal wheel gestures (|deltaX| > |deltaY| * 1.2) so browser
 *   Back/Forward history gestures are always suppressed.
 * - Accumulates horizontal delta until threshold, then latches lockedUntilIdle for the entire
 *   inertia tail regardless of duration (>320ms), only unlocking on idle gap, direction reversal,
 *   or an unmistakable re-acceleration spike after a velocity valley.
 */
export function resolveWheelHorizontalStep(params: {
  readonly deltaX: number;
  readonly deltaY: number;
  readonly nowMs: number;
  readonly state: LightboxWheelState;
  readonly canPrev: boolean;
  readonly canNext: boolean;
}): {
  readonly step: LightboxWheelStep;
  readonly consumedHorizontal: boolean;
  readonly nextState: LightboxWheelState;
} {
  const { deltaX, deltaY, nowMs, state, canPrev, canNext } = params;
  if (!Number.isFinite(deltaX) || !Number.isFinite(deltaY) || !Number.isFinite(nowMs)) {
    return { step: null, consumedHorizontal: false, nextState: state };
  }

  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (absX < 1 || absX <= absY * LIGHTBOX_WHEEL_AXIS_RATIO) {
    return { step: null, consumedHorizontal: false, nextState: state };
  }

  const sign: -1 | 1 = deltaX > 0 ? 1 : -1;
  const idleElapsed = state.lastEventTs > 0 ? nowMs - state.lastEventTs : Number.POSITIVE_INFINITY;

  if (state.lockedUntilIdle) {
    const idleReset = idleElapsed >= LIGHTBOX_WHEEL_IDLE_RESET_MS;
    const reversed = state.lockedSign !== 0 && sign !== state.lockedSign;
    const sinceTrigger = nowMs - state.triggeredAtTs;
    const refBaseline = Math.max(state.valleyAbsDeltaX, state.lastAbsDeltaX);
    const sharpReaccel =
      sinceTrigger >= LIGHTBOX_WHEEL_REACCEL_MIN_MS &&
      state.valleyAbsDeltaX <= 12 &&
      absX >= 24 &&
      absX >= refBaseline * 2.5;

    if (!idleReset && !reversed && !sharpReaccel) {
      return {
        step: null,
        consumedHorizontal: true,
        nextState: {
          ...state,
          accumulatedX: 0,
          lastEventTs: nowMs,
          lastAbsDeltaX: absX,
          valleyAbsDeltaX: Math.min(state.valleyAbsDeltaX, absX),
        },
      };
    }
  }

  const baseAccumulated =
    state.lockedUntilIdle ||
    idleElapsed >= LIGHTBOX_WHEEL_IDLE_RESET_MS ||
    (state.accumulatedX !== 0 && Math.sign(state.accumulatedX) !== sign)
      ? 0
      : state.accumulatedX;
  const nextAccum = baseAccumulated + deltaX;

  if (nextAccum >= LIGHTBOX_WHEEL_THRESHOLD_PX) {
    return {
      step: canNext ? "next" : null,
      consumedHorizontal: true,
      nextState: {
        accumulatedX: 0,
        lastEventTs: nowMs,
        triggeredAtTs: nowMs,
        lockedUntilIdle: true,
        lockedSign: 1,
        lastAbsDeltaX: absX,
        valleyAbsDeltaX: absX,
      },
    };
  }

  if (nextAccum <= -LIGHTBOX_WHEEL_THRESHOLD_PX) {
    return {
      step: canPrev ? "prev" : null,
      consumedHorizontal: true,
      nextState: {
        accumulatedX: 0,
        lastEventTs: nowMs,
        triggeredAtTs: nowMs,
        lockedUntilIdle: true,
        lockedSign: -1,
        lastAbsDeltaX: absX,
        valleyAbsDeltaX: absX,
      },
    };
  }

  return {
    step: null,
    consumedHorizontal: true,
    nextState: {
      accumulatedX: nextAccum,
      lastEventTs: nowMs,
      triggeredAtTs: 0,
      lockedUntilIdle: false,
      lockedSign: 0,
      lastAbsDeltaX: absX,
      valleyAbsDeltaX: absX,
    },
  };
}

/**
 * Computes exact per-axis pan limits for an object-contain fitted image at the given zoom factor.
 * Supports either pre-measured rendered image dimensions or fitting intrinsic image dimensions
 * inside the available padded box without upscaling small thumbnails past 1x.
 */
export function computeZoomPanBounds(params: {
  readonly stageWidth: number;
  readonly stageHeight: number;
  readonly availableWidth?: number;
  readonly availableHeight?: number;
  readonly renderedWidth?: number;
  readonly renderedHeight?: number;
  readonly imageWidth: number;
  readonly imageHeight: number;
  readonly zoom: number;
}): { readonly maxPanX: number; readonly maxPanY: number } {
  const {
    stageWidth,
    stageHeight,
    availableWidth,
    availableHeight,
    renderedWidth,
    renderedHeight,
    imageWidth,
    imageHeight,
    zoom,
  } = params;
  if (
    !Number.isFinite(stageWidth) ||
    !Number.isFinite(stageHeight) ||
    stageWidth <= 0 ||
    stageHeight <= 0 ||
    !Number.isFinite(zoom) ||
    zoom <= 1
  ) {
    return { maxPanX: 0, maxPanY: 0 };
  }

  let fittedW: number;
  let fittedH: number;
  if (
    renderedWidth !== undefined &&
    renderedHeight !== undefined &&
    Number.isFinite(renderedWidth) &&
    Number.isFinite(renderedHeight) &&
    renderedWidth > 0 &&
    renderedHeight > 0
  ) {
    fittedW = renderedWidth;
    fittedH = renderedHeight;
  } else {
    const boxW =
      availableWidth !== undefined && Number.isFinite(availableWidth) && availableWidth > 0
        ? availableWidth
        : stageWidth;
    const boxH =
      availableHeight !== undefined && Number.isFinite(availableHeight) && availableHeight > 0
        ? availableHeight
        : stageHeight;
    if (
      Number.isFinite(imageWidth) &&
      Number.isFinite(imageHeight) &&
      imageWidth > 0 &&
      imageHeight > 0
    ) {
      // max-w-full / max-h-full shrinks oversized images to fit boxW x boxH but never upscales small ones.
      const scale = Math.min(1, boxW / imageWidth, boxH / imageHeight);
      fittedW = imageWidth * scale;
      fittedH = imageHeight * scale;
    } else {
      fittedW = boxW;
      fittedH = boxH;
    }
  }

  return {
    maxPanX: Math.max(0, (fittedW * zoom - stageWidth) / 2),
    maxPanY: Math.max(0, (fittedH * zoom - stageHeight) / 2),
  };
}

export function clampPanOffset(
  pan: { readonly x: number; readonly y: number },
  bounds: { readonly maxPanX: number; readonly maxPanY: number },
): { readonly x: number; readonly y: number } {
  return {
    x: Math.max(-bounds.maxPanX, Math.min(bounds.maxPanX, pan.x)),
    y: Math.max(-bounds.maxPanY, Math.min(bounds.maxPanY, pan.y)),
  };
}

export function computeFilmstripWindow(
  currentIndex: number,
  totalLoaded: number,
  radius = 18,
): { readonly start: number; readonly end: number } {
  if (totalLoaded <= 0) return { start: 0, end: 0 };
  const clamped = Math.max(0, Math.min(currentIndex, totalLoaded - 1));
  const safeRadius = Math.max(1, Math.floor(radius));
  const maxWindow = safeRadius * 2 + 1;
  if (totalLoaded <= maxWindow) {
    return { start: 0, end: totalLoaded };
  }
  let start = clamped - safeRadius;
  let end = clamped + safeRadius + 1;
  if (start < 0) {
    end = Math.min(totalLoaded, end - start);
    start = 0;
  } else if (end > totalLoaded) {
    start = Math.max(0, start - (end - totalLoaded));
    end = totalLoaded;
  }
  return { start, end };
}
