// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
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
const REMOTE_PICTURE = "https://cdn.example.com/cover.jpg";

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
  readonly thresholds: number[] = [];
  disconnects = 0;
  constructor(
    public callback: IntersectionObserverCallback,
    public options?: IntersectionObserverInit,
  ) {
    FakeObserver.instances.push(this);
  }
  observe() { return undefined; }
  unobserve() { return undefined; }
  disconnect() { this.disconnects += 1; }
  takeRecords(): IntersectionObserverEntry[] { return []; }
  get rootMargin() { return this.options?.rootMargin ?? ""; }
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

function mediaImage(container: HTMLElement): HTMLImageElement | null {
  return container.querySelector("img.fb-linkp-thumb");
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
      "https://user:pass@example.com/a",
    ]) {
      const { container, unmount } = render(<GenericLinkPreview href={href} />);
      expect(container.firstChild).toBeNull();
      unmount();
    }
    expect(fetchPreviewMock).not.toHaveBeenCalled();
  });

  it("shows the labelled chip while loading, then the card with identity and true-ratio media", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const { container } = render(<GenericLinkPreview href="https://news.example.org/story?id=7#top" />);

    const link = container.querySelector("a");
    expect(link?.getAttribute("href")).toBe("https://news.example.org/story?id=7");
    expect(link?.getAttribute("target")).toBe("_blank");
    expect(link?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(link?.getAttribute("aria-busy")).toBe("true");
    // The pre-fetch state is the only place a bare chip is allowed.
    expect(container.querySelector(".fb-linkp-chip")).toBeTruthy();
    expect(screen.getByText("Open link")).toBeTruthy();
    expect(container.textContent).toContain("news.example.org");
    expect(container.querySelector(".fb-linkp-media")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(fetchPreviewMock).toHaveBeenCalledWith(
      "https://news.example.org/story?id=7",
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );

    await act(async () => {
      pending.resolve({
        url: "https://news.example.org/story?id=7",
        title: "A real story",
        description: "The description",
        siteName: "Example News",
        imageDataUrl: PICTURE,
        imageWidth: 1024,
        imageHeight: 576,
      });
    });

    expect(screen.getByText("A real story")).toBeTruthy();
    expect(screen.getByText("The description")).toBeTruthy();
    expect(screen.getByText("Example News")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-domain")?.textContent).toBe("news.example.org");
    const image = mediaImage(container);
    expect(image?.tagName).toBe("IMG");
    expect(image?.getAttribute("src")).toBe(PICTURE);
    expect(image?.getAttribute("width")).toBe("1024");
    expect(image?.getAttribute("height")).toBe("576");
    expect(image?.getAttribute("loading")).toBe("lazy");
    expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer");
    // Rule 2: not the retired 64px thumb.
    expect(image?.getAttribute("width")).not.toBe("64");
    expect(container.querySelector(".fb-linkp-chip")).toBeNull();
    expect(container.querySelector(".fb-linkp-article")).toBeTruthy();
    // An image-bearing article opts into the media card, and its measured ratio
    // supplies that card's width.
    const card = container.querySelector<HTMLElement>(".fb-linkp-media-card");
    expect(card).toBeTruthy();
    expect(card?.classList.contains("fb-linkp-ratio")).toBe(true);
    expect(Number(card?.style.getPropertyValue("--fb-linkp-ratio")))
      .toBeCloseTo(1024 / 576, 5);
    expect(container.querySelector("a")?.getAttribute("aria-busy")).toBe("false");
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("renders the honest card, not a bare chip, when the lookup returns no metadata", async () => {
    const pending = deferred<LinkPreview | null>();
    fetchPreviewMock.mockReturnValue(pending.promise);
    const { container } = render(<GenericLinkPreview href="https://en.wikipedia.org/wiki/Norfold" />);

    await act(async () => {
      pending.resolve(null);
    });

    const anchor = container.querySelector("a");
    expect(anchor?.getAttribute("href")).toBe("https://en.wikipedia.org/wiki/Norfold");
    expect(anchor?.getAttribute("aria-busy")).toBe("false");
    expect(container.querySelectorAll("a")).toHaveLength(1);
    expect(container.querySelector(".fb-linkp-chip")).toBeNull();
    expect(container.querySelector(".fb-linkp-unavailable")).toBeTruthy();
    expect(screen.getByText("Preview unavailable")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-open")?.textContent).toContain("Open link");
    expect(container.textContent).toContain("en.wikipedia.org");
    // Identity survives even with no payload: a neutral host letter tile.
    expect(container.querySelector(".fb-linkp-tile")?.textContent).toBe("W");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector("button")).toBeNull();
  });

  it("derives a neutral letter tile from the host when there is no icon", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://en.wikipedia.org/wiki/Norfold",
      title: "Only a title",
    });
    const { container } = render(<GenericLinkPreview href="https://en.wikipedia.org/wiki/Norfold" />);

    await waitFor(() => expect(screen.getByText("Only a title")).toBeTruthy());
    const site = container.querySelector(".fb-linkp-site");
    expect(site?.querySelector(".fb-linkp-tile")?.textContent).toBe("W");
    expect(site?.querySelector(".fb-linkp-site-name")?.textContent).toBe("en.wikipedia.org");
    expect(container.querySelector(".fb-linkp-icon")).toBeNull();
    expect(container.querySelector(".fb-linkp-media")).toBeNull();
    expect(container.querySelector(".fb-linkp-domain")?.textContent).toBe("en.wikipedia.org");
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("puts the icon inline with the site name and keeps the domain in the footer", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://github.com/vercel/next.js",
      title: "vercel/next.js",
      description: "The React Framework.",
      siteName: "GitHub",
      iconDataUrl: ICON,
    });
    const { container } = render(<GenericLinkPreview href="https://github.com/vercel/next.js" />);

    await waitFor(() => expect(screen.getByText("vercel/next.js")).toBeTruthy());
    const site = container.querySelector(".fb-linkp-site");
    expect(Array.from(site!.children, (child) => child.className)).toEqual([
      "fb-linkp-icon",
      "fb-linkp-site-name",
    ]);
    const logo = site!.querySelector<HTMLImageElement>("img.fb-linkp-icon");
    expect(logo?.getAttribute("src")).toBe(ICON);
    expect(logo?.getAttribute("width")).toBe("16");
    expect(logo?.getAttribute("height")).toBe("16");
    expect(logo?.getAttribute("alt")).toBe("");
    expect(site!.querySelector(".fb-linkp-site-name")?.textContent).toBe("GitHub");
    expect(container.querySelector(".fb-linkp-footer .fb-linkp-domain")?.textContent).toBe("github.com");
    // No empty image box beside the copy.
    expect(container.querySelector(".fb-linkp-media")).toBeNull();
    expect(container.querySelector(".fb-linkp-wide")).toBeNull();
    expect(container.querySelector(".fb-linkp-pin")).toBeNull();
  });

  it("prefers imageUrl over imageDataUrl and never sends a referrer", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://article.example.com/a",
      title: "Remote cover",
      imageUrl: REMOTE_PICTURE,
      imageDataUrl: PICTURE,
      imageWidth: 1200,
      imageHeight: 630,
    });
    const { container } = render(<GenericLinkPreview href="https://article.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Remote cover")).toBeTruthy());
    const image = mediaImage(container);
    expect(image?.getAttribute("src")).toBe(REMOTE_PICTURE);
    expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(image?.getAttribute("loading")).toBe("lazy");
  });

  it("falls back from a failed source image to the data copy once, then to no media", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://fallback.example.com/a",
      title: "Fallback cover",
      imageUrl: REMOTE_PICTURE,
      imageDataUrl: PICTURE,
      imageWidth: 640,
      imageHeight: 360,
    });
    const { container } = render(<GenericLinkPreview href="https://fallback.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Fallback cover")).toBeTruthy());
    expect(mediaImage(container)?.getAttribute("src")).toBe(REMOTE_PICTURE);

    fireEvent.error(mediaImage(container)!);
    expect(mediaImage(container)?.getAttribute("src")).toBe(PICTURE);

    fireEvent.error(mediaImage(container)!);
    expect(mediaImage(container)).toBeNull();
    expect(container.querySelector(".fb-linkp-media")).toBeNull();
    // The card itself survives: identity, title and one working anchor.
    expect(screen.getByText("Fallback cover")).toBeTruthy();
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("derives every media height from the source ratio instead of a fixed frame", async () => {
    const cases: Array<[number, number]> = [
      [1024, 576],
      [720, 1280],
      [630, 630],
      [1200, 900],
    ];
    for (const [imageWidth, imageHeight] of cases) {
      fetchPreviewMock.mockResolvedValueOnce({
        url: "https://ratio.example.com/a",
        title: `Ratio ${imageWidth}x${imageHeight}`,
        imageDataUrl: PICTURE,
        imageWidth,
        imageHeight,
      });
      const { container, unmount } = render(<GenericLinkPreview href="https://ratio.example.com/a" />);

      await waitFor(() => expect(screen.getByText(`Ratio ${imageWidth}x${imageHeight}`)).toBeTruthy());
      const image = mediaImage(container);
      expect(image?.getAttribute("width")).toBe(String(imageWidth));
      expect(image?.getAttribute("height")).toBe(String(imageHeight));
      // The wrapper never reserves a fixed frame: the attributes above are the
      // only source of the ratio, which CSS caps by max-height.
      unmount();
    }
  });

  it("measures the loaded bitmap when the payload carries no image dimensions", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://measured.example.com/a",
      title: "Measured cover",
      imageDataUrl: PICTURE,
    });
    const { container } = render(<GenericLinkPreview href="https://measured.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Measured cover")).toBeTruthy());
    const card = container.querySelector<HTMLElement>(".fb-linkp-media-card");
    expect(card).toBeTruthy();
    expect(card?.classList.contains("fb-linkp-ratio")).toBe(false);

    const image = mediaImage(container);
    expect(image).toBeTruthy();
    Object.defineProperty(image!, "naturalWidth", { value: 1320, configurable: true });
    Object.defineProperty(image!, "naturalHeight", { value: 2347, configurable: true });
    fireEvent.load(image!);

    await waitFor(() => expect(card?.classList.contains("fb-linkp-ratio")).toBe(true));
    expect(Number(card?.style.getPropertyValue("--fb-linkp-ratio")))
      .toBeCloseTo(1320 / 2347, 5);
  });

  it("renders a reel cover with a play control and no title row above the media", async () => {
    const href = "https://www.facebook.com/reel/1184082287641251/";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "A public reel",
      imageDataUrl: PICTURE,
      imageWidth: 720,
      imageHeight: 1280,
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(screen.getByText("A public reel")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-reel")).toBeTruthy();
    // Media is the first thing in the card; nothing (no site row) sits above it.
    const anchor = container.querySelector("a.fb-linkp-link");
    expect(anchor?.firstElementChild?.className).toContain("fb-linkp-media");
    expect(container.querySelector(".fb-linkp-play")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-badge")?.textContent).toBe("Reel");
    expect(container.querySelector(".fb-linkp-site")).toBeNull();
    expect(container.querySelector(".fb-linkp-footer")?.textContent).toContain("Facebook · facebook.com");
    expect(container.querySelector(".fb-linkp-footer")?.textContent).toContain("Open post");
  });

  it("renders a social post at the source ratio with a platform footer", async () => {
    const href = "https://www.facebook.com/share/p/1WC9d2y9af/";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "Android Central",
      description: "The December Android Drop is rolling out now.",
      imageDataUrl: PICTURE,
      imageWidth: 1067,
      imageHeight: 600,
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(screen.getByText("Android Central")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-social")).toBeTruthy();
    expect(mediaImage(container)?.getAttribute("width")).toBe("1067");
    expect(mediaImage(container)?.getAttribute("height")).toBe("600");
    expect(screen.getByText("The December Android Drop is rolling out now.")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-site")).toBeNull();
    const footer = container.querySelector(".fb-linkp-footer");
    expect(footer?.textContent).toContain("Facebook · facebook.com");
    expect(footer?.textContent).toContain("Open post");
    expect(container.querySelector(".fb-linkp-pin")).toBeNull();
  });

  it("renders a Pinterest portrait pin at its own ratio, not a 2:3 tile", async () => {
    const href = "https://www.pinterest.com/pin/123/";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "A tall pin",
      imageDataUrl: PICTURE,
      imageWidth: 736,
      imageHeight: 1308,
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(screen.getByText("A tall pin")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-social")).toBeTruthy();
    expect(mediaImage(container)?.getAttribute("width")).toBe("736");
    expect(mediaImage(container)?.getAttribute("height")).toBe("1308");
    expect(container.querySelector(".fb-linkp-pin")).toBeNull();
    expect(container.querySelector(".fb-linkp-pin-image")).toBeNull();
    expect(container.querySelector(".fb-linkp-footer")?.textContent).toContain("Pinterest · pinterest.com");
  });

  it("renders a typed file card without inventing a thumbnail", async () => {
    const href = "https://files.example.com/docs/report.pdf";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "Report 2026",
      kind: "file",
      contentType: "application/pdf",
      fileName: "Report 2026.pdf",
      byteSize: 1536,
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(screen.getByText("Report 2026.pdf")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-file")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-file-badge")?.textContent).toBe("PDF");
    const meta = container.querySelector(".fb-linkp-file-meta")?.textContent ?? "";
    expect(meta).toContain("1.5 KB");
    expect(meta).toContain("files.example.com");
    expect(container.querySelector(".fb-linkp-file-row .fb-linkp-open")?.textContent).toContain("Open");
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("derives the file badge and name from the path when the payload omits them", async () => {
    const href = "https://files.example.com/docs/deck.pptx";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "Quarterly deck",
      kind: "file",
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(screen.getByText("deck.pptx")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-file-badge")?.textContent).toBe("PPT");
    expect(container.querySelector("img")).toBeNull();
  });

  it("renders a direct image as the content, with no invented title row", async () => {
    const href = "https://images.example.com/photo.jpg";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "",
      kind: "image",
      imageDataUrl: PICTURE,
      imageWidth: 1600,
      imageHeight: 1200,
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(mediaImage(container)).toBeTruthy());
    expect(container.querySelector(".fb-linkp-image")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-title")).toBeNull();
    expect(mediaImage(container)?.getAttribute("width")).toBe("1600");
    expect(mediaImage(container)?.getAttribute("height")).toBe("1200");
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("plays a direct video with the service URL and the data copy as its poster", async () => {
    const href = "https://media.example.com/clip.mp4";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "A clip",
      kind: "video",
      imageUrl: "https://cdn.example.com/clip.mp4",
      imageDataUrl: PICTURE,
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(container.querySelector("video")).toBeTruthy());
    const video = container.querySelector("video")!;
    expect(video.getAttribute("src")).toBe("https://cdn.example.com/clip.mp4");
    expect(video.getAttribute("poster")).toBe(PICTURE);
    expect(video.hasAttribute("controls")).toBe(true);
    expect(video.getAttribute("preload")).toBe("metadata");
    expect(container.querySelector(".fb-linkp-video")).toBeTruthy();
    // The poster is not also painted as a second image.
    expect(container.querySelector("img.fb-linkp-thumb")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("plays direct audio in place instead of inventing a picture frame", async () => {
    const href = "https://media.example.com/song.mp3";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "A song",
      kind: "audio",
      imageUrl: "https://cdn.example.com/song.mp3",
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(container.querySelector("audio")).toBeTruthy());
    const audio = container.querySelector("audio")!;
    expect(audio.getAttribute("src")).toBe("https://cdn.example.com/song.mp3");
    expect(audio.hasAttribute("controls")).toBe(true);
    expect(container.querySelector(".fb-linkp-audio")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-media")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("caps a square invitation cover and keeps its invite wording", async () => {
    const href = "https://chat.whatsapp.com/34Ri2CtndeI0p18g3wB4A9";
    fetchPreviewMock.mockResolvedValue({
      url: href,
      title: "Neighbours group",
      siteName: "WhatsApp",
      imageDataUrl: PICTURE,
      imageWidth: 630,
      imageHeight: 630,
    });
    const { container } = render(<GenericLinkPreview href={href} />);

    await waitFor(() => expect(screen.getByText("Neighbours group")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-profile")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-invite")?.textContent).toBe("Group invite · opens in WhatsApp");
    expect(mediaImage(container)?.getAttribute("width")).toBe("630");
    expect(mediaImage(container)?.getAttribute("height")).toBe("630");
  });

  it("replaces a failed icon with the host letter tile", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://nologo.example.com/a",
      title: "No logo",
      iconDataUrl: ICON,
    });
    const { container } = render(<GenericLinkPreview href="https://nologo.example.com/a" />);

    await waitFor(() => expect(container.querySelector("img.fb-linkp-icon")).toBeTruthy());
    fireEvent.error(container.querySelector("img.fb-linkp-icon")!);
    expect(container.querySelector("img.fb-linkp-icon")).toBeNull();
    expect(container.querySelector(".fb-linkp-site .fb-linkp-tile")?.textContent).toBe("E");
  });

  it("accepts only a public HTTPS source and never a non-data or non-https image field", async () => {
    for (const payload of [
      { imageDataUrl: "https://evil.test/pixel.png" },
      { imageDataUrl: "http://cdn.example.com/pixel.png" },
      { imageUrl: "http://cdn.example.com/pixel.png" },
      { imageUrl: "https://localhost/pixel.png" },
    ]) {
      fetchPreviewMock.mockResolvedValue({
        url: "https://images.example.com/a",
        title: "No image",
        ...payload,
      });
      const { container, unmount } = render(<GenericLinkPreview href="https://images.example.com/a" />);

      await waitFor(() => expect(screen.getByText("No image")).toBeTruthy());
      expect(container.querySelector("img")).toBeNull();
      unmount();
    }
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

  describe("viewport gate", () => {
    it("waits for intersection, stages the request 1200px ahead, then disconnects", async () => {
      vi.stubGlobal("IntersectionObserver", FakeObserver);
      fetchPreviewMock.mockResolvedValue({ url: "https://gate.example.com/a", title: "Gated" });
      render(<GenericLinkPreview href="https://gate.example.com/a" />);

      expect(fetchPreviewMock).not.toHaveBeenCalled();
      expect(FakeObserver.instances).toHaveLength(1);
      expect(FakeObserver.instances[0]!.options?.rootMargin).toBe("1200px");
      expect(FakeObserver.instances[0]!.disconnects).toBe(0);

      await intersect();
      expect(fetchPreviewMock).toHaveBeenCalledTimes(1);
      expect(screen.getByText("Gated")).toBeTruthy();
      // One request per card: the observer is released at the first approach.
      expect(FakeObserver.instances[0]!.disconnects).toBe(1);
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

  describe("provider destinations with no metadata", () => {
    it.each([
      ["https://www.facebook.com/groups/153918041812990/", "facebook.com"],
      ["https://www.instagram.com/instagram/", "instagram.com"],
      ["https://mail.google.com/mail/u/0/", "mail.google.com"],
      ["https://t.me/+AbCdEf123", "t.me"],
      ["https://x.com/elonmusk/status/2128295290654634386", "x.com"],
    ])("renders the honest card for %s instead of the retired provider card", async (href, host) => {
      fetchPreviewMock.mockResolvedValue(null);
      const { container } = render(<GenericLinkPreview href={href} />);

      await waitFor(() => expect(container.querySelector(".fb-linkp-unavailable")).toBeTruthy());
      expect(container.querySelector(".fb-linkp-chip")).toBeNull();
      expect(container.querySelector(".fb-linkp-provider")).toBeNull();
      expect(screen.getByText("Preview unavailable")).toBeTruthy();
      expect(container.querySelector(".fb-linkp-open")?.textContent).toContain("Open link");
      expect(container.textContent).toContain(host);
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelectorAll("a")).toHaveLength(1);
      expect(container.querySelector("a")?.getAttribute("href")).toBe(href);
    });
  });

  describe("click-to-load embeds", () => {
    it("mounts a Facebook embed only after the reader activates it", async () => {
      const href = "https://www.facebook.com/example/posts/123";
      fetchPreviewMock.mockResolvedValue({
        url: href,
        title: "A public post",
        description: "Worth reading",
        iconDataUrl: ICON,
      });
      const { container } = render(<GenericLinkPreview href={href} />);

      await waitFor(() => expect(screen.getByText("A public post")).toBeTruthy());
      expect(container.querySelector("iframe")).toBeNull();
      const trigger = screen.getByRole("button", { name: "Preview post" });
      expect(container.querySelectorAll("a")).toHaveLength(1);
      expect(container.querySelector("a")?.querySelector("button")).toBeNull();

      fireEvent.click(trigger);

      const frame = await waitFor(() => {
        const node = container.querySelector("iframe");
        expect(node).toBeTruthy();
        return node as HTMLIFrameElement;
      });
      const expected = `https://www.facebook.com/plugins/post.php?href=${encodeURIComponent(href)}&show_text=true`;
      expect(frame.getAttribute("src")).toBe(expected);
      expect(frame.getAttribute("title")).toBe("Facebook post preview");
      expect(frame.getAttribute("width")).toBe("420");
      expect(frame.getAttribute("height")).toBe("525");
      expect(frame.getAttribute("loading")).toBe("lazy");
      expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
      expect(frame.getAttribute("allow")).toContain("encrypted-media");
      expect(document.activeElement).toBe(frame);

      fireEvent.click(screen.getByRole("button", { name: "Close preview" }));

      await waitFor(() => expect(container.querySelector("iframe")).toBeNull());
      const reopened = screen.getByRole("button", { name: "Preview post" });
      expect(document.activeElement).toBe(reopened);
      expect(container.querySelectorAll("a")).toHaveLength(1);
    });

    it("never mounts an embed for a non-allowlisted host or path", async () => {
      for (const href of [
        "https://notfacebook.com/example/posts/123",
        "https://facebook.example.com/example/posts/123",
        "https://www.facebook.com/example/about",
        "https://www.pinterest.com/ideas/kitchen/",
        "https://pin.it/abc123",
      ]) {
        fetchPreviewMock.mockResolvedValue({ url: href, title: "No embed here" });
        const { container, unmount } = render(<GenericLinkPreview href={href} />);

        await waitFor(() => expect(screen.getByText("No embed here")).toBeTruthy());
        expect(container.querySelector("iframe")).toBeNull();
        expect(screen.queryByRole("button", { name: "Preview post" })).toBeNull();
        expect(screen.queryByRole("button", { name: "Show pin" })).toBeNull();
        unmount();
      }
    });

    it("builds the correct Pinterest embed URL when a pin id is present", async () => {
      const href = "https://www.pinterest.com/pin/987654321/";
      fetchPreviewMock.mockResolvedValue({ url: href, title: "A real pin" });
      const { container } = render(<GenericLinkPreview href={href} />);

      await waitFor(() => expect(screen.getByText("A real pin")).toBeTruthy());
      fireEvent.click(screen.getByRole("button", { name: "Show pin" }));

      const frame = await waitFor(() => {
        const node = container.querySelector("iframe");
        expect(node).toBeTruthy();
        return node as HTMLIFrameElement;
      });
      expect(frame.getAttribute("src")).toBe("https://assets.pinterest.com/ext/embed.html?id=987654321");
      expect(frame.getAttribute("title")).toBe("Pinterest pin preview");
      expect(frame.getAttribute("width")).toBe("420");
      expect(frame.getAttribute("height")).toBe("630");
      expect(frame.getAttribute("allow")).toBe("fullscreen");
      expect(frame.getAttribute("referrerpolicy")).toBe("no-referrer");
    });

    it("does not mount embeds while the card is still scrolling into view", async () => {
      vi.stubGlobal("IntersectionObserver", FakeObserver);
      const href = "https://www.facebook.com/example/posts/9";
      fetchPreviewMock.mockResolvedValue({ url: href, title: "Gated post" });
      const { container } = render(<GenericLinkPreview href={href} />);

      expect(fetchPreviewMock).not.toHaveBeenCalled();
      expect(container.querySelector("iframe")).toBeNull();

      await intersect();
      await waitFor(() => expect(screen.getByText("Gated post")).toBeTruthy());
      expect(container.querySelector("iframe")).toBeNull();
    });
  });
});
