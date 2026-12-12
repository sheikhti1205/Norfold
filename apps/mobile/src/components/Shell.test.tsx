// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { createMemoryRouter, Link, MemoryRouter, Route, RouterProvider, Routes, useNavigate } from "react-router";
import { useEffect } from "react";
import { MotionConfig } from "framer-motion";
import { PrimaryNav, Shell } from "./Shell";
import { AppBar } from "./AppBar";
import { TopUtilities } from "./TopUtilities";
import { HoverLabelProvider } from "./HoverLabel";
import { TabTapProvider } from "./TabTap";
import { resetBackInterceptors } from "./backNavigation";
import { closeGlobalSearch, openGlobalSearch, resetGlobalSearch } from "./globalSearch";
import { APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE, loadAppearance } from "../appearance";
import { COMPACT_MAX_PX } from "./responsive";
import { readFileSync } from "node:fs";

vi.mock("../auth", () => ({ useAuth: () => ({ user: { id: "shell-reader" } }) }));
vi.mock("./RoleOfferNotice", () => ({ RoleOfferNotice: () => null }));
// The real window mounts the whole settings screen and its services; the
// interception contract is what these tests own, not presentation.
vi.mock("./SettingsWindow", () => ({
  SettingsWindow: ({ open, initialPath, onClose }: { open: boolean; initialPath?: string; onClose: () => void }) =>
    open ? <div data-testid="settings-window">{initialPath}<button aria-label="Close window" onClick={onClose} /></div> : null,
}));
// R19 T3 owns the shell's mount contract only. The dock itself (store, launcher,
// thread) is another writer's module, so it is mocked down to the two frozen
// props instead of running the real chat runtime inside a navigation test.
vi.mock("./ChatDock", () => ({
  ChatDock: ({ hostOccluded, bottomNavVisible }: { hostOccluded: boolean; bottomNavVisible: boolean }) => (
    <div data-testid="chat-dock" data-occluded={String(hostOccluded)} data-bottom-nav={String(bottomNavVisible)} />
  ),
}));

afterEach(() => { cleanup(); resetBackInterceptors(); document.body.style.overflow = ""; });

function renderShell(entry = "/") {
  function GoBack() {
    const navigate = useNavigate();
    return <button onClick={() => navigate(-1)}>Back</button>;
  }
  return render(
    <HoverLabelProvider>
    <MemoryRouter initialEntries={[entry]}>
      <GoBack />
      <Routes><Route element={<Shell />}>
        <Route index element={<p>Home screen</p>} />
        <Route path="/search" element={<p>Search screen</p>} />
        <Route path="/my" element={<p>My Reports screen</p>} />
        {/* An ordinary route that owns the shared top bar, so the rail's
            outside name can be observed where the app paints it. */}
        <Route path="/brand" element={<><AppBar title="Brand route" utilities={false} /><p>Brand route screen</p></>} />
        <Route path="/brand-back" element={<><AppBar title="Brand back" backTo="/" utilities={false} /><p>Brand back screen</p></>} />
        <Route path="/chats" element={<p>Chats screen</p>} />
        <Route path="/settings" element={<p>Settings screen</p>} />
        <Route path="/profile" element={<p>Profile screen</p>} />
        <Route path="/profile/edit" element={<p>Edit profile screen</p>} />
        <Route path="/u/:username" element={<p>Public profile screen</p>} />
        <Route path="/about" element={<p>About screen</p>} />
        <Route path="/chats/:id" element={<p>Chat thread</p>} />
        <Route path="/connections/:id" element={<p>Legacy chat thread</p>} />
        <Route path="/settings/appearance" element={<p>Appearance screen</p>} />
        <Route path="/recovered" element={<p>Recovered screen</p>} />
        <Route path="/saved" element={<p>Saved screen</p>} />
        <Route path="/reactions" element={<p>Reactions screen</p>} />
        <Route path="/my/:id/edit" element={<p>Edit report screen</p>} />
        <Route path="/notifications" element={<p>Notifications screen</p>} />
        <Route path="/report" element={<p>Report screen</p>} />
        <Route path="/ai-connection" element={<p>AI connection</p>} />
        <Route path="/help" element={<p>Help screen</p>} />
      </Route></Routes>
    </MemoryRouter>
    </HoverLabelProvider>,
  );
}

describe("Shell floating primary navigation", () => {
  it("offers four destinations and a More destinations action", () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }));
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getAllByRole("link").map((t) => t.getAttribute("href"))).toEqual([
      "/", "/my", "/chats", "/settings",
    ]);
    // The create action moved into the disclosure panel, never onto the bar.
    expect(within(nav).queryByRole("link", { name: "Create report" })).toBeNull();
    expect(nav.querySelector(".fb-nav-create")).toBeNull();
    const more = within(nav).getByRole("button", { name: "More destinations" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(more.getAttribute("aria-controls")).toBeTruthy();
    expect(screen.queryByTestId("assistant-entry")).toBeNull();
    expect(screen.queryByRole("button", { name: "Open assistant" })).toBeNull();
    localStorage.clear();
  });

  it("opens an in-app settings link inside the window instead of replacing the page", async () => {
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes><Route element={<Shell />}>
          <Route index element={<Link to="/settings/notifications">Notification preferences</Link>} />
          <Route path="/settings/notifications" element={<p>Notification page</p>} />
        </Route></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(screen.getByRole("link", { name: "Notification preferences" }));
    // The section opens over the current screen, at that exact section.
    expect((await screen.findByTestId("settings-window")).textContent).toBe("/settings/notifications");
    expect(screen.getByRole("link", { name: "Notification preferences" })).toBeTruthy();
    expect(screen.queryByText("Notification page")).toBeNull();
  });

  it("intercepts programmatic push and replace without changing the page behind the window", async () => {
    function Home() {
      const navigate = useNavigate();
      return <><p>Home screen</p>
        <button onClick={() => navigate("/settings/notifications?tab=push")}>Open notifications</button>
        <button onClick={() => navigate("/settings/appearance", { replace: true })}>Open appearance</button>
      </>;
    }
    render(<MemoryRouter initialEntries={["/"]}>
      <Routes><Route element={<Shell />}>
        <Route index element={<Home />} />
        <Route path="/settings/*" element={<p>Settings page (must not render)</p>} />
      </Route></Routes>
    </MemoryRouter>);
    fireEvent.click(screen.getByRole("button", { name: "Open notifications" }));
    expect((await screen.findByTestId("settings-window")).textContent).toContain("/settings/notifications?tab=push");
    fireEvent.click(screen.getByRole("button", { name: "Open appearance" }));
    expect((await screen.findByTestId("settings-window")).textContent).toContain("/settings/appearance");
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(screen.getByText("Home screen")).toBeTruthy();
    expect(screen.queryByText("Settings page (must not render)")).toBeNull();
  });

  it("opens a redirected settings destination in the window and settles on Home", async () => {
    // The app route redirects a retired `/settings...` address to Home with
    // the exact destination as state; Shell opens it and clears the state.
    const router = createMemoryRouter([{ path: "*", element: <Routes>
      <Route element={<Shell />}>
        <Route index element={<p>Home screen</p>} />
      </Route>
    </Routes> }], { initialEntries: [{ pathname: "/", state: { settingsWindowPath: "/settings/help" } }] });
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(screen.getByTestId("settings-window").textContent).toContain("/settings/help"));
    expect(router.state.location.pathname).toBe("/");
    expect(router.state.location.state).toBeNull();
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it("intercepts effect navigation under the app's data-router route tree", async () => {
    function Home() {
      const navigate = useNavigate();
      useEffect(() => { navigate("/settings/help", { replace: true }); }, [navigate]);
      return <p>Home screen</p>;
    }
    const router = createMemoryRouter([{ path: "*", element: <Routes>
      <Route element={<Shell />}>
        <Route index element={<Home />} />
        <Route path="/settings/help" element={<p>Settings page (must not render)</p>} />
      </Route>
    </Routes> }], { initialEntries: ["/"] });
    render(<RouterProvider router={router} />);
    await waitFor(() => expect(screen.getByTestId("settings-window").textContent).toContain("/settings/help"));
    expect(router.state.location.pathname).toBe("/");
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it("opens the phone bottom bar's Settings destination in the window", async () => {
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }));
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes><Route element={<Shell />}>
          <Route index element={<p>Home screen</p>} />
          <Route path="/settings" element={<p>Settings screen</p>} />
        </Route></Routes>
      </MemoryRouter>,
    );
    fireEvent.click(await screen.findByRole("link", { name: "Settings" }));
    expect((await screen.findByTestId("settings-window")).textContent).toBe("/settings");
    expect(screen.queryByText("Settings screen")).toBeNull();
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it.each([
    ["/", "Home"],
    ["/my", "My Reports"],
    ["/chats", "Chats"], ["/settings", "Settings"], ["/profile", "Settings"],
    ["/profile/edit", "Settings"],
    ["/settings/appearance", "Settings"], ["/chats/thread", "Chats"],
  ])("selects only %s's destination with a visible label", (path, label) => {
    renderShell(path);
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const links = within(nav).getAllByRole("link");
    expect(links.filter((link) => link.getAttribute("aria-current") === "page").map((link) => link.getAttribute("aria-label") ?? link.textContent)).toEqual([label]);
    // The selected destination names itself; the bar's always-mounted words are
    // covered by the bottom-bar suite below.
    expect(within(nav).getByRole("link", { name: label }).getAttribute("aria-current")).toBe("page");
  });

  it.each(["/chats/thread", "/connections/thread"])("selects Chats when a thread rail is rendered at %s", (path) => {
    render(<MemoryRouter initialEntries={[path]}><TabTapProvider><PrimaryNav layout="rail" /></TabTapProvider></MemoryRouter>);
    expect(screen.getByRole("link", { name: "Chats" }).getAttribute("aria-current")).toBe("page");
  });
  it("keeps wide thread navigation and canvas, but removes primary nav on compact threads", () => {
    const previous=window.innerWidth;
    try {
      Object.defineProperty(window,"innerWidth",{value:1200,configurable:true});
      const mount=renderShell("/chats/thread");
      expect(screen.getByRole("navigation",{name:"Primary"})).toBeTruthy();
      expect(screen.getByRole("main").className).not.toContain("max-w-[44rem]");
      mount.unmount();Object.defineProperty(window,"innerWidth",{value:393,configurable:true});
      renderShell("/chats/thread");expect(screen.queryByRole("navigation",{name:"Primary"})).toBeNull();
    } finally { Object.defineProperty(window,"innerWidth",{value:previous,configurable:true}); }
  });

  it("tracks URL after navigation and Back rather than a stale local selection", () => {
    renderShell("/my");
    fireEvent.click(screen.getByRole("link", { name: "Chats" }));
    expect(screen.getByRole("link", { name: "Chats" }).getAttribute("aria-current")).toBe("page");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("link", { name: "My Reports" }).getAttribute("aria-current")).toBe("page");
  });

  it("leaves all tabs unselected on a non-destination route while keeping the More control available", () => {
    renderShell("/brand");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).getAllByRole("link").every((link) => !link.hasAttribute("aria-current"))).toBe(true);
    const more = within(nav).getByRole("button", { name: "More destinations" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("does not expose a scrolling-hide action and keeps the primary links named", () => {
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.className).not.toContain("translate-y-full");
    expect(within(nav).getAllByRole("link").map((link) => link.getAttribute("aria-label") ?? link.textContent)).toEqual([
      "Home", "My Reports", "Chats", "Settings",
    ]);
  });

  it.each([320, 360, 393, 420])("retains all four destinations and the More control at %ipx", (width) => {
    const previous = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
    // The bar, not the Chats header: this test measures the four bar words.
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true, topNavInChats: false }));
    try {
      renderShell("/chats");
      const nav = screen.getByRole("navigation", { name: "Primary" });
      expect(within(nav).getAllByRole("link")).toHaveLength(4);
      expect(within(nav).getByRole("button", { name: "More destinations" })).toBeTruthy();
      expect(screen.getByRole("link", { name: "Chats" }).textContent).toBe("Chats");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previous });
    }
  });

  it("hides navigation when the visual viewport is occupied by the keyboard", () => {
    const previous = window.visualViewport;
    const viewport = new EventTarget();
    Object.defineProperty(viewport, "height", { configurable: true, value: window.innerHeight });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    try {
      renderShell();
      expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
      Object.defineProperty(viewport, "height", { configurable: true, value: window.innerHeight - 240 });
      act(() => viewport.dispatchEvent(new Event("resize")));
      expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
      Object.defineProperty(viewport, "height", { configurable: true, value: window.innerHeight });
      act(() => viewport.dispatchEvent(new Event("resize")));
      expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
    } finally {
      cleanup();
      Object.defineProperty(window, "visualViewport", { configurable: true, value: previous });
    }
  });

  it("keeps a visible label and animated selection pill on press (always animated)", () => {
    // Production always animates: no MotionConfig reducedMotion wrapper.
    renderShell();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const home = within(nav).getByRole("link", { name: "Home" });
    fireEvent.pointerDown(home);
    // The selected destination renders the animated active pill + label.
    expect(nav.querySelector(".fb-nav-active-bg")).toBeTruthy();
    expect(nav.querySelector(".fb-nav-label")).toBeTruthy();
    expect(within(nav).getByText("Home")).toBeTruthy();
  });

  it("hides the bottom nav on AI connection and shows no assistant UI", () => {
    renderShell("/ai-connection");
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(screen.queryByTestId("assistant-entry")).toBeNull();
  });

  it.each(["/help", "/posts/example"])('keeps chrome hidden on %s', (path) => {
    renderShell(path);
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
  });

  it("hides the primary navigation on the create report surface", () => {
    const stored = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }));
    renderShell("/report");
    expect(screen.getByText("Report screen")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    // Restore rather than clear: later tests in this file read the stored layout.
    if (stored === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    else localStorage.setItem(APPEARANCE_STORAGE_KEY, stored);
  });

  it("hides the primary navigation on the edit report surface", () => {
    const stored = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }));
    renderShell("/my/123/edit");
    expect(screen.getByText("Edit report screen")).toBeTruthy();
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    if (stored === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    else localStorage.setItem(APPEARANCE_STORAGE_KEY, stored);
  });

  it("keeps the primary navigation on the My Reports list", () => {
    const stored = localStorage.getItem(APPEARANCE_STORAGE_KEY);
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }));
    renderShell("/my");
    expect(screen.getByText("My Reports screen")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
    if (stored === null) localStorage.removeItem(APPEARANCE_STORAGE_KEY);
    else localStorage.setItem(APPEARANCE_STORAGE_KEY, stored);
  });

  it("removes nav during fullscreen and restores it on exit", () => {
    renderShell();
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.body });
    try {
      act(() => document.dispatchEvent(new Event("fullscreenchange")));
      expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    } finally {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
      act(() => document.dispatchEvent(new Event("fullscreenchange")));
    }
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });
});

describe("Shell bottom bar more destinations", () => {
  function storeLayout(navLayout: "bottom" | "rail") {
    // This suite owns the bar itself. Pin the Chats header off so a bar test
    // that follows a Chats link keeps measuring the capsule, not the header the
    // separate preference would put there.
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout, navLayoutChosen: true, topNavInChats: false }),
    );
  }

  function renderBottomShell(entry = "/") {
    storeLayout("bottom");
    return renderShell(entry);
  }

  function panelFor(control: HTMLElement) {
    const id = control.getAttribute("aria-controls");
    expect(id).toBeTruthy();
    return document.getElementById(id!)!;
  }

  afterEach(() => { localStorage.clear(); });

  it("keeps the closed panel hidden, inert and free of duplicated bar destinations", () => {
    renderBottomShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const more = within(nav).getByRole("button", { name: "More destinations" });
    expect(more.getAttribute("aria-expanded")).toBe("false");
    const panel = panelFor(more);
    expect(panel.getAttribute("aria-hidden")).toBe("true");
    expect(panel.hasAttribute("inert")).toBe(true);
    // ...and it is not a dialog while closed. The shell's typing guard and
    // HoverLabel treat any mounted `[role="dialog"]` as an open layer, so a
    // permanently mounted closed panel must not claim that role.
    expect(panel.getAttribute("role")).toBeNull();
    // The hidden panel is not exposed to assistive technology...
    expect(within(panel).queryAllByRole("link")).toHaveLength(0);
    // ...and its own list never repeats a destination the bar carries.
    const panelHrefs = Array.from(panel.querySelectorAll("a")).map((link) => link.getAttribute("href"));
    for (const barHref of ["/", "/my", "/chats", "/settings"]) {
      expect(panelHrefs).not.toContain(barHref);
    }
    expect(new Set(panelHrefs).size).toBe(panelHrefs.length);
  });

  it("lists exactly the destinations the bar omits plus Create report when open", () => {
    renderBottomShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const more = within(nav).getByRole("button", { name: "More destinations" });
    fireEvent.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    const panel = screen.getByRole("dialog", { name: "More destinations" });
    expect(panel.getAttribute("aria-hidden")).toBeNull();
    expect(panel.hasAttribute("inert")).toBe(false);
    const links = within(panel).getAllByRole("link");
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/report", "/insights", "/notifications", "/search?scope=people", "/reactions", "/saved", "/recovered",
    ]);
    expect(links.slice(1).map((link) => link.textContent?.trim())).toEqual([
      "Insights", "Activity", "People", "Liked / Disliked", "Saved", "Recovered",
    ]);
    for (const barHref of ["/", "/my", "/chats", "/settings"]) {
      expect(links.map((link) => link.getAttribute("href"))).not.toContain(barHref);
    }
  });

  it("shows no visible panel heading and uses the More control as its close", () => {
    renderBottomShell("/");
    const more = screen.getByRole("button", { name: "More destinations" });
    fireEvent.click(more);
    const panel = screen.getByRole("dialog", { name: "More destinations" });
    // The visible heading was rejected; the name is nonvisual now.
    expect(within(panel).queryByText("More destinations")).toBeNull();
    expect(panel.querySelector(".fb-nav-panel-title")).toBeNull();
    // The panel carries destinations only: the More control itself is the X.
    expect(panel.querySelector(".fb-nav-panel-head")).toBeNull();
    expect(within(panel).queryByRole("button")).toBeNull();
    expect(screen.getByRole("button", { name: "Close destinations" })).toBe(more);
  });

  it("keeps every cell mounted, with their resting paint owned by CSS", () => {
    renderBottomShell("/");
    const more = screen.getByRole("button", { name: "More destinations" });
    const panel = panelFor(more);
    expect(panel.getAttribute("data-open")).toBe("false");
    const cells = Array.from(panel.querySelectorAll<HTMLElement>(".fb-nav-panel-cell"));
    // Create report plus the six destinations the bar omits.
    expect(cells).toHaveLength(7);
    // An interrupted entrance must not be able to freeze a cell at zero: the
    // resting opacity/offset are CSS state, never inline values.
    for (const cell of cells) {
      expect(cell.style.opacity).toBe("");
      expect(cell.style.transform).toBe("");
    }
  });

  it("marks the current route inside the open panel", () => {
    renderBottomShell("/saved");
    const more = screen.getByRole("button", { name: "More destinations" });
    fireEvent.click(more);
    const saved = within(screen.getByRole("dialog", { name: "More destinations" }))
      .getByRole("link", { name: "Saved" });
    expect(saved.getAttribute("aria-current")).toBe("page");
    expect(saved.className).toContain("fb-nav-panel-cell-current");
  });

  it("closes on Escape and returns focus to the More control", () => {
    renderBottomShell("/");
    const more = screen.getByRole("button", { name: "More destinations" });
    fireEvent.click(more);
    // Opening moves focus into the panel's first destination; the More control
    // itself is the close affordance now.
    const panel = screen.getByRole("dialog", { name: "More destinations" });
    expect(document.activeElement).toBe(within(panel).getByRole("link", { name: "Create report" }));
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "More destinations" })).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(more);
  });

  it("closes from the More control and from the scrim, returning focus to it", () => {
    renderBottomShell("/");
    const more = screen.getByRole("button", { name: "More destinations" });
    fireEvent.click(more);
    fireEvent.click(screen.getByRole("button", { name: "Close destinations" }));
    expect(screen.queryByRole("dialog", { name: "More destinations" })).toBeNull();
    expect(document.activeElement).toBe(more);

    // The outside-press layer paints nothing (the page stays at normal
    // brightness), is not a tab stop and closes on press.
    fireEvent.click(more);
    const scrim = document.querySelector(".fb-nav-scrim")!;
    expect(scrim.getAttribute("aria-hidden")).toBe("true");
    fireEvent.click(scrim);
    expect(screen.queryByRole("dialog", { name: "More destinations" })).toBeNull();
    expect(document.activeElement).toBe(more);
  });

  it("closes after choosing a panel destination and follows it", () => {
    renderBottomShell("/");
    const more = screen.getByRole("button", { name: "More destinations" });
    fireEvent.click(more);
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "More destinations" }))
        .getByRole("link", { name: "Saved" }),
    );
    expect(screen.queryByRole("dialog", { name: "More destinations" })).toBeNull();
    expect(more.getAttribute("aria-expanded")).toBe("false");
    expect(screen.getByText("Saved screen")).toBeTruthy();
  });

  it("closes the panel when only the query changes", async () => {
    storeLayout("bottom");
    // The move comes from the page, not from a panel cell (which closes the
    // panel on click anyway), so this pins the route effect itself.
    function SearchPage() {
      const navigate = useNavigate();
      return <><p>Search screen</p>
        <button onClick={() => navigate("/search?scope=people")}>Scope people</button>
      </>;
    }
    render(
      <HoverLabelProvider>
        <MemoryRouter initialEntries={["/search"]}>
          <Routes><Route element={<Shell />}>
            <Route path="/search" element={<SearchPage />} />
          </Route></Routes>
        </MemoryRouter>
      </HoverLabelProvider>,
    );
    const more = screen.getByRole("button", { name: "More destinations" });
    fireEvent.click(more);
    expect(screen.getByRole("dialog", { name: "More destinations" })).toBeTruthy();
    // People keeps this pathname and changes only `?scope=people`; the panel
    // must not outlive a query-only move even though the path is unchanged.
    fireEvent.click(screen.getByRole("button", { name: "Scope people" }));
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "More destinations" })).toBeNull(),
    );
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });

  it("keeps one selection indicator node for the whole bottom capsule", () => {
    renderBottomShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const pill = nav.querySelector(".fb-nav-pill")!;
    const indicators = Array.from(pill.children)
      .filter((node) => node.classList.contains("fb-nav-active-bg"));
    expect(indicators).toHaveLength(1);
    // It is the capsule's child, not mounted inside the selected link.
    expect(nav.querySelector(".fb-nav-link .fb-nav-active-bg")).toBeNull();

    // Every word stays mounted; only the selected one is exposed to AT.
    const labels = Array.from(pill.querySelectorAll<HTMLElement>(".fb-nav-label"));
    expect(labels.map((node) => node.textContent)).toEqual([
      "Home", "My Reports", "Chats", "Settings",
    ]);
    expect(
      labels.filter((node) => node.getAttribute("aria-hidden") !== "true")
        .map((node) => node.textContent),
    ).toEqual(["Home"]);

    // Moving the selection reuses that one node instead of replacing it.
    fireEvent.click(within(nav).getByRole("link", { name: "Chats" }));
    expect(screen.getByRole("link", { name: "Chats" }).getAttribute("aria-current")).toBe("page");
    expect(screen.getByRole("navigation", { name: "Primary" })
      .querySelector(".fb-nav-pill > .fb-nav-active-bg")).toBe(indicators[0]);
  });

  it("leaves the rail's own destinations unchanged", () => {
    const previous = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 800 });
    storeLayout("rail");
    try {
      renderShell("/my");
      const nav = screen.getByRole("navigation", { name: "Primary" });
      expect(nav.getAttribute("data-layout")).toBe("rail");
      expect(within(nav).getAllByRole("link").map((link) => link.getAttribute("href"))).toEqual([
        "/", "/my", "/chats", "/insights",
        "/notifications", "/search?scope=people", "/reactions", "/saved", "/recovered",
      ]);
      expect(within(nav).queryByRole("button", { name: "More destinations" })).toBeNull();
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previous });
    }
  });
});

describe("Shell P1 viewport (screenshots 08/11/12)", () => {
  function renderShellAt(entry: string) {
    return render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes><Route element={<Shell />}>
          <Route index element={<p>Home screen</p>} />
          <Route path="/search" element={<p>Search screen</p>} />
          <Route path="/help" element={<p>Assistant screen</p>} />
          <Route path="/my" element={<p>My reports</p>} />
          <Route path="/chats/:id" element={<p>Chat thread</p>} />
          <Route path="/ai-connection" element={<p>AI connection</p>} />
        </Route></Routes>
      </MemoryRouter>,
    );
  }

  it("owns one app viewport with no phantom bottom padding on /help", () => {
    renderShellAt("/help");
    // Full-screen Assistant takes the whole viewport: no tab bar, no tab pad.
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    const viewport = document.querySelector(".fb-app-viewport");
    expect(viewport).toBeTruthy();
    const main = screen.getByRole("main");
    expect(main.className).not.toMatch(/pb-20/);
    expect(main.className).toMatch(/min-h-0/);
    expect(main.className).toMatch(/flex-1/);
    // Route stage: the positioning context for popLayout-exited routes, so
    // exiting/entering route wrappers share one stage instead of stacking.
    expect(main.className).toMatch(/relative/);
    // /help owns its own scroller below a static header, so the cutout inset
    // belongs to that edge, never to <main> as well.
    expect(main.className).not.toContain("fb-route-scroller");
  });

  it("keeps <main> out of the scroller branch on a full-height route", () => {
    renderShellAt("/my");
    const main = screen.getByRole("main");
    // /my's list is its own scroller and shrinks to fit, so main never scrolls:
    // a cutout padding here would be a strip that never fills.
    expect(main.className).toContain("overflow-hidden");
    expect(main.className).not.toContain("fb-route-scroller");
  });

  it("puts the cutout inset on <main> only while <main> is the scroller", () => {
    renderShellAt("/ai-connection");
    const main = screen.getByRole("main");
    expect(main.className).toContain("overflow-y-auto");
    expect(main.className).toContain("fb-route-scroller");
    // The viewport keeps the bottom inset; the top one moved into the scroller.
    const viewport = document.querySelector(".fb-app-viewport") as HTMLElement | null;
    expect(viewport?.className).not.toContain("fb-route-scroller");
  });

  it("floats the bottom bar and marks the viewport for scroller clearance", () => {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true }),
    );
    renderShellAt("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const viewport = document.querySelector(".fb-app-viewport");
    expect(nav.getAttribute("data-layout")).toBe("bottom");
    expect(nav.getAttribute("data-floating")).toBe("true");
    // The bar is an overlay: the viewport carries the marker the stylesheet
    // uses to add each scroller's end clearance, so a route's last row never
    // rests under the capsule.
    expect(viewport?.getAttribute("data-bottom-nav")).toBe("true");
  });

  it("floats the bar over a wide chat thread instead of an in-flow strip", () => {
    // Wide enough that a thread keeps the bar. The bar floats and the page
    // reserves the capsule's band inside its own box (index.css), so the
    // composer and panes stay reachable without a full-width footer under them.
    const previousWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { configurable: true, value: 1200 });
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({ ...DEFAULT_APPEARANCE, navLayout: "bottom", navLayoutChosen: true, topNavInChats: false }),
    );
    try {
      renderShellAt("/chats/c1");
      const nav = screen.getByRole("navigation", { name: "Primary" });
      expect(nav.getAttribute("data-floating")).toBe("true");
      expect(document.querySelector(".fb-app-viewport")?.getAttribute("data-bottom-nav")).toBe("true");
    } finally {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: previousWidth });
    }
  });
});

describe("Shell nav hide/show with focusability (Wave A)", () => {
  function renderShellWithDetail(entry: string) {
    function GoDetail() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/posts/p1")}>open detail</button>;
    }
    function GoHome() {
      const navigate = useNavigate();
      return <button onClick={() => navigate("/")}>go home</button>;
    }
    return render(
      <MemoryRouter initialEntries={[entry]}>
        <Routes><Route element={<Shell />}>
          <Route index element={<p>Home screen<GoDetail /></p>} />
          <Route path="/posts/:id" element={<p>Detail screen<GoHome /></p>} />
          <Route path="/help" element={<p>Help screen<GoHome /></p>} />
        </Route></Routes>
      </MemoryRouter>,
    );
  }

  it("detail route shows content with no focusable nav chrome", async () => {
    renderShellWithDetail("/posts/p1");
    expect(screen.getByText(/Detail screen/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull());
    // Hidden nav unmounts: no tab stops or labelled links leak.
    expect(document.querySelector(".fb-nav-slot")).toBeNull();
    expect(screen.queryByRole("link", { name: "Create report" })).toBeNull();
    expect(screen.queryByRole("button", { name: "More destinations" })).toBeNull();
  });

  it("navigating detail → home restores the nav without losing content", async () => {
    renderShellWithDetail("/posts/p1");
    fireEvent.click(screen.getByRole("button", { name: "go home" }));
    // Navigation is immediate: new content renders at once...
    expect(screen.getByText(/Home screen/)).toBeTruthy();
    // ...and the nav returns to the tab order. The untouched Automatic default
    // resolves to the rail at jsdom width, so prove a rail destination is back
    // and focusable rather than looking for the bar-only More disclosure.
    const nav = await screen.findByRole("navigation", { name: "Primary" });
    const home = within(nav).getByRole("link", { name: "Home" });
    expect(home.getAttribute("href")).toBe("/");
    home.focus();
    expect(document.activeElement).toBe(home);
  });

  it("navigating home → detail swaps content immediately and the nav exits", async () => {
    renderShellWithDetail("/");
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "open detail" }));
    // Motion only accompanies navigation: the new screen is there at once.
    expect(screen.getByText(/Detail screen/)).toBeTruthy();
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull());
  });

  it("labels still appear under forced reduced motion", () => {
    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={["/"]}>
          <Routes><Route element={<Shell />}>
            <Route index element={<p>Home screen</p>} />
          </Route></Routes>
        </MemoryRouter>
      </MotionConfig>,
    );
    // The pill may snap, but the selected label must still render.
    expect(screen.getByText("Home")).toBeTruthy();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });
});

describe("Shell adaptive navigation", () => {
  const initialWidth = window.innerWidth;

  function storeNavLayout(navLayout: "auto" | "top" | "bottom" | "rail", topNavInChats = false) {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_APPEARANCE,
        navLayout,
        navLayoutChosen: true,
        topNavInChats,
        topNavInChatsChosen: true,
      }),
    );
  }

  function setWidth(width: number) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  }

  /** A controllable `matchMedia`, so the width gate is exercised the way production uses it. */
  function stubMatchMedia(initialWide: boolean) {
    let matches = initialWide;
    const listeners = new Set<() => void>();
    const query = {
      get matches() {
        return matches;
      },
      media: "",
      onchange: null,
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
      addListener: (listener: () => void) => listeners.add(listener),
      removeListener: (listener: () => void) => listeners.delete(listener),
      dispatchEvent: () => true,
    } as unknown as MediaQueryList;
    vi.stubGlobal("matchMedia", vi.fn(() => query));
    return (wide: boolean) => {
      matches = wide;
      for (const listener of listeners) listener();
    };
  }

  function navLayouts(): string[] {
    return screen
      .queryAllByRole("navigation", { name: "Primary" })
      .map((nav) => nav.getAttribute("data-layout") ?? "unknown");
  }

  /**
   * jsdom has no `IntersectionObserver`. The shell creates exactly one, for the
   * route's inline drawer control, so the test holds its callback and drives
   * the trigger in and out of the viewport by hand.
   */
  class CapturingObserver {
    static created: CapturingObserver[] = [];
    readonly callback: IntersectionObserverCallback;
    readonly options?: IntersectionObserverInit;
    readonly targets: Element[] = [];
    disconnected = false;
    constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
      this.callback = callback;
      this.options = options;
      CapturingObserver.created.push(this);
    }
    observe(target: Element) { this.targets.push(target); }
    unobserve() {}
    disconnect() { this.disconnected = true; }
  }

  function intersection(isIntersecting: boolean): IntersectionObserverEntry[] {
    return [{ isIntersecting } as IntersectionObserverEntry];
  }

  afterEach(() => {
    localStorage.clear();
    vi.unstubAllGlobals();
    CapturingObserver.created = [];
    Object.defineProperty(window, "innerWidth", { configurable: true, value: initialWidth });
  });

  it("gives both profile routes the wide canvas without moving their scroller", () => {
    setWidth(1200);
    storeNavLayout("rail");
    for (const entry of ["/profile", "/u/owner"]) {
      const view = renderShell(entry);
      const main = screen.getByRole("main");
      expect(main.getAttribute("data-canvas")).toBe("wide");
      expect(main.className).not.toContain("max-w-[44rem]");
      // Only the column changed. These routes still scroll in <main>; their
      // sticky header depends on the route scroller.
      expect(main.className).toContain("overflow-y-auto");
      expect(main.className).toContain("fb-route-scroller");
      view.unmount();
    }
  });

  it("keeps the readable column on the editable profile and the prose routes", () => {
    setWidth(1200);
    storeNavLayout("rail");
    for (const entry of ["/profile/edit", "/about"]) {
      const view = renderShell(entry);
      const main = screen.getByRole("main");
      expect(main.getAttribute("data-canvas")).toBe("readable");
      expect(main.className).toContain("max-w-[44rem]");
      // The shell card must not zero the inline margin: `mx-auto` is what
      // centres the readable measure inside it.
      expect(main.className).toContain("mx-auto");
      view.unmount();
    }
  });

  it("paints the page ground only while the inline rail is actually rendered", () => {
    setWidth(1200);
    storeNavLayout("rail");
    const tokens = (node: Element | null): string[] => (node ? Array.from(node.classList) : []);

    // `/help` hides the navigation (HIDE_NAV), so no rail, anchor or shell
    // gutter exists. The page must keep the pre-Option-B surface instead of
    // showing the container tone with no card and no gutter around it.
    const hidden = renderShell("/help");
    const hiddenViewport = document.querySelector(".fb-app-viewport");
    expect(tokens(hiddenViewport)).not.toContain("bg-surface-container");
    expect(tokens(hiddenViewport)).toContain("bg-surface");
    hidden.unmount();

    // A nav-showing route keeps the tone the cards sit on.
    const shown = renderShell("/about");
    const shownViewport = document.querySelector(".fb-app-viewport");
    expect(tokens(shownViewport)).toContain("bg-surface-container");
    expect(tokens(shownViewport)).not.toContain("bg-surface");
    shown.unmount();
  });

  it("first wide navigation choice closes setup, updates the one nav and preserves keyboard focus", async () => {
    localStorage.clear(); setWidth(1200); stubMatchMedia(true);
    renderShell("/");
    const choice = screen.getByRole("radio", { name: "Side" });
    choice.focus(); fireEvent.click(choice);
    expect(screen.queryByRole("dialog", { name: "Choose your navigation" })).toBeNull();
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.getAttribute("data-layout")).toBe("rail");
    await waitFor(() => expect(document.activeElement).toBe(within(nav).getByRole("link", { name: "Home" })));
  });

  it.each([320, 500, COMPACT_MAX_PX - 1])(
    "keeps a chosen rail on %ipx as a temporary drawer, not an always-open column",
    (width) => {
      setWidth(width);
      storeNavLayout("rail");
      renderShell("/");
      // Nothing navigational is painted until the reader asks for it.
      expect(navLayouts()).toEqual([]);
      expect(document.querySelector(".fb-nav-rail")).toBeNull();
      expect(document.querySelector(".fb-nav-slot")).toBeNull();
      expect(screen.getByRole("button", { name: "Open navigation" })).toBeTruthy();
    },
  );

  it("opens a chosen rail as a modal drawer and closes it when a destination is followed", async () => {
    setWidth(390);
    storeNavLayout("rail");
    renderShell("/");
    const trigger = screen.getByRole("button", { name: "Open navigation" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(trigger);
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    expect(within(drawer).getByRole("button", { name: "Close navigation" })).toBeTruthy();
    expect(within(drawer).getByRole("link", { name: "My Reports" })).toBeTruthy();
    fireEvent.click(within(drawer).getByRole("link", { name: "My Reports" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
    expect(screen.getByText("My Reports screen")).toBeTruthy();
  });

  it("closes the phone drawer on Escape without changing the route", async () => {
    setWidth(390);
    storeNavLayout("rail");
    renderShell("/");
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(screen.getByRole("dialog", { name: "Navigation" })).toBeTruthy();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it("returns focus to the inline top-bar trigger when the drawer closes", async () => {
    setWidth(390);
    stubMatchMedia(false);
    storeNavLayout("rail");
    renderShell("/brand");
    const trigger = within(screen.getByTestId("app-bar")).getByRole("button", { name: "Open navigation" });
    trigger.focus();
    fireEvent.click(trigger);
    expect(screen.getByRole("dialog", { name: "Navigation" })).toBeTruthy();
    // Opening moves focus to the panel's Close control.
    expect(document.activeElement).not.toBe(trigger);
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
    expect(document.activeElement).toBe(trigger);
  });

  it("pins the fallback once the route's inline control scrolls away", async () => {
    setWidth(390);
    stubMatchMedia(false);
    storeNavLayout("rail");
    vi.stubGlobal("IntersectionObserver", CapturingObserver);
    // jsdom does not run Vite's CSS import, so the shipped cascade is injected
    // and the fallback's visibility is read from the real rules.
    const style = document.createElement("style");
    style.textContent = readFileSync("src/components/Shell.nav.css", "utf8");
    document.head.appendChild(style);
    try {
      renderShell("/brand");

      const inline = within(screen.getByTestId("app-bar")).getByRole("button", { name: "Open navigation" });
      const fallback = document.querySelector<HTMLButtonElement>(".fb-nav-drawer-trigger")!;
      await waitFor(() => expect(CapturingObserver.created).toHaveLength(1));
      const observer = CapturingObserver.created[0]!;
      // The route's own control is what scrolls, and the viewport is the root.
      expect(observer.targets).toEqual([inline]);
      expect(observer.options).toMatchObject({ root: null, threshold: 0 });

      // At the top the bar's control is visible, so the fixed fallback yields.
      expect(fallback.getAttribute("data-inline-mounted")).toBe("true");
      expect(fallback.hasAttribute("data-pinned")).toBe(false);
      expect(getComputedStyle(fallback).display).toBe("none");

      act(() => observer.callback(intersection(false), observer as unknown as IntersectionObserver));
      expect(fallback.getAttribute("data-pinned")).toBe("true");
      expect(getComputedStyle(fallback).display).toBe("inline-flex");
      // The pinned control is the app tile, not a hamburger glyph in a disc.
      expect(fallback.querySelector("img")).toBeTruthy();
      expect(fallback.querySelector("svg")).toBeNull();

      act(() => observer.callback(intersection(true), observer as unknown as IntersectionObserver));
      expect(fallback.hasAttribute("data-pinned")).toBe(false);
      expect(getComputedStyle(fallback).display).toBe("none");
    } finally {
      style.remove();
    }
  });

  it("closes the pinned drawer back to the control the reader can see", async () => {
    setWidth(390);
    stubMatchMedia(false);
    storeNavLayout("rail");
    vi.stubGlobal("IntersectionObserver", CapturingObserver);
    renderShell("/brand");

    const inline = within(screen.getByTestId("app-bar")).getByRole("button", { name: "Open navigation" });
    const fallback = document.querySelector<HTMLButtonElement>(".fb-nav-drawer-trigger")!;
    await waitFor(() => expect(CapturingObserver.created).toHaveLength(1));
    const observer = CapturingObserver.created[0]!;
    act(() => observer.callback(intersection(false), observer as unknown as IntersectionObserver));
    expect(fallback.getAttribute("data-pinned")).toBe("true");

    fireEvent.click(fallback);
    expect(screen.getByRole("dialog", { name: "Navigation" })).toBeTruthy();
    // Both nodes carry the one drawer state even though only one is on screen.
    expect(fallback.getAttribute("aria-expanded")).toBe("true");
    expect(inline.getAttribute("aria-expanded")).toBe("true");

    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
    // Focus returns to the pinned fallback, not the off-screen inline control
    // (focusing that one would scroll the page back to the top).
    expect(document.activeElement).toBe(fallback);
  });

  it("keeps the bottom-left fallback on a surface with no top bar", () => {
    setWidth(390);
    stubMatchMedia(false);
    storeNavLayout("rail");
    vi.stubGlobal("IntersectionObserver", CapturingObserver);
    renderShell("/");
    const fallback = document.querySelector<HTMLButtonElement>(".fb-nav-drawer-trigger")!;
    // No route bar mounted a control, so the shell neither hides nor pins it:
    // the original bottom-left placement is the whole navigation here.
    expect(fallback.hasAttribute("data-inline-mounted")).toBe(false);
    expect(fallback.hasAttribute("data-pinned")).toBe(false);
    expect(CapturingObserver.created).toHaveLength(0);
  });

  it("renders the stored rail at the breakpoint", () => {
    setWidth(COMPACT_MAX_PX);
    storeNavLayout("rail");
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.getAttribute("data-layout")).toBe("rail");
    expect(document.querySelector(".fb-nav-slot")).toBeNull();
  });

  it("renders the stored bottom bar at the breakpoint", () => {
    setWidth(COMPACT_MAX_PX);
    storeNavLayout("bottom");
    renderShell("/");
    expect(navLayouts()).toEqual(["bottom"]);
  });

  it("renders the stored top header above <main> with its words visible", () => {
    setWidth(800);
    storeNavLayout("top");
    renderShell("/my");
    expect(navLayouts()).toEqual(["top"]);
    const nav = screen.getByRole("navigation", { name: "Primary" });
    // One canonical nav, not a second tree beside the route header.
    expect(screen.getAllByRole("navigation", { name: "Primary" })).toHaveLength(1);
    const main = screen.getByRole("main");
    expect(nav.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(document.querySelector(".fb-app-viewport")?.getAttribute("data-nav-top")).toBe("true");
    // The header names every destination, so the current one is a word, not a
    // tooltip and not a second hidden label.
    const links = Array.from(nav.querySelectorAll<HTMLAnchorElement>(".fb-nav-top-links a"));
    expect(links.map((link) => link.getAttribute("href"))).toEqual(["/", "/my", "/chats", "/settings"]);
    expect(links.map((link) => link.textContent)).toEqual(["Home", "My Reports", "Chats", "Settings"]);
    expect(links[2]?.getAttribute("aria-current")).toBeNull();
    expect(links[1]?.getAttribute("aria-current")).toBe("page");
  });

  it("keeps Automatic on the side rail in wide Chats and elsewhere", () => {
    setWidth(1200);
    storeNavLayout("auto");
    stubMatchMedia(true);

    const chats = renderShell("/chats");
    expect(navLayouts()).toEqual(["rail"]);
    chats.unmount();
    const thread = renderShell("/chats/c1");
    expect(navLayouts()).toEqual(["rail"]);
    thread.unmount();

    const other = renderShell("/my");
    expect(navLayouts()).toEqual(["rail"]);
    other.unmount();
  });

  it("keeps a compact active thread conversation-only under Automatic", () => {
    setWidth(800);
    storeNavLayout("auto");
    stubMatchMedia(false);
    // The thread is below the medium breakpoint, where the page owns all of the
    // conversation chrome and the app-level header would be a second one.
    const thread = renderShell("/chats/c1");
    expect(navLayouts()).toEqual([]);
    expect(document.querySelector(".fb-app-viewport")?.getAttribute("data-nav-top")).toBeNull();
    thread.unmount();
    // The chat list starts on the bottom bar, the default since 2026-12-12.
    const chats = renderShell("/chats");
    expect(navLayouts()).toEqual(["bottom"]);
    chats.unmount();
  });

  it("gives the compact chat list the top header once the switch is on", () => {
    setWidth(800);
    storeNavLayout("auto", true);
    stubMatchMedia(false);
    renderShell("/chats");
    expect(navLayouts()).toEqual(["top"]);
  });

  it("classifies the trailing-slash chat list as the list, so its header stays", () => {
    // The shell and the nav resolver share one classifier. A trailing slash is
    // still the chat list, never a thread: below the medium breakpoint it must
    // keep the app-level header instead of falling into the thread band.
    setWidth(800);
    storeNavLayout("auto", true);
    stubMatchMedia(false);
    renderShell("/chats/");
    expect(navLayouts()).toEqual(["top"]);
    expect(document.querySelector(".fb-app-viewport")?.getAttribute("data-nav-top")).toBe("true");
  });

  it("follows a width change without a reload", async () => {
    setWidth(COMPACT_MAX_PX);
    const setWide = stubMatchMedia(false);
    storeNavLayout("auto");
    renderShell("/");
    expect(navLayouts()).toEqual(["bottom"]);

    act(() => setWide(true));
    await waitFor(() => expect(navLayouts()).toEqual(["rail"]));

    act(() => setWide(false));
    await waitFor(() => expect(navLayouts()).toEqual(["bottom"]));
  });

  it("flips rail↔bottom atomically: one nav, in its own flex context, from the first commit", () => {
    setWidth(800);
    storeNavLayout("auto");
    const setWide = stubMatchMedia(true);
    renderShell("/");
    expect(navLayouts()).toEqual(["rail"]);

    // Rail → bottom (rotation, or leaving a wide window). An exiting rail in
    // the new column container would paint a 104×320px column above <main>.
    act(() => setWide(false));
    expect(navLayouts()).toEqual(["bottom"]);
    expect(document.querySelector(".fb-nav-rail")).toBeNull();
    let main = screen.getByRole("main");
    let nav = screen.getByRole("navigation", { name: "Primary" });
    expect(main.parentElement?.className).toContain("flex-col");
    // In a column the bar is after <main>, so <main> owns the full width.
    expect(
      main.compareDocumentPosition(nav) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(main.className).toContain("flex-1");

    // Bottom → rail. An exiting bar in the new row container would be a
    // ~300px max-content sibling and squeeze <main> for 150ms.
    act(() => setWide(true));
    expect(navLayouts()).toEqual(["rail"]);
    expect(document.querySelector(".fb-nav-slot")).toBeNull();
    main = screen.getByRole("main");
    nav = screen.getByRole("navigation", { name: "Primary" });
    expect(main.parentElement?.className).toContain("flex-row");
    expect(main.className).toContain("min-w-0");
    expect(
      nav.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("drops the Chats header in the same commit as the bar when the route leaves Chats", () => {
    setWidth(800);
    storeNavLayout("bottom", true);
    renderShell("/my");
    expect(navLayouts()).toEqual(["bottom"]);

    fireEvent.click(screen.getByRole("link", { name: "Chats" }));
    expect(navLayouts()).toEqual(["top"]);

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(navLayouts()).toEqual(["bottom"]);
    // An exiting header would leave two "My Reports" links in the tree and sit
    // in the column container above <main>.
    expect(document.querySelector(".fb-nav-top")).toBeNull();
  });

  it("keeps the rail mounted while the keyboard is open, and hides only the bar", () => {
    setWidth(800);
    storeNavLayout("rail");
    const previous = window.visualViewport;
    const viewport = new EventTarget();
    Object.defineProperty(viewport, "height", {
      configurable: true,
      value: window.innerHeight,
    });
    Object.defineProperty(window, "visualViewport", { configurable: true, value: viewport });
    try {
      renderShell("/");
      expect(navLayouts()).toEqual(["rail"]);
      Object.defineProperty(viewport, "height", {
        configurable: true,
        value: window.innerHeight - 240,
      });
      act(() => viewport.dispatchEvent(new Event("resize")));
      // The rail is beside the content, so the keyboard cannot cover it and
      // hiding it would only widen <main> by 6.5rem and back.
      expect(navLayouts()).toEqual(["rail"]);
    } finally {
      cleanup();
      Object.defineProperty(window, "visualViewport", { configurable: true, value: previous });
    }
  });

  it("hands focus to the same destination when the layout flips", () => {
    setWidth(800);
    storeNavLayout("auto");
    const setWide = stubMatchMedia(true);
    renderShell("/");
    const before = within(screen.getByRole("navigation", { name: "Primary" })).getByRole(
      "link",
      { name: "Chats" },
    );
    before.focus();
    expect(document.activeElement).toBe(before);

    act(() => setWide(false));
    const after = within(screen.getByRole("navigation", { name: "Primary" })).getByRole(
      "link",
      { name: "Chats" },
    );
    // The old node unmounted; focus must not be left on <body>.
    expect(after).not.toBe(before);
    expect(document.activeElement).toBe(after);
    expect((document.activeElement as HTMLElement).getAttribute("href")).toBe("/chats");
  });

  // The in-flow rail names its secondary destinations in place, so the matching
  // row carries selection itself. `/search` is a deep link to the search
  // surface and selects nothing because the header owns the one search control.
  it.each<[string, string | null]>([
    ["/search", null],
    ["/search?scope=people", "/search?scope=people"],
    ["/saved", "/saved"],
    ["/recovered", "/recovered"],
    ["/reactions", "/reactions"],
    ["/notifications", "/notifications"],
  ])("selects the rail destination for %s", (path, selectedHref) => {
    setWidth(800);
    storeNavLayout("rail");
    renderShell(path);
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(
      within(nav)
        .getAllByRole("link")
        .filter((link) => link.getAttribute("aria-current") === "page")
        .map((link) => link.getAttribute("href")),
    ).toEqual(selectedHref === null ? [] : [selectedHref]);
  });

  it("keeps four primary destinations and lists the rest in place", () => {
    setWidth(800);
    storeNavLayout("rail");
    renderShell("/my");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const links = within(nav).getAllByRole("link");
    // Top-to-bottom DOM order is also the visual and keyboard order. Four
    // primary destinations, then the five secondary rows the in-flow column
    // has room to name, with no More disclosure between them.
    expect(links.map((link) => link.getAttribute("href"))).toEqual([
      "/", "/my", "/chats", "/insights",
      "/notifications", "/search?scope=people", "/reactions", "/saved", "/recovered",
    ]);
    expect(
      links.map((link) => link.getAttribute("aria-label") ?? link.textContent?.trim()),
    ).toEqual([
      "Home", "My Reports", "Chats", "Insights",
      "Activity", "People", "Liked / Disliked", "Saved", "Recovered",
    ]);
    expect(within(nav).queryByRole("button", { name: "More" })).toBeNull();
    // The header owns the one persistent search and notification control; the
    // rail does not paint a second copy of either as a button.
    expect(within(nav).queryByRole("button", { name: "Search" })).toBeNull();
    expect(within(nav).queryByRole("button", { name: "Notifications" })).toBeNull();
    const account = within(nav).getByRole("button", { name: /^Account/ });
    expect(account.getAttribute("aria-expanded")).toBe("false");
    expect(account.hasAttribute("aria-current")).toBe(false);
    // One identity control in the footer: no sibling settings glyph (R1).
    const pin = within(nav).getByRole("button", { name: "Expand navigation" });
    expect([...nav.querySelectorAll("a, button")]).toEqual([
      pin, links[0], links[1], links[2], links[3], links[4], links[5], links[6], links[7], links[8], account,
    ]);
    expect(
      links
        .filter((link) => link.getAttribute("aria-current") === "page")
        .map((link) => link.textContent?.trim()),
    ).toEqual(["My Reports"]);
    // Same selected-pill treatment as the bar.
    expect(nav.querySelector(".fb-nav-active-bg")).toBeTruthy();
    expect(nav.querySelector(".fb-nav-label")).toBeTruthy();
    // The pin control is the app mark itself: one
    // brand button holding the wordmark, with no separate pin glyph beside it.
    const brand = nav.querySelector(".fb-nav-brand");
    expect(brand?.querySelector(".fb-nav-wordmark")?.textContent).toBe("Norfold");
    expect(nav.querySelector(".fb-nav-pin")).toBeNull();
  });

  it("lists every secondary destination in the wide rail with no More disclosure", () => {
    setWidth(1280);
    storeNavLayout("rail");
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    // There is room for the full list, so the three-dot disclosure is gone.
    expect(within(nav).queryByRole("button", { name: "More" })).toBeNull();
    const secondary = within(nav).getAllByRole("link").slice(4);
    expect(secondary.map((link) => link.getAttribute("href"))).toEqual([
      "/notifications", "/search?scope=people", "/reactions", "/saved", "/recovered",
    ]);
    for (const name of ["Activity", "People", "Liked / Disliked", "Saved", "Recovered"]) {
      expect(within(nav).getByRole("link", { name })).toBeTruthy();
    }
    // The divider is decorative and sits between the two groups.
    const divider = nav.querySelector(".fb-nav-rail-divider")!;
    expect(divider.getAttribute("role")).toBe("presentation");
    expect(divider.getAttribute("aria-hidden")).toBe("true");
    const list = nav.querySelector(".fb-nav-rail-list")!;
    const children = Array.from(list.children);
    const dividerIndex = children.indexOf(divider);
    expect(children[dividerIndex - 1]).toBe(within(nav).getByRole("link", { name: "Insights" }));
    expect(children[dividerIndex + 1]).toBe(within(nav).getByRole("link", { name: "Activity" }));
    // The five rows are ordinary destinations, not menu actions.
    fireEvent.click(within(nav).getByRole("link", { name: "Saved" }));
    expect(screen.getByText("Saved screen")).toBeTruthy();
  });

  it("leaves search and notifications to the one header utility, not the rail", () => {
    setWidth(800);
    render(
      <HoverLabelProvider>
        <MemoryRouter initialEntries={["/"]}>
          <TabTapProvider>
            <TopUtilities liveBadge={false} />
            <PrimaryNav layout="rail" />
          </TabTapProvider>
        </MemoryRouter>
      </HoverLabelProvider>,
    );
    // The header's utilities are the one persistent access to both actions.
    const utilities = screen.getByRole("navigation", { name: "App utilities" });
    expect(within(utilities).getByRole("button", { name: "Search" })).toBeTruthy();
    expect(within(utilities).getByRole("button", { name: "Notifications" })).toBeTruthy();
    // The rail repeats neither control; Activity is a destination link, not the
    // header's notification disclosure.
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(within(nav).queryByRole("button", { name: "Search" })).toBeNull();
    expect(within(nav).queryByRole("button", { name: "Notifications" })).toBeNull();
  });

  it("pins the rail into a labelled panel and remembers the choice", () => {
    setWidth(800);
    storeNavLayout("rail");
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.getAttribute("data-pinned")).toBe("false");
    fireEvent.click(within(nav).getByRole("button", { name: "Expand navigation" }));
    const pinned = screen.getByRole("navigation", { name: "Primary" });
    expect(pinned.getAttribute("data-pinned")).toBe("true");
    expect(loadAppearance().railPinned).toBe(true);
    // Every row is named in place, secondary destinations included, and the pin
    // now collapses it again.
    for (const label of ["Home", "My Reports", "Chats", "Insights", "Saved"]) {
      expect(within(pinned).getByText(label)).toBeTruthy();
    }
    fireEvent.click(within(pinned).getByRole("button", { name: "Collapse navigation" }));
    expect(screen.getByRole("navigation", { name: "Primary" }).getAttribute("data-pinned")).toBe("false");
    expect(loadAppearance().railPinned).toBe(false);
  });

  it("keeps the More menu in the phone drawer and follows a named destination", async () => {
    setWidth(390);
    storeNavLayout("rail");
    renderShell("/");
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    // The temporary drawer is narrower than the screen, so the disclosure stays.
    fireEvent.click(within(drawer).getByRole("button", { name: "More" }));
    const menu = await screen.findByRole("menu", { name: "More" });
    expect(
      within(menu).getAllByRole("menuitem").map((item) => item.textContent?.trim()),
    ).toEqual(["Activity", "People", "Liked / Disliked", "Saved", "Recovered"]);
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Saved" }));
    await waitFor(() => expect(screen.getByText("Saved screen")).toBeTruthy());
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Navigation" })).toBeNull());
    await waitFor(() => expect(screen.queryByRole("menu", { name: "More" })).toBeNull());
  });

  it("opens Recovered from the rail as its own page, not the settings window", async () => {
    setWidth(1280);
    storeNavLayout("rail");
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    fireEvent.click(within(nav).getByRole("link", { name: "Recovered" }));
    await waitFor(() => expect(screen.getByText("Recovered screen")).toBeTruthy());
    // Recovered is a peer of Saved and Reactions now: a real page swap, with
    // no settings window opened over the route.
    expect(screen.queryByTestId("settings-window")).toBeNull();
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });

  it("names a rail destination on pointer dwell without widening the column", () => {
    vi.useFakeTimers();
    try {
      setWidth(800);
      storeNavLayout("rail");
      renderShell("/");
      const nav = screen.getByRole("navigation", { name: "Primary" });
      expect(nav.getAttribute("data-pinned")).toBe("false");
      const link = within(nav).getByRole("link", { name: "My Reports" });
      fireEvent.pointerEnter(link, { pointerType: "mouse" });
      // Nothing appears on the way in; the dwell is the notification timing.
      expect(document.querySelector(".fb-hover-label")).toBeNull();
      act(() => { vi.advanceTimersByTime(180); });
      const label = document.querySelector(".fb-hover-label");
      expect(label?.textContent).toBe("My Reports");
      // The pill is a visual duplicate of the row's accessible name, never a
      // second announcement.
      expect(label?.getAttribute("aria-hidden")).toBe("true");
      fireEvent.pointerLeave(link, { pointerType: "mouse" });
      expect(document.querySelector(".fb-hover-label")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes layout space beside the content instead of overlaying it", () => {
    setWidth(800);
    storeNavLayout("rail");
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const main = screen.getByRole("main");
    expect(nav.className).not.toMatch(/fixed|absolute/);
    // The rail's shell-owned anchor box is the rail's flex item: it owns the
    // card's gutters and full height rather than a route header.
    const anchor = nav.parentElement;
    expect(anchor?.className).toContain("fb-rail-anchor");
    expect(anchor?.parentElement?.className).toContain("flex-row");
    expect(anchor?.nextElementSibling).toBe(main);
    expect(main.getAttribute("data-canvas")).toBe("wide");
    // Rail first, content after it: the DOM order matches the visual order.
    expect(
      nav.compareDocumentPosition(main) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(main.className).toContain("min-w-0");
    expect(main.className).toContain("flex-1");
  });

  it("sizes the pinned rail from the stored column, not an inline width", () => {
    setWidth(800);
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_APPEARANCE, navLayout: "rail", navLayoutChosen: true, railPinned: true, railWidth: 208,
      }),
    );
    renderShell("/");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.getAttribute("data-pinned")).toBe("true");
    // One CSS owner: the stored width is the column's width. An inline width on
    // the rail would paint the stored width inside the column and cover the
    // gutter to <main>.
    expect(document.documentElement.style.getPropertyValue("--fb-rail-w")).toBe("208px");
    expect(nav.style.width).toBe("");
    expect(nav.getAttribute("style") ?? "").not.toMatch(/width/);
    // The drag/keyboard handle still reports the stored column width.
    const grip = screen.getByRole("separator", { name: "Resize navigation" });
    expect(grip.getAttribute("aria-valuenow")).toBe("208");
    expect(grip.getAttribute("aria-valuetext")).toBe("208 pixels");
  });

  it.each([320, 500])("honours a chosen bottom bar on a phone instead of forcing a rail", (width) => {
    setWidth(width);
    storeNavLayout("bottom");
    renderShell("/");
    expect(navLayouts()).toEqual(expect.arrayContaining(["bottom"]));
    expect(screen.queryByRole("button", { name: "Open navigation" })).toBeNull();
  });

  it("paints no app name outside the rail column", () => {
    setWidth(800);
    stubMatchMedia(true);
    storeNavLayout("rail");
    renderShell("/brand");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    const anchor = document.querySelector(".fb-rail-anchor");
    expect(anchor).not.toBeNull();
    // The collapsed rail shows only its mark; the wordmark exists once, inside
    // the rail panel, and never in a strip beside the column.
    expect(document.querySelector(".fb-nav-outside-brand")).toBeNull();
    const wordmarks = document.querySelectorAll(".fb-nav-wordmark");
    expect(wordmarks).toHaveLength(1);
    expect(nav.contains(wordmarks.item(0))).toBe(true);
    expect(anchor!.querySelector(".fb-nav-rail")).toBe(nav);
    // The route still owns its one top row, and that row carries no copy.
    const bar = screen.getByTestId("app-bar");
    expect(bar.textContent).not.toContain("Norfold");
    expect(within(bar).getByRole("heading", { name: "Brand route" })).toBeTruthy();
  });

  it("keeps the same rail wordmark node through a route change", () => {
    // 900px keeps the rail on a chat thread too (`showNav` needs the medium
    // breakpoint there), so the chat state is observable without a drawer.
    setWidth(900);
    stubMatchMedia(true);
    storeNavLayout("rail");
    render(
      <HoverLabelProvider>
        <MemoryRouter initialEntries={["/"]}>
          <Routes><Route element={<Shell />}>
            <Route index element={<Link to="/brand">Open brand route</Link>} />
            <Route path="/brand" element={<><AppBar title="Brand route" utilities={false} /><Link to="/chats/c-1">Open thread</Link></>} />
            {/* A matched chat route keeps the shell layout mounted, so the
                wordmark's node identity can be observed across both screens. */}
            <Route path="/chats/:id" element={<p>Chat thread</p>} />
          </Route></Routes>
        </MemoryRouter>
      </HoverLabelProvider>,
    );
    const wordmark = document.querySelector(".fb-nav-wordmark");
    expect(wordmark?.textContent).toBe("Norfold");
    fireEvent.click(screen.getByRole("link", { name: "Open brand route" }));
    // The rail is shell-owned, so navigation cannot move, remount or duplicate
    // its wordmark.
    expect(document.querySelector(".fb-nav-wordmark")).toBe(wordmark);
    expect(document.querySelectorAll(".fb-nav-wordmark")).toHaveLength(1);
    fireEvent.click(screen.getByRole("link", { name: "Open thread" }));
    expect(document.querySelector(".fb-nav-wordmark")).toBe(wordmark);
    expect(document.querySelectorAll(".fb-nav-wordmark")).toHaveLength(1);
  });

  it("renders no outside name without an in-flow rail", () => {
    setWidth(800);
    stubMatchMedia(true);
    storeNavLayout("bottom");
    renderShell("/");
    expect(document.querySelector(".fb-nav-outside-brand")).toBeNull();
  });

  it("never duplicates the name in a phone drawer", () => {
    setWidth(390);
    stubMatchMedia(false);
    storeNavLayout("rail");
    renderShell("/brand");
    expect(document.querySelector(".fb-nav-outside-brand")).toBeNull();
    const appBar = screen.getByTestId("app-bar");
    const trigger = within(appBar).getByRole("button", { name: "Open navigation" });
    // The route's own bar now carries the control as its first child.
    expect(appBar.firstElementChild).toBe(trigger);
    fireEvent.click(trigger);
    const drawer = screen.getByRole("dialog", { name: "Navigation" });
    // The drawer's own head names the app; the shell anchor stays empty.
    expect(within(drawer).getByText("Norfold")).toBeTruthy();
    expect(document.querySelector(".fb-nav-outside-brand")).toBeNull();
    expect(screen.getByTestId("app-bar").textContent).not.toContain("Norfold");
  });

  it("hides the rail on chrome-free routes", () => {
    setWidth(800);
    storeNavLayout("rail");
    renderShell("/help");
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
  });

  it("hides the rail during fullscreen and restores it on exit", () => {
    setWidth(800);
    storeNavLayout("rail");
    renderShell("/");
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.body });
    try {
      act(() => document.dispatchEvent(new Event("fullscreenchange")));
      expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    } finally {
      Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
      act(() => document.dispatchEvent(new Event("fullscreenchange")));
    }
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });

  it("keeps every rail label under forced reduced motion", () => {
    setWidth(800);
    storeNavLayout("rail");
    render(
      <MotionConfig reducedMotion="always">
        <MemoryRouter initialEntries={["/"]}>
          <Routes><Route element={<Shell />}>
            <Route index element={<p>Home screen</p>} />
          </Route></Routes>
        </MemoryRouter>
      </MotionConfig>,
    );
    const nav = screen.getByRole("navigation", { name: "Primary" });
    expect(nav.getAttribute("data-layout")).toBe("rail");
    for (const label of ["Home", "My Reports", "Chats"]) {
      expect(within(nav).getByText(label)).toBeTruthy();
    }
    // The footer is one identity control, so there is no Settings label to keep.
    expect(within(nav).getByRole("button", { name: /^Account/ })).toBeTruthy();
  });

  it("pins the rail's geometry with computed styles, not source text", () => {
    // The stylesheet is injected into the test document so `getComputedStyle`
    // runs the real cascade: a later rule that overrode the width, the column
    // direction or the flex basis would change these values. (In the app,
    // Vite loads the same file; jsdom does not import CSS on its own.)
    const style = document.createElement("style");
    style.textContent = readFileSync("src/components/Shell.nav.css", "utf8");
    document.head.appendChild(style);
    try {
      setWidth(800);
      storeNavLayout("rail");
      renderShell("/");
      const nav = screen.getByRole("navigation", { name: "Primary" });
      const rail = getComputedStyle(nav);
      expect(rail.display).toBe("flex");
      expect(rail.flexDirection).toBe("column");
      expect(rail.flexGrow).toBe("0");
      expect(rail.flexShrink).toBe("0");
      // Collapsed rail width lives in a token (plus the cutout term every rail
      // width now carries) so the hover expansion can compute the exact
      // negative margin that keeps <main> from reflowing.
      expect(rail.width).toBe("calc(var(--fb-rail-collapsed) + var(--fb-rail-cutout))");
      expect(rail.getPropertyValue("--fb-rail-collapsed").trim()).toBe("64px");
      expect(rail.getPropertyValue("--fb-rail-expanded").trim()).toBe("196px");
      // The head keeps the app mark at every width. Collapsed, only the mark
      // shows; the wordmark is hidden in place, never painted outside the rail.
      const collapsedWordmark = nav.querySelector(".fb-nav-wordmark");
      const collapsedMark = nav.querySelector(".fb-nav-brand-mark");
      expect(collapsedWordmark).toBeTruthy();
      expect(collapsedMark).toBeTruthy();
      expect(getComputedStyle(collapsedWordmark as HTMLElement).display).toBe("none");
      expect(getComputedStyle(collapsedMark as HTMLElement).display).not.toBe("none");
      // The head centre is the head's own geometry: 8px rail padding plus half
      // of the 48px head, declared once.
      expect(rail.getPropertyValue("--fb-rail-head-center").trim()).toBe("32px");
      // Positioned only so the resize handle can anchor to the rail's inner
      // edge. It stays an in-flow flex column (never fixed/absolute), which is
      // what keeps it from covering the content.
      expect(rail.position).toBe("relative");
      const item = getComputedStyle(
        within(nav).getByRole("link", { name: "My Reports" }),
      );
      // Every destination keeps the 48px target floor; a short window
      // scrolls the list rather than shrinking the rows.
      expect(item.minHeight).toBe("48px");
      expect(item.flexDirection).toBe("column");
      // The secondary destinations are ordinary rows too: same 48px target
      // floor and the same stacked icon-over-label geometry as their siblings.
      const secondary = within(nav).getByRole("link", { name: "Saved" });
      const secondaryStyle = getComputedStyle(secondary);
      expect(secondaryStyle.minHeight).toBe("48px");
      expect(secondaryStyle.flexDirection).toBe("column");
      expect(secondary.querySelector(".fb-nav-label")?.className).toContain("sr-only");
      // The divider is a hairline, never a control or a tab stop.
      const divider = nav.querySelector(".fb-nav-rail-divider") as HTMLElement;
      expect(divider).toBeTruthy();
      expect(getComputedStyle(divider).height).toBe("1px");
      expect(divider.getAttribute("role")).toBe("presentation");
      expect(divider.getAttribute("aria-hidden")).toBe("true");
      // Pinned, the same head names the app beside the mark.
      fireEvent.click(within(nav).getByRole("button", { name: "Expand navigation" }));
      const pinned = screen.getByRole("navigation", { name: "Primary" });
      expect(getComputedStyle(pinned.querySelector(".fb-nav-wordmark") as HTMLElement).display).not.toBe("none");
      expect(getComputedStyle(pinned.querySelector(".fb-nav-brand-mark") as HTMLElement).display).not.toBe("none");
      // The label is already in the expanded panel; it is not left sr-only.
      expect(
        within(pinned)
          .getByRole("link", { name: "Saved" })
          .querySelector(".fb-nav-label")
          ?.className,
      ).not.toContain("sr-only");
    } finally {
      style.remove();
    }
  });

  it("keeps the bar live while the compact settings window is open, and toggles it from Settings", async () => {
    setWidth(390);
    storeNavLayout("bottom");
    // Notifications has no route-owned scroller (its content grows past the
    // viewport), so <main> itself scrolls: the lock below is observable as a
    // change from the route's resting scroller class.
    renderShell("/notifications");
    const main = screen.getByRole("main");
    expect(main.className).toContain("overflow-y-auto");
    const nav = screen.getByRole("navigation", { name: "Primary" });
    fireEvent.click(within(nav).getByRole("link", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("settings-window")).toBeTruthy());

    // The bar is a sibling of the inert host, so it is neither hidden to
    // assistive technology nor removed from pointer/keyboard reach.
    expect(nav.hasAttribute("inert")).toBe(false);
    expect(nav.getAttribute("aria-hidden")).not.toBe("true");
    expect(nav.closest("[inert]")).toBeNull();

    // Only the routed page host is inert, and its scroll is locked on <main>.
    const host = main.firstElementChild as HTMLElement;
    expect(host.hasAttribute("inert")).toBe(true);
    expect(host.getAttribute("aria-hidden")).toBe("true");
    expect(main.className).toContain("overflow-hidden");
    // The viewport carries the state the stylesheet uses to lift the floating
    // bar above the card's scrim and to keep the card clear of the capsule.
    const viewport = main.closest(".fb-app-viewport") as HTMLElement;
    expect(viewport.getAttribute("data-settings-open")).toBe("true");

    // The bar's Settings entry toggles: it closes instead of remounting a fresh
    // window under the reader.
    fireEvent.click(within(nav).getByRole("link", { name: "Settings" }));
    await waitFor(() => expect(screen.queryByTestId("settings-window")).toBeNull());
    expect(host.hasAttribute("inert")).toBe(false);
    expect(main.className).toContain("overflow-y-auto");
    expect(viewport.hasAttribute("data-settings-open")).toBe(false);
    expect(screen.getByText("Notifications screen")).toBeTruthy();
  });

  it("closes the compact window when a bar destination moves the app location", async () => {
    setWidth(390);
    storeNavLayout("bottom");
    renderShell("/");
    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("settings-window")).toBeTruthy());

    const nav = screen.getByRole("navigation", { name: "Primary" });
    fireEvent.click(within(nav).getByRole("link", { name: "Chats" }));
    await waitFor(() => expect(screen.queryByTestId("settings-window")).toBeNull());
    expect(screen.getByText("Chats screen")).toBeTruthy();
  });

  it("keeps the chosen-rail navigation control usable over the compact settings card", async () => {
    setWidth(390);
    stubMatchMedia(false);
    storeNavLayout("rail");
    render(
      <HoverLabelProvider>
      <MemoryRouter initialEntries={["/"]}>
        <Routes><Route element={<Shell />}>
          <Route index element={<Link to="/settings/notifications">Open notification settings</Link>} />
        </Route></Routes>
      </MemoryRouter>
      </HoverLabelProvider>,
    );
    fireEvent.click(screen.getByRole("link", { name: "Open notification settings" }));
    await waitFor(() => expect(screen.getByTestId("settings-window")).toBeTruthy());

    // In this layout the floating trigger is the whole navigation, so it must
    // stay above the page card and replace it with the drawer.
    const trigger = screen.getByRole("button", { name: "Open navigation" });
    expect(trigger.getAttribute("data-settings-open")).toBe("true");
    fireEvent.click(trigger);
    await waitFor(() => expect(screen.queryByTestId("settings-window")).toBeNull());
    expect(screen.getByRole("dialog", { name: "Navigation" })).toBeTruthy();
  });
});

describe("Shell chat dock host (R19 T3)", () => {
  const initialWidth = window.innerWidth;
  const bottomInset = "calc(66px + env(safe-area-inset-bottom) + 8px)";
  const restingInset = "max(12px, env(safe-area-inset-bottom))";

  function setWidth(width: number) {
    Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  }

  function storeNavLayout(navLayout: "auto" | "top" | "bottom" | "rail", topNavInChats = false) {
    localStorage.setItem(
      APPEARANCE_STORAGE_KEY,
      JSON.stringify({
        ...DEFAULT_APPEARANCE,
        navLayout,
        navLayoutChosen: true,
        topNavInChats,
        topNavInChatsChosen: true,
      }),
    );
  }

  function viewportInset() {
    return document.querySelector<HTMLElement>(".fb-app-viewport")!.style.getPropertyValue("--fb-chat-dock-bottom");
  }

  function dockState() {
    const dock = screen.getByTestId("chat-dock");
    return {
      dock,
      occluded: dock.getAttribute("data-occluded"),
      bottomNav: dock.getAttribute("data-bottom-nav"),
    };
  }

  afterEach(() => {
    localStorage.clear();
    act(() => resetGlobalSearch());
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
    Object.defineProperty(window, "innerWidth", { configurable: true, value: initialWidth });
  });

  it("mounts one host beside <main> and publishes the bottom-bar inset", () => {
    setWidth(1200);
    storeNavLayout("bottom");
    renderShell("/");
    const viewport = document.querySelector<HTMLElement>(".fb-app-viewport");
    expect(viewportInset()).toBe(bottomInset);
    const { dock, occluded, bottomNav } = dockState();
    expect(screen.getAllByTestId("chat-dock")).toHaveLength(1);
    expect(occluded).toBe("false");
    expect(bottomNav).toBe("true");
    // A shell sibling of the routed page, never part of it.
    expect(dock.parentElement).toBe(viewport);
    expect(screen.getByRole("main").contains(dock)).toBe(false);
    expect(
      screen.getByRole("main").compareDocumentPosition(dock) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("uses the resting inset when a rail is painted instead of the bar", () => {
    setWidth(800);
    storeNavLayout("rail");
    renderShell("/");
    expect(screen.getByRole("navigation", { name: "Primary" }).getAttribute("data-layout")).toBe("rail");
    expect(viewportInset()).toBe(restingInset);
    expect(dockState().bottomNav).toBe("false");
  });

  it("reports no bottom bar and keeps the host on a chrome-free route", () => {
    setWidth(393);
    storeNavLayout("bottom");
    renderShell("/help");
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    expect(viewportInset()).toBe(restingInset);
    expect(dockState().bottomNav).toBe("false");
  });

  it("occludes the host while the settings window is open, and only then", async () => {
    setWidth(1200);
    storeNavLayout("bottom");
    renderShell("/");
    expect(dockState().occluded).toBe("false");
    fireEvent.click(screen.getByRole("link", { name: "Settings" }));
    expect(dockState().occluded).toBe("true");
    // DOM order matches the z-order scale: the dock, then the window above it.
    const dock = screen.getByTestId("chat-dock");
    const settings = await screen.findByTestId("settings-window");
    expect(dock.compareDocumentPosition(settings) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Close window" }));
    expect(dockState().occluded).toBe("false");
    expect(screen.getByText("Home screen")).toBeTruthy();
  });

  it("occludes the host while global search is open", () => {
    storeNavLayout("bottom");
    renderShell("/");
    expect(dockState().occluded).toBe("false");
    act(() => openGlobalSearch(document.body));
    expect(dockState().occluded).toBe("true");
    act(() => closeGlobalSearch());
    expect(dockState().occluded).toBe("false");
  });

  it("occludes the host while the phone navigation drawer is open", () => {
    setWidth(390);
    storeNavLayout("rail");
    renderShell("/");
    expect(dockState().occluded).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Open navigation" }));
    expect(dockState().occluded).toBe("true");
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Navigation" })).getByRole("button", { name: "Close navigation" }),
    );
    expect(dockState().occluded).toBe("false");
  });

  it("takes its fullscreen signal from the shell's one probe", () => {
    storeNavLayout("bottom");
    renderShell("/");
    expect(dockState().occluded).toBe("false");
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: document.body });
    act(() => document.dispatchEvent(new Event("fullscreenchange")));
    // One probe, one event: the nav and the dock agree in the same commit.
    expect(dockState().occluded).toBe("true");
    expect(screen.queryByRole("navigation", { name: "Primary" })).toBeNull();
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: null });
    act(() => document.dispatchEvent(new Event("fullscreenchange")));
    expect(dockState().occluded).toBe("false");
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });

  it("stays visible when the host leaves fullscreenElement undefined", () => {
    // A webview or a test document need not implement the Fullscreen API, so
    // the property can be undefined rather than null. Only a truthy element is
    // fullscreen, exactly as the nav's old probe read it; undefined must not
    // hide the nav or occlude the dock.
    Object.defineProperty(document, "fullscreenElement", { configurable: true, value: undefined });
    storeNavLayout("bottom");
    renderShell("/");
    expect(dockState().occluded).toBe("false");
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
    act(() => document.dispatchEvent(new Event("fullscreenchange")));
    expect(dockState().occluded).toBe("false");
    expect(screen.getByRole("navigation", { name: "Primary" })).toBeTruthy();
  });

  it("leaves the one host mounted across a chat route so a draft is not discarded", () => {
    setWidth(393);
    storeNavLayout("bottom");
    render(
      <MemoryRouter initialEntries={["/"]}>
        <Routes><Route element={<Shell />}>
          <Route index element={<Link to="/chats/c-1">Open thread</Link>} />
          <Route path="/chats/:id" element={<><p>Chat thread</p><Link to="/">Back to home</Link></>} />
        </Route></Routes>
      </MemoryRouter>,
    );
    const first = screen.getByTestId("chat-dock");
    fireEvent.click(screen.getByRole("link", { name: "Open thread" }));
    // Route eligibility belongs to the dock; the shell never unmounts it.
    expect(screen.getByTestId("chat-dock")).toBe(first);
    expect(screen.queryAllByTestId("chat-dock")).toHaveLength(1);
    fireEvent.click(screen.getByRole("link", { name: "Back to home" }));
    expect(screen.getByTestId("chat-dock")).toBe(first);
  });
});
