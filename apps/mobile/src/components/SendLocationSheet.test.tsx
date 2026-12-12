// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SendLocationSheet, type SendLocationPayload } from "./SendLocationSheet";

// The production adapter is the only way this sheet reaches geolocation, so the
// fake below is the one seam every case moves — no permission is ever real.
const locationState = vi.hoisted(() => ({
  getCurrentPosition: undefined as
    | ((options: PositionOptions) => Promise<{
        latitude: number;
        longitude: number;
        accuracyMeters: number | null;
      }>)
    | undefined,
  getPermission: undefined as
    | (() => Promise<"granted" | "prompt" | "denied" | "unknown">)
    | undefined,
}));

const providerState = vi.hoisted(() => ({ provider: "osm" as "google" | "osm" }));
const platformState = vi.hoisted(() => ({ native: false }));
const canvasState = vi.hoisted(() => ({
  props: [] as { picking?: boolean; latitude?: number; longitude?: number }[],
  center: null as ((center: { lat: number; lng: number }) => void) | null,
}));

vi.mock("../services/locationAdapter", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/locationAdapter")>();
  return {
    ...actual,
    createProductionLocationAdapter: () => ({
      getCurrentPosition: (options: PositionOptions) =>
        locationState.getCurrentPosition!(options),
      getPermission: () => locationState.getPermission!(),
    }),
  };
});

// The provider is a build/runtime fact; the cases move it without rebuilding.
vi.mock("../services/location/mapProvider", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../services/location/mapProvider")>();
  return { ...actual, resolveMapProvider: () => providerState.provider };
});

vi.mock("@capacitor/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@capacitor/core")>();
  return {
    ...actual,
    Capacitor: {
      ...actual.Capacitor,
      isNativePlatform: () => platformState.native,
      getPlatform: () => (platformState.native ? "android" : "web"),
    },
  };
});

// The Google canvas has its own suite; here it is the seam the sheet receives a
// dragged centre through, exactly as MapPickerSheet's suite treats it.
vi.mock("./GoogleMapCanvas", async () => {
  const { createElement } = await import("react");
  return {
    GoogleMapCanvas: (props: {
      latitude: number;
      longitude: number;
      label?: string;
      picking?: boolean;
      onCenterChange?: (center: { lat: number; lng: number }) => void;
    }) => {
      canvasState.props.push(props);
      canvasState.center = props.onCenterChange ?? null;
      return createElement("div", {
        "data-testid": "google-map-canvas",
        role: "region",
        "aria-label": props.label,
      });
    },
  };
});

// Test the sheet, not Motion's global RAF/exit scheduler: keep real sheet
// semantics and handlers, mount/unmount motion DOM synchronously.
vi.mock("framer-motion", async () => {
  const { createElement } = await import("react");
  const motionProps = new Set([
    "initial", "animate", "exit", "transition", "whileTap", "whileHover",
    "layout", "drag", "dragListener", "dragControls", "dragConstraints",
    "dragElastic", "dragSnapToOrigin", "onDragEnd",
  ]);
  const staticElement = (tag: string) => (props: Record<string, unknown>) =>
    createElement(tag, Object.fromEntries(Object.entries(props).filter(([key]) => !motionProps.has(key))));
  return {
    motion: { div: staticElement("div"), button: staticElement("button"), span: staticElement("span") },
    AnimatePresence: ({ children }: { children: import("react").ReactNode }) => children,
    useDragControls: () => ({ start: vi.fn() }),
  };
});

beforeEach(() => {
  locationState.getPermission = vi.fn(async () => "granted" as const);
  locationState.getCurrentPosition = vi.fn(async () => ({
    latitude: 23.8103,
    longitude: 90.4125,
    accuracyMeters: 25,
  }));
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  providerState.provider = "osm";
  platformState.native = false;
  canvasState.props = [];
  canvasState.center = null;
});

const FIX = { latitude: 23.8103, longitude: 90.4125 };

function renderSheet(
  overrides: Partial<React.ComponentProps<typeof SendLocationSheet>> = {},
) {
  const onConfirm = vi.fn();
  const onCancel = vi.fn();
  const utils = render(
    <SendLocationSheet
      open
      onCancel={onCancel}
      onConfirm={onConfirm}
      {...overrides}
    />,
  );
  return { onConfirm, onCancel, ...utils };
}

describe("SendLocationSheet (location resolution)", () => {
  it("renders nothing and asks for no location while closed", () => {
    const { container } = render(
      <SendLocationSheet open={false} onCancel={vi.fn()} onConfirm={vi.fn()} />,
    );

    expect(container.textContent).toBe("");
    expect(locationState.getPermission).not.toHaveBeenCalled();
    expect(locationState.getCurrentPosition).not.toHaveBeenCalled();
  });

  it("shows the pin over the fix and sends the centred coordinates", async () => {
    const { onConfirm } = renderSheet();

    // Locating first: a disabled Send and the honest status line.
    expect(screen.getByRole("status").textContent).toContain("Finding your location");
    const send = screen.getByRole("button", { name: "Send location" });
    expect(send).toHaveProperty("disabled", true);

    await screen.findByTestId("send-location-pin");
    expect(screen.queryByText(/Finding your location/)).toBeNull();
    expect(screen.getByTestId("send-location-map")).toBeDefined();
    expect(screen.getByTestId("send-location-readout").textContent).toContain("23.81030, 90.41250");
    expect(screen.getByTestId("send-location-readout").textContent).toContain("Accurate to ~25 m");
    expect(screen.getByRole("button", { name: "Send location" })).toHaveProperty("disabled", false);

    fireEvent.click(screen.getByRole("button", { name: "Send location" }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
    const payload = onConfirm.mock.calls[0]?.[0] as SendLocationPayload;
    expect(payload.latitude).toBeCloseTo(FIX.latitude, 6);
    expect(payload.longitude).toBeCloseTo(FIX.longitude, 6);
    expect(payload.accuracyMeters).toBe(25);
    expect(payload.label).toBe("23.81030, 90.41250");
  });

  it("starts from an explicit centre without asking for a fix", () => {
    renderSheet({ initialCenter: { latitude: 22.3569, longitude: 91.7832 } });

    expect(screen.getByTestId("send-location-pin")).toBeDefined();
    expect(locationState.getCurrentPosition).not.toHaveBeenCalled();
    expect(screen.getByTestId("send-location-readout").textContent).toContain("22.35690, 91.78320");
  });

  it("explains a denied permission and retries instead of dead-ending", async () => {
    locationState.getPermission = vi.fn(async () => "denied" as const);
    const { onConfirm } = renderSheet();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Location access is off for Norfold");
    expect(screen.queryByTestId("send-location-pin")).toBeNull();
    expect(screen.getByRole("button", { name: "Send location" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(locationState.getPermission).toHaveBeenCalledTimes(2));
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("explains a failed fix and retries from the same action", async () => {
    locationState.getCurrentPosition = vi.fn(async () => {
      throw new Error("position unavailable");
    });
    renderSheet();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toContain("Location isn't available right now");
    expect(screen.getByRole("button", { name: "Send location" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await waitFor(() => expect(locationState.getCurrentPosition).toHaveBeenCalledTimes(2));
  });
});

describe("SendLocationSheet (pin is the centre)", () => {
  it("commits the dragged map centre instead of the last fix", () => {
    const { onConfirm } = renderSheet({ initialCenter: { latitude: 0, longitude: 0 } });
    const dragLayer = screen.getByTestId("send-location-drag-layer");

    // One tile of travel west: the visible centre moves one tile east.
    fireEvent.pointerDown(dragLayer, {
      pointerId: 1,
      pointerType: "touch",
      button: 0,
      clientX: 300,
      clientY: 120,
    });
    fireEvent.pointerMove(dragLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 44,
      clientY: 120,
    });
    fireEvent.pointerUp(dragLayer, {
      pointerId: 1,
      pointerType: "touch",
      clientX: 44,
      clientY: 120,
    });

    fireEvent.click(screen.getByRole("button", { name: "Send location" }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
    const payload = onConfirm.mock.calls[0]?.[0] as SendLocationPayload;
    // Zoom 15: one tile is 360 / 32768 degrees of longitude.
    expect(payload.latitude).toBeCloseTo(0, 6);
    expect(payload.longitude).toBeCloseTo(0.0109863, 5);
  });

  it("drops the fix accuracy once the pin is moved", async () => {
    const { onConfirm } = renderSheet();
    await screen.findByTestId("send-location-pin");

    fireEvent.click(screen.getByRole("button", { name: "Move pin north" }));
    expect(screen.getByTestId("send-location-readout").textContent).not.toContain("Accurate to");

    fireEvent.click(screen.getByRole("button", { name: "Send location" }));
    const payload = onConfirm.mock.calls[0]?.[0] as SendLocationPayload;
    expect(payload.accuracyMeters).toBeUndefined();
  });

  it("takes the centre a drag on the Google map reports", () => {
    providerState.provider = "google";
    const { onConfirm } = renderSheet({
      initialCenter: { latitude: 23.81, longitude: 90.412 },
    });

    expect(screen.getByTestId("google-map-canvas")).toBeDefined();
    expect(canvasState.props[canvasState.props.length - 1]?.picking).toBe(true);
    expect(screen.queryByTestId("send-location-drag-layer")).toBeNull();

    act(() => canvasState.center?.({ lat: 22.3569, lng: 91.7832 }));
    fireEvent.click(screen.getByRole("button", { name: "Send location" }));

    const payload = onConfirm.mock.calls[0]?.[0] as SendLocationPayload;
    expect(payload.latitude).toBeCloseTo(22.3569, 6);
    expect(payload.longitude).toBeCloseTo(91.7832, 6);
    expect(payload.accuracyMeters).toBeUndefined();
    expect(screen.getByTestId("send-location-pin")).toBeDefined();
  });

  it("gives every move and zoom control a 48px minimum box", () => {
    renderSheet({ initialCenter: FIX });

    for (const name of [
      "Move pin north",
      "Move pin west",
      "Move pin south",
      "Move pin east",
      "Zoom in",
      "Zoom out",
    ]) {
      const control = screen.getByRole("button", { name });
      expect(control.className).toContain("min-h-[48px]");
      expect(control.className).toContain("min-w-[48px]");
    }
  });
});

describe("SendLocationSheet (dialog contract)", () => {
  it("cancels on Cancel, Escape and the backdrop, and returns focus", () => {
    const trigger = document.createElement("button");
    trigger.textContent = "Share location";
    document.body.append(trigger);
    trigger.focus();

    const { onCancel, unmount } = renderSheet({
      initialCenter: { latitude: 23.8103, longitude: 90.4125 },
    });

    // The dialog owns focus on open, not the opener behind it.
    const dialog = screen.getByRole("dialog");
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.contains(document.activeElement)).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(document, { key: "Escape" });
    expect(onCancel).toHaveBeenCalledTimes(2);

    fireEvent.click(screen.getByTestId("bottom-sheet-backdrop"));
    expect(onCancel).toHaveBeenCalledTimes(3);

    unmount();
    expect(document.activeElement).toBe(trigger);
    trigger.remove();
  });
});
