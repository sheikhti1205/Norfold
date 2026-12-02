// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { ChatLocation, ChatReportContext } from "./Messaging";
import { signalSafetyChanged } from "../services/safetySignals";

const fetchPost = vi.fn();
vi.mock("../services/posts", () => ({ fetchPost: (id: string) => fetchPost(id) }));
const realtime = vi.hoisted(() => new Map<string, Set<(payload: Record<string, unknown>) => void>>());
vi.mock("../services/realtime", () => ({
  onRealtime: (event: string, handler: (payload: Record<string, unknown>) => void) => {
    if (!realtime.has(event)) realtime.set(event, new Set());
    realtime.get(event)!.add(handler);
    return () => realtime.get(event)?.delete(handler);
  },
}));

afterEach(() => { cleanup(); fetchPost.mockReset(); realtime.clear(); });

const REPORT = "00000000-0000-4000-8000-00000000000b";

it("renders the live report subject as a link to that report", async () => {
  fetchPost.mockResolvedValue({ id: REPORT, title: "Blue wallet", type: "FOUND" });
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
  fetchPost.mockResolvedValue({ id: REPORT, title: "Blue wallet", type: "FOUND", status: "RECOVERED",
    locationLabel: "Near the station", eventDate: "2026-10-20", attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }, { fileUrl: "/other.jpg", mimeType: "image/jpeg" }] });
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
  fetchPost.mockResolvedValueOnce({ id: REPORT, title: "Private wallet", type: "FOUND" });
  const view = render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Private wallet");
  fetchPost.mockReturnValue(new Promise(() => {}));
  view.rerender(<MemoryRouter><ChatReportContext reportId="other-report" /></MemoryRouter>);
  expect(screen.queryByText("Private wallet")).toBeNull();
});

it("rechecks visibility on return and discards an inaccessible subject", async () => {
  fetchPost.mockResolvedValueOnce({ id: REPORT, title: "Private wallet", type: "FOUND", attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }] });
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Private wallet"); fetchPost.mockRejectedValue(new Error("Post not found"));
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
  fetchPost.mockResolvedValue({ id: REPORT, title: "Blocked wallet", type: "FOUND", blockedAuthor: true,
    locationLabel: "Near the station", attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }] });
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
  fetchPost.mockResolvedValue({ id: REPORT, title: "Third party wallet", type: "FOUND" });
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Third party wallet");
  fetchPost.mockResolvedValue({ id: REPORT, title: "Third party wallet", type: "FOUND", blockedAuthor: true });
  await act(async () => { signalSafetyChanged(); });
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  expect(screen.queryByText("Third party wallet")).toBeNull();
});

it("drops a loaded subject when the reader blocks in this tab", async () => {
  fetchPost.mockResolvedValue({ id: REPORT, title: "Private wallet", type: "FOUND" });
  const view = render(<MemoryRouter><ChatReportContext reportId={REPORT} safetyKey="clear" /></MemoryRouter>);
  await screen.findByText("Private wallet");
  fetchPost.mockResolvedValue({ id: REPORT, title: "Private wallet", type: "FOUND", blockedAuthor: true });
  view.rerender(<MemoryRouter><ChatReportContext reportId={REPORT} safetyKey="blocked" /></MemoryRouter>);
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  expect(screen.queryByText("Private wallet")).toBeNull();
});

it.each(["UPDATE", "DELETE"])("revokes a loaded subject on a feed %s without focus loss", async (op) => {
  fetchPost.mockResolvedValueOnce({ id: REPORT, title: "Revoked wallet", type: "FOUND",
    attachments: [{ fileUrl: "/wallet.jpg", mimeType: "image/jpeg" }] });
  const view = render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  await screen.findByText("Revoked wallet");
  let rejectRead!: (error: Error) => void;
  fetchPost.mockReturnValue(new Promise((_resolve, reject) => { rejectRead = reject; }));
  act(() => { realtime.get("feed:changed")?.forEach(handler => handler({ postId: REPORT, op })); });
  // Hide old title/photo at once, not only after the refetch settles. The
  // canonical route stays reachable through the loading state link.
  expect(screen.queryByText("Revoked wallet")).toBeNull();
  expect(screen.queryByRole("img")).toBeNull();
  expect(view.container.querySelector(".fb-chat-report-preview-title")).toBeNull();
  const state = screen.getByRole("link", { name: "Loading report…" });
  expect(state.getAttribute("data-chat-report")).toBe("loading");
  expect(state.getAttribute("href")).toBe(`/posts/${REPORT}`);
  await act(async () => { rejectRead(new Error("Post unavailable")); });
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  view.unmount();
  expect(realtime.get("feed:changed")?.size).toBe(0);
});

it("ignores unrelated feed changes and cannot restore a stale read after revocation", async () => {
  let resolveOld!: (post: unknown) => void;
  fetchPost.mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve; }));
  render(<MemoryRouter><ChatReportContext reportId={REPORT} /></MemoryRouter>);
  act(() => { realtime.get("feed:changed")?.forEach(handler => handler({ postId: "other", op: "UPDATE" })); });
  expect(fetchPost).toHaveBeenCalledTimes(1);
  fetchPost.mockRejectedValue(new Error("Hidden"));
  await act(async () => { realtime.get("feed:changed")?.forEach(handler => handler({ postId: REPORT, op: "UPDATE" })); });
  expect(await screen.findByText("Report unavailable")).toBeTruthy();
  await act(async () => { resolveOld({ id: REPORT, title: "Stale private wallet", type: "FOUND" }); });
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
