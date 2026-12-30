import { afterEach, describe, expect, mock, test } from "bun:test";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { type ReactNode, useState } from "react";
import type { DesiredMediaSize } from "../models/media-router.ts";
import { BridgeSessionProvider } from "../viewmodels/BridgeSessionContext.tsx";
import { ImmersiveLightbox, type LightboxPhotoItem } from "./ImmersiveLightbox.tsx";

const MOCK_PHOTOS: readonly LightboxPhotoItem[] = [
  {
    localId: "P1",
    filename: "IMG_0001.HEIC",
    dayKey: "2026-12-14",
    creationTs: 1_797_206_400,
    captureTzOffset: 28800,
    pixelWidth: 4032,
    pixelHeight: 3024,
    cloudSyncTier: "hd_preview",
    r2ThumbKey: "thumbs/p1.jpg",
    r2PreviewKey: "previews/p1.jpg",
    captionZh: "第一张测试照片",
  },
  {
    localId: "P2",
    filename: "IMG_0002.HEIC",
    dayKey: "2026-12-14",
    creationTs: 1_797_206_460,
    captureTzOffset: 28800,
    pixelWidth: 1080,
    pixelHeight: 1920,
    cloudSyncTier: "hd_preview",
    r2ThumbKey: "thumbs/p2.jpg",
    r2PreviewKey: "previews/p2.jpg",
    captionZh: "第二张测试照片",
  },
  {
    localId: "P3",
    filename: "IMG_0003.HEIC",
    dayKey: "2026-12-14",
    creationTs: 1_797_206_520,
    captureTzOffset: 28800,
    pixelWidth: 4032,
    pixelHeight: 3024,
    cloudSyncTier: "hd_preview",
    r2ThumbKey: "thumbs/p3.jpg",
    r2PreviewKey: "previews/p3.jpg",
    captionZh: "第三张测试照片",
  },
  {
    localId: "P4",
    filename: "IMG_0004.HEIC",
    dayKey: "2026-12-14",
    creationTs: 1_797_206_580,
    captureTzOffset: 28800,
    pixelWidth: 4032,
    pixelHeight: 3024,
    cloudSyncTier: "hd_preview",
    r2ThumbKey: "thumbs/p4.jpg",
    r2PreviewKey: "previews/p4.jpg",
    captionZh: "第四张测试照片",
  },
];

const originalFetch = globalThis.fetch;

function renderWithOfflineBridge(ui: ReactNode) {
  globalThis.fetch = mock(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (url.includes("/api/session")) {
      return Response.json({
        user: { email: "nocoo@gmail.com", name: "Nocoo" },
        environment: "local",
        bridge: { registered: false },
      });
    }
    return Response.json({}, { status: 404 });
  }) as unknown as typeof fetch;

  return render(<BridgeSessionProvider>{ui}</BridgeSessionProvider>);
}

/**
 * Mirrors real view parents (OrganizeDayView / PhotosView / DayTheaterView) that store
 * photoId and derive index from render closures rather than functional prev => prev + 1.
 */
function RealisticParentHarness({
  initialPhotoId = "P1",
  onCustomKey,
  showResolutionSwitch = true,
}: {
  readonly initialPhotoId?: string;
  readonly onCustomKey?: (key: string, photoId: string) => void;
  readonly showResolutionSwitch?: boolean;
}) {
  const [state, setState] = useState<{
    readonly photoId: string;
    readonly size: DesiredMediaSize;
  } | null>({ photoId: initialPhotoId, size: "hd" });

  const currentIndex = state ? MOCK_PHOTOS.findIndex((p) => p.localId === state.photoId) : -1;

  return (
    <div>
      <button type="button" data-testid="background-btn">
        Background Button
      </button>
      <ImmersiveLightbox
        open={state !== null}
        photos={MOCK_PHOTOS}
        currentIndex={currentIndex}
        desiredSize={state?.size ?? "hd"}
        showResolutionSwitch={showResolutionSwitch}
        onDesiredSizeChange={(size) => setState((prev) => (prev ? { ...prev, size } : null))}
        onClose={() => setState(null)}
        onPrev={() => {
          const prev = MOCK_PHOTOS[currentIndex - 1];
          if (prev) setState({ photoId: prev.localId, size: "hd" });
        }}
        onNext={() => {
          const next = MOCK_PHOTOS[currentIndex + 1];
          if (next) setState({ photoId: next.localId, size: "hd" });
        }}
        onSelectIndex={(idx) => {
          const target = MOCK_PHOTOS[idx];
          if (target) setState({ photoId: target.localId, size: "hd" });
        }}
        onKeyDown={(e, photo) => onCustomKey?.(e.key, photo.localId)}
        renderBottomBar={(photo) => (
          <div className="flex items-center gap-2">
            <span data-testid="active-caption">{photo.filename}</span>
            <button type="button" data-testid="triage-keep-btn">
              保留
            </button>
          </div>
        )}
      />
    </div>
  );
}

function setNonZeroStageSize(stage: HTMLElement, width = 1000, height = 660) {
  Object.defineProperty(stage, "clientWidth", { configurable: true, value: width });
  Object.defineProperty(stage, "clientHeight", { configurable: true, value: height });
}

afterEach(() => {
  cleanup();
  globalThis.fetch = originalFetch;
});

describe("ImmersiveLightbox full-screen FLIP swipe, rapid triage, focus trap, and zoom behavior", () => {
  test("commits target photo IMMEDIATELY on non-zero stage so rapid ArrowRight+X, ArrowRight+ArrowRight, ArrowRight+ArrowLeft, and filmstrip jump never mis-target or drop steps (P1-1, P1-2)", () => {
    const customKeys: string[] = [];
    const { getByLabelText, getByTestId } = renderWithOfflineBridge(
      <RealisticParentHarness onCustomKey={(k, id) => customKeys.push(`${k}:${id}`)} />,
    );
    const stage = document.querySelector('[data-lightbox-stage="true"]') as HTMLElement;
    setNonZeroStageSize(stage, 1000, 660);

    expect(getByTestId("active-caption").textContent).toBe("IMG_0001.HEIC");

    // P1-1: ArrowRight immediately switches active photo to P2 BEFORE the 240ms FLIP animation ends,
    // so pressing X right away targets P2 (NEVER P1)!
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(getByTestId("active-caption").textContent).toBe("IMG_0002.HEIC");
    fireEvent.keyDown(window, { key: "x" });
    expect(customKeys).toEqual(["x:P2"]);

    // P1-2: Rapid ArrowRight + ArrowRight inside the same batch advances P2 -> P4 (zero lost steps)
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(getByTestId("active-caption").textContent).toBe("IMG_0004.HEIC");

    // P1-2: Rapid ArrowLeft + ArrowRight from P3 returns cleanly to P3
    fireEvent.click(getByLabelText("跳转到第 3 张 IMG_0003.HEIC"));
    expect(getByTestId("active-caption").textContent).toBe("IMG_0003.HEIC");
    act(() => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    expect(getByTestId("active-caption").textContent).toBe("IMG_0003.HEIC");

    // P1-2: Filmstrip jump immediately overrides any in-flight FLIP animation cleanly
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.click(getByLabelText("跳转到第 1 张 IMG_0001.HEIC"));
    expect(getByTestId("active-caption").textContent).toBe("IMG_0001.HEIC");
  });

  test("keeps K/X/Z/I working after clicking buttons, respects radiogroup arrows, traps Tab focus, and makes hidden pure-mode chrome inert (P2-3, P2-4)", () => {
    const customKeys: string[] = [];
    const { getByRole, getByTestId, getByLabelText, queryByRole } = renderWithOfflineBridge(
      <RealisticParentHarness onCustomKey={(k, id) => customKeys.push(`${k}:${id}`)} />,
    );

    const dialog = getByRole("dialog");
    // Background tree is inert & aria-hidden while modal is open
    const bgBtn = getByTestId("background-btn");
    expect(bgBtn.closest("[inert]")).not.toBeNull();

    // P2-4: After focusing a triage button, K/X/Z/I STILL work, while Space does NOT double-fire global handler
    const keepBtn = getByTestId("triage-keep-btn");
    keepBtn.focus();
    fireEvent.keyDown(keepBtn, { key: "x", bubbles: true });
    expect(customKeys).toEqual(["x:P1"]);
    fireEvent.keyDown(keepBtn, { key: " ", bubbles: true });
    expect(customKeys).toEqual(["x:P1"]);

    // P2-4: ArrowRight inside the resolution radiogroup switches 2048px -> 原图 WITHOUT sliding the photo
    const hdRadio = getByRole("radio", { name: "2048px" });
    hdRadio.focus();
    fireEvent.keyDown(hdRadio, { key: "ArrowRight", bubbles: true });
    expect(getByRole("radio", { name: "原图" }).getAttribute("aria-checked")).toBe("true");
    expect(getByTestId("active-caption").textContent).toBe("IMG_0001.HEIC");

    // P2-3: Entering pure-immersive mode (I) makes header/footer/arrows inert & returns focus to dialog
    keepBtn.focus();
    fireEvent.keyDown(window, { key: "i" });
    expect(dialog.getAttribute("data-chrome-visible")).toBe("false");
    expect(document.activeElement).toBe(dialog);
    expect(keepBtn.closest("[inert]")).not.toBeNull();
    // Pressing Tab in pure mode keeps focus trapped on dialog
    fireEvent.keyDown(window, { key: "Tab" });
    expect(document.activeElement).toBe(dialog);

    // Restore chrome & close -> background inert is removed
    fireEvent.keyDown(window, { key: "i" });
    expect(getByLabelText("纯享模式")).toBeTruthy();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(queryByRole("dialog")).toBeNull();
    expect(bgBtn.closest("[inert]")).toBeNull();
  });

  test("supports horizontal pointer drag, trackpad wheel, swipe-down dismiss, and cancels pending single-tap timer across photo changes (P2-5, P2-8)", async () => {
    const { getByTestId, getByRole } = renderWithOfflineBridge(
      <RealisticParentHarness initialPhotoId="P1" />,
    );
    const dialog = getByRole("dialog");
    const stage = dialog.querySelector('[data-lightbox-stage="true"]') as HTMLElement;
    setNonZeroStageSize(stage, 1000, 660);

    // P2-8: Single tap on P1 followed immediately by ArrowRight to P2 MUST cancel P1's tap timer
    // so P2's HUD stays visible!
    fireEvent.pointerDown(stage, {
      pointerId: 10,
      isPrimary: true,
      button: 0,
      clientX: 500,
      clientY: 300,
    });
    fireEvent.pointerUp(stage, { pointerId: 10, isPrimary: true, clientX: 500, clientY: 300 });
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(getByTestId("active-caption").textContent).toBe("IMG_0002.HEIC");
    await new Promise((r) => setTimeout(r, 240));
    expect(dialog.getAttribute("data-chrome-visible")).toBe("true");

    // Pointer swipe LEFT advances P2 -> P3
    fireEvent.pointerDown(stage, {
      pointerId: 1,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 300,
    });
    fireEvent.pointerMove(stage, { pointerId: 1, isPrimary: true, clientX: 160, clientY: 305 });
    fireEvent.pointerUp(stage, { pointerId: 1, isPrimary: true, clientX: 160, clientY: 305 });
    expect(getByTestId("active-caption").textContent).toBe("IMG_0003.HEIC");

    // Trackpad horizontal wheel advances P3 -> P4 and prevents browser back/forward
    const wheelNext = new WheelEvent("wheel", { deltaX: 70, deltaY: 0, cancelable: true });
    act(() => {
      stage.dispatchEvent(wheelNext);
    });
    expect(wheelNext.defaultPrevented).toBe(true);
    expect(getByTestId("active-caption").textContent).toBe("IMG_0004.HEIC");

    // Zoomed horizontal wheel ALSO prevents default (suppresses browser back/forward while zoomed)
    fireEvent.keyDown(window, { key: "z" });
    const zoomedWheel = new WheelEvent("wheel", { deltaX: -40, deltaY: 0, cancelable: true });
    act(() => {
      stage.dispatchEvent(zoomedWheel);
    });
    expect(zoomedWheel.defaultPrevented).toBe(true);
    fireEvent.keyDown(window, { key: "z" });

    // Swipe DOWN dismisses the full-screen preview
    fireEvent.pointerDown(stage, {
      pointerId: 3,
      isPrimary: true,
      button: 0,
      clientX: 300,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, { pointerId: 3, isPrimary: true, clientX: 305, clientY: 360 });
    fireEvent.pointerUp(stage, { pointerId: 3, isPrimary: true, clientX: 305, clientY: 360 });
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  test("resets recycled slide 2x transform on navigation, preserves degradation badge on initial mount, recovers mid-drag backdrop/track on ArrowRight or Z, and wraps initial Shift+Tab (Round 2 P2-1..3, P3-5)", () => {
    const { getByRole, getByText } = renderWithOfflineBridge(
      <RealisticParentHarness initialPhotoId="P2" showResolutionSwitch />,
    );
    const dialog = getByRole("dialog");
    const stage = dialog.querySelector('[data-lightbox-stage="true"]') as HTMLElement;
    const track = dialog.querySelector('[data-lightbox-track="true"]') as HTMLElement;
    setNonZeroStageSize(stage, 1000, 660);

    // P2-2: Offline R2 fallback when showResolutionSwitch=true surfaces degradation badge immediately
    // without being wiped by a parent effect!
    expect(getByText("已降级 R2 高清")).toBeTruthy();

    // P3-5: Initial focus is on dialog root -> Shift+Tab MUST wrap cleanly to the last visible focusable inside dialog
    expect(document.activeElement).toBe(dialog);
    fireEvent.keyDown(dialog, { key: "Tab", shiftKey: true, bubbles: true });
    expect(dialog.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).not.toBe(dialog);

    // P2-1: Zoom P2 to 2x, then press ArrowLeft to P1 -> recycled P2 neighbor MUST reset to scale(1)
    fireEvent.keyDown(window, { key: "z" });
    const p2Wrapper = dialog.querySelector('[data-lightbox-zoom-wrapper="P2"]') as HTMLElement;
    expect(p2Wrapper.style.transform).toContain("scale(2)");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(p2Wrapper.style.transform).toContain("scale(1)");

    // P2-3A: Mid-drag downward dim followed by ArrowRight MUST restore opaque backdrop rgba(6, 7, 10, 1)
    fireEvent.pointerDown(stage, {
      pointerId: 20,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, { pointerId: 20, isPrimary: true, clientX: 402, clientY: 295 });
    expect(dialog.style.backgroundColor).toContain("rgba(6, 7, 10,");
    fireEvent.keyDown(window, { key: "ArrowRight" });
    expect(dialog.style.backgroundColor).toBe("rgb(6, 7, 10)");
    fireEvent.pointerUp(stage, { pointerId: 20, isPrimary: true, clientX: 402, clientY: 295 });

    // P2-3B: Mid-drag horizontal offset followed by Z (zoom) MUST reset track offset to 0px and backdrop to opaque
    fireEvent.pointerDown(stage, {
      pointerId: 21,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, { pointerId: 21, isPrimary: true, clientX: 310, clientY: 202 });
    fireEvent.keyDown(window, { key: "z" });
    expect(track.style.transform).toBe("translate3d(0px, 0px, 0px)");
    expect(dialog.style.backgroundColor).toBe("rgb(6, 7, 10)");
    fireEvent.pointerUp(stage, { pointerId: 21, isPrimary: true, clientX: 310, clientY: 202 });
    expect(track.style.transform).toBe("translate3d(0px, 0px, 0px)");

    // P2-3C (Round 3): Mid-drag downward offset on FIRST photo (P1) + out-of-bounds ArrowLeft MUST still
    // reset BOTH backdrop opacity and track transform!
    fireEvent.keyDown(window, { key: "z" });
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    fireEvent.pointerDown(stage, {
      pointerId: 22,
      isPrimary: true,
      button: 0,
      clientX: 400,
      clientY: 200,
    });
    fireEvent.pointerMove(stage, { pointerId: 22, isPrimary: true, clientX: 402, clientY: 295 });
    expect(track.style.transform).toBe("translate3d(0px, 95px, 0px)");
    fireEvent.keyDown(window, { key: "ArrowLeft" });
    expect(track.style.transform).toBe("translate3d(0px, 0px, 0px)");
    expect(dialog.style.backgroundColor).toBe("rgb(6, 7, 10)");
    fireEvent.pointerUp(stage, { pointerId: 22, isPrimary: true, clientX: 402, clientY: 295 });
  });
});
