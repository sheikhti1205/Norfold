// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor, within } from "@testing-library/react";
import type { PostItem } from "@norfold/shared";
import { Insights, reportsByMonth } from "./Insights";

const { posts, recoveries, save } = vi.hoisted(() => ({
  posts: vi.fn(),
  recoveries: vi.fn(),
  save: vi.fn(),
}));
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "reader", username: "reader" } }) }));
vi.mock("../components/AppBar", () => ({ AppBar: ({ title }: { title: string }) => <h1>{title}</h1> }));
vi.mock("../services/posts", () => ({ fetchMyPosts: posts }));
vi.mock("../services/trust", () => ({ listMyRecoveries: recoveries }));
vi.mock("../utils/saveInsightsPdf", () => ({ saveInsightsPdf: save }));
afterEach(cleanup);
beforeEach(() => {
  posts.mockReset();
  recoveries.mockReset();
  save.mockReset();
});

function figureNamed(caption: string): HTMLElement {
  const node = screen.getByText(caption).closest("figure");
  if (!node) throw new Error(`No figure named ${caption}`);
  return node;
}

describe("Insights", () => {
  it("distinguishes loading from empty", () => {
    posts.mockReturnValue(new Promise(() => {})); recoveries.mockReturnValue(new Promise(() => {}));
    render(<Insights />);
    expect(screen.getByText("Loading your reports...")).toBeTruthy();
    expect(screen.queryByText("No reports yet.")).toBeNull();
  });

  it("reports failures instead of zero", async () => {
    posts.mockRejectedValue(new Error()); recoveries.mockRejectedValue(new Error());
    render(<Insights />);
    expect(await screen.findAllByRole("alert")).toHaveLength(2);
    expect(screen.queryByText("No reports yet.")).toBeNull();
  });

  it("shows empty reports and no average for no ratings", async () => {
    posts.mockResolvedValue({ items: [], nextCursor: null }); recoveries.mockResolvedValue([]);
    render(<Insights />);
    expect(await screen.findByText("No reports yet.")).toBeTruthy();
    expect(screen.getByText("0 ratings")).toBeTruthy();
    expect(screen.queryByText(/average/)).toBeNull();
    expect(screen.queryByText("Reports over time")).toBeNull();
  });

  it("draws the type split, status bars and rating average once per return", async () => {
    posts.mockResolvedValue({
      items: [
        { type: "LOST", status: "OPEN", createdAt: "2026-11-05T10:00:00Z" },
        { type: "LOST", status: "OPEN", createdAt: "2026-11-20T10:00:00Z" },
        { type: "FOUND", status: "CLOSED", createdAt: "2026-10-15T10:00:00Z" },
      ],
      nextCursor: null,
    });
    recoveries.mockResolvedValue([
      { returnId: "a", counterpartRating: 5 },
      { returnId: "a", counterpartRating: 5 },
      { returnId: "b", counterpartRating: 3 },
    ]);
    render(<Insights />);

    await screen.findByText("Lost and found");
    const mix = figureNamed("Lost and found");
    expect(within(mix).getByText("Lost")).toBeTruthy();
    expect(within(mix).getByText("2")).toBeTruthy();
    expect(within(mix).getByText("1")).toBeTruthy();

    const status = figureNamed("Status");
    expect(within(status).getByText("Resolved 1 of 3 (33%)")).toBeTruthy();

    await waitFor(() => expect(screen.getByText("2 ratings, 4.0 average")).toBeTruthy());
    expect(within(figureNamed("How you were rated")).getByText("5 stars")).toBeTruthy();
  });

  it("does not present a partial report page as a total", async () => {
    posts.mockResolvedValue({ items: [{ type: "LOST", status: "OPEN", createdAt: "2026-11-05T10:00:00Z" }], nextCursor: "next" });
    recoveries.mockResolvedValue([]);
    render(<Insights />);
    expect(await screen.findByText(/full list could not be loaded/)).toBeTruthy();
    expect(screen.queryByText("Lost and found")).toBeNull();
  });

  it("exports the numbers on screen, not a second fetch", async () => {
    posts.mockResolvedValue({
      items: [
        { type: "LOST", status: "RECOVERED", createdAt: "2026-11-05T10:00:00Z" },
        { type: "FOUND", status: "OPEN", createdAt: "2026-10-05T10:00:00Z" },
      ],
      nextCursor: null,
    });
    recoveries.mockResolvedValue([{ returnId: "a", counterpartRating: 5 }]);
    save.mockResolvedValue({ status: "saved", name: "norfold-insights-reader.pdf" });
    render(<Insights />);
    await screen.findByText("Lost and found");

    screen.getByRole("button", { name: /export pdf/i }).click();

    await waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    const call = save.mock.calls[0];
    if (!call) throw new Error("the export was not called");
    const [bytes, fileName] = call as [Uint8Array, string];
    expect(bytes).toBeInstanceOf(Uint8Array);
    const asText = Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
    expect(asText).toContain("(Lost 1   Found 1) Tj");
    expect(fileName).toMatch(/^norfold-insights-reader-\d{4}-\d{2}-\d{2}\.pdf$/);
    expect(await screen.findByText("Saved norfold-insights-reader.pdf to Downloads.")).toBeTruthy();
    expect(posts).toHaveBeenCalledTimes(1);
  });

  it("reports a refused export instead of claiming a file", async () => {
    posts.mockResolvedValue({ items: [], nextCursor: null });
    recoveries.mockResolvedValue([]);
    save.mockRejectedValue(new Error("nope"));
    render(<Insights />);
    await screen.findByText("No reports yet.");

    screen.getByRole("button", { name: /export pdf/i }).click();

    expect(await screen.findByText("The PDF could not be exported. Please try again.")).toBeTruthy();
  });

  it("keeps export disabled until both lists are ready", async () => {
    posts.mockReturnValue(new Promise(() => {}));
    recoveries.mockReturnValue(new Promise(() => {}));
    render(<Insights />);
    expect((screen.getByRole("button", { name: /export pdf/i }) as HTMLButtonElement).disabled).toBe(true);
  });
});

describe("reportsByMonth", () => {
  it("buckets real createdAt values into the last six months and skips junk", () => {
    const items = [
      { createdAt: "2026-11-05T10:00:00Z" },
      { createdAt: "2026-11-20T10:00:00Z" },
      { createdAt: "2026-08-15T10:00:00Z" },
      { createdAt: "2026-01-01T10:00:00Z" },
      { createdAt: "not-a-date" },
    ] as PostItem[];
    const months = reportsByMonth(items, new Date(2026, 10, 15));
    expect(months.map((month) => month.count)).toEqual([0, 0, 1, 0, 0, 2]);
  });
});
