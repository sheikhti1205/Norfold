// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { DateSheet } from "./DateSheet";

afterEach(() => {
  cleanup();
});

describe("DateSheet", () => {
  const onClose = vi.fn();
  const onConfirm = vi.fn();

  afterEach(() => {
    onClose.mockClear();
    onConfirm.mockClear();
  });

  function escapeRegex(text: string): string {
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  /** Accessible name react-aria gives a day cell, pinned to UTC. */
  function dayName(date: Date): RegExp {
    const label = date.toLocaleDateString("en-US", {
      weekday: "long",
      month: "long",
      day: "numeric",
      year: "numeric",
      timeZone: "UTC",
    });
    return new RegExp(escapeRegex(label), "i");
  }

  function utcDate(year: number, monthIndex: number, day: number): Date {
    return new Date(Date.UTC(year, monthIndex, day));
  }

  function utcDayFromToday(offsetDays: number): { iso: string; date: Date } {
    const date = new Date();
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCDate(date.getUTCDate() + offsetDays);
    return { iso: date.toISOString().slice(0, 10), date };
  }

  it("renders the calendar for a value and confirms with that ISO day", async () => {
    render(<DateSheet open value="2026-09-26" onClose={onClose} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    expect(screen.getByRole("heading", { name: /September 2026/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /26.*selected/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /^confirm$/i }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onConfirm).toHaveBeenCalledWith("2026-09-26");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("disables days before minValue and after maxValue while keeping included days selectable", async () => {
    render(
      <DateSheet
        open
        value="2026-09-15"
        minValue="2026-09-10"
        maxValue="2026-09-20"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    const before = screen.getByRole("button", { name: dayName(utcDate(2026, 8, 9)) });
    const inside = screen.getByRole("button", { name: dayName(utcDate(2026, 8, 15)) });
    const after = screen.getByRole("button", { name: dayName(utcDate(2026, 8, 21)) });

    expect(before.getAttribute("aria-disabled")).toBe("true");
    expect(before.className).toContain("line-through");
    expect(after.getAttribute("aria-disabled")).toBe("true");
    expect(after.className).toContain("line-through");
    expect(inside.getAttribute("aria-disabled")).not.toBe("true");
  });

  it("honours a maxValue in the future literally instead of clamping to UTC today", async () => {
    const future = utcDayFromToday(30);
    render(
      <DateSheet
        open
        value={future.iso}
        maxValue={future.iso}
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    const cell = screen.getByRole("button", { name: dayName(future.date) });
    expect(cell.getAttribute("aria-disabled")).not.toBe("true");
    expect((screen.getByRole("button", { name: /^confirm$/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it('shortcuts="range" renders Oldest/Latest, disables absent bounds, and selects a bound before confirm', async () => {
    render(<DateSheet open shortcuts="range" onClose={onClose} onConfirm={onConfirm} />);
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    const unboundedOldest = screen.getByRole("button", { name: /^oldest$/i }) as HTMLButtonElement;
    const unboundedLatest = screen.getByRole("button", { name: /^latest$/i }) as HTMLButtonElement;
    expect(unboundedOldest.disabled).toBe(true);
    expect(unboundedLatest.disabled).toBe(true);

    cleanup();

    render(
      <DateSheet
        open
        shortcuts="range"
        value="2026-09-15"
        minValue="2026-09-01"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());
    expect((screen.getByRole("button", { name: /^oldest$/i }) as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByRole("button", { name: /^latest$/i }) as HTMLButtonElement).disabled).toBe(true);

    cleanup();

    render(
      <DateSheet
        open
        shortcuts="range"
        value="2026-09-15"
        minValue="2026-09-01"
        maxValue="2026-09-30"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    fireEvent.click(screen.getByRole("button", { name: /^oldest$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^confirm$/i }));
    expect(onConfirm).toHaveBeenLastCalledWith("2026-09-01");

    fireEvent.click(screen.getByRole("button", { name: /^latest$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^confirm$/i }));
    expect(onConfirm).toHaveBeenLastCalledWith("2026-09-30");
  });

  it("opens on initialFocus's month when value is empty", async () => {
    render(
      <DateSheet
        open
        value=""
        initialFocus="2024-02-15"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    expect(screen.getByRole("heading", { name: /February 2024/i })).toBeTruthy();
  });

  it('shortcuts="none" hides every shortcut control', async () => {
    render(
      <DateSheet
        open
        shortcuts="none"
        value="2026-09-26"
        onClose={onClose}
        onConfirm={onConfirm}
      />,
    );
    await waitFor(() => expect(screen.getByRole("dialog")).toBeTruthy());

    expect(screen.queryByRole("button", { name: /^today$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^oldest$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^latest$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^confirm$/i })).toBeTruthy();
  });
});
