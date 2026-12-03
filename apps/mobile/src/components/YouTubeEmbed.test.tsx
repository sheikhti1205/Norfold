// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { YouTubeEmbed } from "./YouTubeEmbed";

// Every metadata path is network-mocked: no test may reach youtube.com. The
// real title cache lives at module scope, so each case uses its own 11-char id
// and only the dedupe case repeats one.
const fetchMock = vi.fn();

function titleResponse(title: unknown): Response {
  return { ok: true, status: 200, json: async () => ({ title }) } as unknown as Response;
}

function unresolved(): Promise<Response> {
  return new Promise<Response>(() => {});
}

function deferred(): { promise: Promise<Response>; resolve: (value: Response) => void } {
  let resolve: (value: Response) => void = () => {};
  const promise = new Promise<Response>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function lastFetch(): [string, RequestInit] {
  const call = fetchMock.mock.calls.at(-1);
  if (!call) throw new Error("fetch was not called");
  return call as [string, RequestInit];
}

/** Let the fetch -> json -> then chain settle without asserting a title. */
async function settleTitleLookup(): Promise<void> {
  await act(async () => {
    for (let tick = 0; tick < 4; tick += 1) await Promise.resolve();
  });
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("YouTubeEmbed link safety", () => {
  it.each([
    "javascript:alert(1)//youtube.com/watch?v=dQw4w9WgXcQ",
    "https://evil.test/youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/watch?v=dQw4w9WgXcQextra",
    "https://youtube.com/watch?v=dQw4w9WgXc",
    "https://youtube.com/watch?v=dQw4w9WgXcQQ",
  ])("renders no embed or link for untrusted input: %s", (url) => {
    const { container } = render(<YouTubeEmbed url={url} />);
    expect(container.childElementCount).toBe(0);
  });

  it("uses a canonical watch link, fixed embed origin and a real poster", async () => {
    const { container } = render(
      <YouTubeEmbed url="https://youtu.be/dQw4w9WgXcQ?si=untrusted-tracking#fragment" />,
    );
    expect(screen.getByRole("link", { name: "Watch on YouTube" }).getAttribute("href"))
      .toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(container.querySelector("img")?.getAttribute("src"))
      .toBe("https://i.ytimg.com/vi/dQw4w9WgXcQ/oardefault.jpg");
    // Metadata is a compact-card concern; the post/editor embed stays offline
    // until the reader presses play.
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Play video" }));
    const player = await screen.findByTitle("Embedded YouTube video");
    expect(player.getAttribute("src")).toBe("https://www.youtube.com/embed/dQw4w9WgXcQ");
  });

  it("opens a larger pop-out player and closes it with Escape", async () => {
    render(<YouTubeEmbed url="https://www.youtube.com/watch?v=dQw4w9WgXcQ" />);
    // Nothing is embedded before a deliberate press.
    expect(screen.queryByTitle("Embedded YouTube video")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Watch larger" }));
    const dialog = await screen.findByRole("dialog", { name: "Video player" });
    expect(dialog).toBeTruthy();
    expect(screen.getByTitle("Embedded YouTube video").getAttribute("src"))
      .toBe("https://www.youtube.com/embed/dQw4w9WgXcQ");
    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Video player" })).toBeNull());
  });

  it("keeps the external fallback reachable from the pop-out", async () => {
    render(<YouTubeEmbed url="https://youtu.be/dQw4w9WgXcQ" />);
    fireEvent.click(screen.getByRole("button", { name: "Watch larger" }));
    await screen.findByRole("dialog", { name: "Video player" });
    const links = screen.getAllByRole("link", { name: "Watch on YouTube" });
    expect(links.at(-1)?.getAttribute("href")).toBe("https://www.youtube.com/watch?v=dQw4w9WgXcQ");
    expect(links.at(-1)?.getAttribute("target")).toBe("_blank");
  });

  it("keeps the pop-out controls at the 48px minimum", async () => {
    render(<YouTubeEmbed url="https://www.youtube.com/watch?v=dQw4w9WgXcQ" />);
    const larger = screen.getByRole("button", { name: "Watch larger" });
    expect(larger.className).toContain("min-h-[48px]");
    expect(larger.className).toContain("min-w-[48px]");

    fireEvent.click(larger);
    await screen.findByRole("dialog", { name: "Video player" });
    const close = screen.getByRole("button", { name: "Close video" });
    expect(close.className).toContain("min-h-[48px]");
    expect(close.className).toContain("min-w-[48px]");
    const watch = screen.getAllByRole("link", { name: "Watch on YouTube" }).at(-1)!;
    expect(watch.className).toContain("min-h-[48px]");
  });

  it("unmounts the inline player while the pop-out is open", async () => {
    render(<YouTubeEmbed url="https://youtube.com/watch?v=dQw4w9WgXcQ" />);
    fireEvent.click(screen.getByRole("button", { name: "Play video" }));
    await screen.findByTitle("Embedded YouTube video");

    fireEvent.click(screen.getByRole("button", { name: "Watch larger" }));
    await screen.findByRole("dialog", { name: "Video player" });

    // Two frames would mean two downloads and two audio tracks.
    await waitFor(() => expect(screen.getAllByTitle("Embedded YouTube video")).toHaveLength(1));
  });
});

describe("YouTubeEmbed compact preview", () => {
  it.each([
    "javascript:alert(1)//youtube.com/watch?v=dQw4w9WgXcQ",
    "https://evil.test/youtube.com/watch?v=dQw4w9WgXcQ",
    "https://youtube.com.evil.test/watch?v=dQw4w9WgXcQ",
    "https://youtube.com/watch?v=dQw4w9WgXcQextra",
    "https://youtube.com/watch?v=dQw4w9WgXc",
    "https://youtube.com/watch?v=dQw4w9WgXcQQ",
  ])("renders nothing and fetches nothing for untrusted input: %s", (url) => {
    const { container } = render(<YouTubeEmbed url={url} compact />);
    expect(container.childElementCount).toBe(0);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("shows one integrated card with a real thumbnail, honest title and source", () => {
    fetchMock.mockImplementation(unresolved);
    const { container } = render(
      <YouTubeEmbed url="https://youtu.be/thumb000001?si=tracking-token#frag" compact />,
    );
    const poster = screen.getByTestId("youtube-poster");
    expect(poster.getAttribute("aria-label")).toBe("Play video");
    const image = container.querySelector("img");
    expect(image?.getAttribute("src")).toBe("https://i.ytimg.com/vi/thumb000001/oardefault.jpg");
    expect(image?.getAttribute("referrerpolicy")).toBe("no-referrer");
    expect(image?.getAttribute("alt")).toBe("");
    expect(screen.getByText("YouTube video")).toBeTruthy();
    const domain = screen.getByRole("link", { name: "Open on YouTube" });
    expect(domain.textContent).toBe("YouTube");
    expect(domain.getAttribute("href")).toBe("https://www.youtube.com/watch?v=thumb000001");
    expect(domain.getAttribute("target")).toBe("_blank");
    // The compact card replaces the duplicated watch footer and never prints
    // the pasted URL, including its query and fragment.
    expect(screen.queryByRole("link", { name: "Watch on YouTube" })).toBeNull();
    expect(container.textContent).not.toContain("si=tracking-token");
    expect(container.querySelectorAll("iframe")).toHaveLength(0);
  });

  it("fills the message width and frames the loaded oar poster as 9:16", () => {
    fetchMock.mockImplementation(unresolved);
    const { container } = render(<YouTubeEmbed url="https://youtu.be/poster00001" compact />);
    const card = screen.getByTestId("youtube-card");
    // The poster is the whole card: nothing sits below it.
    expect(card.children).toHaveLength(1);
    const media = container.querySelector(".fb-yt-media") as HTMLElement;
    expect(media).toBe(card.firstElementChild);
    expect(media.className).toBe("fb-yt-media fb-media-shape");
    // The frame is not assumed 9:16 before the vertical crop paints.
    expect(media.getAttribute("data-frame")).toBe("16:9");
    const image = container.querySelector("img");
    expect(image?.getAttribute("src")).toBe("https://i.ytimg.com/vi/poster00001/oardefault.jpg");
    expect(image?.getAttribute("width")).toBe("540");
    expect(image?.getAttribute("height")).toBe("960");
    expect(image?.getAttribute("loading")).toBe("lazy");
    expect(image?.getAttribute("decoding")).toBe("async");

    // The frame follows the bitmap that painted, not the stage name: a real
    // 540x960 `oar` crop is what makes this card vertical.
    Object.defineProperty(image!, "naturalWidth", { configurable: true, value: 540 });
    Object.defineProperty(image!, "naturalHeight", { configurable: true, value: 960 });
    fireEvent.load(image ?? document.createElement("img"));
    expect(media.getAttribute("data-frame")).toBe("9:16");
  });

  it("mounts the inline player on the poster press and never opens the overlay", async () => {
    fetchMock.mockImplementation(unresolved);
    render(<YouTubeEmbed url="https://youtu.be/inline00001" compact />);
    // Nothing is embedded before a deliberate press.
    expect(screen.queryByTitle("Embedded YouTube video")).toBeNull();

    fireEvent.click(screen.getByTestId("youtube-poster"));

    const frame = await screen.findByTitle("Embedded YouTube video");
    expect(frame.getAttribute("src"))
      .toBe("https://www.youtube.com/embed/inline00001?autoplay=1&playsinline=1");
    expect(frame.getAttribute("allow")).toBe("autoplay; encrypted-media; picture-in-picture");
    // Inline playback replaces the poster inside the same frame; the portal is
    // not the default path and does not open by itself.
    expect(screen.queryByRole("dialog", { name: "Video player" })).toBeNull();
    expect(screen.queryByTestId("youtube-poster")).toBeNull();
    // The Norfold title overlay and the source link step aside while playing.
    expect(screen.queryByText("YouTube video")).toBeNull();
    expect(screen.queryByRole("link", { name: "Open on YouTube" })).toBeNull();
    // The explicit fullscreen control stays available in the corner.
    expect(screen.getByRole("button", { name: "Expand video" })).toBeTruthy();
  });

  it("opens the full-screen overlay from the expand control and restores focus on Escape", async () => {
    fetchMock.mockImplementation(unresolved);
    render(<YouTubeEmbed url="https://youtu.be/expand00001" compact />);
    const expand = screen.getByRole("button", { name: "Expand video" });
    expect(screen.queryByRole("dialog", { name: "Video player" })).toBeNull();

    expand.focus();
    fireEvent.click(expand);

    expect(await screen.findByRole("dialog", { name: "Video player" })).toBeTruthy();
    // The overlay frame carries no autoplay parameter: it plays from its own
    // control, while the inline frame is the one-tap path.
    const frame = await screen.findByTitle("Embedded YouTube video");
    expect(frame.getAttribute("src")).toBe("https://www.youtube.com/embed/expand00001");

    fireEvent.keyDown(window, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Video player" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(expand));
  });

  it("closes the expanded player from its own control and returns focus", async () => {
    fetchMock.mockImplementation(unresolved);
    render(<YouTubeEmbed url="https://youtu.be/expand00002" compact />);
    const expand = screen.getByRole("button", { name: "Expand video" });
    expand.focus();
    fireEvent.click(expand);
    await screen.findByRole("dialog", { name: "Video player" });

    fireEvent.click(screen.getByRole("button", { name: "Close video" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Video player" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(expand));
  });

  it("shows the title and the source word over the poster", async () => {
    fetchMock.mockResolvedValue(titleResponse("Provider title for a compact card"));
    render(<YouTubeEmbed url="https://youtu.be/compact0001" compact />);
    expect(await screen.findByText("Provider title for a compact card")).toBeTruthy();
    const source = screen.getByRole("link", { name: "Open on YouTube" });
    expect(source.textContent).toBe("YouTube");
    expect(source.getAttribute("href")).toBe("https://www.youtube.com/watch?v=compact0001");
  });

  it("probes oar, falls back to maxres, then hq, then states the preview is unavailable", () => {
    fetchMock.mockImplementation(unresolved);
    const { container } = render(<YouTubeEmbed url="https://youtu.be/thumb000002" compact />);
    const media = container.querySelector(".fb-yt-media") as HTMLElement;
    const oar = container.querySelector("img");
    expect(oar?.getAttribute("src")).toBe("https://i.ytimg.com/vi/thumb000002/oardefault.jpg");
    expect(oar?.getAttribute("width")).toBe("540");
    expect(oar?.getAttribute("height")).toBe("960");
    // A missing vertical crop means a horizontal video: keep the 16:9 frame.
    expect(media.getAttribute("data-frame")).toBe("16:9");

    fireEvent.error(oar ?? document.createElement("img"));
    const maxres = container.querySelector("img");
    expect(maxres?.getAttribute("src")).toBe("https://i.ytimg.com/vi/thumb000002/maxresdefault.jpg");
    expect(maxres?.getAttribute("width")).toBe("1280");
    expect(maxres?.getAttribute("height")).toBe("720");

    fireEvent.error(maxres ?? document.createElement("img"));
    const hq = container.querySelector("img");
    expect(hq?.getAttribute("src")).toBe("https://i.ytimg.com/vi/thumb000002/hqdefault.jpg");
    expect(hq?.getAttribute("width")).toBe("480");

    fireEvent.error(hq ?? document.createElement("img"));
    expect(container.querySelector("img")).toBeNull();
    expect(screen.getByText("Preview unavailable")).toBeTruthy();
    expect(media.getAttribute("data-frame")).toBe("16:9");
    expect(screen.getByRole("link", { name: "Open on YouTube" }).getAttribute("href"))
      .toBe("https://www.youtube.com/watch?v=thumb000002");
  });

  it("keeps the 16:9 frame when only the maxres fallback paints", () => {
    fetchMock.mockImplementation(unresolved);
    const { container } = render(<YouTubeEmbed url="https://youtu.be/horiz000001" compact />);
    const media = container.querySelector(".fb-yt-media") as HTMLElement;
    fireEvent.error(container.querySelector("img") ?? document.createElement("img"));
    const maxres = container.querySelector("img");
    expect(maxres?.getAttribute("src")).toBe("https://i.ytimg.com/vi/horiz000001/maxresdefault.jpg");
    fireEvent.load(maxres ?? document.createElement("img"));
    expect(media.getAttribute("data-frame")).toBe("16:9");
  });

  it("treats the 120x90 oar placeholder as horizontal and advances to maxres", () => {
    fetchMock.mockImplementation(unresolved);
    const { container } = render(<YouTubeEmbed url="https://youtu.be/horiz000002" compact />);
    const media = container.querySelector(".fb-yt-media") as HTMLElement;
    const oar = container.querySelector("img") as HTMLImageElement;
    expect(oar.getAttribute("src")).toBe("https://i.ytimg.com/vi/horiz000002/oardefault.jpg");

    // YouTube serves a 200 120x90 `oardefault` for a horizontal video, so the
    // load itself proves nothing: the painted ratio decides the frame.
    Object.defineProperty(oar, "naturalWidth", { configurable: true, value: 120 });
    Object.defineProperty(oar, "naturalHeight", { configurable: true, value: 90 });
    fireEvent.load(oar);

    expect(media.getAttribute("data-frame")).toBe("16:9");
    const next = container.querySelector("img") as HTMLImageElement;
    expect(next.getAttribute("src")).toBe("https://i.ytimg.com/vi/horiz000002/maxresdefault.jpg");
    expect(next.getAttribute("width")).toBe("1280");
    expect(next.getAttribute("height")).toBe("720");
  });

  it("keeps the 9:16 frame and the oar cover for a genuine Short crop", () => {
    fetchMock.mockImplementation(unresolved);
    const { container } = render(
      <YouTubeEmbed url="https://www.youtube.com/shorts/short000001" compact />,
    );
    const media = container.querySelector(".fb-yt-media") as HTMLElement;
    const oar = container.querySelector("img") as HTMLImageElement;
    Object.defineProperty(oar, "naturalWidth", { configurable: true, value: 540 });
    Object.defineProperty(oar, "naturalHeight", { configurable: true, value: 960 });
    fireEvent.load(oar);

    expect(media.getAttribute("data-frame")).toBe("9:16");
    const cover = container.querySelector("img") as HTMLImageElement;
    expect(cover.getAttribute("src")).toBe("https://i.ytimg.com/vi/short000001/oardefault.jpg");
  });

  it("keeps the 16:9 frame when maxres paints at 1280x720", () => {
    fetchMock.mockImplementation(unresolved);
    const { container } = render(<YouTubeEmbed url="https://youtu.be/horiz000003" compact />);
    const media = container.querySelector(".fb-yt-media") as HTMLElement;
    const oar = container.querySelector("img") as HTMLImageElement;
    Object.defineProperty(oar, "naturalWidth", { configurable: true, value: 120 });
    Object.defineProperty(oar, "naturalHeight", { configurable: true, value: 90 });
    fireEvent.load(oar);

    const maxres = container.querySelector("img") as HTMLImageElement;
    expect(maxres.getAttribute("src")).toBe("https://i.ytimg.com/vi/horiz000003/maxresdefault.jpg");
    Object.defineProperty(maxres, "naturalWidth", { configurable: true, value: 1280 });
    Object.defineProperty(maxres, "naturalHeight", { configurable: true, value: 720 });
    fireEvent.load(maxres);

    expect(media.getAttribute("data-frame")).toBe("16:9");
    expect(container.querySelector("img")?.getAttribute("src"))
      .toBe("https://i.ytimg.com/vi/horiz000003/maxresdefault.jpg");
  });

  it("requests only the canonical watch URL from the fixed oEmbed endpoint", async () => {
    fetchMock.mockResolvedValue(titleResponse("Real provider title"));
    render(
      <YouTubeEmbed url="https://www.youtube.com/watch?v=title000001&si=tracking#frag" compact />,
    );
    expect(await screen.findByText("Real provider title")).toBeTruthy();
    // The card has a title and a source and nothing else: no description line
    // is invented from a payload that never carried one.
    const copy = screen.getByText("Real provider title").parentElement!;
    expect(Array.from(copy.children, (child) => child.tagName)).toEqual(["SPAN", "A"]);
    const [requested, init] = lastFetch();
    expect(requested).toBe(
      "https://www.youtube.com/oembed?url=https%3A%2F%2Fwww.youtube.com%2Fwatch%3Fv%3Dtitle000001&format=json",
    );
    expect(requested).not.toContain("si=");
    expect(requested).not.toContain("frag");
    expect(init.credentials).toBe("omit");
    expect(init.referrerPolicy).toBe("no-referrer");
  });

  it("keeps playback available when the metadata request fails", async () => {
    fetchMock.mockRejectedValue(new TypeError("Failed to fetch"));
    render(<YouTubeEmbed url="https://youtu.be/fail0000001" compact />);
    await settleTitleLookup();
    expect(screen.getByText("YouTube video")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Play video" }));
    const player = await screen.findByTitle("Embedded YouTube video");
    expect(player.getAttribute("src"))
      .toBe("https://www.youtube.com/embed/fail0000001?autoplay=1&playsinline=1");
    expect(screen.queryByRole("dialog", { name: "Video player" })).toBeNull();
  });

  it.each([
    ["bad00000001", 42],
    ["bad00000002", "   "],
    ["bad00000003", "x".repeat(201)],
  ])("ignores an unusable oEmbed title for %s", async (videoId, title) => {
    fetchMock.mockResolvedValue(titleResponse(title));
    render(<YouTubeEmbed url={`https://youtu.be/${videoId}`} compact />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    await settleTitleLookup();
    expect(screen.getByText("YouTube video")).toBeTruthy();
  });

  it("looks a title up once for the same video", async () => {
    fetchMock.mockResolvedValue(titleResponse("Cached provider title"));
    const first = render(<YouTubeEmbed url="https://youtu.be/dedup000001" compact />);
    expect(await screen.findByText("Cached provider title")).toBeTruthy();
    first.unmount();

    render(<YouTubeEmbed url="https://youtu.be/dedup000001" compact />);
    expect(await screen.findByText("Cached provider title")).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("aborts the metadata request when the card unmounts", async () => {
    let signal: AbortSignal | undefined;
    fetchMock.mockImplementation((_input: RequestInfo | URL, init?: RequestInit) => {
      signal = init?.signal ?? undefined;
      return unresolved();
    });
    const view = render(<YouTubeEmbed url="https://youtu.be/abort000001" compact />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    view.unmount();
    expect(signal?.aborted).toBe(true);
  });

  it("never paints a late title from a previous video", async () => {
    const first = deferred();
    const second = deferred();
    fetchMock.mockImplementationOnce(() => first.promise).mockImplementationOnce(() => second.promise);
    const view = render(<YouTubeEmbed url="https://youtu.be/late0000001" compact />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));

    view.rerender(<YouTubeEmbed url="https://youtu.be/late0000002" compact />);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));

    await act(async () => {
      first.resolve(titleResponse("Old video title"));
    });
    expect(screen.queryByText("Old video title")).toBeNull();

    await act(async () => {
      second.resolve(titleResponse("New video title"));
    });
    expect(await screen.findByText("New video title")).toBeTruthy();
    expect(screen.queryByText("Old video title")).toBeNull();
  });
});
