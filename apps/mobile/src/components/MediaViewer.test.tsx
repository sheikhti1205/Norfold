// @vitest-environment jsdom
import { useState } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MediaViewer, type MediaViewerItem } from "./MediaViewer";
import { SAVE_FAILED_MESSAGE } from "../services/exportCopy";
import { consumeBackIntercept } from "./backNavigation";

const { sdk } = vi.hoisted(() => ({ sdk: {
  getSession: vi.fn(), onAuthStateChange: vi.fn(), sign: vi.fn(),
} }));
vi.mock("../services/supabaseClient", () => ({ getSupabase: () => ({
  auth: { getSession: sdk.getSession, onAuthStateChange: sdk.onAuthStateChange },
  storage: { from: () => ({ createSignedUrl: sdk.sign }) },
}) }));

const items: MediaViewerItem[] = [
  { id: "a", src: "https://example.test/front.jpg", alt: "Blue wallet front", width: 1600, height: 1200 },
  { id: "b", src: "https://example.test/back.jpg", alt: "Blue wallet back", width: 1200, height: 1600 },
];

function Gallery({ initial = 0 }: { initial?: number }) {
  const [index, setIndex] = useState<number | null>(null);
  return <><button onClick={() => setIndex(initial)}>Inspect wallet</button>
    <MediaViewer items={items} index={index} onIndexChange={setIndex} onClose={() => setIndex(null)} /></>;
}

const album: MediaViewerItem[] = Array.from({ length: 13 }, (_, position) => ({
  id: `photo-${position}`, src: `https://example.test/photo-${position + 1}.jpg`, alt: `Album photo ${position + 1}`,
}));

function Album({ initial }: { initial: number }) {
  const [index, setIndex] = useState<number | null>(null);
  return <><button onClick={() => setIndex(initial)}>Inspect album</button>
    <MediaViewer items={album} index={index} onIndexChange={setIndex} onClose={() => setIndex(null)} /></>;
}

beforeEach(() => {
  sdk.getSession.mockResolvedValue({ data: { session: { user: { id: "reader" } } } });
  sdk.sign.mockResolvedValue({ data: { signedUrl: "https://signed.test/comment.jpg" }, error: null });
  sdk.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe() {} } } });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ x: 0, y: 0, top: 0, left: 0, right: 1024, bottom: 768, width: 1024, height: 768, toJSON: () => ({}) });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe("MediaViewer boundary", () => {
  it("signs private comment slides and clears their bytes on sign-out", async () => {
    const src="https://nfjhpigbsyyoaaktfaev.supabase.co/storage/v1/object/authenticated/norfold-comment-media/11111111-1111-4111-8111-111111111111/photo.jpg";
    render(<MediaViewer items={[{ id: "comment", src, alt: "Private attached photo" }]} index={0} onClose={() => {}} />);
    await waitFor(() => expect(screen.getByRole("img", { name: "Private attached photo" }).getAttribute("src")).toBe("https://signed.test/comment.jpg"));
    expect(screen.queryByRole("navigation", { name: "Thumbnails" })).toBeNull();
    sdk.getSession.mockResolvedValue({ data: { session: null } });
    act(() => { sdk.onAuthStateChange.mock.calls.at(-1)![0]("SIGNED_OUT", null); });
    await waitFor(() => expect(screen.queryByRole("img", { name: "Private attached photo" })).toBeNull());
  });
  it("does not create an overlay or fetch photos while closed or empty", () => {
    const { rerender } = render(<MediaViewer items={items} index={null} onClose={() => {}} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("img")).toBeNull();
    rerender(<MediaViewer items={[]} index={0} onClose={() => {}} />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("opens at the selected image and prevents wrap at both boundaries", async () => {
    render(<Gallery initial={1} />);
    fireEvent.click(screen.getByRole("button", { name: "Inspect wallet" }));
    await screen.findByRole("dialog", { name: "Photo viewer" });
    expect(screen.getByText("Photo 2 of 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next photo" })).toHaveProperty("disabled", true);
    fireEvent.click(screen.getByRole("button", { name: "Previous photo" }));
    await waitFor(() => expect(screen.getByText("Photo 1 of 2")).toBeTruthy());
    expect(screen.getByRole("button", { name: "Previous photo" })).toHaveProperty("disabled", true);
    expect(within(screen.getByRole("group", { name: "1 of 2" })).getByRole("img", { name: "Blue wallet front" }).getAttribute("src")).toContain("front.jpg");
  });

  it("renders every previous and next photo in the filmstrip, not a three-photo window", async () => {
    render(<Album initial={6} />);
    fireEvent.click(screen.getByRole("button", { name: "Inspect album" }));
    expect(await screen.findByText("Photo 7 of 13")).toBeTruthy();
    const filmstrip = screen.getByRole("navigation", { name: "Thumbnails" });
    expect(within(filmstrip).getAllByRole("button")).toHaveLength(13);
    expect(within(filmstrip).getByRole("button", { name: "7 of 13" }).getAttribute("aria-current")).toBe("true");
    expect(within(filmstrip).getByRole("button", { name: "1 of 13" }).getAttribute("aria-current")).toBeNull();
    fireEvent.click(within(filmstrip).getByRole("button", { name: "12 of 13" }));
    await waitFor(() => expect(screen.getByText("Photo 12 of 13")).toBeTruthy());
    expect(within(filmstrip).getByRole("button", { name: "12 of 13" }).getAttribute("aria-current")).toBe("true");
    fireEvent.click(within(filmstrip).getByRole("button", { name: "2 of 13" }));
    await waitFor(() => expect(screen.getByText("Photo 2 of 13")).toBeTruthy());
    expect(within(filmstrip).getByRole("button", { name: "2 of 13" }).getAttribute("aria-current")).toBe("true");
  });

  it("closes with Escape and restores the launcher, including the native Back bridge", async () => {
    render(<Gallery />);
    const trigger = screen.getByRole("button", { name: "Inspect wallet" });
    trigger.focus(); fireEvent.click(trigger);
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    fireEvent.click(trigger); await screen.findByRole("dialog");
    await act(async () => { expect(consumeBackIntercept()).toBe(true); });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("shows only a generic error and retries the existing source without exposing URLs", async () => {
    render(<Gallery />);
    fireEvent.click(screen.getByRole("button", { name: "Inspect wallet" }));
    const group = await screen.findByRole("group", { name: "1 of 2" });
    const photo = within(group).getByRole("img", { name: "Blue wallet front" });
    fireEvent.error(photo);
    expect(screen.getByText("Photo unavailable")).toBeTruthy();
    expect(screen.getByRole("dialog").textContent).not.toContain("example.test");
    fireEvent.click(screen.getByRole("button", { name: "Retry photo" }));
    const retry = within(group).getByRole("img", { name: "Blue wallet front" });
    expect(retry).not.toBe(photo);
    expect(retry.getAttribute("src")).toBe("https://example.test/front.jpg");
  });

  it("reopening restores phone chrome instead of retaining the last hidden state", async () => {
    render(<Gallery />);
    const trigger = screen.getByRole("button", { name: "Inspect wallet" });
    fireEvent.click(trigger);
    const group = await screen.findByRole("group", { name: "1 of 2" });
    fireEvent.click(within(group).getByRole("img", { name: "Blue wallet front" }));
    expect(screen.getByRole("dialog").className).toContain("fb-viewer-chrome-hidden");
    act(() => { consumeBackIntercept(); });
    fireEvent.click(trigger);
    expect((await screen.findByRole("dialog")).className).not.toContain("fb-viewer-chrome-hidden");
  });


  // The space around a photo dismisses it.
  it("closes on a tap in the blank space around the photo, not on the photo itself", async () => {
    const onClose = vi.fn();
    render(<MediaViewer items={items} index={0} onClose={onClose} />);
    const photo = await screen.findByRole("img", { name: "Blue wallet front" });
    fireEvent.click(photo);
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("media-viewer"));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps failed filmstrip thumbnails noninteractive inside their navigation button", async () => {
    render(<Gallery />);
    fireEvent.click(screen.getByRole("button", { name: "Inspect wallet" }));
    const thumbnails = await screen.findByRole("navigation", { name: "Thumbnails" });
    fireEvent.error(thumbnails.querySelector("img")!);
    expect(within(thumbnails).queryByText("Photo unavailable")).toBeNull();
    expect(thumbnails.querySelector("button button")).toBeNull();
    expect(within(thumbnails).getByRole("button", { name: "1 of 2" })).toBeTruthy();
  });
});

describe("MediaViewer save hook", () => {
  it("shows no save control when an item has no save path", async () => {
    render(<MediaViewer items={items} index={0} onClose={() => {}} />);
    await screen.findByRole("dialog", { name: "Photo viewer" });
    // The rest of the toolbar is untouched; there is no dead Download button.
    expect(screen.queryByRole("button", { name: /^Download / })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Saving / })).toBeNull();
    expect(screen.getByText("Photo 1 of 2")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close photo viewer" })).toBeTruthy();
  });

  it("names the photo it saves and turns two rapid presses into one", async () => {
    let finish!: () => void;
    const onSave = vi.fn(() => new Promise<void>((resolve) => { finish = resolve; }));
    render(<MediaViewer onClose={() => {}} index={0} items={[
      { id: "receipt", src: "https://example.test/receipt.jpg", alt: "Receipt photo", onSave },
    ]} />);

    const button = await screen.findByRole("button", { name: "Download Receipt photo" });
    fireEvent.click(button);
    fireEvent.click(button);

    // One press is one save; the second press is refused while the first runs.
    await waitFor(() => expect(onSave).toHaveBeenCalledTimes(1));
    const busy = await screen.findByRole("button", { name: "Saving Receipt photo" });
    expect(busy).toHaveProperty("disabled", true);
    expect(busy.getAttribute("aria-busy")).toBe("true");

    await act(async () => { finish(); });
    await waitFor(() => expect(
      screen.getByRole("button", { name: "Download Receipt photo" }),
    ).toHaveProperty("disabled", false));
    expect(onSave).toHaveBeenCalledTimes(1);
  });

  it("shows the one fixed line when a save is refused, never the raw error", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("storage/denied: token=scoped"));
    render(<MediaViewer onClose={() => {}} index={0} items={[
      { id: "denied", src: "https://example.test/denied.jpg", alt: "Denied photo", onSave },
    ]} />);

    fireEvent.click(await screen.findByRole("button", { name: "Download Denied photo" }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toBe(SAVE_FAILED_MESSAGE);
    expect(screen.getByRole("dialog").textContent).not.toContain("storage/denied");
    expect(screen.getByRole("dialog").textContent).not.toContain("token=");
  });

  it("does not carry a refused notice onto the next photo", async () => {
    const onSave = vi.fn().mockRejectedValue(new Error("nope"));
    const two: MediaViewerItem[] = [
      { id: "first", src: "https://example.test/first.jpg", alt: "First photo", onSave },
      { id: "second", src: "https://example.test/second.jpg", alt: "Second photo" },
    ];
    render(<MediaViewer items={two} index={0} onClose={() => {}} />);

    fireEvent.click(await screen.findByRole("button", { name: "Download First photo" }));
    expect(await screen.findByRole("alert")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Next photo" }));
    await waitFor(() => expect(screen.getByText("Photo 2 of 2")).toBeTruthy());
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    // The second photo has no hook, so it also has no save control.
    expect(screen.queryByRole("button", { name: /^Download / })).toBeNull();
  });
});
