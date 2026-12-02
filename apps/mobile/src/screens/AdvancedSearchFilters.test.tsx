// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AdvancedSearchFilters,
  FiltersIconButton,
  getActiveFilterCount,
  useAdvancedSearchFilters,
} from "./AdvancedSearchFilters";

afterEach(cleanup);

describe("FiltersIconButton trigger variant", () => {
  it("badges the active count and carries it in the accessible name", () => {
    render(
      <MemoryRouter>
        <FiltersIconButton activeCount={2} open={false} onClick={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Filters, 2 active" })).toBeTruthy();
    expect(screen.getByTestId("filters-active-count")).toHaveProperty("textContent", "2");
  });

  it("renders badge-free with a plain name when no filter is active", () => {
    render(
      <MemoryRouter>
        <FiltersIconButton activeCount={0} open={false} onClick={() => {}} />
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy();
    expect(screen.queryByTestId("filters-active-count")).toBeNull();
  });
});

describe("AdvancedSearchFilters controlled + hideTrigger (Home search bar)", () => {
  function Inner() {
    const filters = useAdvancedSearchFilters();
    const [open, setOpen] = useState(false);
    return (
      <>
        <FiltersIconButton
          activeCount={getActiveFilterCount(filters)}
          open={open}
          onClick={() => setOpen(true)}
        />
        <AdvancedSearchFilters
          filters={filters}
          open={open}
          onOpenChange={setOpen}
          hideTrigger
        />
      </>
    );
  }

  function Harness({ entry = "/" }: { entry?: string }) {
    return (
      <MemoryRouter initialEntries={[entry]}>
        <Inner />
      </MemoryRouter>
    );
  }

  it("opens the same sheet from the embedded trigger without a block button", async () => {
    render(<Harness />);
    // Exactly one Filters launcher: the icon-button (no full-width block).
    expect(screen.getAllByRole("button", { name: "Filters" })).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect(await screen.findByRole("dialog", { name: "Filters" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("button", { name: "Filters" }).getAttribute("aria-expanded")).toBe("false");
  });

  it("derives the badge and chips from the URL contract", async () => {
    render(<Harness entry="/?category=Electronics&status=OPEN" />);
    expect(screen.getByRole("button", { name: "Filters, 2 active" })).toBeTruthy();
    expect(screen.getByTestId("filters-active-count")).toHaveProperty("textContent", "2");
    expect(
      await screen.findByRole("button", { name: "Remove category filter: Electronics" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Remove status filter: Open" })).toBeTruthy();
  });

  it("updates the badge count when a chip is removed", async () => {
    render(<Harness entry="/?category=Electronics&status=OPEN" />);
    expect(await screen.findByRole("button", { name: /remove category filter/i })).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: /remove category filter/i }));

    expect(await screen.findByRole("button", { name: "Filters, 1 active" })).toBeTruthy();
    expect(screen.getByTestId("filters-active-count")).toHaveProperty("textContent", "1");
    // The removed chip plays its 150ms exit fade before leaving the DOM.
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: /remove category filter/i })).toBeNull(),
    );
    expect(screen.getByRole("button", { name: /remove status filter/i })).toBeTruthy();
  });
});

describe("AdvancedSearchFilters optional date range", () => {
  function SheetHarness({
    appliedFrom = "",
    appliedTo = "",
    draftFrom,
    draftTo,
  }: {
    appliedFrom?: string;
    appliedTo?: string;
    draftFrom?: string;
    draftTo?: string;
  }) {
    const filters = useAdvancedSearchFilters();
    const [open, setOpen] = useState(false);
    const [range, setRange] = useState({ from: appliedFrom, to: appliedTo });
    return (
      <>
        <FiltersIconButton
          activeCount={getActiveFilterCount(filters)}
          open={open}
          onClick={() => setOpen(true)}
        />
        <AdvancedSearchFilters
          filters={filters}
          open={open}
          onOpenChange={setOpen}
          hideTrigger
          dateRange={{
            from: range.from,
            to: range.to,
            draftFrom,
            draftTo,
            onFromChange: (value: string) => setRange(current => ({ ...current, from: value })),
            onToChange: (value: string) => setRange(current => ({ ...current, to: value })),
          }}
        />
      </>
    );
  }

  /** Home shares this sheet and has no date controls at all. */
  function HomeLike() {
    const filters = useAdvancedSearchFilters();
    const [open, setOpen] = useState(false);
    return (
      <>
        <FiltersIconButton
          activeCount={getActiveFilterCount(filters)}
          open={open}
          onClick={() => setOpen(true)}
        />
        <AdvancedSearchFilters
          filters={filters}
          open={open}
          onOpenChange={setOpen}
          hideTrigger
        />
      </>
    );
  }

  it("offers the two date triggers with the applied days", async () => {
    render(
      <MemoryRouter>
        <SheetHarness appliedFrom="2026-10-01" appliedTo="2026-10-21" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    expect(await screen.findByRole("button", { name: /From date\. Oct 1, 2026/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /To date\. Oct 21, 2026/ })).toBeTruthy();
    // The native date field is gone: no browser calendar, no mm/dd/yyyy box.
    expect(document.querySelector('input[type="date"]')).toBeNull();
  });

  it("opens the app calendar and keeps the day the reader confirms", async () => {
    render(
      <MemoryRouter>
        <SheetHarness appliedFrom="2026-10-01" appliedTo="2026-10-21" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    fireEvent.click(await screen.findByRole("button", { name: /From date\. Oct 1, 2026/ }));

    const calendar = await screen.findByTestId("bottom-sheet");
    fireEvent.click(within(calendar).getByRole("button", { name: /October 18, 2026/ }));
    fireEvent.click(within(calendar).getByRole("button", { name: /confirm/i }));

    await waitFor(() =>
      expect(screen.getByRole("button", { name: /From date\. Oct 18, 2026/ })).toBeTruthy(),
    );
  });

  it("shows the draft in the fields while the chips count the applied bounds", async () => {
    // A range the reader entered but that is not applied (a reversed range)
    // stays visible so it can be fixed — and it must not be counted as a
    // filter the reader has on.
    render(
      <MemoryRouter>
        <SheetHarness appliedFrom="" appliedTo="" draftFrom="2026-10-21" draftTo="2026-01-01" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    expect(await screen.findByRole("button", { name: /From date\. Oct 21, 2026/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /To date\. Jan 1, 2026/ })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /remove start date filter/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /remove end date filter/i })).toBeNull();
  });

  it("offers no date fields when the caller passes none (Home's default)", async () => {
    // Home shares this sheet and has no date controls: the optional prop must
    // not add fields there.
    render(
      <MemoryRouter>
        <HomeLike />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    expect(await screen.findByRole("dialog", { name: "Filters" })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^From date/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^To date/ })).toBeNull();
  });

  it("keeps Home's category/status/sort controls without adding dates", async () => {
    render(
      <MemoryRouter>
        <HomeLike />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    expect(dialog.querySelector('input[type="date"]')).toBeNull();
    expect(screen.getByLabelText("Status")).toBeTruthy();
    expect(screen.getByLabelText("Sort")).toBeTruthy();
    expect(screen.getByText("Results update as you choose.")).toBeTruthy();
  });

  it("makes both date fields available with a clear Done action", async () => {
    render(
      <MemoryRouter>
        <SheetHarness appliedFrom="2026-10-01" appliedTo="2026-10-21" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    const dialog = await screen.findByRole("dialog", { name: "Filters" });
    expect(dialog.querySelectorAll('input[type="date"]')).toHaveLength(0);
    expect(screen.getByRole("button", { name: /From date\. Oct 1, 2026/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /To date\. Oct 21, 2026/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Done" })).toBeTruthy();
    expect(screen.getByText("Results update as you choose.")).toBeTruthy();
  });
});

describe("AdvancedSearchFilters optional type and place (Search only)", () => {
  function SheetHarness({
    type = "",
    placeValue = "",
    placeApplied = "",
    onTypeChange = () => {},
    onPlaceChange = () => {},
  }: {
    type?: "LOST" | "FOUND" | "";
    placeValue?: string;
    placeApplied?: string;
    onTypeChange?: (value: "LOST" | "FOUND" | "") => void;
    onPlaceChange?: (value: string) => void;
  }) {
    const filters = useAdvancedSearchFilters();
    const [open, setOpen] = useState(false);
    return (
      <>
        <FiltersIconButton
          activeCount={getActiveFilterCount(filters)}
          open={open}
          onClick={() => setOpen(true)}
        />
        <AdvancedSearchFilters
          filters={filters}
          open={open}
          onOpenChange={setOpen}
          hideTrigger
          postType={{ value: type, onChange: onTypeChange }}
          place={{ value: placeValue, applied: placeApplied, onChange: onPlaceChange }}
        />
      </>
    );
  }

  it("summarises the type as a chip and offers the way out", () => {
    const onTypeChange = vi.fn();
    render(
      <MemoryRouter>
        <SheetHarness type="LOST" onTypeChange={onTypeChange} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Type: Lost")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove type filter: Lost" }));
    expect(onTypeChange).toHaveBeenCalledWith("");
  });

  it("counts the type in the Filters badge", () => {
    // A reader with only a type filter must not see a chip on screen and no
    // count beside it: the badge counts every filter the reader has on.
    function TypeOnlyHarness() {
      const filters = useAdvancedSearchFilters();
      return (
        <AdvancedSearchFilters
          filters={filters}
          postType={{ value: "LOST", onChange: () => {} }}
        />
      );
    }
    render(
      <MemoryRouter>
        <TypeOnlyHarness />
      </MemoryRouter>,
    );
    expect(screen.getByRole("button", { name: "Filters (1)" })).toBeTruthy();
    // The way out is offered too: the type IS a filter now.
    expect(screen.getByRole("button", { name: "Clear filters" })).toBeTruthy();
  });

  it("shows no type chip when no type is chosen", () => {
    render(
      <MemoryRouter>
        <SheetHarness type="" />
      </MemoryRouter>,
    );
    expect(screen.queryByText(/^Type:/)).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove type filter" })).toBeNull();
  });

  it("summarises the place as a chip and offers the way out", () => {
    const onPlaceChange = vi.fn();
    render(
      <MemoryRouter>
        <SheetHarness placeValue="Gulshan" placeApplied="Gulshan" onPlaceChange={onPlaceChange} />
      </MemoryRouter>,
    );
    expect(screen.getByText("Place: Gulshan")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Remove place filter: Gulshan" }));
    expect(onPlaceChange).toHaveBeenCalledWith("");
  });

  it("offers the Place field with the reader's own text", async () => {
    render(
      <MemoryRouter>
        <SheetHarness placeValue="Gulshan" placeApplied="Gulshan" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    const field = (await screen.findByLabelText("Place")) as HTMLInputElement;
    expect(field.value).toBe("Gulshan");
  });

  it("explains a value that is not a place name instead of hiding it", async () => {
    // A coordinate is never a place: the reader is told why it is not a
    // filter, rather than watching a filter that never applies — and the
    // sentence names the RIGHT reason.
    render(
      <MemoryRouter>
        <SheetHarness placeValue="23.8103, 90.4125" placeApplied="" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    expect((await screen.findByLabelText("Place"))).toBeTruthy();
    expect(screen.getByText(/a map coordinate is not a place/i)).toBeTruthy();
    // No chip claims a place that is not in force.
    expect(screen.queryByText(/^Place:/)).toBeNull();
  });

  it("names the reason a place was refused, one reason per mistake", async () => {
    // A bare number, a coordinate and an over-long name are three different
    // mistakes: one sentence cannot be true of all of them.
    const { unmount } = render(
      <MemoryRouter>
        <SheetHarness placeValue="221" placeApplied="" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect(await screen.findByText(/type the name of a place, not a number/i)).toBeTruthy();
    unmount();

    render(
      <MemoryRouter>
        <SheetHarness placeValue={"x".repeat(120)} placeApplied="" />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect(await screen.findByText(/too long/i)).toBeTruthy();
  });

  it("keeps Home's sheet free of the type and the place", async () => {
    // Home shares this sheet and has neither: the optional props must not
    // add fields or chips there.
    function HomeLike() {
      const filters = useAdvancedSearchFilters();
      const [open, setOpen] = useState(false);
      return (
        <>
          <FiltersIconButton
            activeCount={getActiveFilterCount(filters)}
            open={open}
            onClick={() => setOpen(true)}
          />
          <AdvancedSearchFilters filters={filters} open={open} onOpenChange={setOpen} hideTrigger />
        </>
      );
    }
    render(
      <MemoryRouter>
        <HomeLike />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));

    expect(await screen.findByRole("dialog", { name: "Filters" })).toBeTruthy();
    expect(screen.queryByLabelText("Place")).toBeNull();
    expect(screen.queryByText(/^Type:/)).toBeNull();
  });
});

describe("AdvancedSearchFilters trigger-row Clear filters control (Search)", () => {
  /** `compact` is Search's phone row; the default is the wide labelled row. */
  function ClearFiltersHarness({ compact = false }: { compact?: boolean }) {
    const filters = useAdvancedSearchFilters();
    return <AdvancedSearchFilters filters={filters} compactTrigger={compact} />;
  }

  /** The hideTrigger shape is My Posts'; the hook call must live in a
      component render, never in the test body. */
  function HideTriggerHarness() {
    const filters = useAdvancedSearchFilters();
    return <AdvancedSearchFilters filters={filters} hideTrigger />;
  }

  it("offers no Clear control in the wide row while no filter is in force", () => {
    // The row keeps its width for the search field: a control that can only
    // do nothing must not spend the row on itself.
    render(
      <MemoryRouter initialEntries={["/search"]}>
        <ClearFiltersHarness />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy();
  });

  it("offers no Clear control in the compact row while no filter is in force", () => {
    render(
      <MemoryRouter initialEntries={["/search"]}>
        <ClearFiltersHarness compact />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
    expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy();
  });

  it("renders the compact Clear control as an icon button beside Filters", () => {
    // Same box as the Filters trigger: the phone row pays one icon's width,
    // never a text button's, and the glyph carries the meaning.
    render(
      <MemoryRouter initialEntries={["/search?category=Electronics"]}>
        <ClearFiltersHarness compact />
      </MemoryRouter>,
    );
    const button = screen.getByRole("button", { name: "Clear filters" }) as HTMLButtonElement;
    expect(button.className).toContain("fb-icon-control");
    expect(button.textContent).toBe("");
    const trigger = screen.getByRole("button", { name: /^Filters/ }) as HTMLButtonElement;
    expect(trigger.className).toContain("fb-icon-control");
  });

  it("keeps the labelled Clear button in the wide row", () => {
    render(
      <MemoryRouter initialEntries={["/search?category=Electronics"]}>
        <ClearFiltersHarness />
      </MemoryRouter>,
    );
    const button = screen.getByRole("button", { name: "Clear filters" }) as HTMLButtonElement;
    expect(button.textContent).toBe("Clear filters");
    expect(button.className).toContain("fb-search-filter-clear");
  });

  it("clears every filter from the compact control and then leaves the row", async () => {
    render(
      <MemoryRouter initialEntries={["/search?category=Electronics&status=OPEN&sort=oldest"]}>
        <ClearFiltersHarness compact />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    // The Filters trigger's active count drops back to zero.
    await waitFor(() => expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy());
    // Every active filter is cleared: the chips leave the screen.
    await waitFor(() => expect(screen.queryByText(/^Category:/)).toBeNull());
    expect(screen.queryByText(/^Status:/)).toBeNull();
    expect(screen.queryByText(/^Sort:/)).toBeNull();
    // Nothing is in force, so the Clear control leaves the row too.
    await waitFor(() => expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull());
  });

  it("clears every filter from the wide control", async () => {
    render(
      <MemoryRouter initialEntries={["/search?category=Electronics&status=OPEN&sort=oldest"]}>
        <ClearFiltersHarness />
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Filters" })).toBeTruthy());
    await waitFor(() => expect(screen.queryByText(/^Category:/)).toBeNull());
    expect(screen.queryByText(/^Status:/)).toBeNull();
    expect(screen.queryByText(/^Sort:/)).toBeNull();
  });

  it("keeps My Reports' hideTrigger without a stray trigger row", () => {
    render(
      <MemoryRouter initialEntries={["/search"]}>
        <HideTriggerHarness />
      </MemoryRouter>,
    );
    expect(screen.queryByRole("button", { name: "Clear filters" })).toBeNull();
  });
});
