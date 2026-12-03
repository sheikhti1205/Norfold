// @vitest-environment jsdom
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { SettingsWindow } from "./SettingsWindow";

/**
 * The window is mounted inside the app's router in production, and React
 * Router 8 refuses a nested <Router>. These tests mount it inside a
 * MemoryRouter on purpose: that is the constraint the window's own history
 * shim exists for.
 */
vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "window-reader" } }) }));

vi.mock("../screens/Settings", async () => {
  const { Link, Outlet } = await import("react-router");
  return {
    Settings: () => <div>
      <h2>Settings root</h2>
      <Link to="/settings/account">Account link</Link>
      <Link to="/profile">Profile link</Link>
      <Link to="/my">My reports link</Link>
      <Outlet />
    </div>,
  };
});

// The window's own profile routes render the real screens in production; here
// only the routing behaviour matters, not their data loading. The profile stub
// uses the real page primitive so the window title follows the page.
vi.mock("../screens/Profile", async () => {
  const { SettingsPage } = await import("./settings/SettingsPrimitives");
  return { Profile: () => <SettingsPage title="Profile"><p>Profile page</p></SettingsPage> };
});
vi.mock("../screens/ProfileEdit", () => ({ ProfileEdit: () => <p>Profile edit page</p> }));

vi.mock("../screens/settingsRoutes", async () => {
  const { Route } = await import("react-router");
  return {
    settingsRouteElements: () => <>
      <Route path="/settings/account" element={<p>Account page</p>} />
      <Route path="/settings/devices" element={<p>Devices page</p>} />
    </>,
  };
});

const initialWidth = window.innerWidth;

afterEach(() => { cleanup(); vi.resetAllMocks(); Object.defineProperty(window, "innerWidth", { configurable: true, value: initialWidth }); });

/**
 * jsdom has no media engine, so the window reads its width from
 * `useViewportWidth` (which starts at `window.innerWidth`). Setting the width
 * before render is the same value the CSS block switches on.
 */
function setWidth(width: number) {
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
}

function renderWindow(initialPath?: string) {
  const onClose = vi.fn();
  const onExit = vi.fn();
  render(<MemoryRouter initialEntries={["/"]}>
    <SettingsWindow open initialPath={initialPath} onClose={onClose} onExit={onExit} />
  </MemoryRouter>);
  return { onClose, onExit };
}

/**
 * The compact mount: a real `<nav>` and a `<main>` content box around the
 * window, with the window portalled into `<main>`. The nav stands in for the
 * bottom bar, which is a sibling of `<main>` in the shell.
 */
function CompactHarness({ initialPath, onClose, onExit }: {
  initialPath?: string;
  onClose: () => void;
  onExit: (path: string) => void;
}) {
  const [host, setHost] = useState<HTMLElement | null>(null);
  return <>
    <nav aria-label="Test navigation"><button type="button">Home</button></nav>
    <main data-testid="content" ref={setHost}>
      <div data-testid="page-host"><p>Page behind</p></div>
    </main>
    {host !== null && <SettingsWindow open initialPath={initialPath} compactHost={host}
      onClose={onClose} onExit={onExit} />}
  </>;
}

function renderCompactWindow(initialPath?: string) {
  setWidth(390);
  const onClose = vi.fn();
  const onExit = vi.fn();
  render(<MemoryRouter initialEntries={["/"]}>
    <CompactHarness initialPath={initialPath} onClose={onClose} onExit={onExit} />
  </MemoryRouter>);
  return { onClose, onExit };
}

describe("settings window", () => {
  it("renders the settings tree inside the app router without nesting a Router", async () => {
    renderWindow();
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeTruthy();
    expect(screen.getByText("Settings root")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Close settings" })).toBeTruthy();
  });

  it("names the dialog from its visible title alone", async () => {
    renderWindow();
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    // A separate aria-label made the same word a second name; the visible
    // heading is the one source, wired through aria-labelledby.
    expect(dialog.hasAttribute("aria-label")).toBe(false);
    const labelledBy = dialog.getAttribute("aria-labelledby");
    expect(labelledBy).toBeTruthy();
    const title = document.getElementById(labelledBy!);
    expect(title?.textContent).toBe("Settings");
    expect(title?.classList.contains("fb-settings-window-title")).toBe(true);
    expect(screen.getAllByRole("heading", { name: "Settings" })).toHaveLength(1);
  });

  it("opens at the requested section, so a menu row lands inside the window", async () => {
    renderWindow("/settings/account");
    expect(await screen.findByRole("dialog", { name: "Settings" })).toBeTruthy();
    // The section renders inside the window's own tree, over its parent.
    expect(screen.getByText("Account page")).toBeTruthy();
    expect(screen.getByText("Settings root")).toBeTruthy();
  });

  it("returns to the settings root from a directly opened section", async () => {
    const { onClose } = renderWindow("/settings/devices");
    expect(await screen.findByText("Devices page")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.queryByText("Devices page")).toBeNull());
    expect(screen.getByText("Settings root")).toBeTruthy();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("follows a settings link inside the window instead of navigating the app", async () => {
    renderWindow();
    fireEvent.click(screen.getByRole("link", { name: "Account link" }));
    // The memory history must notify on push; without v5Compat the window
    // stayed on the root page and the link did nothing.
    await waitFor(() => expect(screen.getByText("Account page")).toBeTruthy());
    expect(screen.getByText("Settings root")).toBeTruthy();
  });

  it("closes when the press lands outside the window", async () => {
    const { onClose } = renderWindow();
    const backdrop = document.querySelector(".fb-settings-backdrop");
    expect(backdrop).toBeTruthy();
    fireEvent.pointerDown(backdrop!);
    fireEvent.pointerUp(backdrop!);
    fireEvent.click(backdrop!);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("closes on Escape", async () => {
    const { onClose } = renderWindow();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("offers exactly one search control at the top and no notification bell", async () => {
    renderWindow();
    await screen.findByRole("dialog", { name: "Settings" });
    expect(screen.getAllByRole("button", { name: "Search settings" })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: /notifications/i })).toBeNull();
    expect(screen.queryByRole("link", { name: /notifications/i })).toBeNull();
  });

  it("opens the search inside the header row instead of a second row", async () => {
    renderWindow();
    await screen.findByRole("dialog", { name: "Settings" });
    const head = document.querySelector(".fb-settings-window-head")!;
    expect(head.querySelector(".fb-settings-window-search")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Search settings" }));
    const field = screen.getByRole("searchbox", { name: "Search settings" });
    // The field takes focus when it opens, inside the header it replaced, so
    // nothing is inserted above the page and nothing moves down.
    expect(document.activeElement).toBe(field);
    expect(head.contains(field)).toBe(true);
    expect(head.querySelector(".fb-settings-window-actions .fb-settings-window-search")).toBeTruthy();
    expect(document.querySelector(".fb-settings-searcharea")).toBeNull();
    // The whole settings catalogue is searchable, not just the current section.
    fireEvent.change(field, { target: { value: "device" } });
    expect(screen.getByRole("status").textContent).toContain("setting");
    // Pick the real result row, not the mock Settings root's own static link.
    const results = within(screen.getByRole("list", { name: "Settings search results" }));
    const devices = results.getByRole("link", { name: /Devices/ });
    fireEvent.click(devices);
    // Picking navigates the window's own history; the app behind never moves,
    // and the field puts itself away.
    await waitFor(() => expect(screen.getByText("Devices page")).toBeTruthy());
    expect(screen.queryByRole("searchbox", { name: "Search settings" })).toBeNull();
    expect(screen.getByRole("dialog", { name: "Settings" })).toBeTruthy();
  });

  it("closes only the search field on Escape, not the window", async () => {
    const { onClose } = renderWindow();
    await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.click(screen.getByRole("button", { name: "Search settings" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("searchbox", { name: "Search settings" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByRole("button", { name: "Search settings" }));
  });

  it("keeps the owner's profile inside the window instead of swapping the page", async () => {
    const { onExit } = renderWindow();
    fireEvent.click(screen.getByRole("link", { name: "Profile link" }));
    expect(await screen.findByText("Profile page")).toBeTruthy();
    expect(screen.getByRole("dialog", { name: "Profile" })).toBeTruthy();
    expect(onExit).not.toHaveBeenCalled();
    // The window title follows the page, so the chrome never says "Settings"
    // while the profile is showing.
    await waitFor(() =>
      expect(document.querySelector(".fb-settings-window-title")?.textContent).toBe("Profile"));
  });

  it("hands a non-settings destination back to the real app", async () => {
    const { onExit } = renderWindow();
    fireEvent.click(screen.getByRole("link", { name: "My reports link" }));
    await waitFor(() => expect(onExit).toHaveBeenCalledWith("/my"));
  });
});

describe("settings window on a phone", () => {
  it("draws the surface inside the page content box, with no fixed backdrop", async () => {
    renderCompactWindow();
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    // Neither react-aria modal container is mounted on compact.
    expect(document.querySelector(".fb-modal-backdrop")).toBeNull();
    expect(document.querySelector(".fb-settings-backdrop")).toBeNull();
    const layer = document.querySelector(".fb-settings-layer");
    expect(layer).toBeTruthy();
    expect(layer!.closest("main")).toBeTruthy();
    expect(layer!.parentElement).toBe(screen.getByTestId("content"));
    expect(document.querySelector(".fb-settings-scrim")).toBeTruthy();
    // It is a dialog, not a modal one: focus is free to reach the bar.
    expect(dialog.getAttribute("aria-modal")).not.toBe("true");
  });

  it("leaves the navigation reachable and announced while the window is open", async () => {
    renderCompactWindow();
    await screen.findByRole("dialog", { name: "Settings" });
    const nav = screen.getByRole("navigation", { name: "Test navigation" });
    // No ariaHideOutside/inert walk from the window touches anything outside it.
    expect(nav.hasAttribute("inert")).toBe(false);
    expect(nav.getAttribute("aria-hidden")).not.toBe("true");
    expect(nav.closest("[inert]")).toBeNull();
  });

  it("closes on a press on the dimmed page area", async () => {
    const { onClose } = renderCompactWindow();
    await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.pointerDown(document.querySelector(".fb-settings-scrim")!);
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("closes on Escape without the modal layer", async () => {
    const { onClose } = renderCompactWindow();
    await screen.findByRole("dialog", { name: "Settings" });
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("starts focus inside the window and gives it back to the opener", async () => {
    setWidth(390);
    function FocusHarness() {
      const [open, setOpen] = useState(false);
      const [host, setHost] = useState<HTMLElement | null>(null);
      return <>
        <button type="button" onClick={() => setOpen(true)}>Open settings</button>
        <nav aria-label="Test navigation"><button type="button">Home</button></nav>
        <main ref={setHost}><p>Page behind</p></main>
        {host !== null && <SettingsWindow open={open} compactHost={host}
          onClose={() => setOpen(false)} onExit={() => {}} />}
      </>;
    }
    render(<MemoryRouter initialEntries={["/"]}><FocusHarness /></MemoryRouter>);
    const opener = screen.getByRole("button", { name: "Open settings" });
    opener.focus();
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Settings" });
    // Dialog carries its own mount focus; nothing outside the window is hidden.
    await waitFor(() => expect(dialog.contains(document.activeElement)).toBe(true));
    fireEvent.click(screen.getByRole("button", { name: "Close settings" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Settings" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(opener));
  });
});
