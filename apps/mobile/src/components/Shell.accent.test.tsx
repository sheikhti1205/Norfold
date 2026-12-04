// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";

const { unreadMock } = vi.hoisted(() => ({ unreadMock: vi.fn() }));

vi.mock("../services/notifications", () => ({ fetchUnreadCount: unreadMock }));
vi.mock("../auth", () => {
  const reader = { id: "accent-reader" };
  return { useAuth: () => ({ user: reader }) };
});

import { Shell } from "./Shell";
import { AppBar } from "./AppBar";

function renderShell(entry = "/") {
  return render(
    <MemoryRouter initialEntries={[entry]}>
      <Routes>
        <Route element={<Shell />}>
          <Route index element={<p>Home screen</p>} />
          <Route path="/my" element={<><AppBar title="My Reports" /><p>My Reports screen</p></>} />
        </Route>
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  unreadMock.mockReset();
  localStorage.clear();
});

describe("Shell accent consumers", () => {
  it("keeps the accent nail on the rail's selected destination", () => {
    unreadMock.mockResolvedValue(0);
    localStorage.setItem("norfold.appearance.v1", JSON.stringify({ navLayout: "rail", navLayoutChosen: true }));
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const home = within(nav).getByRole("link", { name: "Home" });
    expect(home.getAttribute("aria-current")).toBe("page");
    expect(home.className).toContain("fb-nav-link-active");
    expect(home.className).toContain("text-on-primary-container");
    const pill = nav.querySelector(".fb-nav-active-bg");
    expect(pill).toBeTruthy();
    // The rail keeps its accent nail; scoping the phone thumb must not strip it.
    expect(pill!.className).toContain("bg-primary-container");
  });

  it("keeps the bottom bar's selected destination on a surface thumb", () => {
    unreadMock.mockResolvedValue(0);
    localStorage.setItem("norfold.appearance.v1", JSON.stringify({ navLayout: "bottom", navLayoutChosen: true }));
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const home = within(nav).getByRole("link", { name: "Home" });
    expect(home.getAttribute("aria-current")).toBe("page");
    // The active destination is named on a surface thumb, not an accent chip.
    expect(home.className).toContain("fb-nav-link-active");
    expect(home.className).not.toContain("text-on-primary-container");
    const pill = nav.querySelector(".fb-nav-active-bg");
    expect(pill).toBeTruthy();
    expect(pill!.className).not.toContain("bg-primary-container");
    expect(pill!.className).not.toContain("bg-primary");
  });

  it("leaves unselected links on the neutral variant tone", () => {
    unreadMock.mockResolvedValue(0);
    renderShell("/my");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const home = within(nav).getByRole("link", { name: "Home" });
    expect(home.hasAttribute("aria-current")).toBe(false);
    expect(home.className).toContain("text-on-surface-variant");
    expect(home.className).not.toContain("text-on-primary-container");
  });

  it("paints the more-destinations action and the panel's create link with primary tokens", () => {
    unreadMock.mockResolvedValue(0);
    localStorage.setItem("norfold.appearance.v1", JSON.stringify({ navLayout: "bottom", navLayoutChosen: true }));
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const more = within(nav).getByRole("button", { name: "More destinations" });
    expect(more.className).toContain("bg-primary");
    expect(more.className).toContain("text-on-primary");
    fireEvent.click(more);
    const create = within(screen.getByRole("dialog", { name: "More destinations" }))
      .getByRole("link", { name: "Create report" });
    // Create report is the panel's leading accent tile: the leading cell marks
    // the action and the stylesheet paints its tile with the primary pair, so
    // the cell itself no longer carries the utility classes.
    expect(create.className).toContain("fb-nav-panel-cell-create");
    expect(create.querySelector(".fb-nav-panel-tile")).toBeTruthy();
    expect(create.getAttribute("href")).toBe("/report");
  });

  it("keeps the unread badge on the semantic error color", async () => {
    unreadMock.mockResolvedValue(3);
    renderShell("/my");
    const badge = await screen.findByTestId("notifications-unread-badge");
    expect(badge.className).toContain("bg-error");
    expect(badge.className).not.toContain("bg-primary");
  });
});
