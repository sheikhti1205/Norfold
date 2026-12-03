// @vitest-environment jsdom
import { readFileSync } from "node:fs";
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
      "https://user:pass@example.com/a",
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
    // An unknown host never gets the provider card.
    expect(container.querySelector(".fb-linkp-provider")).toBeNull();
  });

  describe("provider fallback card", () => {
    it("replaces the chip only after a failed lookup for a login-walled Facebook group", async () => {
      const href = "https://www.facebook.com/groups/153918041812990/";
      const pending = deferred<LinkPreview | null>();
      fetchPreviewMock.mockReturnValue(pending.promise);
      const { container } = render(<GenericLinkPreview href={href} />);

      // The loading rung is unchanged; the provider card appears only on the
      // honest unavailable answer.
      expect(container.querySelector(".fb-linkp-chip")).toBeTruthy();
      expect(container.querySelector(".fb-linkp-provider")).toBeNull();

      await act(async () => {
        pending.resolve(null);
      });

      expect(container.querySelector(".fb-linkp-provider")).toBeTruthy();
      expect(container.querySelector(".fb-linkp-chip")).toBeNull();
      expect(screen.getByText("Facebook")).toBeTruthy();
      expect(screen.getByText("Facebook group")).toBeTruthy();
      expect(screen.getByText("Private or unavailable — open to view")).toBeTruthy();
      // No invented thumbnail, and the card never asserts privacy as a fact.
      expect(container.querySelector("img")).toBeNull();
      expect(container.textContent).not.toContain("This post is private");
      const anchor = container.querySelector("a");
      expect(anchor?.getAttribute("href")).toBe(href);
      expect(anchor?.getAttribute("target")).toBe("_blank");
      expect(container.querySelectorAll("a")).toHaveLength(1);
      expect(container.querySelector("button")).toBeNull();
    });

    const providerCases: Array<[string, string, string]> = [
      ["https://www.facebook.com/NASA/posts/123", "Facebook", "Facebook post"],
      ["https://www.facebook.com/reel/28194322186934943/", "Facebook", "Facebook reel"],
      ["https://www.facebook.com/watch/?v=123", "Facebook", "Facebook video"],
      ["https://www.instagram.com/reel/Dc5TP-8Stjq/", "Instagram", "Instagram reel"],
      ["https://www.instagram.com/instagram/", "Instagram", "Instagram profile"],
      ["https://www.linkedin.com/posts/johnmu_example", "LinkedIn", "LinkedIn post"],
      ["https://mail.google.com/mail/u/0/", "Gmail", "Gmail message"],
      ["https://outlook.live.com/mail/0/", "Outlook", "Outlook message"],
      ["https://chat.whatsapp.com/34Ri2CtndeI0p18g3wB4A9", "WhatsApp", "WhatsApp group invite"],
      ["https://www.whatsapp.com/channel/0029Va4K0PZ5a245NkngBA2M", "WhatsApp", "WhatsApp channel"],
      ["https://t.me/+AbCdEf123", "Telegram", "Telegram invite"],
      ["https://t.me/telegram/460", "Telegram", "Telegram post"],
      ["https://www.pinterest.com/baselinedesignstudio/interface-design/", "Pinterest", "Pinterest board"],
      ["https://www.pinterest.com/baselinedesignstudio/", "Pinterest", "Pinterest profile"],
      ["https://www.pinterest.com/ideas/app-interface-design/899295154239/", "Pinterest", "Pinterest idea"],
      ["https://x.com/elonmusk/status/2128295290654634386", "X", "X post"],
    ];
    it.each(providerCases)("describes %s as a compact provider card", async (href, provider, subject) => {
      fetchPreviewMock.mockResolvedValue(null);
      const { container } = render(<GenericLinkPreview href={href} />);

      await waitFor(() => expect(container.querySelector(".fb-linkp-provider")).toBeTruthy());
      expect(container.querySelector(".fb-linkp-chip")).toBeNull();
      expect(screen.getByText(provider)).toBeTruthy();
      expect(screen.getByText(subject)).toBeTruthy();
      expect(screen.getByText("Private or unavailable — open to view")).toBeTruthy();
      expect(container.querySelector("img")).toBeNull();
      expect(container.querySelectorAll("a")).toHaveLength(1);
      expect(container.querySelector("a")?.getAttribute("href")).toBe(href);
    });

    it("keeps the plain chip for a host outside the provider list", async () => {
      fetchPreviewMock.mockResolvedValue(null);
      const { container } = render(<GenericLinkPreview href="https://discord.com/invite/nextjs" />);

      await waitFor(() => expect(container.querySelector(".fb-linkp-chip")).toBeTruthy());
      expect(container.querySelector(".fb-linkp-provider")).toBeNull();
      expect(screen.getByText("Open link")).toBeTruthy();
    });

    it("uses the invite card with the real title when an invite does return metadata", async () => {
      const href = "https://chat.whatsapp.com/3Wmdy7gQyimCu5uErtOERR";
      fetchPreviewMock.mockResolvedValue({
        url: href,
        title: "Neighbours group",
        siteName: "WhatsApp",
      });
      const { container } = render(<GenericLinkPreview href={href} />);

      await waitFor(() => expect(screen.getByText("Neighbours group")).toBeTruthy());
      expect(container.querySelector(".fb-linkp-provider")).toBeTruthy();
      expect(screen.getByText("WhatsApp")).toBeTruthy();
      expect(screen.queryByText("Private or unavailable — open to view")).toBeNull();
      expect(container.querySelector(".fb-linkp-wide")).toBeNull();
      expect(container.querySelector(".fb-linkp-card")).toBeNull();
    });
  });

  it("always renders a card for a partial payload, never a chip", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://partial.example.com/a",
      title: "Only a title",
    });
    const { container } = render(<GenericLinkPreview href="https://partial.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Only a title")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-chip")).toBeNull();
    expect(container.querySelector(".fb-linkp-card")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-domain")?.textContent).toBe("partial.example.com");
    const anchor = container.querySelector("a");
    expect(anchor?.getAttribute("href")).toBe("https://partial.example.com/a");
    expect(anchor?.getAttribute("target")).toBe("_blank");
    expect(anchor?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(container.querySelectorAll("a")).toHaveLength(1);
  });

  it("renders a Pinterest link without a usable picture as a standard card", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://www.pinterest.com/pin/999/",
      title: "A pin without a picture",
      description: "Saved from a board",
      siteName: "Pinterest",
      iconDataUrl: ICON,
    });
    const { container } = render(<GenericLinkPreview href="https://www.pinterest.com/pin/999/" />);

    await waitFor(() => expect(screen.getByText("A pin without a picture")).toBeTruthy());
    // Payload present: a card, never the chip, even without an image.
    expect(container.querySelector(".fb-linkp-chip")).toBeNull();
    expect(container.querySelector(".fb-linkp-card")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-pin")).toBeNull();
    // The card still carries every identity field.
    expect(screen.getByText("Saved from a board")).toBeTruthy();
    expect(screen.getByText("Pinterest")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-domain")?.textContent).toBe("pinterest.com");
    expect(container.querySelector(".fb-linkp-icon")?.getAttribute("src")).toBe(ICON);
    expect(container.querySelector("a")?.getAttribute("href")).toBe("https://www.pinterest.com/pin/999/");
  });

  it("renders a Pinterest destination with a portrait picture as a 2:3 tile", async () => {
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
    expect(container.querySelector(".fb-linkp-wide")).toBeNull();
    expect(container.querySelector(".fb-linkp-wide-image")).toBeNull();
  });

  it("renders a wide picture as a reserved-aspect banner above the copy", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://banner.example.com/a",
      title: "Banner title",
      description: "Below the picture",
      imageDataUrl: PICTURE,
      imageWidth: 1200,
      imageHeight: 300,
    });
    const { container } = render(<GenericLinkPreview href="https://banner.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Banner title")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-wide")).toBeTruthy();
    const image = container.querySelector(".fb-linkp-wide-image") as HTMLImageElement | null;
    expect(image?.tagName).toBe("IMG");
    // 1200x300 is 4:1, capped to 16:9. The reserved box is 420x236.
    expect(image?.getAttribute("width")).toBe("420");
    expect(image?.getAttribute("height")).toBe("236");
    // The banner sits above the copy, not beside it.
    expect(image?.nextElementSibling?.className).toContain("fb-linkp-text");
    expect(container.querySelector(".fb-linkp-thumb")).toBeNull();
    expect(container.querySelector(".fb-linkp-card")).toBeNull();
    expect(container.querySelector(".fb-linkp-chip")).toBeNull();
  });

  it("keeps the capped box at the 16:9 maximum for an extremely wide picture", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://strip.example.com/a",
      title: "Strip title",
      imageDataUrl: PICTURE,
      imageWidth: 3000,
      imageHeight: 300,
    });
    const { container } = render(<GenericLinkPreview href="https://strip.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Strip title")).toBeTruthy());
    const image = container.querySelector(".fb-linkp-wide-image");
    expect(image?.getAttribute("height")).toBe(String(Math.round(420 / (16 / 9))));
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
    expect(container.querySelector(".fb-linkp-wide-image")).toBeNull();
    expect(container.querySelector("img")?.className).toBe("fb-linkp-icon");
    expect(container.querySelectorAll("img")).toHaveLength(1);
    expect(container.querySelector(".fb-linkp-wide")).toBeNull();
  });

  const thumbCases: Array<[string, number, number]> = [
    ["a small picture", 120, 80],
    ["a large square picture", 400, 400],
    ["a portrait picture", 300, 500],
    ["a square thumbnail", 160, 160],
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
    expect(container.querySelector(".fb-linkp-wide-image")).toBeNull();
    expect(container.querySelector(".fb-linkp-wide")).toBeNull();
  });

  it("does not treat a picture just under the 1.6 ratio as a banner", async () => {
    fetchPreviewMock.mockResolvedValue({
      url: "https://near-wide.example.com/a",
      title: "Near wide",
      imageDataUrl: PICTURE,
      imageWidth: 159,
      imageHeight: 100,
    });
    const { container } = render(<GenericLinkPreview href="https://near-wide.example.com/a" />);

    await waitFor(() => expect(screen.getByText("Near wide")).toBeTruthy());
    expect(container.querySelector(".fb-linkp-thumb")).toBeTruthy();
    expect(container.querySelector(".fb-linkp-wide")).toBeNull();
  });

  it("renders a YouTube Short as the 2:3 tile and a watch link ratio-driven", async () => {
    const shortsHref = "https://www.youtube.com/shorts/2k7rmjz0-qY";
    fetchPreviewMock.mockResolvedValueOnce({
      url: shortsHref,
      title: "A short",
      imageDataUrl: PICTURE,
      imageWidth: 405,
      imageHeight: 720,
    });
    const shorts = render(<GenericLinkPreview href={shortsHref} />);

    await waitFor(() => expect(screen.getByText("A short")).toBeTruthy());
    expect(shorts.container.querySelector(".fb-linkp-pin")).toBeTruthy();
    const tile = shorts.container.querySelector(".fb-linkp-pin-image");
    expect(tile?.getAttribute("width")).toBe("405");
    expect(tile?.getAttribute("height")).toBe("720");
    expect(shorts.container.querySelector(".fb-linkp-wide")).toBeNull();
    shorts.unmount();

    // A normal video keeps the content-driven shape: 1280x720 is a banner.
    const watchHref = "https://www.youtube.com/watch?v=7ZhdXgRfxHI";
    fetchPreviewMock.mockResolvedValueOnce({
      url: watchHref,
      title: "A video",
      imageDataUrl: PICTURE,
      imageWidth: 1280,
      imageHeight: 720,
    });
    const watch = render(<GenericLinkPreview href={watchHref} />);

    await waitFor(() => expect(screen.getByText("A video")).toBeTruthy());
    expect(watch.container.querySelector(".fb-linkp-wide")).toBeTruthy();
    expect(watch.container.querySelector(".fb-linkp-pin")).toBeNull();
  });

  it("classifies a measured picture through the same ratio rules", async () => {
    // These payloads carry the pair the service now measures from the bytes;
    // the client cannot tell provenance apart and must not need to.
    const cases: Array<[string, number, number, string]> = [
      ["https://measured.example.com/og", 1200, 630, ".fb-linkp-wide"],
      ["https://measured.example.com/og-small", 600, 315, ".fb-linkp-wide"],
      ["https://measured.example.com/square", 400, 400, ".fb-linkp-thumb"],
      ["https://measured.example.com/portrait", 400, 500, ".fb-linkp-thumb"],
    ];
    for (const [href, imageWidth, imageHeight, expected] of cases) {
      fetchPreviewMock.mockResolvedValueOnce({
        url: href,
        title: `Measured ${imageWidth}x${imageHeight}`,
        imageDataUrl: PICTURE,
        imageWidth,
        imageHeight,
      });
      const { container, unmount } = render(<GenericLinkPreview href={href} />);

      await waitFor(() => expect(screen.getByText(`Measured ${imageWidth}x${imageHeight}`)).toBeTruthy());
      expect(container.querySelector(expected), href).toBeTruthy();
      // A 1200x630 picture is the banner; a 400x500 one is never a pin unless
      // the destination itself says so.
      if (expected === ".fb-linkp-thumb") {
        expect(container.querySelector(".fb-linkp-wide")).toBeNull();
        expect(container.querySelector(".fb-linkp-pin")).toBeNull();
      }
      unmount();
    }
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
    expect(container.querySelector(".fb-linkp-wide-image")).toBeNull();
    expect(container.querySelector(".fb-linkp-wide")).toBeNull();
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
      // Nothing loads until the control is activated.
      expect(container.querySelector("iframe")).toBeNull();
      const trigger = screen.getByRole("button", { name: "Preview post" });
      // One anchor only, and the button is outside it.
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
      expect(screen.queryByRole("button", { name: "Preview post" })).toBeNull();

      fireEvent.click(screen.getByRole("button", { name: "Close preview" }));

      await waitFor(() => expect(container.querySelector("iframe")).toBeNull());
      const reopened = screen.getByRole("button", { name: "Preview post" });
      expect(document.activeElement).toBe(reopened);
      // The card and its single open-original anchor survive the close.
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
      // Metadata arrival alone never mounts the embed.
      expect(container.querySelector("iframe")).toBeNull();
    });
  });
});

const linkPreviewCss = readFileSync("src/components/GenericLinkPreview.css", "utf8");

/** The declaration bodies for one exact selector, mirroring the static CSS suite. */
function cssRuleBodies(source: string, selector: string): string {
  const clean = source.replace(/\/\*[\s\S]*?\*\//g, " ");
  let bodies = "";
  for (const match of clean.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const selectors = (match[1] ?? "").split(",").map((part) => part.replace(/\s+/g, " ").trim());
    if (selectors.includes(selector)) bodies += `\n${match[2] ?? ""}`;
  }
  return bodies;
}

describe("GenericLinkPreview embed frame geometry", () => {
  it("lets the declared aspect ratio own the frame height instead of the attribute hint", () => {
    const frame = cssRuleBodies(linkPreviewCss, ".fb-linkp-embed-frame");
    expect(frame).toContain("width: 100%");
    // `height: auto` outranks the presentational height attribute, so the
    // inline aspect-ratio governs the height inside a narrow bubble.
    expect(frame).toContain("height: auto");
  });
});
