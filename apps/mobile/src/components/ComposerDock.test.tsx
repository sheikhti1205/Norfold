// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ComposerDock, DOCK_MIN_HEIGHT_PX } from "./ComposerDock";
import { pickerBucket, pickerGeometryStorageKey, readPickerGeometry, writePickerGeometry } from "./pickerGeometry";

/**
 * jsdom has no PointerEvent, and the drag reads `clientY`/`pointerType` off the
 * native event, so the events are built as MouseEvents of the pointer type.
 */
function firePointer(
  element: Element,
  type: "pointerdown" | "pointermove" | "pointerup",
  init: { clientY: number; pointerType?: string; pointerId?: number },
) {
  const event = new MouseEvent(type, { bubbles: true, cancelable: true, button: 0, clientY: init.clientY });
  Object.defineProperty(event, "pointerId", { value: init.pointerId ?? 1 });
  Object.defineProperty(event, "pointerType", { value: init.pointerType ?? "touch" });
  fireEvent(element, event);
}

function setViewport(width: number, height: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: width });
  Object.defineProperty(window, "innerHeight", { configurable: true, writable: true, value: height });
  act(() => {
    window.dispatchEvent(new Event("resize"));
  });
}

function renderDock(heightPx = 300, accountId: string | null = "account-a") {
  render(
    <ComposerDock heightPx={heightPx} accountId={accountId} label="Picker" onRequestClose={() => undefined}>
      <div data-testid="dock-body" />
    </ComposerDock>,
  );
  const separator = screen.getByRole("separator");
  return {
    separator,
    value: () => Number(separator.getAttribute("aria-valuenow")),
    min: () => Number(separator.getAttribute("aria-valuemin")),
    max: () => Number(separator.getAttribute("aria-valuemax")),
  };
}

describe("ComposerDock resize", () => {
  beforeEach(() => {
    localStorage.clear();
    // 873 x 393 landscape: the 55% ceiling is 216px.
    setViewport(873, 393);
  });

  afterEach(() => {
    cleanup();
    localStorage.clear();
  });

  it("exposes the pane's top edge as a horizontal separator with px values", () => {
    const dock = renderDock(300);
    expect(dock.separator.getAttribute("aria-orientation")).toBe("horizontal");
    expect(dock.separator.tabIndex).toBe(0);
    // The band (300) is above the ceiling (216), so the pane starts clamped.
    expect(dock.value()).toBe(216);
    expect(dock.min()).toBe(DOCK_MIN_HEIGHT_PX);
    expect(dock.max()).toBe(216);
  });

  it("moves the arrow, page, Home and End keys by their steps", () => {
    setViewport(873, 600);
    const dock = renderDock(200);
    expect(dock.max()).toBe(330);
    expect(dock.value()).toBe(200);

    fireEvent.keyDown(dock.separator, { key: "ArrowUp" });
    expect(dock.value()).toBe(200 + 16);
    fireEvent.keyDown(dock.separator, { key: "PageUp" });
    expect(dock.value()).toBe(200 + 16 + 64);
    fireEvent.keyDown(dock.separator, { key: "Home" });
    expect(dock.value()).toBe(DOCK_MIN_HEIGHT_PX);
    fireEvent.keyDown(dock.separator, { key: "End" });
    expect(dock.value()).toBe(330);
  });

  it("drags the height live and clamps it to the floor and the ceiling", () => {
    setViewport(873, 600);
    const dock = renderDock(200);
    expect(dock.max()).toBe(330);

    firePointer(dock.separator, "pointerdown", { clientY: 400 });
    firePointer(dock.separator, "pointermove", { clientY: 350 });
    // The handle is the top edge: dragging up 50px makes the pane 50px taller.
    expect(dock.value()).toBe(250);

    firePointer(dock.separator, "pointermove", { clientY: -1000 });
    expect(dock.value()).toBe(330);
    firePointer(dock.separator, "pointermove", { clientY: 2000 });
    expect(dock.value()).toBe(DOCK_MIN_HEIGHT_PX);

    firePointer(dock.separator, "pointermove", { clientY: 350 });
    firePointer(dock.separator, "pointerup", { clientY: 350 });
    expect(dock.value()).toBe(250);
  });

  it("writes the chosen height once the drag ends, never during the move", () => {
    setViewport(873, 600);
    const dock = renderDock(200);
    const key = pickerGeometryStorageKey("account-a");
    const bucket = pickerBucket(873, 600);

    firePointer(dock.separator, "pointerdown", { clientY: 400 });
    firePointer(dock.separator, "pointermove", { clientY: 380 });
    firePointer(dock.separator, "pointermove", { clientY: 360 });
    firePointer(dock.separator, "pointermove", { clientY: 340 });
    // Three frames of drag, nothing stored: a commit is a settled height.
    expect(localStorage.getItem(key)).toBeNull();

    firePointer(dock.separator, "pointerup", { clientY: 340 });
    expect(readPickerGeometry("account-a", bucket)?.heightPx).toBe(260);
  });

  it("marks the pane as resizing so the height transition is off mid-drag", () => {
    const dock = renderDock(200);
    const pane = screen.getByTestId("composer-dock");
    expect(pane.getAttribute("data-resizing")).toBeNull();
    firePointer(dock.separator, "pointerdown", { clientY: 400 });
    expect(pane.getAttribute("data-resizing")).toBe("true");
    firePointer(dock.separator, "pointerup", { clientY: 400 });
    expect(pane.getAttribute("data-resizing")).toBeNull();
  });

  it("restores this account's remembered height for this screen", () => {
    writePickerGeometry("account-a", pickerBucket(873, 393), { heightPx: 210, widthPx: 873 });
    const dock = renderDock(300);
    expect(dock.value()).toBe(210);
  });

  it("clamps an out-of-range remembered height on restore", () => {
    writePickerGeometry("account-a", pickerBucket(873, 393), { heightPx: 900, widthPx: 873 });
    const dock = renderDock(300);
    expect(dock.value()).toBe(216);
  });

  it("keeps each account's own memory on the same device", () => {
    writePickerGeometry("account-a", pickerBucket(873, 393), { heightPx: 210, widthPx: 873 });
    const first = renderDock(300, "account-a");
    expect(first.value()).toBe(210);
    cleanup();

    const second = renderDock(300, "account-b");
    expect(second.value()).toBe(216);
  });

  it("restores the other screen's memory after a rotation", () => {
    const landscape = pickerBucket(873, 393);
    const portrait = pickerBucket(393, 873);
    writePickerGeometry("account-a", landscape, { heightPx: 200, widthPx: 873 });
    writePickerGeometry("account-a", portrait, { heightPx: 320, widthPx: 393 });

    const dock = renderDock(300);
    expect(dock.value()).toBe(200);

    setViewport(393, 873);
    // 55% of 873 is 480px, so 320 is inside the band.
    expect(dock.value()).toBe(320);
    expect(dock.max()).toBe(480);
  });

  it("starts from the measured band when nothing is remembered", () => {
    const dock = renderDock(190);
    expect(dock.value()).toBe(190);
  });

  it("survives a reload: the written height comes back on a fresh mount", () => {
    setViewport(873, 600);
    const first = renderDock(200);
    firePointer(first.separator, "pointerdown", { clientY: 400 });
    firePointer(first.separator, "pointermove", { clientY: 380 });
    firePointer(first.separator, "pointerup", { clientY: 380 });
    expect(first.value()).toBe(220);
    cleanup();

    // A reload is a fresh mount reading the same device storage.
    const second = renderDock(300);
    expect(second.value()).toBe(220);
  });

  it("keeps the memory across a resize inside the same bucket", () => {
    setViewport(873, 600);
    const dock = renderDock(200);
    firePointer(dock.separator, "pointerdown", { clientY: 400 });
    firePointer(dock.separator, "pointermove", { clientY: 380 });
    firePointer(dock.separator, "pointerup", { clientY: 380 });
    expect(dock.value()).toBe(220);

    // 876 x 604 quantises to the same bucket as 873 x 600.
    setViewport(876, 604);
    expect(dock.value()).toBe(220);
  });
});
