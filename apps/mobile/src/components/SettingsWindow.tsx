import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Button, Dialog, Heading, Modal, ModalOverlay } from "react-aria-components";
import {
  UNSAFE_createMemoryHistory,
  UNSAFE_LocationContext,
  UNSAFE_NavigationContext,
  UNSAFE_RouteContext,
  Route,
  Routes,
  useLocation,
} from "react-router";
import { Search, ArrowLeft, X } from "lucide-react";
import { Capacitor } from "@capacitor/core";
import { useAuth } from "../auth";
import { Settings } from "../screens/Settings";
import { Profile } from "../screens/Profile";
import { ProfileEdit } from "../screens/ProfileEdit";
import { settingsRouteElements } from "../screens/settingsRoutes";
import { SettingsRow } from "./settings";
import { SettingsWindowHost, SettingsWindowQuery, SettingsWindowTitle } from "./settingsWindowHost";
import { OverlayStackBridge } from "./overlayFoundation";
import { RouterDepthProvider } from "./routerHistory";
import { useViewportWidth, widthBand } from "./responsive";
import { searchSettings } from "../services/settingsIndex";
import { useHoverLabel } from "./HoverLabel";
import "./SettingsWindow.css";

/**
 * Settings as a floating window, not a page swap.
 *
 * The Settings row opens the settings surface over the app, and a press
 * outside it closes the window. The surface is the real settings tree - the
 * one settingsRoutes list - so a section cannot exist in the window and be
 * missing at its old URL, or the reverse.
 *
 * The window owns the ONE settings search: a single icon in its top bar that
 * expands into a field in the same row, beside the title, with results dropping
 * below it. The field never adds a second row or pushes the page down. The tree
 * carries no second search field, and settings carries no notification bell.
 *
 * The window keeps its own memory history. Opening it from a row never changes
 * the app's URL, so closing puts the reader back exactly where they were
 * without replaying navigation, and a section visit inside the window leaves no
 * settings URL behind. A historical `/settings...` address is redirected to
 * Home and opens this same tree at that destination, so a bookmark still lands
 * on the section it names. The owner's profile is part of this surface: the
 * settings identity header and any `/profile` link open it inside the window,
 * so nobody is thrown back to a separate page. Any other destination is handed
 * back to the real router, which closes the window on the way.
 *
 * React Router 8 refuses a `<Router>` inside another `<Router>`, so this uses
 * the same history and context values a MemoryRouter would provide, minus the
 * nesting invariant. The route context is reset to the window's root so the
 * app's current matches do not become the window's parent path. This is the
 * router's own escape hatch (`UNSAFE_` contexts) and keeps every settings
 * page's `useNavigate`, `Link` and `useParams` pointed at the window instead of
 * the page behind it.
 *
 * Width decides the container, not the content. On a desktop viewport the
 * window is the modal it has always been: a portal over the app with the page
 * behind it inert. On a phone the same surface is a non-modal card drawn inside
 * the page's content box, with a dimmed gutter around it, because the primary
 * navigation is a sibling of that box and must stay visible and usable while
 * settings is open. The desktop modal path inerts and focuses from
 * `document.body` (react-aria's `useModalOverlay`); on compact the window inerts
 * only the page host and leaves the bar reachable by pointer, keyboard and
 * assistive technology.
 */
export function SettingsWindow({ open, initialPath = "/settings", onClose, onExit, compactHost, returnFocus }: {
  open: boolean;
  /** Section to open at, e.g. `/settings/notifications` from the account menu. */
  initialPath?: string;
  onClose: () => void;
  /** Navigate the real app after leaving the window for a non-settings route. */
  onExit: (path: string) => void;
  /**
   * The `<main>` content box compact draws inside. The window is portalled
   * there so `inset: 0` is the page area and the bottom bar stays its sibling.
   */
  compactHost?: HTMLElement | null;
  /** The control to return focus to when the compact window closes. */
  returnFocus?: HTMLElement | null;
}) {
  // Mounted only while open, so every open starts at the requested section and
  // the memory history (and its listener) belongs to exactly one showing of the
  // window. Keyed by the entry path: opening another row while the window is
  // already open starts that section rather than inheriting the old stack.
  if (!open) return null;
  return <SettingsWindowSurface key={initialPath} initialPath={initialPath} onClose={onClose} onExit={onExit}
    compactHost={compactHost ?? null} returnFocus={returnFocus ?? null} />;
}

function SettingsWindowSurface({ initialPath, onClose, onExit, compactHost, returnFocus }: {
  initialPath: string;
  onClose: () => void;
  onExit: (path: string) => void;
  compactHost: HTMLElement | null;
  returnFocus: HTMLElement | null;
}) {
  const historyRef = useRef<ReturnType<typeof UNSAFE_createMemoryHistory> | null>(null);
  if (historyRef.current === null) {
    // `v5Compat` is what makes push/replace notify the listener. With it off,
    // the window painted once and never followed a settings link or redirect.
    const initialEntries = initialPath === "/settings" ? [initialPath] : ["/settings", initialPath];
    historyRef.current = UNSAFE_createMemoryHistory({ initialEntries, v5Compat: true });
  }
  const history = historyRef.current;
  const [state, setState] = useState(() => ({ action: history.action, location: history.location }));
  const { hoverLabel } = useHoverLabel();
  useLayoutEffect(() => history.listen(setState), [history]);

  const goBack = useCallback(() => {
    // Android Back walks the window's own sections first; at its root there is
    // nothing left to walk, so the window closes.
    if (history.index > 0) history.go(-1);
    else onClose();
  }, [history, onClose]);

  const navigation = useMemo(() => ({
    basename: "/",
    navigator: history,
    static: false,
    useTransitions: undefined,
    future: {},
  }), [history]);
  const location = useMemo(
    () => ({ location: state.location, navigationType: state.action }),
    [state],
  );
  const route = useMemo(() => ({ outlet: null, matches: [], isDataRoute: false }), []);
  const depth = useCallback(() => history.index, [history]);

  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  // The window chrome carries the ONE visible page title. A hosted page reports
  // its own title here (the same string it would have shown as its H1), so the
  // window never says "Settings" while the reader is inside Notifications, and
  // the page never paints a second giant heading underneath it.
  const [pageTitle, setPageTitle] = useState<string | null>(null);
  const atSettingsRoot = state.location.pathname.replace(/\/+$/, "") === "/settings";
  const windowTitle = atSettingsRoot ? "Settings" : pageTitle ?? "Settings";
  const canGoBack = history.index > 0;
  const searchToggle = useRef<HTMLButtonElement>(null);
  // Closing the field returns focus to the icon that opened it. Picking a
  // result is different: the destination's heading takes focus, so the toggle
  // must not steal it back. The toggle is mounted only while the field is
  // closed, so focus is restored after that commit.
  const restoreSearchFocus = useRef(false);
  const closeSearch = useCallback(() => {
    restoreSearchFocus.current = true;
    setSearchOpen(false);
  }, []);
  useLayoutEffect(() => {
    if (searchOpen || !restoreSearchFocus.current) return;
    restoreSearchFocus.current = false;
    searchToggle.current?.focus();
  }, [searchOpen]);
  // Escape belongs to the field while it is open, not to the window: a reader
  // dismissing search stays where the tree is. The bridge asks this before it
  // closes the window, so one keypress consumes exactly one layer.
  const consumeEscape = useCallback(() => {
    if (!searchOpen) return false;
    closeSearch();
    return true;
  }, [searchOpen, closeSearch]);

  // The shell's compact breakpoint: below 600 CSS px. Exactly 600 stays the
  // desktop path so this gate agrees with `widthBand` and the shell's own
  // `min-width: 600px` navigation boundary; the CSS block below uses
  // `max-width: 599.98px` to make the same cut.
  const compact = widthBand(useViewportWidth()) === "compact";

  const surface = <>
    <OverlayStackBridge onClose={onClose} onBack={goBack} onEscape={consumeEscape} />
    {/* The window's router wraps the chrome as well as the tree. Search
        results are links, so they must navigate the window's memory history;
        outside these providers they would silently drive the app behind. */}
    <UNSAFE_NavigationContext.Provider value={navigation}>
      <UNSAFE_LocationContext.Provider value={location}>
        <UNSAFE_RouteContext.Provider value={route}>
          {/* The dialog takes its name from the visible title below, which
              react-aria wires through aria-labelledby. A separate aria-label
              made the same word announce twice, and the hosted page's clipped
              heading made it three times. */}
          <Dialog className="fb-settings-dialog">
            <header className="fb-settings-window-head" data-searching={searchOpen || undefined}>
              {canGoBack && (
                <Button aria-label="Back" className="fb-icon-control fb-settings-window-back" onPress={goBack} {...hoverLabel("Back")}>
                  <ArrowLeft size={18} aria-hidden="true" />
                </Button>
              )}
              <Heading slot="title" className="fb-settings-window-title">{windowTitle}</Heading>
              <div className="fb-settings-window-actions">
                {searchOpen
                   ? <SettingsWindowSearch query={searchQuery} setQuery={setSearchQuery} onDismiss={closeSearch} onPicked={() => { setSearchOpen(false); setSearchQuery(""); }} />
                  : <Button ref={searchToggle} aria-label="Search settings" className="fb-icon-control"
                      onPress={() => setSearchOpen(true)} {...hoverLabel("Search settings")}>
                      <Search size={18} aria-hidden="true" />
                    </Button>}
                <Button aria-label="Close settings" className="fb-icon-control" onPress={onClose} {...hoverLabel("Close settings")}>
                  <X size={18} aria-hidden="true" />
                </Button>
              </div>
            </header>
            <div className="fb-settings-window-body">
              <SettingsWindowHost.Provider value>
                <SettingsWindowQuery.Provider value={searchQuery}>
                <SettingsWindowTitle.Provider value={setPageTitle}>
                  <RouterDepthProvider depth={depth}>
                    <Routes>
                      <Route path="/settings" element={<Settings />}>{settingsRouteElements()}</Route>
                      {/* Own profile lives in the window too: the settings
                          identity header links here, and Profile's own edit
                          link must not close the surface mid-flow. */}
                      <Route path="/profile" element={<Profile />} />
                      <Route path="/profile/edit" element={<ProfileEdit />} />
                      <Route path="*" element={<ExitToApp onExit={onExit} />} />
                    </Routes>
                  </RouterDepthProvider>
                </SettingsWindowTitle.Provider>
                </SettingsWindowQuery.Provider>
              </SettingsWindowHost.Provider>
            </div>
          </Dialog>
        </UNSAFE_RouteContext.Provider>
      </UNSAFE_LocationContext.Provider>
    </UNSAFE_NavigationContext.Provider>
  </>;

  if (!compact) {
    // Desktop: the surface is still the modal it has always been, so its
    // focus containment, outside-press dismissal and scroll lock are unchanged.
    return <ModalOverlay isOpen onOpenChange={(next) => { if (!next) onClose(); }} isDismissable
      className="fb-modal-backdrop fb-settings-backdrop">
      <Modal className="fb-modal-panel fb-settings-window">{surface}</Modal>
    </ModalOverlay>;
  }

  return <CompactSettingsLayer host={compactHost} returnFocus={returnFocus} onClose={onClose}>{surface}</CompactSettingsLayer>;
}

/**
 * The compact window: a non-modal card drawn inside the `<main>` content box.
 *
 * `<main>` is `position: relative` and its box ends exactly where the bottom
 * navigation slot begins, so `inset: 0` is the page area - the surface never
 * paints over the bar and never becomes a fixed full-viewport backdrop. The
 * card keeps a small gutter (CSS), so the dimmed page area outside it is a real
 * press target; the bar stays outside the layer entirely. No `ModalOverlay` or
 * `Modal` is mounted, so react-aria never inerts the app outside the window:
 * the bar stays pointer-, keyboard- and screen-reader-live, and focus is not
 * trapped.
 *
 * `Dialog` still supplies `role="dialog"`, the accessible name and its own
 * initial focus. Focus returns to the opener on close unless a press already
 * moved focus to a bar destination (closing by navigating must not yank it
 * back).
 */
function CompactSettingsLayer({ host, returnFocus, onClose, children }: {
  host: HTMLElement | null;
  returnFocus: HTMLElement | null;
  onClose: () => void;
  children: ReactNode;
}) {
  const layer = useRef<HTMLDivElement>(null);
  // Captured by the shell at open time: once the page host is inert, the
  // browser has already dropped focus to <body>, so reading it here would lose
  // the opener. Direct mounts fall back to the live active element.
  const opener = useRef<HTMLElement | null>(returnFocus);
  useLayoutEffect(() => {
    if (opener.current === null && document.activeElement instanceof HTMLElement) {
      opener.current = document.activeElement;
    }
    if (opener.current === document.body) opener.current = null;
    const node = layer.current;
    // Only take focus back when nothing else has claimed it. A bar destination
    // (or the navigation drawer) that was activated owns focus already, and
    // restoring over it would strand a keyboard reader behind the surface. The
    // retry covers the opener living in the page host, which is still inert
    // during deletion; by the next frame the commit has cleared it.
    const restore = () => {
      const active = document.activeElement;
      const claimedElsewhere = active !== null && active !== document.body && !node?.contains(active);
      if (claimedElsewhere) return;
      const target = opener.current;
      if (target === null || !target.isConnected) return;
      target.focus({ preventScroll: true });
    };
    return () => {
      restore();
      if (typeof requestAnimationFrame === "function") requestAnimationFrame(restore);
    };
  }, []);

  return createPortal(
    <div ref={layer} className="fb-settings-layer" data-compact="true">
      {/* The scrim sits above the inert page host and below the window, so a
          press on the dimmed page area closes without any listener inside the
          inert host. It stops at the bar, which stays fully interactive. */}
      <div className="fb-settings-scrim" aria-hidden="true"
        onPointerDown={(event) => { if (event.target === event.currentTarget) onClose(); }} />
      <div className="fb-settings-window fb-settings-window-compact">{children}</div>
    </div>,
    host ?? document.body,
  );
}

/**
 * The window's one search: the magnifier expands into a field in the header
 * row, beside the title, and results drop below the bar.
 *
 * Every entry comes from `searchSettings`, so the list is the same catalogue
 * the Settings tree is generated from - search cannot offer a destination the
 * tree does not have. Results are ordinary links in the window's own router,
 * so picking one changes the window and leaves the page behind untouched.
 */
function SettingsWindowSearch({ query, setQuery, onDismiss, onPicked }: {
  query: string;
  setQuery: (value: string) => void;
  onDismiss: () => void;
  onPicked: () => void;
}) {
  const { user } = useAuth();
  const input = useRef<HTMLInputElement>(null);
  const area = useRef<HTMLDivElement>(null);
  const { hoverLabel } = useHoverLabel();
  const resultsId = useId();
  const trimmed = query.trim();
  const results = useMemo(() => {
    if (!trimmed) return null;
    return searchSettings(trimmed, {
      platform: Capacitor.isNativePlatform() ? "android" : "web",
      signedIn: Boolean(user),
      capabilities: [],
    });
  }, [trimmed, user]);
  const count = results?.length ?? 0;

  // A press outside the field or its results dismisses search, the way a
  // normal search bar behaves. Result clicks stay inside the area and pick.
  useEffect(() => {
    const dismiss = (event: PointerEvent) => {
      if (area.current?.contains(event.target as Node)) return;
      onDismiss();
    };
    document.addEventListener("pointerdown", dismiss, true);
    return () => document.removeEventListener("pointerdown", dismiss, true);
  }, [onDismiss]);

  return <div ref={area} className="fb-settings-window-search" role="search">
    <Search size={16} aria-hidden="true" className="fb-settings-window-searchicon" />
    <input
      ref={input}
      type="search"
      value={query}
      autoFocus
      aria-label="Search settings"
      placeholder="Search settings"
      aria-controls={results ? resultsId : undefined}
      onChange={(event) => setQuery(event.target.value)}
      onKeyDown={(event) => {
        if (event.key === "ArrowDown" && count > 0) {
          event.preventDefault();
          document.getElementById(resultsId)?.querySelector<HTMLElement>("a")?.focus();
        }
      }}
    />
    {query && <button type="button" aria-label="Clear search" className="fb-settings-searchclear"
      onClick={() => { setQuery(""); input.current?.focus(); }} {...hoverLabel("Clear search")}>
      <X size={16} aria-hidden="true" />
    </button>}
    {results && <div className="fb-settings-window-searchpanel">
      <p role="status" className="fb-settings-window-searchstatus">
        {count
          ? `${count} ${count === 1 ? "setting" : "settings"} found`
          : "No settings found. Try a different word."}
      </p>
      {count > 0 && <ul id={resultsId} className="fb-settings-window-results" aria-label="Settings search results"
        onClick={(event) => {
          // The row's own link navigates the window's memory router on this
          // same click; this only puts the field away afterwards.
          if ((event.target as Element).closest("a[href]")) onPicked();
        }}>
        {results.map(({ id, ...row }) => <li key={id}><SettingsRow {...row} /></li>)}
      </ul>}
    </div>}
  </div>;
}

function ExitToApp({ onExit }: { onExit: (path: string) => void }) {
  const { pathname, search } = useLocation();
  useLayoutEffect(() => { onExit(`${pathname}${search}`); }, [onExit, pathname, search]);
  return null;
}
