// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { MessagingRestoration } from "./MessagingRestoration";
import { consumeBackIntercept, resetBackInterceptors } from "./backNavigation";
const state = vi.hoisted(() => ({ threadSync: null as unknown, restoration: null as unknown }));
vi.mock("../services/messaging/useMessaging", () => ({ useMessaging: () => state }));
afterEach(() => { cleanup(); resetBackInterceptors(); state.threadSync = null; state.restoration = null; });

it.each(["backup", "history"])("isolates and blurs the whole screen during %s restore, releasing on failure or completion", async source => {
  const root = render(<><button>Other screen action</button><MessagingRestoration /></>);
  const trigger = screen.getByRole("button"); trigger.focus();
  state.restoration = { source, missing: 11 }; root.rerender(<><button>Other screen action</button><MessagingRestoration /></>);
  const dialog = screen.getByRole("dialog", { name: "Restoring messages" });
  expect(root.container.hasAttribute("inert")).toBe(true);
  expect(screen.getByTestId("bottom-sheet-backdrop").className).toContain("backdrop-blur");
  expect(dialog.contains(document.activeElement)).toBe(true);
  fireEvent.keyDown(dialog, { key: "Escape" });
  expect(consumeBackIntercept()).toBe(true);
  expect(screen.getByRole("dialog")).toBeTruthy();
  state.restoration = null;
  await act(async () => root.rerender(<><button>Other screen action</button><MessagingRestoration /></>));
  expect(screen.queryByRole("dialog")).toBeNull(); expect(root.container.hasAttribute("inert")).toBe(false);
  expect(document.activeElement).toBe(trigger);
});

it("does not interrupt a routine ten-message update", () => {
  state.threadSync = { mode: "soft", missing: 10 };
  render(<MessagingRestoration />); expect(screen.queryByRole("dialog")).toBeNull();
});

it("does not open for a thread gate: only the runtime's restore lease raises the sheet", () => {
  // The sheet used to open on a blocking gate by itself. That let a gate for any
  // thread speak for the whole app; the runtime now owns one lease instead, and
  // a gate without one must paint nothing.
  state.threadSync = { mode: "blocking", missing: 500, reason: "gap" };
  render(<MessagingRestoration />);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(document.querySelector("[data-restore-source]")).toBeNull();
});

it("labels the sheet with the lease that raised it", async () => {
  state.restoration = { source: "history", missing: 42 };
  const root = render(<MessagingRestoration />);
  const layer = document.querySelector("[data-restore-source]")!;
  expect(layer.getAttribute("data-restore-source")).toBe("history");
  expect(layer.getAttribute("data-restore-missing")).toBe("42");
  state.restoration = null;
  await act(async () => root.rerender(<MessagingRestoration />));
  expect(document.querySelector("[data-restore-source]")).toBeNull();
});
