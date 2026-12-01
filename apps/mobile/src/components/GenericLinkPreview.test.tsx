// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LinkPreview } from "../services/linkPreview";

const { fetchPreviewMock } = vi.hoisted(() => ({ fetchPreviewMock: vi.fn() }));

vi.mock("../services/linkPreview", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/linkPreview")>();
  return { ...actual, fetchLinkPreview: fetchPreviewMock };
});

import { GenericLinkPreview } from "./GenericLinkPreview";

const ICON = "data:image/png;base64,AAAA";
const PICTURE = "data:image/png;base64,AAAA";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

class FakeObserver {
  static instances: FakeObserver[] = [];
  readonly root = null;
  readonly rootMargin = "";
  readonly thresholds: number[] = [];
  constructor(
    public callback: IntersectionObserverCallback,
    public options?: IntersectionObserverInit,
  ) {
    FakeObserver.instances.push(this);
  }
  observe() { return undefined; }
  unobserve() { return undefined; }
  disconnect() { return undefined; }
  takeRecords(): IntersectionObserverEntry[] { return []; }
}

function intersect(): Promise<void> {
  const instance = FakeObserver.instances.at(-1);
  if (!instance) throw new Error("No observer was created");
  return act(async () => {
    instance.callback(
      [{ isIntersecting: true } as IntersectionObserverEntry],
      instance as unknown as IntersectionObserver,
    );
  });
}

beforeEach(() => {
  fetchPreviewMock.mockReset();
  fetchPreviewMock.mockResolvedValue(null);
  FakeObserver.instances = [];
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("GenericLinkPreview", () => {
  it("renders nothing at all for an address it must not preview", () => {
    for (const href of [
      "javascript:alert(1)",
      "http://example.com/a",
      "https://localhost/a",
      "https://10.0.0.1/a",
      "https://service.internal/a",
    ]) {
      const { container, unmount } = render(<GenericLinkPreview href={href} />);
      expect(container.firstChild).toBeNull();
      unmount();
    }
    expect(fetchPreviewMock).not.toHaveBeenCalled();
  });

  it("anchors the host while loading, then swaps in validated metadata", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const { container } = render(<GenericLinkPreview href="https://news.example.org/story?id=7#top" />);

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://news.example.org/story?id=7");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link?.getAttribute("aria-busy")).toBe("true");
    // Loading paints no extra row: the only text is the destination host, and
    // there is no reserved picture slot waiting for metadata.
    expect(container.textContent).toBe("news.example.org");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".fb-linkp-thumb")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("[role='status']")).toBeNull();
    expect(fetchPreviewMock).toHaveBeenCalledWith(
      "https://news.example.org/story?id=7",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(fetchPreviewMock.mock.calls[0]![1]).not.toHaveProperty("force");

    await act(async () => {
      pending.resolve({
        url: "https://news.example.org/story?id=7",
        title: "A real story",
        description: "The description",
        imageDataUrl: PICTURE,
      });
    });

    expect(screen.getByText("A real story")).toBeTruthy();
    expect(screen.getByText("The description")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-domain")?.textContent).toBe("news.example.org");
    expect(container.querySelector("img")?.getAttribute("src")).toBe(PICTURE);
    expect(link?.getAttribute("aria-busy")).toBe("false");
  });

  it("keeps one navigable anchor and no control when metadata is unavailable", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const { container } = render(<GenericLinkPreview href="https://broken.example.com/a?q=1" />);

    await act(async () => {
      pending.resolve(null);
    });

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://broken.example.com/a?q=1");
    expect(link?.getAttribute("aria-busy")).toBe("false");
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(container.textContent).toBe("broken.example.com");
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("[role='status']")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("adds the picture only once metadata carries one", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const title = "A long title ".repeat(20).trim();
    const description = "A detailed description ".repeat(30).trim();
    const { container } = render(<GenericLinkPreview href="https://news.example.org/long" />);
    // No placeholder stands in for the picture that may never arrive.
    expect(container.querySelector(".fb-linkp-thumb")).toBeNull();
    expect(container.querySelector(".fb-linkp-banner-image")).toBeNull();
    await act(async () => { pending.resolve({ url: "https://news.example.org/long", title, description,
      imageDataUrl: PICTURE }); });
    expect(screen.getByText(title)).toBeTruthy();
    expect(screen.getByText(description)).toBeTruthy();
    expect(container.querySelector(".fb-linkp-thumb")?.tagName).toBe("IMG");
  });

  it("omits the picture slot entirely when the metadata has no image", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://text.example.com/a",
      title: "Text only",
      description: "Just words here",
      siteName: "Text Site",
      iconDataUrl: ICON,
    });
    const { container } = render(<GenericLinkPreview href="https://text.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Text only")).toBeTruthy());
    // No image element, no thumb, no banner, no reserved box anywhere.
    expect(container.querySelector(".fb-linkp-thumb")).toBeNull();
    expect(container.querySelector(".fb-linkp-banner-image")).toBeNull();
    expect(container.querySelector("img")?.className).toBe("fb-linkp-icon");
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector(".fb-linkp-banner")).toBeNull();
  });

  const thumbCases: Array<[string, number, number]> = [
    ["a small picture", 120, 80],
    ["a large square picture", 400, 400],
    ["a picture under 200px on one side", 640, 180],
  ];
  it.each(thumbCases)("renders %s as a 64x64 thumb beside the copy", async (_name, imageWidth, imageHeight) => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://thumb.example.com/a",
      title: "Thumb title",
      imageDataUrl: PICTURE,
      imageWidth,
      imageHeight,
    });
    const { container } = render(<GenericLinkPreview href="https://thumb.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Thumb title")).toBeTruthy());
    const thumb = container.querySelector(".fb-linkp-thumb") as HTMLImageElement | null;
    expect(thumb?.tagName).toBe("IMG");
    expect(thumb?.getAttribute("width")).toBe("64");
    expect(thumb?.getAttribute("height")).toBe("64");
    expect(container.querySelector(".fb-linkp-banner-image")).toBeNull();
    expect(container.querySelector(".fb-linkp-banner")).toBeNull();
  });

  const bannerCases: Array<[string, number, number, string]> = [
    ["a wide picture keeps its ratio", 1600, 800, "2.00"],
    ["a very wide picture clamps to 2.2", 1200, 300, "2.20"],
    ["a mildly wide picture clamps to 1.6", 500, 400, "1.60"],
  ];
  it.each(bannerCases)("renders %s as a banner with a clamped aspect", async (_name, imageWidth, imageHeight, aspect) => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://banner.example.com/a",
      title: "Banner title",
      imageDataUrl: PICTURE,
      imageWidth,
      imageHeight,
    });
    const { container } = render(<GenericLinkPreview href="https://banner.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Banner title")).toBeTruthy());
    const banner = container.querySelector(".fb-linkp-banner-image") as HTMLImageElement | null;
    expect(banner?.tagName).toBe("IMG");
    expect(container.querySelector(".fb-linkp-thumb")).toBeNull();
    expect(container.querySelector(".fb-linkp")?.className).toContain("fb-linkp-banner");
    // The aspect ratio travels as the custom property the banner rule reads.
    expect(banner?.style.getPropertyValue("--fb-linkp-aspect")).toBe(aspect);
  });

  it("keeps the logo in the footer, immediately before the domain, and never as the picture", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://logo.example.com/a",
      title: "Logo title",
      iconDataUrl: ICON,
    });
    const { container } = render(<GenericLinkPreview href="https://logo.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Logo title")).toBeTruthy());
    const footer = container.querySelector(".fb-linkp-footer");
    expect(footer).toBeTruthy();
    expect(Array.from(footer!.children, (child) => child.className)).toEqual([
      "fb-linkp-icon",
      "fb-linkp-domain",
    ]);
    const logo = footer!.querySelector("img.fb-linkp-icon");
    expect(logo?.getAttribute("width")).toBe("16");
    expect(logo?.getAttribute("height")).toBe("16");
    expect(logo?.getAttribute("src")).toBe(ICON);
    expect(logo?.getAttribute("alt")).toBe("");
    // The logo is not a picture slot.
    expect(container.querySelector(".fb-linkp-thumb")).toBeNull();
    expect(container.querySelector(".fb-linkp-banner-image")).toBeNull();
    expect(container.querySelector(".fb-linkp-banner")).toBeNull();
  });

  it("renders the domain alone when the site exposes no usable logo", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://nologo.example.com/a",
      title: "No logo",
    });
    const { container } = render(<GenericLinkPreview href="https://nologo.example.com/a" />);

    await waitFor(() => expect(screen.getByText("No logo")).toBeTruthy());
    const footer = container.querySelector(".fb-linkp-footer");
    expect(footer).toBeTruthy();
    expect(Array.from(footer!.children, (child) => child.className)).toEqual(["fb-linkp-domain"]);
    expect(container.querySelector("img")).toBeNull();
  });

  it("drops an oversized or non-raster logo instead of leaving a 16px hole", async () => {
    for (const iconDataUrl of [
      `data:image/png;base64,${"A".repeat(4100)}`,
      "data:image/svg+xml;base64,AAAA",
      "https://evil.test/favicon.png",
    ]) {
      fetchPreviewMock.mockResolvedValue({
        url: "https://biglogo.example.com/a",
        title: "Big logo",
        iconDataUrl,
      });
      const { container, unmount } = render(<GenericLinkPreview href="https://biglogo.example.com/a" />);

      await waitFor(() => expect(screen.getByText("Big logo")).toBeTruthy());
      expect(container.querySelector(".fb-linkp-icon")).toBeNull();
      expect(container.querySelector("img")).toBeNull();
      const footer = container.querySelector(".fb-linkp-footer");
      expect(Array.from(footer!.children, (child) => child.className)).toEqual(["fb-linkp-domain"]);
      unmount();
    }
  });

  it("never requests a remote image even if a caller hands one over", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://images.example.com/a",
      title: "No image",
      imageDataUrl: "https://evil.test/pixel.png",
    });
    const { container } = render(<GenericLinkPreview href="https://images.example.com/a" />);

    await waitFor(() => expect(screen.getByText("No image")).toBeTruthy());
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders provider markup as escaped text, never as HTML", async () => {
    const markup = `<img src=x onerror="alert(1)">`;
    fetchPreviewMock.mockResolvedValue({ url: "https://markup.example.com/a", title: markup });
    const { container } = render(<GenericLinkPreview href="https://markup.example.com/a" />);

    await waitFor(() => expect(screen.getByText(markup)).toBeTruthy());
    expect(container.querySelector("img")).toBeNull();
  });

  it("does not refetch on focus or visibility churn once it has a result", async () => {
    fetchPreviewMock.mockResolvedValue({ url: "https://stable.example.com/a", title: "Stable" });
    render(<GenericLinkPreview href="https://stable.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Stable")).toBeTruthy());
    expect(fetchPreviewMock).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new Event("focus"));
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(fetchPreviewMock).toHaveBeenCalledTimes(1);
  });

  it("cancels its own consumer when it unmounts", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const { unmount } = render(<GenericLinkPreview href="https://unmount.example.com/a" />);

    await waitFor(() => expect(fetchPreviewMock).toHaveBeenCalledTimes(1));
    const init = fetchPreviewMock.mock.calls[0]![1] as { signal: AbortSignal };
    expect(init.signal.aborted).toBe(false);

    unmount();
    expect(init.signal.aborted).toBe(true);
  });

  it("never paints the previous link's metadata after a rerender", async () => {
    const first = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValueOnce(first.promise);
    const { container, rerender } = render(<GenericLinkPreview href="https://a.example.com/a" />);
    await waitFor(() => expect(fetchPreviewMock).toHaveBeenCalledTimes(1));

    const second = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValueOnce(second.promise);
    rerender(<GenericLinkPreview href="https://b.example.com/b" />);

    expect(screen.queryByText("Title A")).toBeNull();
    expect(container.querySelector("a")?.textContent).toContain("b.example.com");

    await act(async () => {
      first.resolve({ url: "https://a.example.com/a", title: "Title A" });
    });
    expect(screen.queryByText("Title A")).toBeNull();

    await act(async () => {
      second.resolve({ url: "https://b.example.com/b", title: "Title B" });
    });
    expect(screen.getByText("Title B")).toBeTruthy();
  });

  it("waits for intersection before contacting the service", async () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    fetchPreviewMock.mockResolvedValue({ url: "https://gate.example.com/a", title: "Gated" });
    render(<GenericLinkPreview href="https://gate.example.com/a" />);

    expect(fetchPreviewMock).not.toHaveBeenCalled();
    expect(FakeObserver.instances).toHaveLength(1);
    expect(FakeObserver.instances[0]!.options?.rootMargin).toBe("100px");

    await intersect();
    expect(fetchPreviewMock).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Gated")).toBeTruthy();
  });

  it("does not contact the service while the document is hidden", async () => {
    vi.stubGlobal("IntersectionObserver", FakeObserver);
    let visible: DocumentVisibilityState = "hidden";
    Object.defineProperty(document, "visibilityState", {
      configurable: true,
      get: () => visible,
    });

    try {
      fetchPreviewMock.mockResolvedValue({ url: "https://hidden.example.com/a", title: "Shown" });
      render(<GenericLinkPreview href="https://hidden.example.com/a" />);

      await intersect();
      expect(fetchPreviewMock).not.toHaveBeenCalled();

      visible = "visible";
      await act(async () => {
        document.dispatchEvent(new Event("visibilitychange"));
      });
      expect(fetchPreviewMock).toHaveBeenCalledTimes(1);
    } finally {
      Reflect.deleteProperty(document, "visibilityState");
    }
  });
});

describe("GenericLinkPreview surface contract", () => {
  /** One flat rule body by exact selector, anchored to its own line. */
  function rule(css: string, selector: string): string {
    const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${escaped} \\{([^}]*)\\}`, "m").exec(css)?.[1] ?? "";
  }

  it("paints no nested surface, shrinks to content and keeps a 44px anchor", () => {
    const css = readFileSync("src/components/GenericLinkPreview.css", "utf8");

    const wrapper = rule(css, ".fb-linkp");
    expect(wrapper).toContain("width: max-content");
    expect(wrapper).toContain("max-width: min(420px, 100%)");
    expect(wrapper).toContain("min-width: 12rem");
    expect(wrapper).not.toContain("background");
    expect(wrapper).not.toContain("border");
    expect(wrapper).not.toContain("radius");

    // The row is one line of flex items: no wrapping, or the copy column would
    // drop under the thumb and rebuild the tall near-empty card.
    const link = rule(css, ".fb-linkp-link");
    expect(link).not.toContain("flex-wrap");
    expect(link).toContain("min-width: 0");
    expect(link).not.toContain("background");
    expect(link).not.toContain("border");

    const text = rule(css, ".fb-linkp-text");
    expect(text).toContain("flex: 1 1 0");
    expect(text).toContain("min-width: 0");

    const thumb = rule(css, ".fb-linkp-thumb");
    expect(thumb).toContain("width: 64px");
    expect(thumb).toContain("height: 64px");
    expect(thumb).toContain("margin-inline-end: 10px");
    expect(thumb).not.toContain("background");

    const banner = rule(css, ".fb-linkp-banner-image");
    expect(banner).toContain("aspect-ratio: var(--fb-linkp-aspect, 1.9)");
    expect(banner).toContain("max-height: 180px");

    // Order and sizes: 12px site label, 14px two-line title, two-line
    // description, 11px domain. 13.2 + 33.6 + 26.4 + 16 + 3 gaps = 95.2px.
    expect(rule(css, ".fb-linkp-site")).toContain("font-size: .75rem");
    const title = rule(css, ".fb-linkp-title");
    expect(title).toContain("font-size: .875rem");
    expect(title).toContain("-webkit-line-clamp: 2");
    expect(rule(css, ".fb-linkp-description")).toContain("-webkit-line-clamp: 2");
    expect(rule(css, ".fb-linkp-domain")).toContain("font-size: .6875rem");

    // The logo is 16x16 inside the footer and adds no margin of its own, so a
    // missing logo leaves the domain alone with no gap.
    const icon = rule(css, ".fb-linkp-icon");
    expect(icon).toContain("width: 16px");
    expect(icon).toContain("height: 16px");
    expect(rule(css, ".fb-linkp-footer")).not.toContain("margin");

    // Both long fields clamp at two lines; the card never becomes a tall block.
    expect(css).toContain("-webkit-line-clamp: 2");

    // A failed lookup must not grow a status row or a retry control.
    expect(css).not.toContain(".fb-linkp-state");
    expect(css).not.toContain(".fb-linkp-retry");
  });
});
