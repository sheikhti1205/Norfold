// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MyMatch } from "../services/matches";
import { MatchActivity } from "./MatchActivity";

const { list } = vi.hoisted(() => ({ list: vi.fn() }));
vi.mock("../services/matches", () => ({ listMyMatches: list }));
const match: MyMatch = {
  matchId: "m1", state: "PENDING", cancelReason: null, proposedAt: "2026-10-29T00:00:00Z",
  myReportId: "mine", myReportType: "LOST", myTitle: "My wallet",
  peerReportId: "peer", peerReportType: "FOUND", peerTitle: "Blue wallet",
  peerAvailable: true, proposedByMe: false, myConfirmed: false, myHandover: false, returnId: null,
};
function tree(accountId: string | null = "A") {
  return <MemoryRouter><MatchActivity accountId={accountId} /></MemoryRouter>;
}
function surface() { return screen.getByRole("group", { name: /Match activity/i }); }
/** Touch users hold; keyboard users press Shift+F10. jsdom exercises the
 * right-click path, which fires the same long-press surface. */
function open() { fireEvent.contextMenu(surface()); }
beforeEach(() => list.mockReset().mockResolvedValue([match]));
afterEach(cleanup);

describe("account match discovery", () => {
  it("opens from a long-press and links to the canonical owner controls", async () => {
    render(tree());
    const area = surface();
    expect(area.getAttribute("aria-haspopup")).toBe("dialog");
    expect(screen.queryByRole("dialog", { name: "Match activity" })).toBeNull();
    await screen.findByText("Action waiting");
    open();
    const link = await screen.findByRole("link", { name: /My wallet.*Proposal to review/i });
    expect(link.getAttribute("href")).toBe("/posts/mine#detail-matches");
    expect(list).toHaveBeenCalledWith("A", {});
  });

  it("closes as one complete row: card surface and trailing disclosure chevron, not a cut card edge", async () => {
    render(tree());
    const area = surface();
    // The strip is its own 18px card in the owner-card tone, so no border can
    // survive underneath it and read as the top half of an empty card.
    expect(area.className).toContain("rounded-[18px]");
    expect(area.className).toContain("bg-surface-container-low");
    expect(area.className).not.toContain("border-b");
    // A trailing disclosure chevron, decorative for assistive tech.
    const chevron = area.querySelector("svg.lucide-chevron-right");
    expect(chevron).toBeTruthy();
    expect(chevron?.getAttribute("aria-hidden")).toBe("true");
    // The 48px row is the touch target, and nothing from the panel leaks into
    // the closed state.
    expect((area.firstElementChild as HTMLElement).className).toContain("min-h-12");
    expect(screen.queryByRole("dialog", { name: "Match activity" })).toBeNull();
    await screen.findByText("Action waiting");
  });

  it("renders a plain labelled band, not a focusable dead end, when there is nothing to review", async () => {
    list.mockResolvedValue([]);
    render(tree());
    // A role query ignores the DialogTrigger's aria-hidden anchor, so this waits
    // for the settled, non-interactive band rather than the loading surface.
    const band = await screen.findByRole("region", { name: "Match activity" });
    expect(band.tagName).toBe("SECTION");
    expect(band.getAttribute("tabindex")).toBeNull();
    expect(band.getAttribute("aria-haspopup")).toBeNull();
    expect(band.textContent).toContain("Match activity");
    expect(band.textContent).not.toContain("Action waiting");
    // The empty line is stated in place; there is no dialog to open.
    expect(screen.getByText("No match activity yet.")).toBeTruthy();
    expect(screen.queryByRole("group", { name: /Match activity/i })).toBeNull();
    expect(screen.queryByRole("dialog", { name: "Match activity" })).toBeNull();
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByText("Proposal to review")).toBeNull();
  });

  it("keeps the surface openable while loading", async () => {
    let resolve!: (rows: MyMatch[]) => void;
    list.mockImplementationOnce(() => new Promise<MyMatch[]>((done) => { resolve = done; }));
    render(tree());
    // Loading has a real state to show, so the surface stays.
    expect(screen.getByRole("group", { name: /Match activity/i })).toBeTruthy();
    await act(async () => resolve([]));
    // Settled empty is the plain band.
    await waitFor(() => expect(screen.queryByRole("group", { name: /Match activity/i })).toBeNull());
    expect(screen.getByRole("region", { name: "Match activity" }).tagName).toBe("SECTION");
  });

  it.each([
    [{ myConfirmed: true }, "Waiting for the other owner"],
    [{ state: "CONFIRMED" as const }, "Handover to record"],
    [{ state: "CONFIRMED" as const, myHandover: true }, "Waiting for the handover"],
    [{ state: "RECOVERED" as const, returnId: "r1" }, "Recovery complete"],
    [{ state: "CANCELLED" as const }, "Match ended"],
  ])("shows the relationship state without offering a second mutation interface", async (change, label) => {
    list.mockResolvedValue([{ ...match, ...change }]);
    render(tree()); open();
    expect(await screen.findByText(label)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /confirm|cancel|record handover/i })).toBeNull();
  });

  it("does not expose hidden/deleted peer content or imply it can be accepted", async () => {
    list.mockResolvedValue([{ ...match, peerAvailable: false, peerTitle: "PRIVATE", peerReportId: "private-id" }]);
    render(tree()); open();
    expect(await screen.findByText("Other report unavailable")).toBeTruthy();
    expect(screen.queryByText("PRIVATE")).toBeNull();
    expect(screen.queryByText("Action waiting")).toBeNull();
    expect(document.querySelector('[href*="private-id"]')).toBeNull();
  });

  it("retains history without fabricating a route when the owner's report was deleted", async () => {
    list.mockResolvedValue([{ ...match, state: "CANCELLED", myReportId: null, myTitle: null }]);
    render(tree()); open();
    expect(await screen.findByText("Report removed")).toBeTruthy();
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("keeps the disclosure empty on sign-out and suppresses stale A→B→A replies", async () => {
    let resolveA!: (rows: MyMatch[]) => void;
    list.mockImplementationOnce(() => new Promise<MyMatch[]>((resolve) => { resolveA = resolve; }));
    const view = render(tree());
    await waitFor(() => expect(list).toHaveBeenCalledWith("A", {}));
    list.mockResolvedValueOnce([{ ...match, myTitle: "B report" }]);
    view.rerender(tree("B")); open();
    await screen.findByText("B report");
    list.mockResolvedValueOnce([{ ...match, myTitle: "Fresh A report" }]);
    view.rerender(tree("A")); open();
    await screen.findByText("Fresh A report");
    await act(async () => resolveA([{ ...match, myTitle: "Stale A report" }]));
    expect(screen.queryByText("Stale A report")).toBeNull();
    view.rerender(tree(null));
    expect(screen.queryByText("Match activity")).toBeNull();
  });

  it("pages account history with a real timestamp/id cursor and deduplicates repeated rows", async () => {
    const page = Array.from({ length: 20 }, (_, index) => ({ ...match, matchId: `m${index}`, myReportId: `report-${index}`, myTitle: `Report ${index}` }));
    list.mockResolvedValueOnce(page).mockResolvedValueOnce([page[19], { ...match, matchId: "older", myTitle: "Older report" }]);
    render(tree()); open();
    fireEvent.click(await screen.findByRole("button", { name: "Load earlier activity" }));
    await screen.findByText("Older report");
    expect(list).toHaveBeenLastCalledWith("A", { before: { at: match.proposedAt, id: "m19" } });
    expect(screen.getAllByText("Report 19")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Load earlier activity" })).toBeNull();
  });

  it("uses a local error and an actual retry, not a raw backend error", async () => {
    list.mockRejectedValueOnce(new Error("SQL secret_table P0002")).mockResolvedValueOnce([]);
    render(tree()); open();
    expect((await screen.findByRole("alert")).textContent).toBe("Couldn't load match activity. Try again.");
    expect(screen.queryByText(/secret_table/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh match activity" }));
    expect(await screen.findByText("No match activity yet.")).toBeTruthy();
    expect(list).toHaveBeenCalledTimes(2);
  });
});
