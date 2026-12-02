// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SplitView } from "./SplitView";
import { CHAT_PANE } from "./panePreference";

const PANE = { ...CHAT_PANE, label: "Resize conversation list" };
const originalWidth = window.innerWidth;

function setWidth(value: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value });
}

/** The list is the real shape Chat renders: expanded, a collapse control and
 *  the heading the split returns focus to; collapsed, the rail's one expand
 *  control wired through the split's own ref, so focus can be handed on. */
function renderSplit(selected = false) {
  render(<SplitView selected={selected} pane={PANE}
    list={(pane) => <>
      <h1 tabIndex={-1}>List</h1>
      {pane.collapsed
        ? <button ref={pane.railToggleRef} type="button" onClick={pane.toggle}>Expand list</button>
        : <button type="button" onClick={pane.toggle}>Collapse list</button>}
    </>}
    detail={<p role="main">Thread</p>} />);
}

function listPane() {
  return document.querySelector<HTMLElement>(".fb-split-list");
}

function detailPane() {
  return document.querySelector<HTMLElement>(".fb-split-detail");
}

function splitView() {
  return document.querySelector<HTMLElement>(".fb-split-view")!;
}

function stored() {
  return JSON.parse(globalThis.localStorage.getItem(PANE.storageKey) ?? "null");
}

beforeEach(() => { setWidth(1200); globalThis.localStorage.clear(); });
afterEach(() => {
  cleanup();
  document.documentElement.style.removeProperty("font-size");
  setWidth(originalWidth);
  globalThis.localStorage.clear();
});

describe("the resizable conversation pane", () => {
  it("reserves the actual fixed list ceiling at large text", () => {
    document.documentElement.style.fontSize = "24px";
    setWidth(840);
    render(<SplitView selected={false} list={<p>List</p>} detail={<p>Details</p>} />);
    expect(document.querySelector(".fb-split-view")?.className).not.toContain("fb-split-wide");
    cleanup();
    setWidth(848); // 22rem at 24px + 320px detail.
    render(<SplitView selected={false} list={<p>List</p>} detail={<p>Details</p>} />);
    expect(document.querySelector(".fb-split-view")?.className).toContain("fb-split-wide");
  });

  it("re-evaluates the wide decision when the root text size changes after mount", async () => {
    setWidth(840);
    render(<SplitView selected={false} list={<p>List</p>} detail={<p>Details</p>} />);
    // 16px root: 22rem = 352px, detail = 840-352 = 488px — wide is viable.
    expect(document.querySelector(".fb-split-view")?.className).toContain("fb-split-wide");
    document.documentElement.style.fontSize = "32px";
    await act(async () => {});
    expect(document.querySelector(".fb-split-view")?.className).not.toContain("fb-split-wide");
  });

  it("lays out the conversation list beside an open thread on a landscape phone", () => {
    // 872x392 CSS beside the navigation rail is an 805px split container. The
    // old gate reserved the pane's 480px maximum (805 - 480 - 7 = 318 < 320)
    // and also required the 840 viewport band, so the list vanished and the
    // full 805px went to the thread with its info panel pinned open.
    setWidth(805);
    renderSplit(true);
    const view = splitView();
    expect(view.className).toContain("fb-split-wide");
    expect(listPane()!.hidden).toBe(false);
    expect(detailPane()!.hidden).toBe(false);
    // The authored 320px list, the 7px divider, the remaining 478px thread.
    expect(view.style.gridTemplateColumns).toBe("320px 7px minmax(0, 1fr)");
  });

  it("clamps a remembered wide pane so the thread keeps its 320px floor", () => {
    globalThis.localStorage.setItem(PANE.storageKey, JSON.stringify({ width: 480, collapsed: false }));
    setWidth(805);
    renderSplit(true);
    const view = splitView();
    expect(view.className).toContain("fb-split-wide");
    // 805 - 7 (divider) - 320 (thread floor) = 478. Rendering the remembered
    // 480 would leave the thread 318px.
    expect(view.style.gridTemplateColumns).toBe("478px 7px minmax(0, 1fr)");
    const listTrack = Number.parseFloat(view.style.gridTemplateColumns);
    expect(805 - listTrack - 7).toBeGreaterThanOrEqual(320);

    // Dragging further right cannot starve the thread either; the habit keeps
    // the reader's larger number for a wider window instead of being rewritten
    // to this window's clamp.
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    fireEvent.pointerDown(divider, { button: 0, clientX: 400, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientX: 500, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientX: 500, pointerId: 1 });
    expect(view.style.gridTemplateColumns).toBe("478px 7px minmax(0, 1fr)");
    expect(stored()).toEqual({ width: 480, collapsed: false });
  });

  it("advertises only the width the separator can reach on a landscape phone", () => {
    globalThis.localStorage.setItem(PANE.storageKey, JSON.stringify({ width: 480, collapsed: false }));
    setWidth(805);
    renderSplit(true);
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    // The pane's own ceiling is 480, but this window can only render 478
    // without pushing the thread below its floor. A screen reader must not be
    // promised a width the split cannot honour.
    expect(divider.getAttribute("aria-valuenow")).toBe("478");
    expect(divider.getAttribute("aria-valuemax")).toBe("478");
    expect(divider.getAttribute("aria-valuemin")).toBe("260");
  });

  it("collapses to one pane when the list would leave no usable detail width", () => {
    setWidth(880);
    const greedy = { ...PANE, minWidth: 600, maxWidth: 700, defaultWidth: 600 };
    render(<SplitView selected={false} pane={greedy}
      list={<p>List</p>}
      detail={<p role="main">Thread</p>} />);
    // A wide window is not enough: both panes need a viable width.
    expect(document.querySelector(".fb-split-view")?.className).not.toContain("fb-split-wide");
    cleanup();

    renderSplit();
    expect(document.querySelector(".fb-split-view")?.className).toContain("fb-split-wide");
  });

  it("exposes the divider as a keyboard-operable splitter with real bounds", () => {
    renderSplit();
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    expect(divider.getAttribute("aria-orientation")).toBe("vertical");
    expect(divider.getAttribute("aria-valuenow")).toBe("320");
    expect(divider.getAttribute("aria-valuemin")).toBe("260");
    expect(divider.getAttribute("aria-valuemax")).toBe("480");

    divider.focus();
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    expect(divider.getAttribute("aria-valuenow")).toBe("336");
    fireEvent.keyDown(divider, { key: "ArrowLeft", shiftKey: true });
    expect(divider.getAttribute("aria-valuenow")).toBe("288");
    fireEvent.keyDown(divider, { key: "End" });
    expect(divider.getAttribute("aria-valuenow")).toBe("480");
    fireEvent.keyDown(divider, { key: "Home" });
    expect(divider.getAttribute("aria-valuenow")).toBe("260");
    expect(stored()).toEqual({ width: 260, collapsed: false });
  });

  it("tracks the pointer and stores the habit once, on release", () => {
    renderSplit();
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    fireEvent.pointerDown(divider, { button: 0, clientX: 400, pointerId: 1 });
    fireEvent.pointerMove(divider, { clientX: 460, pointerId: 1 });
    expect(divider.getAttribute("aria-valuenow")).toBe("380");
    expect(stored()).toBeNull();
    fireEvent.pointerUp(divider, { clientX: 460, pointerId: 1 });
    expect(stored()).toEqual({ width: 380, collapsed: false });
  });

  it("treats a click on the divider as a non-event", () => {
    renderSplit();
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    fireEvent.pointerDown(divider, { button: 0, clientX: 400, pointerId: 1 });
    fireEvent.pointerUp(divider, { clientX: 400, pointerId: 1 });
    expect(divider.getAttribute("aria-valuenow")).toBe("320");
    expect(stored()).toBeNull();
  });

  it("collapses the list to its rail track and restores it from the rail's own control", () => {
    renderSplit(true);
    const list = listPane()!;
    // Captured before the collapse: the same node must stay in layout, never a
    // copy or a remount of the pane.
    const listId = list.id;
    const divider = screen.getByRole("separator", { name: "Resize conversation list" });
    divider.focus();
    fireEvent.keyDown(divider, { key: "ArrowRight" });
    fireEvent.keyDown(divider, { key: "Enter" });

    const expand = screen.getByRole("button", { name: "Expand list" });
    // The list is not gone: it keeps a 56px rail track and stays in layout.
    expect(list.hidden).toBe(false);
    expect(document.querySelector<HTMLElement>(".fb-split-view")!.style.gridTemplateColumns)
      .toBe(`${PANE.collapsedWidth}px minmax(0, 1fr)`);
    expect(list.isConnected).toBe(true);
    expect(list.id).toBe(listId);
    // The divider that was pressed is gone; focus moved to the rail's control.
    expect(document.activeElement).toBe(expand);
    expect(screen.queryByRole("separator")).toBeNull();
    expect(stored()).toEqual({ width: 336, collapsed: true });

    fireEvent.click(expand);
    expect(screen.getByRole("separator").getAttribute("aria-valuenow")).toBe("336");
    expect(list.hidden).toBe(false);
    expect(document.querySelector<HTMLElement>(".fb-split-view")!.style.gridTemplateColumns)
      .toBe("336px 7px minmax(0, 1fr)");
    // The rail control is gone; focus lands on the list heading, not <body>.
    expect(document.activeElement).toBe(document.querySelector(".fb-split-list h1"));
    expect(stored()).toEqual({ width: 336, collapsed: false });
  });

  it("restores a remembered collapse as a rail on the next visit", () => {
    globalThis.localStorage.setItem(PANE.storageKey, JSON.stringify({ width: 300, collapsed: true }));
    renderSplit(true);
    expect(listPane()!.hidden).toBe(false);
    expect(document.querySelector<HTMLElement>(".fb-split-view")!.style.gridTemplateColumns)
      .toBe(`${PANE.collapsedWidth}px minmax(0, 1fr)`);
    fireEvent.click(screen.getByRole("button", { name: "Expand list" }));
    expect(screen.getByRole("separator").getAttribute("aria-valuenow")).toBe("300");
  });

  it("keeps the expanded list when a remembered collapse has no detail to restore it from", () => {
    globalThis.localStorage.setItem(PANE.storageKey, JSON.stringify({ width: 300, collapsed: true }));
    renderSplit(false);
    // With nothing selected the list is the screen; collapsing it would leave
    // no detail to give the rest of the window to.
    expect(listPane()!.hidden).toBe(false);
    expect(screen.queryByRole("button", { name: "Expand list" })).toBeNull();
    expect(screen.getByRole("button", { name: "Collapse list" })).toBeTruthy();
  });

  it("stays a single phone pane with no splitter or rail", () => {
    setWidth(390);
    renderSplit();
    expect(screen.queryByRole("separator")).toBeNull();
    expect(screen.getByRole("button", { name: "Collapse list" })).toBeTruthy();
    // With no conversation chosen the list is the only visible pane.
    expect(screen.queryByRole("main")).toBeNull();
  });

  it("keeps portrait a single routed pane even with a stored split habit", () => {
    // 392px portrait cannot hold 260 + 7 + 320 = 587, so the same habit that
    // splits landscape must leave one pane here.
    globalThis.localStorage.setItem(PANE.storageKey, JSON.stringify({ width: 320, collapsed: false }));
    setWidth(392);
    renderSplit(true);
    expect(splitView().className).not.toContain("fb-split-wide");
    expect(listPane()!.hidden).toBe(true);
    expect(detailPane()!.hidden).toBe(false);
    expect(screen.queryByRole("separator")).toBeNull();
    expect(screen.getByRole("main")).toBeTruthy();
  });

  it("exposes one visible detail pane beside the hidden list in a routed chat", () => {
    setWidth(390);
    render(<SplitView selected pane={PANE} list={<p>List</p>}
      detail={<section className="fb-chat-page" aria-label="Conversation">
        <header className="fb-chat-header"><span>Thread</span></header>
        <p role="main">Thread body</p>
      </section>} />);
    const list = document.querySelector<HTMLElement>(".fb-split-list");
    const detail = document.querySelector<HTMLElement>(".fb-split-detail");
    expect(list).not.toBeNull();
    expect(detail).not.toBeNull();
    // The state the detail header's leading gap is scoped to: the list is out
    // of layout and its detail sibling owns the pane's leading edge.
    expect(list!.hidden).toBe(true);
    expect(detail!.hidden).toBe(false);
    expect(list!.nextElementSibling).toBe(detail);
    const header = detail!.querySelector(".fb-chat-header");
    expect(header).not.toBeNull();
    expect(header!.closest(".fb-split-detail")).toBe(detail);
    expect(screen.getByRole("main")).toBeTruthy();
  });

  it("leaves a split view that did not opt in exactly as it was", () => {
    render(<SplitView selected={false} list={<button type="button">List</button>} detail={<p>Thread</p>} />);
    expect(screen.queryByRole("separator")).toBeNull();
  });

  it("returns a new detail route to the top of its pane", () => {
    const view = (scrollKey: string) => <SplitView selected={false} scrollKey={scrollKey}
      list={<p>List</p>} detail={<p>Details</p>} />;
    const { rerender } = render(view("/settings/devices"));
    const pane = document.querySelector<HTMLElement>(".fb-split-detail")!;
    pane.scrollTop = 200;
    rerender(view("/settings/account"));
    expect(pane.scrollTop).toBe(0);
  });
});
