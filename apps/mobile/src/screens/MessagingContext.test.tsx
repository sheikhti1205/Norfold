// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ChatLocation, ChatReportContext } from "./Messaging";
import { signalSafetyChanged } from "../services/safetySignals";
import { clearReportPreviewCache } from "../services/reportPreviewCache";
import { ApiError } from "../services/session";

const fetchPost = vi.fn();
vi.mock("../services/posts", () => ({ fetchPost: (id: string) => fetchPost(id) }));
// The report session scopes its cache by reader; these tests are one reader.
vi.mock("../auth", () => ({
  useAuth: () => ({ user: { id: "reader" } }),
  useOptionalAuth: () => ({ user: { id: "reader" } }),
}));
const realtime = vi.hoisted(() => new Map<string, Set<(payload: Record<string, unknown>) => void>>());
vi.mock("../services/realtime", () => ({
  onRealtime: (event: string, handler: (payload: Record<string, unknown>) => void) => {
    if (!realtime.has(event)) realtime.set(event, new Set());
    realtime.get(event)!.add(handler);
    return () => realtime.get(event)?.delete(handler);
  },
}));

beforeEach(() => { clearReportPreviewCache(); });
afterEach(() => { cleanup(); fetchPost.mockReset(); realtime.clear(); Reflect.deleteProperty(document, "visibilityState"); });

const REPORT = "00000000-0000-4000-8000-00000000000b";

/** A report row the cards can actually paint. */
function report(overrides: Record<string, unknown> = {}) {
  return {
    id: REPORT,
    type: "FOUND",
    title: "Blue wallet",
    locationLabel: null,
    updatedAt: "2026-09-01T00:00:00.000Z",
    author: { id: "u2", username: "owner", displayName: null, avatarUrl: null,
      emailVerified: false, phoneVerified: false, createdAt: "2026-01-02T00:00:00.000Z" },
    attachments: [],
    ...overrides,
  };
}

async function feedChange(postId: string, op: string) {
  await act(async () => { realtime.get("feed:changed")?.forEach(handler => handler({ postId, op })); });
}

it("renders the live report subject as a link to that report", async () => {
  fetchPost.mockResolvedValue(report());
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  const link = await screen.findByRole("link", { name: /Blue wallet/ });
  expect(link.getAttribute("href")).toBe(`/posts/${REPORT}`);
  expect(screen.getByText("Found report")).toBeTruthy();
  expect(fetchPost).toHaveBeenCalledWith(REPORT);
});

it("keeps the canonical route reachable when the reader can no longer see the report", async () => {
  fetchPost.mockRejectedValue(new Error("Post not found"));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  const link = await screen.findByRole("link", { name: "Report unavailable" });
  expect(link.getAttribute("href")).toBe(`/posts/${REPORT}`);
  expect(link.getAttribute("data-chat-report")).toBe("unavailable");
  expect(link.className).toBe("fb-chat-report-preview fb-chat-report-preview-state");
  expect(screen.queryByText("Blue wallet")).toBeNull();
});

it("keeps the canonical route reachable while the report is loading", () => {
  fetchPost.mockReturnValue(new Promise(() => {}));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  const link = screen.getByRole("link", { name: "Loading report…" });
  expect(link.getAttribute("href")).toBe(`/posts/${REPORT}`);
  expect(link.getAttribute("data-chat-report")).toBe("loading");
  expect(link.className).toBe("fb-chat-report-preview fb-chat-report-preview-state");
});

it("shows the current first image, approximate place, event date and report status", async () => {
  fetchPost.mockResolvedValue(report({ title: "Blue wallet", status: "RECOVERED", locationLabel: "Near the station",
    eventDate: "2026-10-20", attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }, { fileUrl: "/other.jpg", mimeType: "image/jpeg" }] }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  const link = await screen.findByRole("link", { name: /Blue wallet/ });
  // The title beside the cover carries the meaning, so the image is decorative.
  const cover = link.querySelector("img");
  expect(cover?.getAttribute("src")).toBe("/wallet.jpg");
  expect(cover?.getAttribute("alt")).toBe("");
  expect(screen.queryByRole("img")).toBeNull();
  expect(screen.getByText("Near the station")).toBeTruthy();
  expect(screen.getByText("Recovered")).toBeTruthy();
  expect(link.querySelector("time")?.getAttribute("datetime")).toBe("2026-10-20");
});

it("removes a previous subject immediately on a different report id and on revalidation", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Private wallet" }));
  const view = render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Private wallet");
  fetchPost.mockReturnValue(new Promise(() => {}));
  view.rerender(<MemoryRouter><ChatReportContext reportId="other-report" /></MemoryRouter>);
  expect(screen.queryByText("Private wallet")).toBeNull();
});

it("rechecks visibility on return and discards an inaccessible subject", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Private wallet", attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }] }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Private wallet"); fetchPost.mockRejectedValue(new ApiError("Post not found", 404));
  fireEvent.focus(window);
  await screen.findByText("Report unavailable");
  expect(screen.queryByText("Private wallet")).toBeNull(); expect(screen.queryByRole("img")).toBeNull();
  await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(2));
});

it("conceals a report the reader has blocked instead of previewing it", async () => {
  // fetchPost is not an exclusion-only reader: it can return a public row with
  // blockedAuthor set and leave concealment to presentation. A chat preview has
  // no shield, so a blocked report must read as unavailable — title, photo and
  // place included.
  fetchPost.mockResolvedValue(report({ title: "Blocked wallet", blockedAuthor: true,
    locationLabel: "Near the station", attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }] }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  expect(screen.queryByText("Blocked wallet")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  // Concealment removes the content, not the way to the report: the state link
  // is the canonical route and reveals no title, photo or place by itself.
  const state = screen.getByRole("link", { name: "Report unavailable" });
  expect(state.getAttribute("href")).toBe(`/posts/${REPORT}`);
  expect(state.getAttribute("data-chat-report")).toBe("unavailable");
});

it("revokes a loaded subject when a block happens elsewhere in this tab", async () => {
  // The subject may be a third person's report, so the conversation peer's own
  // block bit never changes. A block made in this tab must still revoke what is
  // already on screen.
  fetchPost.mockResolvedValue(report({ title: "Third party wallet" }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Third party wallet");
  fetchPost.mockResolvedValue(report({ title: "Third party wallet", blockedAuthor: true }));
  await act(async () => { signalSafetyChanged(); });
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  expect(screen.queryByText("Third party wallet")).toBeNull();
});

it("drops a loaded subject when the reader blocks in this tab", async () => {
  fetchPost.mockResolvedValue(report({ title: "Private wallet" }));
  const view = render(<MemoryRouter><ChatReportContext reportId={REPORT} safetyKey="clear" /></MemoryRouter>);
  await screen.findByText("Private wallet");
  fetchPost.mockResolvedValue(report({ title: "Private wallet", blockedAuthor: true }));
  view.rerender(<MemoryRouter><ChatReportContext reportId={REPORT} safetyKey="blocked" /></MemoryRouter>);
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  expect(screen.queryByText("Private wallet")).toBeNull();
});

it("never serves one safety scope's snapshot to another", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Private wallet" }));
  const view = render(<MemoryRouter><ChatReportContext reportId={REPORT} safetyKey="clear" /></MemoryRouter>);
  await screen.findByText("Private wallet");
  // The new authority has its own cold read: the previous scope's snapshot must
  // not paint, even for the frame before the read settles.
  fetchPost.mockReturnValue(new Promise(() => {}));
  view.rerender(<MemoryRouter><ChatReportContext reportId={REPORT} safetyKey="blocked" /></MemoryRouter>);
  expect(screen.queryByText("Private wallet")).toBeNull();
  expect(screen.getByRole("link", { name: "Loading report…" })).toBeTruthy();
});

it("paints a cached subject on the first frame after a remount, without a new read", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Blue wallet" }));
  const first = render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Blue wallet");
  first.unmount();
  fetchPost.mockClear();

  // Leaving the thread and coming back: the finished card is the first frame.
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  expect(screen.getByText("Blue wallet")).toBeTruthy();
  expect(screen.queryByText("Loading report…")).toBeNull();
  expect(fetchPost).not.toHaveBeenCalled();
});

it("revalidates on focus without painting the loading state again", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Blue wallet" }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Blue wallet");
  fetchPost.mockReturnValue(new Promise(() => {}));
  fireEvent.focus(window);
  expect(screen.queryByText("Loading report…")).toBeNull();
  expect(screen.getByText("Blue wallet")).toBeTruthy();
  await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(2));
});

it("revalidates when the document becomes visible without painting the loading state again", async () => {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
  fetchPost.mockResolvedValueOnce(report({ title: "Blue wallet" }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Blue wallet");
  fetchPost.mockReturnValue(new Promise(() => {}));
  document.dispatchEvent(new Event("visibilitychange"));
  expect(screen.queryByText("Loading report…")).toBeNull();
  expect(screen.getByText("Blue wallet")).toBeTruthy();
  await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(2));
});

it("keeps the card through a transient failure and updates only a changed payload", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Blue wallet" }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Blue wallet");

  // A refresh that fails is a wait, not a fact: the card keeps its content.
  fetchPost.mockRejectedValueOnce(new Error("Network problem"));
  fireEvent.focus(window);
  await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(2));
  expect(screen.getByText("Blue wallet")).toBeTruthy();
  expect(screen.queryByText("Report unavailable")).toBeNull();

  // The same payload again: no visible change, still no loading flash.
  fetchPost.mockResolvedValueOnce(report({ title: "Blue wallet" }));
  await feedChange(REPORT, "UPDATE");
  await waitFor(() => expect(fetchPost).toHaveBeenCalledTimes(3));
  expect(screen.getByText("Blue wallet")).toBeTruthy();
  expect(screen.queryByText("Loading report…")).toBeNull();

  // A real change repaints in place.
  fetchPost.mockResolvedValueOnce(report({ title: "Red wallet", updatedAt: "2026-09-02T00:00:00.000Z" }));
  await feedChange(REPORT, "UPDATE");
  expect(await screen.findByText("Red wallet")).toBeTruthy();
  expect(screen.queryByText("Blue wallet")).toBeNull();
});

it("keeps a loaded subject through a feed UPDATE and swaps it when the payload differs", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Revoked wallet" }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Revoked wallet");

  let settle!: (post: unknown) => void;
  fetchPost.mockReturnValueOnce(new Promise(resolve => { settle = resolve; }));
  await feedChange(REPORT, "UPDATE");
  // A change signal is a revalidation, not a reason to blank the card.
  expect(screen.getByText("Revoked wallet")).toBeTruthy();
  expect(screen.queryByText("Loading report…")).toBeNull();

  await act(async () => { settle(report({ title: "Edited wallet", updatedAt: "2026-09-02T00:00:00.000Z" })); });
  expect(await screen.findByText("Edited wallet")).toBeTruthy();
  expect(screen.queryByText("Revoked wallet")).toBeNull();
});

it("revokes a loaded subject at once on a feed DELETE without a loading flash", async () => {
  fetchPost.mockResolvedValueOnce(report({ title: "Deleted wallet", attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }] }));
  const view = render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Deleted wallet");

  // The confirming read never settles: concealment cannot wait for it.
  fetchPost.mockReturnValue(new Promise(() => {}));
  await feedChange(REPORT, "DELETE");
  expect(screen.queryByText("Deleted wallet")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(view.container.querySelector(".fb-chat-report-preview-title")).toBeNull();
  expect(screen.queryByText("Loading report…")).toBeNull();
  const state = screen.getByRole("link", { name: "Report unavailable" });
  expect(state.getAttribute("data-chat-report")).toBe("unavailable");
  expect(state.getAttribute("href")).toBe(`/posts/${REPORT}`);
  view.unmount();
  expect(realtime.get("feed:changed")?.size).toBe(0);
});

it("ignores unrelated feed changes and cannot restore a stale read after revocation", async () => {
  let resolveOld!: (post: unknown) => void;
  fetchPost.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await feedChange("other", "UPDATE");
  expect(fetchPost).toHaveBeenCalledTimes(1);
  fetchPost.mockRejectedValue(new Error("Hidden"));
  await act(async () => { realtime.get("feed:changed")?.forEach(handler => handler({ postId: REPORT, op: "UPDATE" })); });
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  await act(async () => { resolveOld(report({ title: "Stale private wallet" })); });
  expect(screen.queryByText("Stale private wallet")).toBeNull();
});

it("opens one static coordinate set in an in-app sheet instead of a map link", async () => {
  render(<ChatLocation location={{ lat: 23.8103, lng: 90.4125, accuracy: 25 }} />);
  expect(screen.getByText("Location shared")).toBeTruthy();
  expect(screen.getByText(/23\.81030, 90\.41250 · device estimate 25 m/)).toBeTruthy();
  // The panel is the control now; no raw map link leaves the app.
  expect(screen.queryByRole("link")).toBeNull();
  expect(screen.queryByText("Open map")).toBeNull();
  const panel = screen.getByRole("button", { name: "Open shared location 23.81030, 90.41250" });
  expect(panel.getAttribute("aria-haspopup")).toBe("dialog");
  expect(panel.getAttribute("aria-expanded")).toBe("false");

  fireEvent.click(panel);
  const dialog = await screen.findByRole("dialog", { name: "Shared location" });
  expect(panel.getAttribute("aria-expanded")).toBe("true");
  // A read-only preview of the shared pin, its coordinates and accuracy, then
  // exactly two actions: no picker, no confirm, no place name.
  expect(await within(dialog).findByTestId("interactive-fallback-map")).toBeTruthy();
  expect(within(dialog).getByText("23.81030, 90.41250")).toBeTruthy();
  expect(within(dialog).getByText("Device estimate ±25 m")).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Directions" })).toBeTruthy();
  expect(within(dialog).getByRole("button", { name: "Open in Maps" })).toBeTruthy();
  expect(within(dialog).queryByRole("button", { name: /confirm|send|use this/i })).toBeNull();

  fireEvent.keyDown(dialog, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull(), { timeout: 3000 });
  expect(panel.getAttribute("aria-expanded")).toBe("false");
  // Focus returns from the sheet's trap after the sheet unmounts, so wait for it
  // instead of reading document.activeElement at the instant the dialog is gone.
  await waitFor(() => expect(document.activeElement).toBe(panel));
});

it("shows a manual static pin without inventing an accuracy estimate", () => {
  render(<ChatLocation location={{ lat: 23.81, lng: 90.41, accuracy: null }} />);
  expect(screen.getByText("23.81000, 90.41000")).toBeTruthy();
  expect(screen.queryByText(/estimate|within/)).toBeNull();
  expect(screen.getByRole("button", { name: "Open shared location 23.81000, 90.41000" })).toBeTruthy();
});
