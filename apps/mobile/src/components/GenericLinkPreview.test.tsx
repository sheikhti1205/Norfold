// @vitest-environment jsdom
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

  it("shows a labelled chip while loading, then swaps in validated metadata", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const { container } = render(<GenericLinkPreview href="https://news.example.org/story?id=7#top" />);

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://news.example.org/story?id=7");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link?.getAttribute("aria-busy")).toBe("true");
    // The fallback is never an empty box or a bare host: it says what it does.
    expect(container.querySelector(".fb-linkp-chip")).toBeTruthy();
    expect(screen.getByText("Open link")).toBeTruthy();
    expect(container.textContent).toContain("news.example.org");
    expect(container.querySelector("img")).toBeNull();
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
    expect(container.querySelector("a")?.getAttribute("aria-busy")).toBe("false");
    expect(container.querySelector(".fb-linkp-chip")).toBeNull();
    expect(container.querySelector(".fb-linkp-card")).toBeTruthy();
  });

  it("keeps one labelled, navigable chip when metadata is unavailable", async () => {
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
    expect(container.querySelector(".fb-linkp-chip")).toBeTruthy();
    expect(screen.getByText("Open link")).toBeTruthy();
    expect(container.textContent).toContain("broken.example.com");
    expect(container.querySelector("button")).toBeNull();
    expect(container.querySelector("[role='status']")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders a Pinterest destination as a 2:3 tile, never a banner", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://www.pinterest.com/pin/123/",
      title: "A tall pin",
      imageDataUrl: PICTURE,
      imageWidth: 600,
      imageHeight: 900,
    });
    const { container } = render(<GenericLinkPreview href="https://www.pinterest.com/pin/123/" />);

    await waitFor(() => expect(screen.getByText("A tall pin")).toBeTruthy());
    const pin = container.querySelector(".fb-linkp-pin");
    expect(pin).toBeTruthy();
    const image = container.querySelector(".fb-linkp-pin-image");
    expect(image?.tagName).toBe("IMG");
    expect(image?.getAttribute("width")).toBe("600");
    expect(image?.getAttribute("height")).toBe("900");
    expect(container.querySelector(".fb-linkp-banner")).toBeNull();
    expect(container.querySelector(".fb-linkp-banner-image")).toBeNull();
  });

  it("falls back to the chip for a Pinterest link without a usable picture", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://pin.it/abc123",
      title: "A pin without a picture",
    });
    const { container } = render(<GenericLinkPreview href="https://pin.it/abc123" />);

    await waitFor(() => expect(container.querySelector(".fb-linkp-chip")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-pin")).toBeNull();
    expect(screen.getByText("Open link")).toBeTruthy();
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://pin.it/abc123");
  });

  it("adds the picture only once metadata carries one", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const title = "A long title ".repeat(20).trim();
    const description = "A detailed description ".repeat(30).trim();
    const { container } = render(<GenericLinkPreview href="https://news.example.org/long" />);
    // No placeholder stands in for the picture that may never arrive.
    expect(container.querySelector(".fb-linkp-thumb")).toBeNull();
    expect(container.querySelector(".fb-linkp-pin-image")).toBeNull();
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
    ["a large wide picture", 1600, 800],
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

  it("never grows a wide-image banner for an ordinary link", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://banner.example.com/a",
      title: "Banner title",
      imageDataUrl: PICTURE,
      imageWidth: 1200,
      imageHeight: 300,
    });
    const { container } = render(<GenericLinkPreview href="https://banner.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Banner title")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-banner-image")).toBeNull();
    expect(container.querySelector(".fb-linkp-thumb")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-card")).toBeTruthy();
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
