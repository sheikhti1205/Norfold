// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpressionPicker } from "./ExpressionPicker";
import { KlipyPicker, type KlipyPickerProps } from "./KlipyPicker";
import type { KlipyItem } from "../services/klipy";

const { klipyMock } = vi.hoisted(() => ({
  klipyMock: {
    searchGifs: vi.fn(),
    searchStickers: vi.fn(),
  },
}));

vi.mock("../services/klipy", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/klipy")>();
  return {
    ...actual,
    searchKlipyGifs: klipyMock.searchGifs,
    searchKlipyStickers: klipyMock.searchStickers,
  };
});

const ALPHA: KlipyItem = {
  kind: "gifs",
  slug: "alpha",
  title: "Alpha",
  mediaUrl: "https://media.klipy.com/alpha.mp4",
  previewUrl: "https://media.klipy.com/alpha.jpg",
  width: 320,
  height: 180,
  raw: {},
};

const BETA: KlipyItem = {
  kind: "gifs",
  slug: "beta",
  title: "Beta",
  mediaUrl: "https://media.klipy.com/beta.webp",
  previewUrl: "https://media.klipy.com/beta.jpg",
  width: 240,
  height: 320,
  raw: {},
};

interface ObserverRecord {
  callback: IntersectionObserverCallback;
  options?: IntersectionObserverInit;
  observed: Element[];
  disconnected: boolean;
}

const observers: ObserverRecord[] = [];

class FakeIntersectionObserver {
  readonly root: Element | Document | null = null;
  readonly rootMargin: string = "";
  readonly thresholds: ReadonlyArray<number> = [];
  private readonly record: ObserverRecord;

  constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
    this.record = { callback, options, observed: [], disconnected: false };
    observers.push(this.record);
  }

  observe(target: Element) {
    this.record.observed.push(target);
  }

  unobserve(target: Element) {
    this.record.observed = this.record.observed.filter((node) => node !== target);
  }

  disconnect() {
    this.record.disconnected = true;
  }

  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

const originalWidth = window.innerWidth;
const originalMatchMedia = window.matchMedia;

function setWidth(value: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value });
}

function intersect(target: Element, isIntersecting: boolean) {
  // The effect recreates the observer when results arrive; pick the live one
  // that actually observed this tile rather than assuming the last is current.
  const observer = [...observers].reverse().find(
    (record) => !record.disconnected && record.observed.includes(target),
  ) ?? observers[observers.length - 1];
  if (!observer) throw new Error("no IntersectionObserver was created");
  act(() => {
    observer.callback(
      [{ target, isIntersecting } as IntersectionObserverEntry],
      observer as unknown as IntersectionObserver,
    );
  });
}

function renderPicker(props: Partial<KlipyPickerProps> = {}) {
  return render(
    <KlipyPicker onPick={() => undefined} onClose={() => undefined} {...props} />,
  );
}

function reduceMotion() {
  window.matchMedia = vi.fn().mockImplementation((query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    onchange: null,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(),
  })) as unknown as typeof window.matchMedia;
}

beforeEach(() => {
  observers.length = 0;
  vi.stubEnv("VITE_KLIPY_API_KEY", "testing-key");
  klipyMock.searchGifs.mockReset();
  klipyMock.searchStickers.mockReset();
  klipyMock.searchGifs.mockResolvedValue([ALPHA, BETA]);
  klipyMock.searchStickers.mockResolvedValue([]);
  vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver as unknown as typeof IntersectionObserver);
  setWidth(1280);
});

afterEach(() => {
  cleanup();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  observers.length = 0;
  window.matchMedia = originalMatchMedia;
  setWidth(originalWidth);
});

describe("KlipyPicker animation", () => {
  it("animates a visible tile from its media URL and keeps the preview as the poster", async () => {
    const view = renderPicker({ searchOpen: false });
    const tile = await screen.findByTestId("klipy-result-alpha");
    intersect(tile, true);

    const video = (await screen.findByTestId("klipy-animated-alpha")) as HTMLVideoElement;
    expect(video.tagName).toBe("VIDEO");
    expect(video.getAttribute("src")).toBe(ALPHA.mediaUrl);
    expect(video.getAttribute("poster")).toBe(ALPHA.previewUrl);
    expect(video.autoplay).toBe(true);
    expect(video.loop).toBe(true);
    expect(video.muted || video.hasAttribute("muted")).toBe(true);
    expect(video.playsInline || video.hasAttribute("playsinline")).toBe(true);
    expect(tile.querySelector("img.fb-klipy-poster")?.getAttribute("src")).toBe(ALPHA.previewUrl);

    // Closing the picker unmounts the video and disconnects the observer.
    view.unmount();
    expect(screen.queryByTestId("klipy-animated-alpha")).toBeNull();
    expect(observers.every((record) => record.disconnected)).toBe(true);
  });

  it("rests tiles outside the viewport and unmounts the animation when they leave", async () => {
    renderPicker({ searchOpen: false });
    const alpha = await screen.findByTestId("klipy-result-alpha");
    const beta = await screen.findByTestId("klipy-result-beta");

    intersect(alpha, true);
    expect(await screen.findByTestId("klipy-animated-alpha")).toBeTruthy();
    // Beta never intersected: it keeps its poster and mounts no animated node.
    expect(screen.queryByTestId("klipy-animated-beta")).toBeNull();
    expect(beta.querySelector("img.fb-klipy-poster")?.getAttribute("src")).toBe(BETA.previewUrl);

    intersect(alpha, false);
    await waitFor(() => expect(screen.queryByTestId("klipy-animated-alpha")).toBeNull());
    expect(alpha.querySelector("img.fb-klipy-poster")?.getAttribute("src")).toBe(ALPHA.previewUrl);

    // A webp/gif animated source is an img with the media URL, not a video.
    intersect(beta, true);
    const betaAnimated = await screen.findByTestId("klipy-animated-beta");
    expect(betaAnimated.tagName).toBe("IMG");
    expect(betaAnimated.getAttribute("src")).toBe(BETA.mediaUrl);
    expect(beta.querySelector("img.fb-klipy-poster")?.getAttribute("src")).toBe(BETA.previewUrl);
  });

  it("never animates under prefers-reduced-motion", async () => {
    reduceMotion();
    renderPicker({ searchOpen: false });
    const tile = await screen.findByTestId("klipy-result-alpha");
    intersect(tile, true);

    expect(screen.queryByTestId("klipy-animated-alpha")).toBeNull();
    expect(tile.querySelector("video")).toBeNull();
    expect(tile.querySelector("img.fb-klipy-poster")?.getAttribute("src")).toBe(ALPHA.previewUrl);
  });
});

describe("KlipyPicker search", () => {
  it("keeps the search field mounted without opening searchOpen", () => {
    renderPicker({ searchOpen: false });
    expect(screen.getByTestId("klipy-search")).toBeTruthy();
  });
});

describe("KlipyPicker platform split", () => {
  it("packs phone tiles as masonry with bottom tabs", async () => {
    setWidth(375);
    renderPicker();

    const panel = screen.getByTestId("klipy-panel");
    expect(panel.getAttribute("data-layout")).toBe("phone");
    const tile = await screen.findByTestId("klipy-result-alpha");
    expect(tile.closest(".fb-klipy-masonry")).not.toBeNull();
    expect(tile.closest(".fb-klipy-grid")).toBeNull();

    const tabs = panel.querySelector(".fb-klipy-tabs");
    const body = panel.querySelector(".fb-klipy-body");
    expect(tabs?.classList.contains("fb-klipy-tabs-bottom")).toBe(true);
    expect(tabs?.classList.contains("fb-klipy-tabs-top")).toBe(false);
    // The phone rail stays pills: no segmented track and no travelling thumb.
    expect(tabs?.classList.contains("fb-seg")).toBe(false);
    expect(tabs?.querySelector(".fb-seg-thumb")).toBeNull();
    expect(screen.getByTestId("klipy-tab-gifs").classList.contains("fb-seg-item")).toBe(false);
    expect(body && tabs && (body.compareDocumentPosition(tabs) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy();
  });

  it("keeps desktop tiles in a uniform grid with top tabs", async () => {
    setWidth(1280);
    renderPicker();

    const panel = screen.getByTestId("klipy-panel");
    expect(panel.getAttribute("data-layout")).toBe("desktop");
    const tile = await screen.findByTestId("klipy-result-alpha");
    expect(tile.closest(".fb-klipy-grid")).not.toBeNull();
    expect(tile.closest(".fb-klipy-masonry")).toBeNull();

    const tabs = panel.querySelector(".fb-klipy-tabs");
    const body = panel.querySelector(".fb-klipy-body");
    expect(tabs?.classList.contains("fb-klipy-tabs-top")).toBe(true);
    expect(tabs?.classList.contains("fb-klipy-tabs-bottom")).toBe(false);
    // The desktop row is the one segmented track; the thumb follows the tab.
    expect(tabs?.classList.contains("fb-seg")).toBe(true);
    const gifsTab = screen.getByTestId("klipy-tab-gifs");
    expect(gifsTab.classList.contains("fb-seg-item")).toBe(true);
    expect(gifsTab.querySelector(".fb-seg-thumb")).not.toBeNull();
    fireEvent.click(screen.getByTestId("klipy-tab-stickers"));
    expect(screen.getByTestId("klipy-tab-stickers").querySelector(".fb-seg-thumb")).not.toBeNull();
    expect(gifsTab.querySelector(".fb-seg-thumb")).toBeNull();
    expect(tabs && body && (tabs.compareDocumentPosition(body) & Node.DOCUMENT_POSITION_FOLLOWING)).toBeTruthy();
  });

  it("forces the phone surface in a docked pane even on a wide window", async () => {
    setWidth(1280);
    render(
      <ExpressionPicker
        dock="ime"
        onPickEmoji={() => undefined}
        onPickKlipy={() => undefined}
        onClose={() => undefined}
      />,
    );
    fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));

    const panel = screen.getByTestId("expression-panel");
    expect(panel.getAttribute("data-layout")).toBe("phone");
    const tile = await screen.findByTestId("expression-result-alpha");
    expect(tile.closest(".fb-klipy-masonry")).not.toBeNull();
  });

  it("moves the popover tab row to the top on a wide window", async () => {
    setWidth(1280);
    render(
      <ExpressionPicker
        onPickEmoji={() => undefined}
        onPickKlipy={() => undefined}
        onClose={() => undefined}
      />,
    );

    const picker = screen.getByTestId("expression-picker");
    expect(picker.getAttribute("data-layout")).toBe("desktop");
    expect(picker.firstElementChild?.classList.contains("fb-expression-head")).toBe(true);
    expect(picker.querySelector(".fb-expression-tabs")?.classList.contains("fb-expression-tabs-top")).toBe(true);

    fireEvent.click(screen.getByRole("tab", { name: "GIFs" }));
    const panel = await screen.findByTestId("expression-panel");
    expect(panel.getAttribute("data-layout")).toBe("desktop");
    expect(panel.querySelector(".fb-klipy-grid")).not.toBeNull();
  });

  it("keeps the popover tab row at the bottom on a phone", () => {
    setWidth(375);
    render(
      <ExpressionPicker
        onPickEmoji={() => undefined}
        onPickKlipy={() => undefined}
        onClose={() => undefined}
      />,
    );

    const picker = screen.getByTestId("expression-picker");
    expect(picker.getAttribute("data-layout")).toBe("phone");
    expect(picker.lastElementChild?.classList.contains("fb-expression-head")).toBe(true);
    expect(picker.querySelector(".fb-expression-tabs")?.classList.contains("fb-expression-tabs-top")).toBe(false);
  });
});
