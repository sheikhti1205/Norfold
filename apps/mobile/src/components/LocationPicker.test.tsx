// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { LocationPicker, LOCATION_PLACEHOLDER, type LocationValue } from "./LocationPicker";

// The sheet can never be mistaken for a form control: the picker's own form
// shows one field and one row, and the sheet is a separate surface.
vi.mock("./LiveRegion", () => ({ announce: vi.fn() }));

// Place search is the picker's only network seam. The submit-only policy
// (3-character minimum, 1 req/s floor, session cache, abort) is unit-tested in
// placesSearch.test.ts; here the real session runs against a mocked Nominatim
// call, so no request can leave the process.
const { searchPlaces } = vi.hoisted(() => ({ searchPlaces: vi.fn() }));
vi.mock("../services/location/nominatimSearch", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/location/nominatimSearch")>();
  return { ...actual, searchPlaces };
});

// Stub the sheet: its internals (map start-order, submit-only search,
// WebGL fallbacks, GPS preview, exact opt-in) are covered in
// MapPickerSheet.test.tsx. Here the picker boundary is under test — open
// state, value handoff, confirm handling, clear.
vi.mock("./MapPickerSheet", () => ({
  MapPickerSheet: ({
    open,
    onClose,
    value,
    onConfirm,
  }: {
    open: boolean;
    onClose: () => void;
    value: LocationValue;
    onConfirm: (next: LocationValue) => void;
  }) => {
    return open ? (
      <div data-testid="map-picker-stub">
        <span data-testid="stub-value">
          {String(value.latitude)},{String(value.longitude)}
        </span>
        <button
          type="button"
          onClick={() =>
            onConfirm({
              label: "Mirpur, Dhaka",
              latitude: 23.81,
              longitude: 90.413,
              precision: "APPROXIMATE",
              preciseLatitude: 23.810332,
              preciseLongitude: 90.412518,
            })
          }
        >
          stub-confirm-approx
        </button>
        <button
          type="button"
          onClick={() =>
            onConfirm({
              label: "Mirpur, Dhaka",
              latitude: 23.810332,
              longitude: 90.412518,
              precision: "EXACT",
              preciseLatitude: 23.810332,
              preciseLongitude: 90.412518,
            })
          }
        >
          stub-confirm-exact
        </button>
        <button type="button" onClick={onClose}>
          stub-close
        </button>
      </div>
    ) : null;
  },
}));

afterEach(cleanup);
afterEach(() => {
  vi.unstubAllGlobals();
});
afterEach(() => {
  searchPlaces.mockReset();
});
// The geolocation API must never leak between tests: an installed stub is an
// own navigator property and is removed again here.
afterEach(() => {
  delete (navigator as unknown as Record<string, unknown>).geolocation;
});

/** Captures the callbacks the component hands to navigator.geolocation. */
interface GeoStub {
  getCurrentPosition: ReturnType<typeof vi.fn>;
  pending: Array<{
    success: (position: {
      coords: { latitude: number; longitude: number; accuracy?: number };
    }) => void;
    failure: (error: { code?: number }) => void;
    options?: PositionOptions;
  }>;
  grant: (coords?: {
    latitude: number;
    longitude: number;
    accuracy?: number;
  }) => void;
  reject: (code?: number) => void;
}

/**
 * Installs a navigator.geolocation stub that never answers on its own, so a
 * test decides exactly when a fix arrives or fails. Nothing is requested until
 * the component is explicitly asked for it.
 */
function installGeolocation(): GeoStub {
  const pending: GeoStub["pending"] = [];
  const getCurrentPosition = vi.fn(
    (
      success: GeoStub["pending"][number]["success"],
      failure: GeoStub["pending"][number]["failure"],
      options?: PositionOptions,
    ) => {
      pending.push({ success, failure, options });
    },
  );
  Object.defineProperty(navigator, "geolocation", {
    configurable: true,
    value: { getCurrentPosition },
  });
  return {
    getCurrentPosition,
    pending,
    grant(coords = { latitude: 23.8103321, longitude: 90.4125189, accuracy: 42 }) {
      const next = pending.shift();
      if (!next) throw new Error("no location request in flight");
      next.success({ coords });
    },
    reject(code = 1) {
      const next = pending.shift();
      if (!next) throw new Error("no location request in flight");
      next.failure({ code });
    },
  };
}

function renderPicker(value: LocationValue) {
  const onChange = vi.fn();
  const { rerender } = render(<LocationPicker value={value} onChange={onChange} />);
  return { onChange, rerender };
}

const approxValue: LocationValue = {
  label: "Pinned location",
  latitude: 23.81,
  longitude: 90.412,
  precision: "APPROXIMATE",
  preciseLatitude: 23.810332,
  preciseLongitude: 90.412518,
};

const emptyValue: LocationValue = {
  label: "",
  latitude: null,
  longitude: null,
  precision: "APPROXIMATE",
  preciseLatitude: null,
  preciseLongitude: null,
};

function input(): HTMLInputElement {
  // The example is a real eliding node, not a native placeholder, so the field
  // is found by its visible label rather than by placeholder text.
  return screen.getByLabelText("Approximate location") as HTMLInputElement;
}

function locationRow(): HTMLButtonElement {
  return screen.getByRole("button", { name: /choose on map/i }) as HTMLButtonElement;
}

describe("LocationPicker coordinate readout", () => {
  it("shows approximate pins at 3 decimals, matching the ~100 m claim", () => {
    renderPicker(approxValue);
    expect(screen.getByText("23.810, 90.412")).toBeTruthy();
  });

  it("shows exact pins at full stored precision", () => {
    renderPicker({
      ...approxValue,
      latitude: 23.810332,
      longitude: 90.412518,
      precision: "EXACT",
    });
    expect(screen.getByText("23.810332, 90.412518")).toBeTruthy();
  });

  it("keeps the readout in sync when a new committed value changes precision", () => {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState<LocationValue>({
        ...approxValue,
        latitude: 23.810332,
        longitude: 90.412518,
        precision: "EXACT",
      });
      return (
        <LocationPicker
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }
    render(<Harness />);
    expect(screen.getByText("23.810332, 90.412518")).toBeTruthy();
    fireEvent.click(locationRow());
    fireEvent.click(screen.getByRole("button", { name: "stub-confirm-approx" }));
    expect(screen.getByText("23.810, 90.413")).toBeTruthy();
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ latitude: 23.81, longitude: 90.413, precision: "APPROXIMATE" }),
    );
  });
});

describe("LocationPicker single map row", () => {
  function renderHarness(initial: LocationValue) {
    const onChange = vi.fn();
    function Harness() {
      const [value, setValue] = useState<LocationValue>(initial);
      return (
        <LocationPicker
          value={value}
          onChange={(next) => {
            onChange(next);
            setValue(next);
          }}
        />
      );
    }
    render(<Harness />);
    return { onChange };
  }

  it("shows the empty prompt on the row instead of separate action buttons", () => {
    renderPicker(emptyValue);
    const row = locationRow();
    expect(row.textContent).toContain("Choose on map");
    expect(row.textContent).toContain("Set a location for this report");
    expect(row.getAttribute("aria-label")).toBe("Choose on map. Set a location for this report");
    expect(row.className).toContain("min-h-[48px]");
    // The controls that moved into the sheet are gone from the form.
    expect(screen.queryByRole("button", { name: /use my location once/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /find location in maps/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /open in maps/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /use exact pin/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /preview map in app/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /clear location/i })).toBeNull();
  });

  it("carries the current label and readout in the row's accessible name", () => {
    renderPicker(approxValue);
    const row = locationRow();
    expect(row.getAttribute("aria-label")).toBe(
      "Choose on map. Pinned location. 23.810, 90.412",
    );
    expect(row.textContent).toContain("Pinned location");
    expect(row.textContent).toContain("23.810, 90.412");
  });

  it("opens the sheet with the existing pin and emits nothing on open", () => {
    const { onChange } = renderPicker(approxValue);
    fireEvent.click(locationRow());
    expect(screen.getByTestId("map-picker-stub")).toBeTruthy();
    expect(screen.getByTestId("stub-value").textContent).toBe("23.81,90.412");
    expect(onChange).not.toHaveBeenCalled();
    expect(input().value).toBe("Pinned location");
  });

  it("closing the sheet without confirming leaves the value alone", () => {
    const { onChange } = renderPicker(approxValue);
    fireEvent.click(locationRow());
    fireEvent.click(screen.getByRole("button", { name: "stub-close" }));
    expect(screen.queryByTestId("map-picker-stub")).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
  });

  it("map confirm commits approximate-by-default and syncs the text field", () => {
    const { onChange } = renderHarness(emptyValue);
    fireEvent.click(locationRow());
    fireEvent.click(screen.getByRole("button", { name: "stub-confirm-approx" }));
    expect(onChange).toHaveBeenCalledWith({
      label: "Mirpur, Dhaka",
      latitude: 23.81,
      longitude: 90.413,
      precision: "APPROXIMATE",
      preciseLatitude: 23.810332,
      preciseLongitude: 90.412518,
    });
    expect(input().value).toBe("Mirpur, Dhaka");
    expect(screen.getByText("23.810, 90.413")).toBeTruthy();
  });

  it("map confirm with exact shows the public-visibility warning at full precision", () => {
    renderHarness(emptyValue);
    fireEvent.click(locationRow());
    fireEvent.click(screen.getByRole("button", { name: "stub-confirm-exact" }));
    expect(screen.getByText("23.810332, 90.412518")).toBeTruthy();
    expect(
      screen.getByText("Exact pin will be public"),
    ).toBeTruthy();
  });

  it("clear removes the pin, resets the field and never opens the sheet", () => {
    const { onChange } = renderHarness(approxValue);
    fireEvent.click(screen.getByRole("button", { name: /clear location/i }));
    expect(onChange).toHaveBeenCalledWith({
      label: "",
      latitude: null,
      longitude: null,
      precision: "APPROXIMATE",
      preciseLatitude: null,
      preciseLongitude: null,
    });
    expect(input().value).toBe("");
    expect(screen.queryByTestId("map-picker-stub")).toBeNull();
    expect(screen.queryByRole("button", { name: /clear location/i })).toBeNull();
  });

  it("typed coordinates keep working without ever opening the map", () => {
    const { onChange } = renderPicker(emptyValue);
    expect(screen.queryByTestId("map-picker-stub")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    fireEvent.change(input(), { target: { value: "23.810332, 90.412518" } });
    expect(onChange).toHaveBeenCalledWith({
      label: "Pinned location",
      latitude: 23.81,
      longitude: 90.413,
      precision: "APPROXIMATE",
      preciseLatitude: 23.810332,
      preciseLongitude: 90.412518,
    });
  });

  it("typed place text stays usable and does not open the sheet", () => {
    const { onChange } = renderPicker(emptyValue);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    fireEvent.change(input(), { target: { value: "Dhanmondi Lake" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ label: "Dhanmondi Lake", latitude: null, longitude: null }),
    );
    expect(screen.queryByTestId("map-picker-stub")).toBeNull();
  });

  it("renders no map imagery, iframe or OSM tile request in the form", () => {
    renderPicker(approxValue);
    expect(document.querySelector("iframe")).toBeNull();
    expect(document.querySelector('img[src*="tile.openstreetmap.org"]')).toBeNull();
    expect(screen.queryByTestId("map-embed-frame")).toBeNull();
  });

  it("disabled locks the field, the row and the clear control", () => {
    render(<LocationPicker value={approxValue} onChange={vi.fn()} disabled />);
    expect(input()).toHaveProperty("disabled", true);
    expect(locationRow()).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: /clear location/i })).toHaveProperty("disabled", true);
  });
});

describe("LocationPicker input hygiene", () => {
  it("discards a short-link resolution begun before locking even if it settles after unlocking", async () => {
    let resolveLink!: (response: Response) => void;
    vi.stubGlobal("fetch", () => new Promise<Response>((resolve) => { resolveLink = resolve; }));
    const onChange = vi.fn();
    const { rerender } = render(<LocationPicker value={emptyValue} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    fireEvent.change(input(), { target: { value: "https://maps.app.goo.gl/fixture" } });
    expect(resolveLink).toBeTypeOf("function");
    rerender(<LocationPicker value={emptyValue} onChange={onChange} disabled />);
    rerender(<LocationPicker value={emptyValue} onChange={onChange} />);
    await act(async () => resolveLink(new Response("", { status: 200 })));
    expect(onChange).not.toHaveBeenCalled();
    expect(input()).toHaveProperty("value", "https://maps.app.goo.gl/fixture");
  });

  it("never requests a location on mount, on re-render or when the sheet opens", () => {
    const geo = installGeolocation();
    const { rerender } = renderPicker(emptyValue);
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
    rerender(<LocationPicker value={emptyValue} onChange={vi.fn()} />);
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
    fireEvent.click(locationRow());
    expect(screen.getByTestId("map-picker-stub")).toBeTruthy();
    expect(geo.getCurrentPosition).not.toHaveBeenCalled();
  });

  it("opening the picker never hands off to the external map app", () => {
    const openSpy = vi.fn();
    vi.stubGlobal("open", openSpy);
    try {
      renderPicker(approxValue);
      fireEvent.click(locationRow());
      expect(screen.getByTestId("map-picker-stub")).toBeTruthy();
      expect(openSpy).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("LocationPicker compact layout", () => {
  function disclosure(): HTMLButtonElement {
    return screen.getByRole("button", { name: "Enter location" }) as HTMLButtonElement;
  }

  function manualPanel(): HTMLElement {
    return document.getElementById("location-manual-entry")!;
  }

  it("makes Choose on map primary and keeps manual entry behind a disclosure", () => {
    renderPicker(emptyValue);
    const row = locationRow();
    const toggle = disclosure();

    // Primary action first; the optional text path second.
    expect(row.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.getAttribute("aria-controls")).toBe("location-manual-entry");
    // Native hidden removes the collapsed field from layout and tab order.
    expect(manualPanel().hasAttribute("hidden")).toBe(true);
    expect(manualPanel().className).not.toContain("flex");
    // The field is mounted, so a collapse retains typed text, but it is not
    // reachable while closed.
    expect(manualPanel().contains(screen.getByLabelText("Approximate location"))).toBe(true);
    expect(row.className).toContain("min-h-[48px]");
    expect(toggle.className).toContain("min-h-[48px]");
    // The short label must never clip or ellipsise.
    expect(toggle.className).toContain("flex-wrap");
    expect(toggle.textContent).toContain("Enter location");
  });

  it("expands manual entry from the disclosure and keeps existing parsing", () => {
    const { onChange } = renderPicker(emptyValue);
    fireEvent.click(disclosure());

    expect(disclosure().getAttribute("aria-expanded")).toBe("true");
    expect(manualPanel().hasAttribute("hidden")).toBe(false);
    fireEvent.change(screen.getByLabelText("Approximate location"), {
      target: { value: "23.810332, 90.412518" },
    });
    expect(onChange).toHaveBeenCalledWith({
      label: "Pinned location",
      latitude: 23.81,
      longitude: 90.413,
      precision: "APPROXIMATE",
      preciseLatitude: 23.810332,
      preciseLongitude: 90.412518,
    });
  });

  it("auto-opens manual entry for a restored place label with no pin", () => {
    renderPicker({
      label: "Dhanmondi Lake",
      latitude: null,
      longitude: null,
      precision: "APPROXIMATE",
    });

    expect(disclosure().getAttribute("aria-expanded")).toBe("true");
    expect(manualPanel().hasAttribute("hidden")).toBe(false);
    expect(locationRow().textContent).toContain("Dhanmondi Lake");
    expect((screen.getByLabelText("Approximate location") as HTMLInputElement).value).toBe("Dhanmondi Lake");
  });

  it("shows a compact prospective exact warning on public and chat surfaces", () => {
    const exact: LocationValue = {
      ...approxValue,
      latitude: 23.810332,
      longitude: 90.412518,
      precision: "EXACT",
    };
    const { unmount } = render(<LocationPicker value={exact} onChange={vi.fn()} />);
    // One visible sentence: no second, hidden copy of the same warning.
    expect(screen.getByTestId("exact-warning").textContent).toBe("Exact pin will be public");
    expect(screen.getAllByText("Exact pin will be public")).toHaveLength(1);
    unmount();

    render(<LocationPicker value={exact} onChange={vi.fn()} visibility="conversation" />);
    expect(screen.getByText("Exact pin will be shared in this chat")).toBeTruthy();
    expect(screen.queryByText("Exact pin will be public")).toBeNull();
  });

  it("wraps the selected label and readout instead of truncating them", () => {
    renderPicker(approxValue);
    const detail = screen.getByTestId("location-detail");
    expect(detail.textContent).toBe("Pinned location · 23.810, 90.412");
    expect(detail.className).toContain("break-words");
    expect(detail.className).not.toContain("truncate");
  });

  it("wraps a long restored place label instead of ellipsising it", () => {
    const longLabel = "L".repeat(200);
    renderPicker({ ...approxValue, label: longLabel });
    const detail = screen.getByTestId("location-detail");
    expect(detail.textContent).toBe(`${longLabel} · 23.810, 90.412`);
    expect(detail.className).toContain("break-words");
    expect(detail.className).not.toContain("truncate");
  });
});

describe("LocationPicker place suggestions (explicit submit only)", () => {
  function places(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      displayName: `Place ${index + 1}, Dhaka`,
      latitude: 23.81 + index / 100,
      longitude: 90.41 + index / 100,
    }));
  }

  function openField(): HTMLInputElement {
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    return input();
  }

  async function searchFor(query: string, count = 6): Promise<HTMLInputElement> {
    searchPlaces.mockResolvedValue(places(count));
    renderPicker(emptyValue);
    const field = openField();
    fireEvent.change(field, { target: { value: query } });
    fireEvent.keyDown(field, { key: "Enter" });
    await waitFor(() => expect(searchPlaces).toHaveBeenCalledTimes(1));
    return field;
  }

  it("exposes a combobox and never searches while typing", () => {
    renderPicker(emptyValue);
    const field = openField();

    expect(field.getAttribute("role")).toBe("combobox");
    expect(field.getAttribute("aria-autocomplete")).toBe("list");
    expect(field.getAttribute("aria-expanded")).toBe("false");
    // Nothing to suggest yet: the field's own actions, not an empty list.
    expect(screen.getByRole("button", { name: "Use my location" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Paste a Google Maps link" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Drop a pin on the map" })).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();

    fireEvent.change(field, { target: { value: "Dh" } });
    expect(screen.getByRole("button", { name: "Search places" })).toHaveProperty("disabled", true);
    fireEvent.change(field, { target: { value: "Dhanmondi Lake" } });
    expect(screen.getByRole("button", { name: "Search places" })).toHaveProperty("disabled", false);
    expect(searchPlaces).not.toHaveBeenCalled();
    expect(screen.queryByRole("listbox")).toBeNull();
  });

  it("issues one request on Enter, caps the list at six rows and credits OpenStreetMap", async () => {
    // The provider answers with more rows than the list may show.
    const field = await searchFor("Dhaka", 9);

    expect(searchPlaces).toHaveBeenCalledWith("Dhaka", expect.objectContaining({ maxResults: 6 }));
    const rows = await screen.findAllByRole("option");
    expect(rows).toHaveLength(6);
    const list = screen.getByRole("listbox", { name: "Place suggestions" });
    expect(field.getAttribute("aria-expanded")).toBe("true");
    expect(field.getAttribute("aria-controls")).toBe(list.id);
    // The credit lives inside the same scroll box as the rows, so it is clipped
    // by the container rather than adding a line under it.
    const credit = screen.getByText(/© OpenStreetMap contributors/i);
    expect(credit.parentElement?.className).toBe("lp-list");
    expect(credit.parentElement?.contains(list)).toBe(true);
    // The live status is set once, after the response settles.
    expect(screen.getByRole("status").textContent).toBe("6 results");
  });

  it("does not issue a second request for a repeat submit straight after the first", async () => {
    const field = await searchFor("Dhaka");
    await screen.findAllByRole("option");

    fireEvent.keyDown(field, { key: "Enter" });
    await Promise.resolve();
    expect(searchPlaces).toHaveBeenCalledTimes(1);
  });

  it("moves aria-activedescendant with Down/Up, wraps, and keeps focus in the field", async () => {
    const field = await searchFor("Dhaka");
    const rows = await screen.findAllByRole("option");
    const firstRow = rows[0];
    const lastRow = rows[5];
    if (!firstRow || !lastRow) throw new Error("expected six place suggestions");
    field.focus();

    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field.getAttribute("aria-activedescendant")).toBe(firstRow.id);
    expect(firstRow.getAttribute("aria-selected")).toBe("true");

    fireEvent.keyDown(field, { key: "ArrowUp" });
    expect(field.getAttribute("aria-activedescendant")).toBe(lastRow.id);
    expect(lastRow.getAttribute("aria-selected")).toBe("true");
    expect(firstRow.getAttribute("aria-selected")).toBe("false");

    fireEvent.keyDown(field, { key: "ArrowDown" });
    expect(field.getAttribute("aria-activedescendant")).toBe(firstRow.id);
    expect(document.activeElement).toBe(field);
  });

  it("accepts the active row on Enter through the existing approximate pin path", async () => {
    const place = { displayName: "Mirpur, Dhaka", latitude: 23.8103, longitude: 90.4125 };
    searchPlaces.mockResolvedValue([place]);
    const { onChange } = renderPicker(emptyValue);
    const field = openField();
    field.focus();
    fireEvent.change(field, { target: { value: "Mirpur" } });
    fireEvent.keyDown(field, { key: "Enter" });
    await screen.findByRole("option");

    fireEvent.keyDown(field, { key: "ArrowDown" });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(onChange).toHaveBeenCalledWith({
      label: "Mirpur, Dhaka",
      latitude: 23.81,
      longitude: 90.413,
      precision: "APPROXIMATE",
      preciseLatitude: 23.8103,
      preciseLongitude: 90.4125,
    });
    expect(field.value).toBe("Mirpur, Dhaka");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(document.activeElement).toBe(field);
  });

  it("closes the list on Escape and clears the field on a second Escape", async () => {
    const field = await searchFor("Dhaka");
    await screen.findAllByRole("option");

    fireEvent.keyDown(field, { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(field.value).toBe("Dhaka");

    fireEvent.keyDown(field, { key: "Escape" });
    expect(field.value).toBe("");
  });

  it("renders the single 0-result row instead of an empty list", async () => {
    searchPlaces.mockResolvedValue([]);
    renderPicker(emptyValue);
    const field = openField();
    fireEvent.change(field, { target: { value: "Nowhere" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(await screen.findByText(/No places found for “Nowhere”/)).toBeTruthy();
    expect(screen.getByText("Check the spelling, or paste coordinates")).toBeTruthy();
    expect(screen.getAllByRole("option")).toHaveLength(1);
    expect(screen.queryByText(/© OpenStreetMap contributors/i)).toBeNull();
  });

  it("renders the error row and re-issues the same query on retry", async () => {
    searchPlaces
      .mockImplementationOnce(
        () => new Promise((_, reject) => setTimeout(() => reject(new Error("offline")), 1_050)),
      )
      .mockResolvedValueOnce(places(1));
    renderPicker(emptyValue);
    const field = openField();
    fireEvent.change(field, { target: { value: "Mirpur" } });
    fireEvent.keyDown(field, { key: "Enter" });

    // The visible row and the sr-only status announce the same words, so the
    // row is matched inside the results region, where only a row can live.
    const list = await screen.findByRole("listbox", { name: "Place suggestions" });
    expect(within(list).getByText("Search unavailable")).toBeTruthy();
    expect(within(list).getByText("Tap to retry")).toBeTruthy();

    // The failed attempt already spent the floor, so the retry is instant.
    fireEvent.click(within(list).getByText("Search unavailable"));
    await waitFor(() => expect(searchPlaces).toHaveBeenCalledTimes(2));
    expect(searchPlaces).toHaveBeenLastCalledWith("Mirpur", expect.objectContaining({ maxResults: 6 }));
    expect(await screen.findByRole("option")).toBeTruthy();
  });

  it("shows a 2px progress bar instead of a spinner while the submit is in flight", async () => {
    let settle!: (value: never[]) => void;
    searchPlaces.mockImplementationOnce(
      () => new Promise((resolve) => { settle = resolve; }),
    );
    renderPicker(emptyValue);
    const field = openField();
    fireEvent.change(field, { target: { value: "Dhaka" } });
    fireEvent.keyDown(field, { key: "Enter" });

    expect(await screen.findByTestId("location-search-progress")).toBeTruthy();
    expect(screen.queryByRole("listbox")).toBeNull();

    await act(async () => settle([]));
    // "No places found" is also the sr-only announcement; assert the row.
    const list = await screen.findByRole("listbox", { name: "Place suggestions" });
    expect(within(list).getByText(/No places found/i)).toBeTruthy();
    expect(screen.queryByTestId("location-search-progress")).toBeNull();
  });
});

describe("LocationPicker one-shot location", () => {
  it("drops the pin from the returned coarse fix and never opens the map", async () => {
    const geo = installGeolocation();
    const { onChange } = renderPicker(emptyValue);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));

    fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
    await waitFor(() => expect(geo.getCurrentPosition).toHaveBeenCalledTimes(1));
    // The shared one-shot seam owns the options: coarse and bounded.
    const [request] = geo.pending;
    expect(request?.options).toMatchObject({ enableHighAccuracy: false, timeout: 8000 });
    expect(screen.getByText("Finding your location…")).toBeTruthy();
    expect(screen.queryByTestId("map-picker-stub")).toBeNull();

    await act(async () => geo.grant({ latitude: 23.8103321, longitude: 90.4125189, accuracy: 42 }));

    expect(onChange).toHaveBeenCalledWith({
      label: "23.810, 90.413",
      latitude: 23.81,
      longitude: 90.413,
      precision: "APPROXIMATE",
      preciseLatitude: 23.810332,
      preciseLongitude: 90.412519,
    });
    expect(input().value).toBe("23.810, 90.413");
    expect(screen.queryByText("Finding your location…")).toBeNull();
    // One tap was enough: the sheet that owns the pin stayed closed.
    expect(screen.queryByTestId("map-picker-stub")).toBeNull();
  });

  it("reports a refused fix instead of inventing a pin", async () => {
    const geo = installGeolocation();
    const { onChange } = renderPicker(emptyValue);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
    await waitFor(() => expect(geo.pending).toHaveLength(1));

    await act(async () => geo.reject(1));

    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("alert").textContent).toContain(
      "Location access is off for Norfold",
    );
    expect(screen.queryByText("Finding your location…")).toBeNull();
    expect(input().value).toBe("");
  });

  it("flags a coarse fix instead of letting it pass as a precise pin", async () => {
    const geo = installGeolocation();
    renderPicker(emptyValue);
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    fireEvent.click(screen.getByRole("button", { name: "Use my location" }));
    await waitFor(() => expect(geo.pending).toHaveLength(1));

    await act(async () =>
      geo.grant({ latitude: 23.810332, longitude: 90.412519, accuracy: 4_200 }),
    );

    expect(screen.getByText(/This estimate is around 4\.2 km/)).toBeTruthy();
  });
});

describe("LocationPicker example copy", () => {
  // The example sits in a 296px text box on the owner's phone: the 360px field
  // minus the 2px border, 14px of start padding and the 48px the in-field
  // search control reserves. The old 44-character line measured 315px and was
  // cut mid-word; this one is 37 characters and 259px, 88% of the box.
  it("reads the example in full instead of clipping it mid-word", () => {
    renderPicker(emptyValue);
    const example = screen.getByText(LOCATION_PLACEHOLDER);
    expect(example.textContent).toBe("Place, decimal coords, or a Maps link");
    expect(example.textContent!.length).toBeLessThanOrEqual(37);
    // A real node, so a future longer example ends in "…" rather than a cut.
    expect(example.closest(".fb-field-placeholder")).toBeTruthy();
    expect(example.closest(".fb-field-placeholder-text")).toBe(example);
  });

  it("replaces the native example instead of doubling it", () => {
    renderPicker(emptyValue);
    const field = input();
    expect(field.hasAttribute("placeholder")).toBe(false);
    const example = screen.getByText(LOCATION_PLACEHOLDER).closest(".fb-field-placeholder")!;
    // It describes the field exactly as the native placeholder would.
    expect(field.getAttribute("aria-describedby")).toBe(example.id);
  });

  it("keeps the example out of the tap target and clear of the search control", () => {
    // Both are CSS declarations, so they are pinned where they are written:
    // the shared node takes no pointer events, and this field stops the
    // example before the 48px search-control reserve with a rule that is more
    // specific than the shared one whatever the stylesheet order.
    const fieldsCss = readFileSync(new URL("./Fields.css", import.meta.url), "utf8");
    const pickerCss = readFileSync(new URL("./LocationPicker.css", import.meta.url), "utf8");
    expect(fieldsCss).toMatch(/\.fb-field-placeholder\s*\{[^}]*pointer-events:\s*none/);
    expect(pickerCss).toMatch(/\.lp-field \.fb-field-placeholder\s*\{[^}]*padding-inline-end:\s*49px/);
  });

  it("drops the example as soon as the field holds text", () => {
    renderPicker(emptyValue);
    expect(screen.queryByText(LOCATION_PLACEHOLDER)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Enter location" }));
    fireEvent.change(input(), { target: { value: "Dhaka" } });
    expect(screen.queryByText(LOCATION_PLACEHOLDER)).toBeNull();
    expect(input().hasAttribute("aria-describedby")).toBe(false);
  });
});
