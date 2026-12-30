import { describe, expect, test } from "bun:test";
import {
  LIGHTBOX_WHEEL_IDLE_RESET_MS,
  clampPanOffset,
  computeFilmstripWindow,
  computeRubberBandOffset,
  computeZoomPanBounds,
  createInitialWheelState,
  resolveDragAxis,
  resolveHorizontalSwipeOutcome,
  resolveWheelHorizontalStep,
} from "./lightbox.ts";

describe("lightbox pure gesture & filmstrip math", () => {
  test("locks drag axis cleanly once movement passes threshold", () => {
    expect(resolveDragAxis(4, 2)).toBeNull();
    expect(resolveDragAxis(12, 3)).toBe("horizontal");
    expect(resolveDragAxis(-15, 8)).toBe("horizontal");
    expect(resolveDragAxis(4, 14)).toBe("vertical");
    expect(resolveDragAxis(10, 10)).toBe("vertical");
  });

  test("applies rubber-band damping only past unavailable edges", () => {
    expect(computeRubberBandOffset(80, true, true)).toBe(80);
    expect(computeRubberBandOffset(-80, true, true)).toBe(-80);
    expect(computeRubberBandOffset(100, false, true)).toBeCloseTo(28, 6);
    expect(computeRubberBandOffset(1000, false, true)).toBe(120);
    expect(computeRubberBandOffset(-100, true, false)).toBeCloseTo(-28, 6);
    expect(computeRubberBandOffset(-1000, true, false)).toBe(-120);
  });

  test("resolves drag distance and fast flick outcomes respecting edge bounds", () => {
    expect(
      resolveHorizontalSwipeOutcome({
        dx: -180,
        elapsedMs: 400,
        stageWidth: 1000,
        canPrev: true,
        canNext: true,
      }),
    ).toBe("next");

    expect(
      resolveHorizontalSwipeOutcome({
        dx: 180,
        elapsedMs: 400,
        stageWidth: 1000,
        canPrev: true,
        canNext: true,
      }),
    ).toBe("prev");

    // Fast flick over 36px in 50ms (0.72 px/ms >= 0.42 px/ms)
    expect(
      resolveHorizontalSwipeOutcome({
        dx: -36,
        elapsedMs: 50,
        stageWidth: 1200,
        canPrev: true,
        canNext: true,
      }),
    ).toBe("next");

    // Slow short drag cancels
    expect(
      resolveHorizontalSwipeOutcome({
        dx: -40,
        elapsedMs: 300,
        stageWidth: 1000,
        canPrev: true,
        canNext: true,
      }),
    ).toBe("cancel");

    // Blocked edge cancels even on huge drag
    expect(
      resolveHorizontalSwipeOutcome({
        dx: 240,
        elapsedMs: 120,
        stageWidth: 1000,
        canPrev: false,
        canNext: true,
      }),
    ).toBe("cancel");
  });

  test("tracks macOS trackpad two-finger horizontal swipes and suppresses inertia overshoot", () => {
    let state = createInitialWheelState();

    // Vertical scroll is ignored
    const vertical = resolveWheelHorizontalStep({
      deltaX: 2,
      deltaY: 45,
      nowMs: 1000,
      state,
      canPrev: true,
      canNext: true,
    });
    expect(vertical.step).toBeNull();
    expect(vertical.consumedHorizontal).toBe(false);

    // Small horizontal accumulation below threshold
    const step1 = resolveWheelHorizontalStep({
      deltaX: 30,
      deltaY: 2,
      nowMs: 1010,
      state,
      canPrev: true,
      canNext: true,
    });
    expect(step1.step).toBeNull();
    expect(step1.consumedHorizontal).toBe(true);
    state = step1.nextState;

    // Crosses threshold -> emits single "next" step
    const step2 = resolveWheelHorizontalStep({
      deltaX: 32,
      deltaY: 1,
      nowMs: 1025,
      state,
      canPrev: true,
      canNext: true,
    });
    expect(step2.step).toBe("next");
    expect(step2.consumedHorizontal).toBe(true);
    state = step2.nextState;

    // Trailing macOS inertia events even >500ms after trigger are STILL suppressed as long as
    // events arrive continuously without an idle gap or sharp re-acceleration!
    for (let i = 0; i < 12; i += 1) {
      const decayDelta = Math.max(4, 24 - i * 2);
      const inertia = resolveWheelHorizontalStep({
        deltaX: decayDelta,
        deltaY: 0,
        nowMs: 1060 + i * 50, // spans 1060ms -> 1610ms (>580ms tail!)
        state,
        canPrev: true,
        canNext: true,
      });
      expect(inertia.step).toBeNull();
      expect(inertia.consumedHorizontal).toBe(true);
      state = inertia.nextState;
    }

    // Reversing direction immediately unlocks and moves to "prev"
    const reverse = resolveWheelHorizontalStep({
      deltaX: -64,
      deltaY: 0,
      nowMs: 1640,
      state,
      canPrev: true,
      canNext: true,
    });
    expect(reverse.step).toBe("prev");
    state = reverse.nextState;

    // After genuine idle gap (>= 140ms), same-direction swipe advances again
    const afterIdle = resolveWheelHorizontalStep({
      deltaX: -64,
      deltaY: 0,
      nowMs: 1640 + LIGHTBOX_WHEEL_IDLE_RESET_MS + 20,
      state,
      canPrev: true,
      canNext: true,
    });
    expect(afterIdle.step).toBe("prev");
  });

  test("computes image-fitted per-axis zoom pan bounds so narrow portraits cannot be dragged offscreen", () => {
    // Portrait 1080x1920 on 1440x660 stage: fittedW = 371.25, fittedH = 660.
    // At 2x zoom: 742.5 < 1440 -> maxPanX MUST be 0; 1320 > 660 -> maxPanY = 330.
    const portraitBounds = computeZoomPanBounds({
      stageWidth: 1440,
      stageHeight: 660,
      imageWidth: 1080,
      imageHeight: 1920,
      zoom: 2,
    });
    expect(portraitBounds.maxPanX).toBe(0);
    expect(portraitBounds.maxPanY).toBeCloseTo(330, 3);
    expect(clampPanOffset({ x: 500, y: 500 }, portraitBounds)).toEqual({ x: 0, y: 330 });

    // Wide panoramic 4000x1000 inside padded 888px available width on 1000x800 stage:
    // fittedW = 888, fittedH = 222 -> 2x width = 1776 -> maxPanX = (1776 - 1000) / 2 = 388.
    const panoBounds = computeZoomPanBounds({
      stageWidth: 1000,
      stageHeight: 800,
      availableWidth: 888,
      availableHeight: 800,
      imageWidth: 4000,
      imageHeight: 1000,
      zoom: 2,
    });
    expect(panoBounds.maxPanX).toBeCloseTo(388, 3);
    expect(panoBounds.maxPanY).toBe(0);

    // Small 300x200 thumbnail does NOT upscale past 1x; 2x width=600 < 1000 -> maxPanX = 0, maxPanY = 0.
    const smallThumbBounds = computeZoomPanBounds({
      stageWidth: 1000,
      stageHeight: 800,
      imageWidth: 300,
      imageHeight: 200,
      zoom: 2,
    });
    expect(smallThumbBounds).toEqual({ maxPanX: 0, maxPanY: 0 });
  });

  test("computes bounded filmstrip windows cleanly across tiny and massive libraries", () => {
    expect(computeFilmstripWindow(0, 0)).toEqual({ start: 0, end: 0 });
    expect(computeFilmstripWindow(2, 5, 10)).toEqual({ start: 0, end: 5 });
    expect(computeFilmstripWindow(0, 500, 10)).toEqual({ start: 0, end: 21 });
    expect(computeFilmstripWindow(250, 500, 10)).toEqual({ start: 240, end: 261 });
    expect(computeFilmstripWindow(499, 500, 10)).toEqual({ start: 479, end: 500 });
  });
});
