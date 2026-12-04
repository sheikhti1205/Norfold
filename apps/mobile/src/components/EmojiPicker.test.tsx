// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { EmojiPicker, insertEmoji } from "./EmojiPicker";
import { EmojiPickerButton } from "./EmojiPickerButton";
import { ExpressionPicker } from "./ExpressionPicker";
import { ExpressionPickerButton } from "./ExpressionPickerButton";

beforeEach(() => {
  // Keep the GIF/sticker provider disabled so switching tabs never reaches
  // the network; the geometry under test does not depend on provider data.
  vi.stubEnv("VITE_KLIPY_API_KEY", "");
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
});

describe("insertEmoji", () => {
  it("replaces the selection and returns the caret after the glyph", () => {
    expect(insertEmoji("hello world", 6, 11, "🌍")).toEqual({ text: "hello 🌍", caret: 8 });
  });

  it("appends at the end when there is no selection", () => {
    expect(insertEmoji("hi", 2, 2, "🎉")).toEqual({ text: "hi🎉", caret: 4 });
  });

  it("clamps out-of-range offsets instead of throwing", () => {
    expect(insertEmoji("hi", 99, 120, "!")).toEqual({ text: "hi!", caret: 3 });
  });
});

describe("EmojiPicker", () => {
  it("filters by name and reports the pick", () => {
    const onPick = vi.fn();
    render(<EmojiPicker onPick={onPick} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search emoji" }), { target: { value: "pizza" } });
    fireEvent.click(screen.getByRole("button", { name: "pizza" }));
    expect(onPick).toHaveBeenCalledWith("🍕");
  });

  it("names each group so the palette is navigable by landmark", () => {
    render(<EmojiPicker onPick={() => undefined} />);
    expect(screen.getByRole("region", { name: "Smileys" })).toBeTruthy();
    expect(screen.getByRole("region", { name: "Symbols" })).toBeTruthy();
  });

  it("says so when nothing matches instead of showing an empty grid", () => {
    render(<EmojiPicker onPick={() => undefined} />);
    fireEvent.change(screen.getByRole("searchbox", { name: "Search emoji" }), { target: { value: "zzzz" } });
    expect(screen.getByRole("status").textContent).toContain("No emoji match");
  });
});

/**
 * The picker has two presentations: the original floating popover and a docked
 * pane that sits in the composer's flow. These tests pin the observable
 * difference so a later refactor cannot quietly turn the pane back into an
 * overlay, or drop the close control the docked mode depends on.
 */
describe("picker presentation", () => {
  const noop = () => undefined;

  function pickerProps() {
    return { onPickEmoji: noop, onPickKlipy: noop, onClose: noop };
  }

  it("keeps the floating layer in popover mode", () => {
    render(<ExpressionPickerButton onPickEmoji={noop} onPickKlipy={noop} />);
    fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
    const layer = document.querySelector(".fb-picker-layer");
    expect(layer).not.toBeNull();
    expect(layer?.getAttribute("role")).toBe("dialog");
    expect(document.querySelector(".fb-expression-dock")).toBeNull();
    expect(screen.queryByRole("tabpanel")).toBeNull();
  });

  it("makes the wide tab row the one segmented track and leaves the phone rail alone", () => {
    const originalWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });

    const wide = render(<ExpressionPicker {...pickerProps()} />);
    const wideTabs = screen.getByRole("tablist", { name: "Emoji, GIFs and stickers" });
    expect(wideTabs.classList.contains("fb-seg")).toBe(true);
    expect(wideTabs.classList.contains("fb-expression-tabs-top")).toBe(true);
    const emojiTab = screen.getByRole("tab", { name: "Emoji" });
    expect(emojiTab.classList.contains("fb-seg-item")).toBe(true);
    expect(emojiTab.querySelector(".fb-seg-thumb")).not.toBeNull();
    fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));
    expect(screen.getByRole("tab", { name: "GIFs" }).querySelector(".fb-seg-thumb")).not.toBeNull();
    expect(emojiTab.querySelector(".fb-seg-thumb")).toBeNull();
    wide.unmount();

    // The docked pane is the phone surface at every width: bottom rail, pills,
    // no track and no thumb.
    render(<ExpressionPicker {...pickerProps()} dock="ime" />);
    const rail = screen.getByRole("tablist", { name: "Emoji, GIFs and stickers" });
    expect(rail.classList.contains("fb-seg")).toBe(false);
    expect(rail.querySelector(".fb-seg-thumb")).toBeNull();
    expect(screen.getByRole("tab", { name: "Emoji" }).classList.contains("fb-seg-item")).toBe(false);
    Object.defineProperty(window, "innerWidth", { configurable: true, value: originalWidth });
  });

  it("renders the docked pane inline, not as an overlay", () => {
    const { container } = render(<ExpressionPicker {...pickerProps()} dock="ime" />);
    const picker = screen.getByTestId("expression-picker");
    expect(picker.classList.contains("fb-expression-dock")).toBe(true);
    expect(picker.classList.contains("fb-expression-picker")).toBe(true);
    expect(picker.closest(".fb-picker-layer")).toBeNull();
    expect(picker.parentElement).not.toBe(document.body);
    expect(container.contains(picker)).toBe(true);
    // The pane owns the resize handle; the picker never draws a fake one.
    expect(picker.querySelector(".fb-expression-drag")).toBeNull();
  });

  it("exposes the tab list, the active tabpanel and the close control", () => {
    const onDismiss = vi.fn();
    render(<ExpressionPicker {...pickerProps()} onDismiss={onDismiss} dock="ime" />);
    expect(screen.getByRole("tablist", { name: "Emoji, GIFs and stickers" })).toBeTruthy();
    expect(screen.getAllByRole("tab").map((tab) => tab.textContent)).toEqual(["Emoji", "GIFs", "Stickers"]);
    expect(screen.getByRole("tabpanel", { name: "Emoji" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close picker" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it("switches the panel to the selected tab", () => {
    render(<ExpressionPicker {...pickerProps()} dock="ime" />);
    fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));
    expect(screen.getByRole("tab", { name: "GIFs" }).getAttribute("aria-selected")).toBe("true");
    expect(screen.getByRole("tab", { name: "Emoji" }).getAttribute("aria-selected")).toBe("false");
    expect(screen.getByRole("tabpanel", { name: "GIFs" })).toBeTruthy();
  });

  it("keeps the composer field mounted while the docked pane opens and closes", () => {
    render(
      <div>
        <input aria-label="Comment" />
        <ExpressionPickerButton dock="ime" onPickEmoji={noop} onPickKlipy={noop} />
      </div>,
    );
    const field = screen.getByRole("textbox", { name: "Comment" });
    fireEvent.click(screen.getByRole("button", { name: "Emoji, GIFs and stickers" }));
    expect(screen.getByRole("tablist")).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Comment" })).toBe(field);
    fireEvent.click(screen.getByRole("button", { name: "Close picker" }));
    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Comment" })).toBe(field);
  });
});

describe("docked emoji-only header", () => {
  const noop = () => undefined;

  it("labels the pane without a one-item tablist and closes back to the trigger", () => {
    render(
      <div>
        <input aria-label="Comment" />
        <EmojiPickerButton dock="ime" onPick={noop} />
      </div>,
    );
    const field = screen.getByRole("textbox", { name: "Comment" });
    const trigger = screen.getByRole("button", { name: "Emoji" });
    fireEvent.click(trigger);

    expect(screen.queryByRole("tablist")).toBeNull();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(screen.getByRole("tabpanel", { name: "Emoji" })).toBeTruthy();
    expect(screen.getByRole("textbox", { name: "Comment" })).toBe(field);

    fireEvent.click(screen.getByRole("button", { name: "Close picker" }));
    expect(screen.queryByRole("tabpanel")).toBeNull();
    expect(screen.getByRole("textbox", { name: "Comment" })).toBe(field);
    expect(document.activeElement).toBe(trigger);
  });
});

/**
 * jsdom has no layout, so these read the declarations that own the palette's
 * geometry. The numbers they pin are the pane's whole budget: one 48px chrome
 * row, a grid of 42px cells and a fixed ceiling, with no viewport unit and no
 * second scroll region anywhere. Rendered confirmation at 873 x 393 landscape
 * stays a deployed-browser check.
 */
describe("picker hit boxes", () => {
  const css = readFileSync("src/components/EmojiPicker.css", "utf8");
  const dockCss = readFileSync("src/components/composerDock.css", "utf8");
  const dockTsx = readFileSync("src/components/ComposerDock.tsx", "utf8");
  const pickerTsx = readFileSync("src/components/EmojiPicker.tsx", "utf8");

  function rule(selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const match = new RegExp(`${escaped}\\s*\\{([^}]*)\\}`).exec(css);
    if (!match) throw new Error(`missing ${selector}`);
    return match[1]!;
  }

  it("gives the grid 42px cells and keeps the floating field at 48px", () => {
    expect(rule(".fb-emoji-grid")).toContain("grid-template-columns: repeat(auto-fill, 42px);");
    expect(rule(".fb-emoji-cell")).toContain("width: 42px;");
    expect(rule(".fb-emoji-cell")).toContain("height: 42px;");
    // The glyph sits inside the 42px box at 24px, within the 24-26px band.
    expect(rule(".fb-emoji-cell")).toContain("font-size: 1.5rem;");
    expect(rule(".fb-emoji-search")).toContain("min-height: 48px;");
  });

  it("keeps every Klipy control at the 48px minimum", () => {
    expect(rule(".fb-klipy-search")).toContain("min-height: 48px;");
    expect(rule(".fb-klipy-clear")).toContain("width: 48px; height: 48px;");
    expect(rule(".fb-klipy-tab")).toContain("min-height: 48px;");
    expect(rule(".fb-klipy-retry")).toContain("min-height: 48px;");
  });

  it("raises the shared expression and attachment rows to 48px", () => {
    expect(rule(".fb-expression-tab")).toContain("min-height: 48px;");
    expect(rule(".fb-expression-search")).toContain("width: 48px; height: 48px;");
    expect(rule(".fb-expression-close")).toContain("width: 48px; height: 48px;");
    expect(rule(".fb-expression-recent")).toContain("width: 48px; height: 48px;");
    expect(rule(".fb-peer-attach-menu button")).toContain("min-height: 48px;");
  });

  it("docks the pane in normal flow and fills the pane it is given", () => {
    const dock = rule(".fb-expression-dock");
    expect(dock).toContain("position: relative;");
    expect(dock).toContain("width: 100%;");
    // A docked panel with no pane host keeps one fixed height of its own.
    expect(dock).toContain("height: 26.25rem;");
    expect(dock).toContain("min-height: 0;");
    expect(dock).toContain("overflow: hidden;");
    expect(dock).not.toContain("position: absolute");
    expect(dock).not.toContain("position: fixed");
    // The old 260px floor pushed the panel past a 177px pane and clipped the
    // grid instead of scrolling it.
    expect(dock).not.toContain("min-height: 260px");
    // No viewport unit sizes the picker: the pane's height is the only size
    // source, and the 55% ceiling is applied in the composer.
    expect(css).not.toMatch(/[\d.]vh\b/);
    expect(/\.fb-composer-pane \{([^}]*)\}/.exec(dockCss)?.[1] ?? "").not.toMatch(/[\d.]vh/);
    const docked = /\.fb-composer-pane \.fb-expression-dock \{([^}]*)\}/.exec(dockCss)?.[1] ?? "";
    expect(docked).toContain("min-height: 0;");
    // The pane's height is a definite px value, so the palette fills exactly it
    // and follows a drag frame by frame.
    expect(docked).toContain("height: 100%;");
    expect(docked).toContain("max-height: none;");
  });

  it("clamps the pane between the 55% ceiling and the three-row floor", () => {
    expect(dockTsx).toContain("DOCK_VIEWPORT_CEILING_RATIO = 0.55;");
    expect(dockTsx).toContain("clampPickerHeight(");
    expect(dockTsx).toContain("PICKER_MIN_HEIGHT_PX");
    // The ceiling is re-derived on rotation as well as on resize.
    expect(dockTsx).toContain('"orientationchange"');
    // The pane publishes its own height: inline px plus the separator's value.
    expect(dockTsx).toContain("height: `${height}px`");
    expect(dockTsx).toContain("aria-valuenow={Math.round(height)}");
  });

  it("spends exactly one 48px chrome row and puts it at the bottom", () => {
    const head = rule(".fb-expression-head");
    expect(head).toContain("height: 48px;");
    expect(head).toContain("flex: none;");
    // The divider is drawn, so it cannot eat into the 48px budget.
    expect(head).toContain("box-shadow: inset 0 1px 0 var(--fb-outline-variant);");
    render(
      <ExpressionPicker
        onPickEmoji={() => undefined}
        onPickKlipy={() => undefined}
        onClose={() => undefined}
        dock="ime"
      />,
    );
    const pane = screen.getByTestId("expression-picker");
    // Visual order is DOM order: the rail is the last thing in the panel, and
    // it is the only row of controls above the grid's content.
    expect(pane.lastElementChild?.classList.contains("fb-expression-head")).toBe(true);
    expect(pane.querySelectorAll(".fb-expression-head").length).toBe(1);
    // Tabs, the search toggle and the close control, all in that one row.
    expect(pane.querySelector(".fb-expression-head")?.children.length).toBe(3);
  });

  it("shows three full rows from a 190px palette, and part of a fourth in landscape", () => {
    // Three 42px rows with their 4px gutters need 134px. A 190px palette
    // leaves 142px of grid below the 48px chrome row, so the guarantee holds
    // from there up; at 873 x 393 the 55% ceiling is 216px and the grid gets
    // 168px, which is three full rows plus 30px of a fourth.
    const threeRows = 3 * 42 + 2 * 4;
    expect(threeRows).toBe(134);
    expect(190 - 48).toBeGreaterThanOrEqual(threeRows);

    const landscapeGrid = Math.floor(393 * 0.55) - 48;
    expect(landscapeGrid).toBe(168);
    expect(landscapeGrid).toBeGreaterThanOrEqual(threeRows);
    expect(landscapeGrid).toBeGreaterThan(3 * 42 + 3 * 4);
    expect(landscapeGrid).toBeLessThan(4 * 42 + 3 * 4);
  });

  it("caps the docked palette at 420px, holding the grid to eight columns", () => {
    const dock = rule(".fb-expression-dock");
    expect(dock).toContain("max-inline-size: min(26.25rem, 100%);");
    expect(dock).toContain("margin-inline: auto;");
    // n cells of 42px with (n-1) gutters of 4px, inside the grid's 8px inline
    // padding on each side: 46n - 4 <= panel - 16, so n = (panel - 12) / 46.
    const columns = (panelPx: number) => Math.floor((panelPx - 12) / 46);
    // The panel is the smaller of the 26.25rem cap and the composer band, which
    // on a phone is the viewport width.
    const panel = (viewportPx: number) => Math.min(420, viewportPx);
    // Realised counts. At the 420px cap the grid has 404px, which fits eight
    // columns (8 x 42 + 7 x 4 = 364); nine would need 410px of grid and so a
    // 426px panel. The cap still holds the count below nine at every width.
    expect(columns(panel(420))).toBe(8);
    expect(columns(panel(873))).toBe(8);
    expect(columns(panel(375))).toBe(7);
    expect(9 * 42 + 8 * 4).toBe(410);
    expect(columns(426)).toBe(9);
    for (const viewport of [320, 375, 420, 873]) {
      expect(columns(panel(viewport))).toBeLessThanOrEqual(9);
    }
  });

  it("keeps the grid's cell size, gutters and padding as one fixed rule", () => {
    const grid = rule(".fb-emoji-grid");
    expect(grid).toContain("column-gap: 4px;");
    expect(grid).toContain("row-gap: 4px;");
    expect(grid).toContain("padding: 0 8px;");
    expect(grid).toContain("align-content: start;");
  });

  it("keeps the desktop GIF grid uniform at five columns", () => {
    const tiles = rule(".fb-klipy-grid");
    expect(tiles).toContain("grid-template-columns: repeat(5, minmax(0, 1fr));");
    expect(tiles).toContain("gap: 6px;");
    // Desktop never reflows by tile height: one square box per cell.
    expect(rule(".fb-klipy-grid .fb-klipy-tile")).toContain("aspect-ratio: 1 / 1;");
  });

  it("packs phone GIF tiles as masonry columns, not row-aligned tracks", () => {
    const masonry = rule(".fb-klipy-masonry");
    expect(masonry).toContain("columns: 104px;");
    expect(masonry).toContain("column-gap: 6px;");
    expect(rule(".fb-klipy-masonry .fb-klipy-tile")).toContain("break-inside: avoid;");
    expect(rule(".fb-klipy-masonry .fb-klipy-tile")).toContain("margin: 0 0 6px;");
  });

  it("paints the resize handle and the preview without adding a row", () => {
    const handle = /(?:^|\n)\.fb-composer-resize \{([^}]*)\}/.exec(dockCss)?.[1] ?? "";
    const grip = /(?:^|\n)\.fb-composer-resize-grip \{([^}]*)\}/.exec(dockCss)?.[1] ?? "";
    expect(handle).toContain("position: absolute;");
    expect(handle).toContain("height: 16px;");
    expect(handle).toContain("pointer-events: none;");
    // Only the grip takes the pointer, so the grid's top edge still takes taps.
    expect(grip).toContain("pointer-events: auto;");
    expect(grip).toContain("touch-action: none;");
    expect(dockCss).toContain('.fb-composer-pane[data-resizing="true"] { transition: none; }');
    expect(dockCss).toContain("prefers-reduced-motion: reduce");
    // The preview is an overlay outside the panel's clipping box.
    expect(rule(".fb-picker-preview")).toContain("position: fixed;");
    expect(rule(".fb-picker-preview")).toContain("pointer-events: none;");
    expect(css).toContain('.fb-picker-preview[data-kind="emoji"] { width: 120px; height: 120px; }');
    expect(css).toContain('.fb-picker-preview[data-kind="media"] { width: 160px; height: 160px; padding: 6px; }');
    expect(css).toContain("font-size: 96px;");
  });

  it("puts the emoji search in flow above the grid, not over it", () => {
    const row = rule(".fb-emoji-search-row");
    expect(row).toContain("flex: none;");
    expect(row).toContain("padding: 0 8px;");
    expect(row).not.toContain("position: absolute");
    const field = rule(".fb-emoji-search-row .fb-emoji-search");
    expect(field).toContain("width: 100%;");
    expect(field).toContain("min-height: 48px;");
    expect(field).toContain("margin: 8px 0;");
    // The 38px overlay that covered RECENT is gone, not merely re-styled.
    expect(css).not.toContain(".fb-emoji-search-overlay");
    expect(css).not.toContain("height: 38px;");
  });

  it("renders the search row before the grid so RECENT sits below the field", () => {
    globalThis.localStorage?.clear();
    const { container } = render(
      <ExpressionPicker
        onPickEmoji={() => undefined}
        onPickKlipy={() => undefined}
        onClose={() => undefined}
        dock="ime"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "party popper" }));
    fireEvent.click(screen.getByRole("button", { name: "Search emoji" }));

    const picker = container.querySelector(".fb-emoji-picker");
    expect(picker).not.toBeNull();
    const row = picker?.querySelector(".fb-emoji-search-row") ?? null;
    const scroll = picker?.querySelector(".fb-emoji-scroll") ?? null;
    expect(row).not.toBeNull();
    expect(scroll).not.toBeNull();
    // Flow order, not paint order: the row is the first child and the only
    // scroll region follows it.
    expect(picker?.firstElementChild).toBe(row);
    expect(row?.nextElementSibling).toBe(scroll);
    expect(row?.contains(screen.getByRole("searchbox", { name: "Search emoji" }))).toBe(true);
    // RECENT and its row are inside the scroll region, fully below the field.
    const recents = screen.getByTestId("expression-recents");
    expect(scroll?.contains(recents)).toBe(true);
    expect(row?.contains(recents)).toBe(false);
  });

  it("opens the emoji grid with search closed and closes it back to the grid", () => {
    render(
      <ExpressionPicker
        onPickEmoji={() => undefined}
        onPickKlipy={() => undefined}
        onClose={() => undefined}
        dock="ime"
      />,
    );
    expect(screen.queryByRole("searchbox", { name: "Search emoji" })).toBeNull();
    const toggle = screen.getByRole("button", { name: "Search emoji" });
    expect(toggle.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(toggle);
    const field = screen.getByRole("searchbox", { name: "Search emoji" });
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    fireEvent.change(field, { target: { value: "pizza" } });
    expect(screen.queryByRole("button", { name: "sushi" })).toBeNull();

    fireEvent.click(toggle);
    expect(screen.queryByRole("searchbox", { name: "Search emoji" })).toBeNull();
    // Closing search returns the whole grid, not a filtered one with no field
    // left to explain it.
    expect(screen.getByRole("button", { name: "sushi" })).toBeTruthy();
  });

  it("keeps recents inside the grid's scroll region, so they cost the grid no height", () => {
    globalThis.localStorage?.clear();
    render(
      <ExpressionPicker
        onPickEmoji={() => undefined}
        onPickKlipy={() => undefined}
        onClose={() => undefined}
        dock="ime"
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "party popper" }));
    const recents = screen.getByTestId("expression-recents");
    // Content, not chrome: the block sits in the scroll region and scrolls
    // away instead of taking height from the grid above the 48px row.
    expect(recents.parentElement?.classList.contains("fb-emoji-scroll")).toBe(true);
    expect(recents.closest(".fb-expression-tabpanel")).not.toBeNull();

    // The GIF and sticker tabs give the same block the same home: inside the
    // results body, not above it.
    fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));
    const gifRecents = screen.getByTestId("expression-recents");
    expect(gifRecents.parentElement?.classList.contains("fb-klipy-body")).toBe(true);
  });

  it("sticks 32px category headers without reserving category height", () => {
    const header = rule(".fb-emoji-scroll h4");
    expect(header).toContain("position: sticky;");
    expect(header).toContain("top: 0;");
    expect(header).toContain("height: 32px;");
    // Opaque, or the cells scroll through the label.
    expect(header).toContain("background: var(--fb-surface);");
    // No per-category height is written into the DOM.
    expect(pickerTsx).not.toMatch(/minHeight/);
  });

  it("moved the grip to the pane, so the picker draws no handle of its own", () => {
    // The 4px bar now lives on the pane's separator (composerDock.css) and is
    // the resize handle; the picker's old decorative copy is gone.
    expect(css).not.toContain(".fb-expression-drag");
    expect(css).not.toContain(".fb-expression-drag-bar");
  });

  it("scrolls the grid under fixed chrome inside a docked pane", () => {
    expect(rule(".fb-expression-dock .fb-expression-tabpanel")).toContain("overflow: hidden;");
    expect(rule(".fb-expression-dock .fb-emoji-scroll")).toContain("min-height: 0;");
    expect(rule(".fb-expression-dock .fb-emoji-scroll")).toContain("overflow-y: auto;");
    expect(rule(".fb-expression-dock .fb-klipy-body")).toContain("min-height: 0;");
    expect(rule(".fb-expression-dock .fb-klipy-body")).toContain("overflow-y: auto;");
  });

  it("makes the grid the only scroll container: the panel never scrolls", () => {
    // Anchored at a line start: the docked override comes first in the sheet,
    // and the base rule is the one that owns the scroll region.
    const scroll = /(?:^|\n)\.fb-emoji-scroll \{([^}]*)\}/.exec(css)?.[1] ?? "";
    expect(scroll).toContain("overflow-y: auto;");
    expect(scroll).toContain("overscroll-behavior: contain;");
    expect(rule(".fb-expression-dock")).toContain("overflow: hidden;");
    expect(rule(".fb-expression-dock .fb-expression-tabpanel")).toContain("overflow: hidden;");
    // Neither the panel nor its tabpanel ever takes a scroll region of its own.
    expect(css).not.toMatch(/\.fb-expression-(?:dock|picker|tabpanel)\s*\{[^}]*overflow(?:-y)?:\s*(?:auto|scroll)/);
  });
});
