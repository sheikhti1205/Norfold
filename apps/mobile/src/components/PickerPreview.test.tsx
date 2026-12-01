// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EmojiPicker } from "./EmojiPicker";
import {
  PREVIEW_EDGE_PX,
  PREVIEW_HOLD_MS,
  PREVIEW_HOVER_MS,
  PREVIEW_MEDIA_SIZE_PX,
  placePreview,
} from "./PickerPreview";

/**
 * jsdom has no PointerEvent, and the preview reads `clientX`/`clientY` and
 * `pointerType` off the native event, so the events are MouseEvents of the
 * pointer type.
 */
function firePointer(
  element: Element,
  type: "pointerover" | "pointerout" | "pointerdown" | "pointermove" | "pointerup",
  init: { clientX?: number; clientY?: number; pointerType?: string; pointerId?: number } = {},
) {
  const event = new MouseEvent(type, {
    bubbles: true,
    cancelable: true,
    button: 0,
    clientX: init.clientX ?? 0,
    clientY: init.clientY ?? 0,
  });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "touch" });
  fireEvent(element, event);
}

function advance(ms: number) {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("placePreview", () => {
  const cell = { top: 500, left: 200, width: 42, height: 42 };

  it("sits above the cell when there is room", () => {
    const placement = placePreview(cell, "emoji", { width: 873, height: 700 });
    expect(placement.above).toBe(true);
    expect(placement.top).toBe(500 - 120 - 8);
    expect(placement.left).toBe(161);
  });

  it("flips below the cell when the top has no room", () => {
    const placement = placePreview({ ...cell, top: 40 }, "emoji", { width: 873, height: 700 });
    expect(placement.above).toBe(false);
    expect(placement.top).toBe(40 + 42 + 8);
  });

  it("never leaves the viewport on either axis", () => {
    // A short viewport with no room above: the flipped preview is pulled back
    // up so its bottom edge stays inside.
    const bottom = placePreview(
      { top: 40, left: 100, width: 42, height: 42 },
      "media",
      { width: 400, height: 200 },
    );
    expect(bottom.above).toBe(false);
    expect(bottom.top).toBe(200 - PREVIEW_MEDIA_SIZE_PX - PREVIEW_EDGE_PX);

    const right = placePreview({ ...cell, left: 860 }, "emoji", { width: 873, height: 700 });
    expect(right.left).toBe(873 - 120 - PREVIEW_EDGE_PX);
    const left = placePreview({ ...cell, left: 0 }, "emoji", { width: 873, height: 700 });
    expect(left.left).toBe(PREVIEW_EDGE_PX);
  });
});

describe("expression preview", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  function mount() {
    const onPick = vi.fn();
    render(<EmojiPicker onPick={onPick} />);
    const cell = screen.getByRole("button", { name: "party popper" });
    return { onPick, cell };
  }

  it("opens on a 400ms hover and closes as soon as the pointer leaves", () => {
    const { cell } = mount();
    firePointer(cell, "pointerover", { pointerType: "mouse" });
    advance(PREVIEW_HOVER_MS - 1);
    expect(screen.queryByTestId("expression-preview")).toBeNull();

    advance(1);
    const preview = screen.getByTestId("expression-preview");
    expect(preview.getAttribute("aria-hidden")).toBe("true");
    expect(preview.textContent).toBe("🎉");
    expect(preview.getAttribute("data-kind")).toBe("emoji");

    firePointer(cell, "pointerout", { pointerType: "mouse" });
    expect(screen.queryByTestId("expression-preview")).toBeNull();
  });

  it("shows one preview at a time when the pointer moves to another cell", () => {
    const { cell } = mount();
    const other = screen.getByRole("button", { name: "pizza" });
    firePointer(cell, "pointerover", { pointerType: "mouse" });
    advance(PREVIEW_HOVER_MS);
    expect(screen.getAllByTestId("expression-preview")).toHaveLength(1);

    firePointer(cell, "pointerout", { pointerType: "mouse" });
    firePointer(other, "pointerover", { pointerType: "mouse" });
    advance(PREVIEW_HOVER_MS);
    expect(screen.getAllByTestId("expression-preview")).toHaveLength(1);
    expect(screen.getByTestId("expression-preview").textContent).toBe("🍕");
  });

  it("shows a press-and-hold preview and inserts nothing on release", () => {
    const { onPick, cell } = mount();
    firePointer(cell, "pointerdown", { pointerType: "touch" });
    advance(PREVIEW_HOLD_MS);
    expect(screen.getByTestId("expression-preview")).toBeTruthy();

    firePointer(cell, "pointerup", { pointerType: "touch" });
    expect(screen.queryByTestId("expression-preview")).toBeNull();
    fireEvent.click(cell);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("still inserts a tap shorter than the hold", () => {
    const { onPick, cell } = mount();
    firePointer(cell, "pointerdown", { pointerType: "touch" });
    advance(200);
    firePointer(cell, "pointerup", { pointerType: "touch" });
    expect(screen.queryByTestId("expression-preview")).toBeNull();
    fireEvent.click(cell);
    expect(onPick).toHaveBeenCalledWith("🎉");
  });

  it("cancels a hold that turns into a scroll, and inserts nothing", () => {
    const { onPick, cell } = mount();
    firePointer(cell, "pointerdown", { pointerType: "touch", clientX: 100, clientY: 100 });
    firePointer(cell, "pointermove", { pointerType: "touch", clientX: 100, clientY: 130 });
    advance(PREVIEW_HOLD_MS);
    expect(screen.queryByTestId("expression-preview")).toBeNull();
    firePointer(cell, "pointerup", { pointerType: "touch", clientX: 100, clientY: 130 });
    fireEvent.click(cell);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("dismisses on Escape, on an outside press and on scroll", () => {
    const { cell } = mount();
    firePointer(cell, "pointerover", { pointerType: "mouse" });
    advance(PREVIEW_HOVER_MS);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByTestId("expression-preview")).toBeNull();

    firePointer(cell, "pointerover", { pointerType: "mouse" });
    advance(PREVIEW_HOVER_MS);
    fireEvent.pointerDown(document.body);
    expect(screen.queryByTestId("expression-preview")).toBeNull();

    firePointer(cell, "pointerover", { pointerType: "mouse" });
    advance(PREVIEW_HOVER_MS);
    fireEvent.scroll(document.querySelector(".fb-emoji-scroll")!);
    expect(screen.queryByTestId("expression-preview")).toBeNull();
  });

  it("shows the preview on keyboard focus and hides it on blur", () => {
    const { cell } = mount();
    fireEvent.focusIn(cell);
    expect(screen.getByTestId("expression-preview").textContent).toBe("🎉");
    fireEvent.focusOut(cell);
    expect(screen.queryByTestId("expression-preview")).toBeNull();
  });
});
