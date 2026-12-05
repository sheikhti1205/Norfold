import { lazy, Suspense, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import { Capacitor } from "@capacitor/core";
import { Link, UNSAFE_NavigationContext, useLocation, useNavigate } from "react-router";
import { AnimatePresence, motion } from "framer-motion";
import { Archive, BarChart3, Bell, Bookmark, ClipboardList, Heart, Home, MessageCircle, MoreHorizontal, Plus, Settings as SettingsIcon, UserRound, X, type LucideIcon } from "lucide-react";
import { Focusable, Tooltip, TooltipTrigger } from "react-aria-components";
import { TabTapProvider, useTabTap } from "./TabTap";
import { LiveRegion } from "./LiveRegion";
import { MEDIUM_MAX_PX, READABLE_COLUMN_CLASS, useRootFontPx, useViewportWidth, useWideViewport, WIDE_CANVAS_CLASS, widthBand } from "./responsive";
import { InlineRailProvider, navRouteFor, useNavLayout } from "./navLayout";
import { clampRailWidth, loadAppearance, RAIL_WIDTH_MAX, RAIL_WIDTH_MIN, RAIL_WIDTH_STEP, saveAppearance, type NavLayout } from "../appearance";
import { RouteTransition } from "./RouteTransition";
import { RouteLoading } from "./RouteLoading";
import { requestHistorySuppression } from "./backNavigation";
import { NavigationSetup } from "./NavigationSetup";
import { RoleOfferNotice } from "./RoleOfferNotice";
import { NavDrawerProvider } from "./navDrawer";
import { AccountMenu } from "./AccountMenu";
import { BrandMark } from "./BrandMark";
import { useHoverLabel } from "./HoverLabel";
import { OverlayDepthProvider } from "./overlayFoundation";
import { ChatDock } from "./ChatDock";
import { GlobalSearchOverlay } from "./GlobalSearchOverlay";
import { openGlobalSearch, useGlobalSearchOpen } from "./globalSearch";
import { ActionMenu } from "./ActionMenu";
import {
  fadeUpVariants,
  fadeVariants,
  motionDurations,
  motionEasings,
  motionSprings,
  pressFeedback,
  shouldReduceMotion,
} from "./uiMotion";
import { computeBottomNavLayout } from "./bottomNavLayout";
import "./navOutsideBrand.css";
import "./Shell.nav.css";

// The floating settings window owns its own route tree and roughly thirty
// screens. Splitting it behind a lazy boundary keeps that whole graph out of the
// app entry chunk; it is fetched the first time a reader opens the window.
const SettingsWindow = lazy(() =>
  import("./SettingsWindow").then((loaded) => ({ default: loaded.SettingsWindow })),
);

/** Router link with framer press gestures (motion pass: always animated). */
const MotionLink = motion.create(Link);

/**
 * The rail's primary destinations: the work you came to do first. The phone
 * bar keeps its own four-destination list below; a long pill on a 320px screen
 * would be a row of glyphs.
 */
type NavRow = { to: string; label: string; icon: LucideIcon };

const NAV: readonly NavRow[] = [
  { to: "/", label: "Home", icon: Home },
  { to: "/my", label: "My Reports", icon: ClipboardList },
  { to: "/chats", label: "Chats", icon: MessageCircle },
  { to: "/insights", label: "Insights", icon: BarChart3 },
];

/**
 * Secondary destinations, named in place where the rail has room and behind
 * More in the temporary phone drawer. Search is deliberately absent: the
 * header's search control and this rail's old row
 * called the same `toggleGlobalSearch`, so the rail carried a duplicate
 * control. Activity stays here as the named route to the full inbox; the
 * header's notification control remains the one persistent notifications
 * access (and on a wide window it is a quick-inbox disclosure, not the same
 * action as opening the Activity page).
 */
const NAV_MORE: readonly NavRow[] = [
  { to: "/notifications", label: "Activity", icon: Bell },
  { to: "/search?scope=people", label: "People", icon: UserRound },
  { to: "/reactions", label: "Liked / Disliked", icon: Heart },
  { to: "/saved", label: "Saved", icon: Bookmark },
  { to: "/recovered", label: "Recovered", icon: Archive },
];

/**
 * The bottom bar stays four destinations plus one more-destinations action,
 * which is what the same prototype draws for a phone. Send and Settings both
 * open from the account control or the route header, so the bar stays
 * scannable; the destinations it omits live in one opaque panel above it.
 */
const BAR_NAV = [
  { to: "/", label: "Home", icon: Home },
  { to: "/my", label: "My Reports", icon: ClipboardList },
  { to: "/chats", label: "Chats", icon: MessageCircle },
  { to: "/settings", label: "Settings", icon: SettingsIcon },
] as const;

/**
 * The panel's destinations are derived from the nav data, never listed again:
 * every named destination that the bottom bar does not already carry, in the
 * rail's order. Insights and the five secondary rows qualify today.
 */
const PANEL_NAV: readonly NavRow[] = [...NAV, ...NAV_MORE].filter(
  (destination) => !BAR_NAV.some((bar) => bar.to === destination.to),
);

const HIDE_NAV = ["/help", "/posts/", "/ai-connection", "/connections/", "/chats/", "/report", "/my/"];

/**
 * The floating settings window's path for a rendered link, or null.
 *
 * React Router renders an ordinary path (`href="/settings/..."`), while a link
 * copied from a legacy hash address still carries `#/...`. Both have to
 * resolve to the same window entry. The owner's profile is part of that
 * surface: a `/profile` link opens the window instead of replacing the page
 * behind it.
 */
function settingsPathFromHref(href: string | null): string | null {
  if (!href) return null;
  let path = href;
  if (path.startsWith("#")) path = path.slice(1);
  else if (/^[a-z]+:/i.test(path)) {
    try {
      const url = new URL(path);
      if (url.origin !== window.location.origin) return null;
      path = url.hash ? url.hash.slice(1) : url.pathname;
    } catch {
      return null;
    }
  }
  if (path === "/settings" || path.startsWith("/settings/") || path.startsWith("/settings?")) return path;
  // Profile is part of the same floating surface.
  if (path === "/profile" || path.startsWith("/profile/") || path.startsWith("/profile?")) return path;
  return null;
}

/**
 * Surfaces designed for a wide canvas (§1/§2/§21).
 *
 * The shell used to clamp every screen to a 448px phone column. These routes now
 * use the canvas: the feed grows more masonry columns, Insights fills the
 * workspace with its own prose cap rather than a second shell column, and the
 * notification, saved-reports and reactions routes are lists of rows - never
 * prose - so they fill the card instead of leaving a 448px strip of empty
 * ground on each side. Every other route keeps the readable column so a tablet
 * does not stretch paragraphs. A route joins this set when it has actually been
 * laid out for wide viewports — no screen ever gets a wide layout nobody
 * designed.
 */
const WIDE_CANVAS = ["/", "/search", "/chats", "/connections", "/my", "/insights", "/notifications", "/saved", "/reactions", "/recovered"];

/** The document never scrolls: routes own the bounded viewport scroller. */
export function Shell() {
  const { pathname, search, state: locationState } = useLocation();
  const width = useViewportWidth();
  // One classifier for the whole shell: the resolver decides where Automatic
  // puts navigation, and the same answer decides whether the workspace keeps
  // its chrome. A trailing-slash `/chats/` is the list, not a thread, so it now
  // keeps the header instead of falling into the thread band.
  const navRoute = navRouteFor(pathname);
  const chatThread = navRoute === "chat-thread";
  const showNav = navRoute === "chat-list"
    ? true
    : chatThread ? width >= MEDIUM_MAX_PX : !HIDE_NAV.some((p) => pathname.startsWith(p));
  // Both profile surfaces are laid out as two panes on a wide viewport
  // (`profileWide.css`). `/u/:username` cannot join the exact-path set, so it
  // is a prefix like a chat thread; `/profile/edit` keeps the readable column.
  const profileRoute = pathname === "/profile" || pathname.startsWith("/u/");
  const wideCanvas = WIDE_CANVAS.includes(pathname) || navRoute === "chat-list" || chatThread || profileRoute;
  // Routes that own a bounded scroll surface inside <main>. /insights,
  // /reactions and /recovered render their own full-height scroller; /my keeps
  // a static app bar above its pull-to-refresh list (which shrinks as a flex
  // scroll item, so <main> never scrolls); the others use the chat or feed
  // contract below. The cutout inset follows the same split: the route edge
  // carries it, <main> must not carry it as well, or the strip it reserves on a
  // full-height route never scrolls away.
  const ownsInternalScroll =
    pathname === "/" || pathname === "/search" || pathname.startsWith("/help")
    || pathname.startsWith("/connections") || pathname.startsWith("/chats")
    || pathname === "/my" || pathname === "/insights" || pathname === "/reactions"
    || pathname === "/recovered";
  // The stored preference is the reader's navigation style. `auto` resolves
  // route-aware: Chats uses the app-level top header, everything else keeps the
  // legacy responsive answer. A chosen rail is honoured on a phone too, where
  // `Shell` renders it as a temporary overlay drawer instead of a permanently
  // open column.
  const navLayout = useNavLayout(pathname);
  const wideViewport = useWideViewport();
  const rail = navLayout === "rail";
  const topNav = navLayout === "top";
  const railDrawer = rail && !wideViewport;
  const inlineRail = rail && !railDrawer;
  const [railOpen, setRailOpen] = useState(false);
  // A route's top bar can mount the inline drawer control while the shell's
  // fixed fallback stays in the tree for surfaces that have no top bar. The
  // inline one is what the reader sees, so it owns `railTrigger`; the fallback
  // keeps its own node so neither ref can overwrite the other's focus target.
  const railTrigger = useRef<HTMLButtonElement>(null);
  const railFallbackTrigger = useRef<HTMLButtonElement>(null);
  // The inline control scrolls with its route's row. `inlineMounted` separates
  // "a top bar carries the control" from "this surface has no bar" (where the
  // fallback is the whole navigation); `triggerInView` tracks whether that
  // control is still on screen, so the fallback can take over once it is not.
  const [inlineMounted, setInlineMounted] = useState(false);
  const [triggerInView, setTriggerInView] = useState(true);
  // Counted, not a flag: AnimatePresence keeps the previous route's bar mounted
  // through its exit animation, so the entering route registers before the old
  // one unregisters. A flag would be cleared by that late cleanup while a
  // control is still on screen.
  const inlineMounts = useRef(0);
  const onInlineMount = useCallback((mounted: boolean) => {
    inlineMounts.current = Math.max(0, inlineMounts.current + (mounted ? 1 : -1));
    setInlineMounted(inlineMounts.current > 0);
  }, []);
  const pinnedRailTrigger = railDrawer && showNav && inlineMounted && !triggerInView;
  const focusRailTrigger = useCallback(() => {
    // Focus follows the node the reader can actually see. When the bar has
    // scrolled away that is the pinned fallback; focusing the off-screen inline
    // control instead would scroll the page back to the top.
    const target = pinnedRailTrigger
      ? railFallbackTrigger.current
      : (railTrigger.current ?? railFallbackTrigger.current);
    target?.focus({ preventScroll: true });
  }, [pinnedRailTrigger]);
  const closeRail = useCallback((restoreFocus = true) => {
    setRailOpen(false);
    if (restoreFocus) focusRailTrigger();
  }, [focusRailTrigger]);
  // A temporary drawer is open for one decision, not for a session: following a
  // destination, changing route, Escape or a backdrop press closes it. Every
  // route starts at its own top, so its inline control is back in view even if
  // the previous page had scrolled it away; the observer confirms it.
  useEffect(() => {
    setRailOpen(false);
    setTriggerInView(true);
  }, [pathname]);
  useEffect(() => {
    if (!railOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeRail();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [railOpen, closeRail]);
  useEffect(() => {
    if (!railOpen) return;
    const first = document.querySelector<HTMLElement>("[data-nav-drawer-close]");
    first?.focus({ preventScroll: true });
  }, [railOpen]);
  // A chosen rail is the only navigation on a phone, so a reader must never be
  // stranded once Home's header scrolls away. The inline control lives in the
  // route's own row and scrolls with it; when it leaves the viewport the fixed
  // fallback pins to the top-left instead. The document itself never scrolls
  // (routes own their scroller), so viewport intersection is the right test.
  useEffect(() => {
    if (!railDrawer || !inlineMounted) return;
    if (typeof IntersectionObserver === "undefined") return;
    let frame = 0;
    let observer: IntersectionObserver | null = null;
    // One frame lets the routed row mount its control before the ref is read.
    frame = requestAnimationFrame(() => {
      const node = railTrigger.current;
      if (node === null) return;
      observer = new IntersectionObserver(
        (entries) => {
          const entry = entries[entries.length - 1];
          if (entry !== undefined) setTriggerInView(entry.isIntersecting);
        },
        { root: null, threshold: 0 },
      );
      observer.observe(node);
    });
    return () => {
      if (frame !== 0) cancelAnimationFrame(frame);
      observer?.disconnect();
    };
    // The node can change with the route, the layout and the drawer's own
    // mount, so each re-arms the observation against the current control.
  }, [pathname, railDrawer, railOpen, inlineMounted]);
  const column = wideCanvas ? WIDE_CANVAS_CLASS : READABLE_COLUMN_CLASS;
  const navigate = useNavigate();
  // `null` = closed. A string is the settings section the window opens at, so a
  // menu row or an in-app link lands inside the window rather than swapping the
  // page behind it.
  const [settingsWindow, setSettingsWindow] = useState<{ path: string; id: number } | null>(null);
  const settingsWindowId = useRef(0);
  const settingsFromDrawer = useRef(false);
  // The element the reader activated to open the window. Captured at call time,
  // before the page host becomes inert (inert focus removal would leave only
  // <body> to remember).
  const settingsOpener = useRef<HTMLElement | null>(null);
  // The compact window is portalled into `<main>`, the box that ends where the
  // bottom bar begins. The ref is current before any window can open.
  const mainRef = useRef<HTMLElement>(null);
  // Read during the same render that opens the window, so the bar's Settings
  // entry can toggle a window that is already open instead of remounting it.
  const settingsWindowRef = useRef(settingsWindow);
  settingsWindowRef.current = settingsWindow;
  const openSettingsWindow = useCallback((path = "/settings", opener?: HTMLElement | null) => {
    settingsFromDrawer.current = railOpen;
    settingsOpener.current = opener ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);
    setRailOpen(false);
    // The bar's Settings entry is a toggle once the window is open: creating a
    // new {path,id} would remount and reset the surface under the reader's
    // finger (now visible because the bar stays live on a phone).
    if (path === "/settings" && settingsWindowRef.current !== null) {
      settingsFromDrawer.current = false;
      setSettingsWindow(null);
      return;
    }
    setSettingsWindow({ path, id: ++settingsWindowId.current });
  }, [railOpen]);
  const openRailDrawer = useCallback(() => {
    // The drawer is a navigation surface: opening it replaces the settings
    // window instead of stacking under the page card.
    settingsFromDrawer.current = false;
    setSettingsWindow(null);
    setRailOpen(true);
  }, []);
  const navigationContext = useContext(UNSAFE_NavigationContext);
  const windowNavigation = useMemo(() => {
    const navigator = navigationContext.navigator;
    const intercept = (to: Parameters<typeof navigator.push>[0]) => {
      const path = typeof to === "string" ? to : `${to.pathname ?? ""}${to.search ?? ""}${to.hash ?? ""}`;
      if (!(path === "/settings" || path.startsWith("/settings/") || path.startsWith("/settings?") || path.startsWith("/settings#"))) return false;
      openSettingsWindow(path);
      return true;
    };
    return {
      ...navigationContext,
      navigator: {
        ...navigator,
        push: (...args: Parameters<typeof navigator.push>) => {
          if (!intercept(args[0])) navigator.push(...args);
        },
        replace: (...args: Parameters<typeof navigator.replace>) => {
          if (!intercept(args[0])) navigator.replace(...args);
        },
      },
    };
  }, [navigationContext, openSettingsWindow]);
  const searchOpen = useGlobalSearchOpen();

  // One fullscreen probe for the whole shell (R19 T3). The primary nav and the
  // chat dock read this value; neither arms a listener of its own, so the two
  // can never disagree about whether the page is covered. Truthiness, not
  // `!== null`: a webview or test document can leave `fullscreenElement`
  // undefined, which is "not fullscreen", never a fullscreen session.
  const [fullscreen, setFullscreen] = useState(false);
  useEffect(() => {
    const update = () => setFullscreen(Boolean(document.fullscreenElement));
    update();
    document.addEventListener("fullscreenchange", update);
    return () => document.removeEventListener("fullscreenchange", update);
  }, []);

  // What the chat window must sit behind. The dock decides its own route
  // eligibility; the shell reports only the surfaces it owns.
  const dockOccluded = settingsWindow !== null || searchOpen || railOpen || fullscreen;
  // The same condition that paints the bar (`showNav` with the bottom layout),
  // published once so the dock's launcher and panel share one inset with the
  // real navigation. The top header is not the bottom bar, so it reserves no
  // bottom inset.
  const bottomNavVisible = showNav && navLayout === "bottom";
  // The bottom bar floats over the page instead of painting a band beneath it.
  // The viewport marker gives the route scrollers their own end clearance, so
  // content travels behind the transparent bar but never rests under it. A chat
  // thread used to keep the bar in flow because its composer owns the bottom
  // edge; the wide-thread requirement now removes that full-width strip by
  // floating the bar and reserving its clearance inside the conversation page
  // instead (Shell.nav.css + index.css), so the canvas reaches the viewport foot.
  // The bar also unmounts for the keyboard (owned inside PrimaryNav); leaving
  // the clearance in place there is harmless and avoids a second keyboard probe.
  const floatingBar = bottomNavVisible && !fullscreen;
  // The shell publishes the stacked dock inset while the bar is visible: the
  // launcher rests above the 56px capsule, clear of the bar's own foot padding.
  // When the measured pair clears the launcher's corner (`data-clear`),
  // ChatDock moves the rail onto the bar's row and derives that same-row inset
  // from the shared settled CSS geometry (14px foot + 28px half-capsule - 24px
  // half-launcher = 18px, plus the safe inset) instead of caching a capsule
  // rectangle that may still be mid-entrance-transition.
  const dockBottom = bottomNavVisible
    ? "calc(66px + env(safe-area-inset-bottom) + 8px)"
    : "max(12px, env(safe-area-inset-bottom))";

  // Typing anywhere that is not a field opens the one search surface with that
  // first character, so search never needs the reader to aim at an icon first.
  // A report surface takes the keystroke for its comment box before this runs
  // (its capture handler calls preventDefault), and an open layer keeps its own
  // typing.
  useEffect(() => {
    if (searchOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.key === "Process") return;
      if (event.ctrlKey || event.metaKey || event.altKey) return;
      if (event.key.length !== 1 || event.key === " ") return;
      const target = event.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"]')) return;
      event.preventDefault();
      openGlobalSearch(document.activeElement, event.key);
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [searchOpen]);

  // A breakpoint flip replaces the whole navigation. The element that had focus
  // unmounts, so focus would otherwise fall to <body> and the next Tab would
  // restart at the top of the page; remember the focused destination and hand
  // focus to the same destination in the new layout.
  const focusedNavHref = useRef<string | null>(null);
  useEffect(() => {
    const onFocusIn = (event: FocusEvent) => {
      const link = (event.target as Element | null)?.closest?.(
        'nav[aria-label="Primary"] a[href]',
      );
      focusedNavHref.current = link ? link.getAttribute("href") : null;
    };
    document.addEventListener("focusin", onFocusIn);
    return () => document.removeEventListener("focusin", onFocusIn);
  }, []);
  useEffect(() => {
    const href = focusedNavHref.current;
    // Only when the flip actually dropped focus (the old nav is gone).
    if (!href || document.activeElement !== document.body) return;
    const nav = document.querySelector('nav[aria-label="Primary"]');
    const target = Array.from(
      nav?.querySelectorAll<HTMLAnchorElement>("a[href]") ?? [],
    ).find((link) => link.getAttribute("href") === href);
    target?.focus();
  }, [navLayout]);

  // Settings is a window, not a page swap: an in-app link to any settings
  // destination, or to the owner's profile, opens the window over what the
  // reader is looking at instead of replacing it. This is the one interception
  // point, so a link added anywhere in the app cannot regress into a separate
  // settings page. Links inside the window are excluded (they use its own
  // router).
  useEffect(() => {
    const intercept = (event: MouseEvent) => {
      if (event.defaultPrevented || event.button !== 0) return;
      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const anchor = (event.target as Element | null)?.closest?.("a[href]");
      if (!anchor || anchor.closest(".fb-settings-window")) return;
      const path = settingsPathFromHref(anchor.getAttribute("href"));
      if (!path) return;
      event.preventDefault();
      event.stopPropagation();
      openSettingsWindow(path, anchor instanceof HTMLElement ? anchor : null);
    };
    document.addEventListener("click", intercept, true);
    return () => document.removeEventListener("click", intercept, true);
  }, [openSettingsWindow]);

  // Settings is a window, never a page. A retired
  // `/settings...` address is redirected to Home by the app route, which hands
  // the exact destination over as navigation state; the window opens here and
  // the state is cleared, so the address settles on plain Home.
  const settingsDeepLink = (locationState as { settingsWindowPath?: unknown } | null)?.settingsWindowPath;
  useLayoutEffect(() => {
    if (typeof settingsDeepLink !== "string") return;
    openSettingsWindow(settingsDeepLink);
    navigate("/", { replace: true, state: null });
  }, [settingsDeepLink, navigate, openSettingsWindow]);

  // A settings link inside the window moves only the window's own memory
  // history, so a change in the app location while the window is open is a real
  // navigation (a bar destination, a deep link, an in-app route). Close the
  // window then. Opening it never changes the location, so this cannot fire on
  // open; the bar's own Settings entry is the separate toggle above. A layout
  // effect keeps this after the deep-link effect in the same commit, whose
  // first pass records the location instead of comparing it.
  const lastSettingsLocation = useRef<string | null>(null);
  useLayoutEffect(() => {
    const key = `${pathname}${search}`;
    const previous = lastSettingsLocation.current;
    lastSettingsLocation.current = key;
    if (previous === null || previous === key) return;
    if (settingsWindowRef.current === null) return;
    settingsFromDrawer.current = false;
    setSettingsWindow(null);
  }, [pathname, search]);

  // The compact settings window is a non-modal surface inside the page area.
  // Only then is the page host inert and its scroll locked: the bar is a
  // sibling of <main> and must stay live. Desktop keeps the modal path, which
  // handles both from document.body.
  const compactSettings = settingsWindow !== null && widthBand(width) === "compact";

  // The layer is laid out in <main>'s scroll coordinates, so a route already
  // scrolled down would open the window off-screen. Freeze the page at its top
  // while the window is open and put the reader back where they were when it
  // closes on the same page. Closing through a bar destination has its own
  // page, which starts at its top.
  const pageScroll = useRef<{ href: string; top: number } | null>(null);
  useLayoutEffect(() => {
    const main = mainRef.current;
    if (main === null) return;
    const href = `${pathname}${search}`;
    if (compactSettings) {
      pageScroll.current = { href, top: main.scrollTop };
      main.scrollTop = 0;
      return;
    }
    const saved = pageScroll.current;
    pageScroll.current = null;
    if (saved?.href === href) main.scrollTop = saved.top;
  }, [compactSettings, pathname, search]);

  return (
    <NavDrawerProvider
      available={railDrawer && showNav}
      expanded={railOpen}
      open={openRailDrawer}
      triggerRef={railTrigger}
      inlineMounted={inlineMounted}
      onInlineMount={onInlineMount}
    >
    <InlineRailProvider show={inlineRail && showNav}>
    <UNSAFE_NavigationContext.Provider value={windowNavigation}>
    <TabTapProvider>
      <div
        data-global-search={searchOpen ? "true" : undefined}
        data-settings-open={compactSettings ? "true" : undefined}
        data-bottom-nav={floatingBar ? "true" : undefined}
        data-nav-top={showNav && topNav && !fullscreen ? "true" : undefined}
        style={{
          "--fb-chat-dock-bottom": dockBottom,
        } as CSSProperties}
        className={`fb-app-viewport flex w-full ${
          inlineRail && showNav ? "bg-surface-container" : "bg-surface"
        } text-on-surface ${
          inlineRail ? "flex-row" : `mx-auto flex-col ${column}`
        }`}
      >
        {/* Wave A: route-driven nav hide/show slides+fades (short, transform/
            opacity only) instead of an instant unmount. AnimatePresence keeps
            the exiting nav in flow until its exit finishes, so route content
            does not jump mid-animation; once exited the nav is unmounted and
            therefore non-focusable / absent from the accessibility tree.

            A layout flip is NOT an exit: the two layouts are children of
            opposite flex contexts (row before <main>, column after it), so an
            exiting nav would stay in flow inside the *new* direction — a
            104×320px column above the content, or <main> squeezed to ~300px.
            Keying each boundary on the resolved layout remounts it on the
            flip, which drops the old nav in the same commit that flips the
            container: one paint, one nav, no intermediate geometry. Route
            hide/show inside a layout still animates because that key is
            stable. */}
        {/* The rail's shell-owned box. The anchor is the flex item, so the
            frame, its 4px inline gutter and the shared 8px foot are painted
            from the rail's own box instead of a route header's padding and
            therefore cannot move between screens. The wordmark lives inside the
            expanded panel (Shell.nav.css); nothing is reserved beside it. */}
        <div className="fb-rail-anchor">
          <AnimatePresence key={`fb-rail-boundary-${navLayout}`} initial={false}>
            {showNav && inlineRail && <PrimaryNav key="fb-rail-nav" layout="rail" onOpenSettings={openSettingsWindow} fullscreen={fullscreen} />}
          </AnimatePresence>
        </div>
        {/* The app-level top header: one full-width row above the workspace,
            with the primary destinations centred and the More disclosure at the
            inline end. It is a sibling of <main> and stays put while the route
            scrolls, so the empty and active Chat workspaces share one header and
            the conversation keeps its own toolbar and composer underneath. */}
        <AnimatePresence initial={false}>
          {showNav && topNav && (
            <PrimaryNav
              key="fb-top-nav"
              layout="top"
              onOpenSettings={openSettingsWindow}
              fullscreen={fullscreen}
            />
          )}
        </AnimatePresence>
        <main
          ref={mainRef}
          data-canvas={wideCanvas ? "wide" : "readable"}
          className={`relative min-h-0 flex-1 ${inlineRail ? `min-w-0 ${column}` : ""} ${
            // The cutout inset belongs to the element that actually scrolls
            // (index.css `.fb-route-scroller`). When a route owns its scroll,
            // its own surface carries the inset instead and this branch must
            // not add a second one.
            ownsInternalScroll || compactSettings ? "overflow-hidden" : "overflow-y-auto fb-route-scroller"
          }`}
        >
          {/* The routed page lives in this host. On compact it is the only
              region the settings window hides and freezes: `inert` removes it
              from pointer, keyboard and assistive technology, and overflow is
              locked on <main> above. The bottom bar is outside both. */}
          <div
            className="flex h-full min-h-0 flex-col"
            inert={compactSettings || undefined}
            aria-hidden={compactSettings || undefined}
          >
            {showNav && <NavigationSetup />}
            {showNav && <RoleOfferNotice />}
            {/* One top bar per route: the route owns it (AppBar / HomeTopBar /
                SettingsPage / the conversation header). The shell never stacks
                a second global utility strip above it; the only brand it paints
                is the wordmark inside the expanded rail panel. */}
            <div className="min-h-0 flex-1">
              {/* The lazy page screens render through this outlet, so the
                  boundary lives here: suspending a page must not unmount the
                  shell's navigation, chat dock (and its in-memory drafts) or
                  the settings window. The fallback is the app's boot surface,
                  not a blank pane, and fills exactly this height. */}
              <Suspense fallback={<RouteLoading fill />}>
                <RouteTransition />
              </Suspense>
            </div>
          </div>
        </main>
        {/* A chosen side rail on a phone is a temporary drawer, never a column
            that steals width from a 320px screen. A route's own top bar mounts
            the inline trigger beside its brand; this fixed control remains the
            fallback for surfaces with no top bar. While the inline control is
            mounted CSS hides it, and once that control scrolls out of view it
            pins to the top-left (`data-pinned`) so the drawer stays reachable.
            The panel closes on a destination, Escape, the backdrop or a route
            change. */}
        {showNav && railDrawer && (
          <>
            <button
              ref={railFallbackTrigger}
              type="button"
              className="fb-nav-drawer-trigger"
              aria-label="Open navigation"
              aria-haspopup="dialog"
              aria-expanded={railOpen}
              data-inline-mounted={inlineMounted ? "true" : undefined}
              data-pinned={pinnedRailTrigger ? "true" : undefined}
              data-settings-open={compactSettings || undefined}
              onClick={openRailDrawer}
            >
              <BrandMark shape="tile" size={32} alt="" />
            </button>
            <AnimatePresence>
              {railOpen && (
                <motion.div
                  key="fb-rail-drawer"
                  className="fb-nav-drawer"
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  transition={{ duration: motionDurations.fast }}
                >
                  <div className="fb-nav-drawer-backdrop" aria-hidden="true" onClick={() => closeRail()} />
                  <motion.div
                    className="fb-nav-drawer-panel"
                    role="dialog"
                    aria-modal="true"
                    aria-label="Navigation"
                    initial={{ x: "-100%" }}
                    animate={{ x: 0 }}
                    exit={{ x: "-100%" }}
                    transition={{ duration: motionDurations.standard, ease: motionEasings.out }}
                  >
                    <PrimaryNav layout="rail" drawer onCloseDrawer={() => closeRail()}
                      onOpenSettings={openSettingsWindow} fullscreen={fullscreen} />
                  </motion.div>
                </motion.div>
              )}
            </AnimatePresence>
          </>
        )}
        <AnimatePresence key={`fb-bottom-boundary-${navLayout}`} initial={false}>
          {showNav && !rail && !topNav && (
            <PrimaryNav
              key="fb-bottom-nav"
              layout="bottom"
              onOpenSettings={openSettingsWindow}
              fullscreen={fullscreen}
              floating={floatingBar}
            />
          )}
        </AnimatePresence>
        <LiveRegion />
        {/* R19 T3: one chat window host for the whole app. It is a sibling of
            <main>, painted above the page and below the settings window in the
            shell's z-order scale. The dock owns route eligibility itself, so a
            navigation never unmounts it and discards a draft. */}
        <ChatDock hostOccluded={dockOccluded} bottomNavVisible={bottomNavVisible} />
        {settingsWindow !== null && (
          <Suspense fallback={null}>
            <SettingsWindow key={settingsWindow.id} open initialPath={settingsWindow.path}
              compactHost={mainRef.current}
              returnFocus={settingsOpener.current}
              onClose={() => {
                setSettingsWindow(null);
                if (settingsFromDrawer.current) {
                  settingsFromDrawer.current = false;
                  requestAnimationFrame(() => focusRailTrigger());
                }
              }}
              onExit={(path) => { settingsFromDrawer.current = false; setSettingsWindow(null); navigate(path); }} />
          </Suspense>
        )}
        <GlobalSearchOverlay />
      </div>
    </TabTapProvider>
    </UNSAFE_NavigationContext.Provider>
    </InlineRailProvider>
    </NavDrawerProvider>
  );
}

/**
 * Measure a destination word with the font the bar paints it in. The demo's
 * layout is driven by text widths, not guesses; the arithmetic stays in
 * `computeBottomNavLayout`.
 */
function measureNavigationText(
  text: string,
  fontSize: string,
  fontWeight: number,
  letterSpacing: string,
  fontFamily?: string,
): number {
  if (typeof document === "undefined") return 0;
  const span = document.createElement("span");
  span.style.position = "absolute";
  span.style.left = "-10000px";
  span.style.top = "0";
  span.style.visibility = "hidden";
  span.style.whiteSpace = "nowrap";
  span.style.fontFamily = fontFamily || getComputedStyle(document.body).fontFamily;
  span.style.fontSize = fontSize;
  span.style.fontWeight = String(fontWeight);
  span.style.letterSpacing = letterSpacing;
  span.textContent = text;
  document.body.appendChild(span);
  const width = span.getBoundingClientRect().width;
  span.remove();
  return width;
}

/**
 * The one primary navigation, rendered as an app-level top header, a bottom bar
 * or a side rail.
 *
 * All layouts share destinations and selection. The rail no longer carries the
 * large create button: it moved beside the bell in TopUtilities, so the phone
 * bar keeps its floating + and the rail head is the app mark that pins the
 * column. Search and notification controls belong to TopUtilities, never this
 * list; the wide rail names its secondary destinations under a hairline, and
 * only the temporary phone drawer keeps them behind one named More menu.
 * `activePath` allows a deterministic visual fixture; normal navigation is
 * router-owned.
 */
export function PrimaryNav({
  layout = "bottom",
  activePath,
  layoutScope = "shell",
  drawer = false,
  onOpenSettings,
  onCloseDrawer,
  fullscreen = false,
  floating = true,
}: {
  layout?: NavLayout;
  activePath?: string;
  /**
   * Identity for the selected-pill `layoutId`. Framer treats one `layoutId` as
   * ONE shared element, so several `PrimaryNav` copies on one page (the visual
   * fixture renders five) steal the pill from each other and the fill goes
   * missing. The app has a single nav, so the default is one scope; the fixture
   * gives each demo its own.
   */
  layoutScope?: string;
  /** Narrow-viewport overlay: named rows, a close control and no resize grip. */
  drawer?: boolean;
  /** Opens the floating settings window from the account menu, at `path`. */
  onOpenSettings?: (path?: string) => void;
  /** Closes the temporary drawer; the shell owns focus restoration. */
  onCloseDrawer?: () => void;
  /**
   * Fullscreen is probed once by the shell and handed down (R19 T3). The nav
   * never arms a second listener: the dock reads the same value.
   */
  fullscreen?: boolean;
  /**
   * The bottom bar floats over the route instead of taking flow space. The
   * shell turns it off only when the bar is not the chosen layout or the app is
   * fullscreen; a chat thread floats it too and reserves the capsule's band
   * inside the conversation page.
   */
  floating?: boolean;
}) {
  const { notifyTabTap } = useTabTap();
  const { pathname, search, hash } = useLocation();
  const navigate = useNavigate();
  // One pointer-only naming gesture for the rail and the phone bar's create
  // action. The panel still expands after two seconds; the shared pill only
  // answers "what is this icon?" and hides the moment the panel names rows in
  // place. Keyboard focus keeps the in-place expansion, so assistive tech never
  // waits on a hover.
  const { hoverLabel, dismissHoverLabel } = useHoverLabel();
  // The pin is read once and written on press rather than through
  // `useAppearance`: that hook re-applies the whole stored appearance on every
  // appearance event, which would fight the fixture's page-wide text scale.
  const [railPinnedState, setRailPinnedState] = useState(() => loadAppearance().railPinned);
  const toggleRailPin = () => {
    const next = !railPinnedState;
    setRailPinnedState(next);
    saveAppearance({ ...loadAppearance(), railPinned: next });
  };
  // The pinned sidebar is resizable. The width lives in
  // the same device-local appearance store as the pin, so it survives reloads
  // and never syncs to the account. The account menu reads it from the root CSS
  // variable because its popover is portalled out of the rail's subtree.
  const [railWidthState, setRailWidthState] = useState(() => loadAppearance().railWidth);
  const railWidthRef = useRef(railWidthState);
  railWidthRef.current = railWidthState;
  const railDrag = useRef<{ startX: number; startWidth: number } | null>(null);
  const commitRailWidth = (next: number) => {
    const clamped = clampRailWidth(next);
    setRailWidthState(clamped);
    saveAppearance({ ...loadAppearance(), railWidth: clamped });
  };
  // The column reads this variable; writing it before paint means the first
  // frame already carries the stored width instead of the 192px fallback.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--fb-rail-w", `${railWidthState}px`);
  }, [railWidthState]);
  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return;
    event.currentTarget.setPointerCapture?.(event.pointerId);
    railDrag.current = { startX: event.clientX, startWidth: railWidthRef.current };
  };
  const onResizeMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = railDrag.current;
    if (!start) return;
    setRailWidthState(clampRailWidth(start.startWidth + event.clientX - start.startX));
  };
  const onResizeEnd = (event: ReactPointerEvent<HTMLDivElement>) => {
    const start = railDrag.current;
    if (!start) return;
    railDrag.current = null;
    event.currentTarget.releasePointerCapture?.(event.pointerId);
    commitRailWidth(start.startWidth + event.clientX - start.startX);
  };
  const onResizeKey = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const step = event.shiftKey ? RAIL_WIDTH_STEP * 2 : RAIL_WIDTH_STEP;
    if (event.key === "ArrowLeft") { event.preventDefault(); commitRailWidth(railWidthRef.current - step); }
    else if (event.key === "ArrowRight") { event.preventDefault(); commitRailWidth(railWidthRef.current + step); }
    else if (event.key === "Home") { event.preventDefault(); commitRailWidth(RAIL_WIDTH_MIN); }
    else if (event.key === "End") { event.preventDefault(); commitRailWidth(RAIL_WIDTH_MAX); }
  };
  const [keyboardOpen, setKeyboardOpen] = useState(false);

  useEffect(() => {
    const isEditable = () => {
      const el = document.activeElement as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      if (tag !== "INPUT" && tag !== "TEXTAREA" && !el.isContentEditable) return false;
      return !(el as HTMLInputElement).readOnly && !(el as HTMLInputElement).disabled;
    };
    const update = () => {
      // The visual viewport shrinks when the on-screen keyboard opens. Keep
      // the bottom bar out of its way; do not infer keyboard state from scroll.
      // Android's WebView resizes the layout viewport instead (adjustResize),
      // so visualViewport never differs from innerHeight there and the bar sat
      // on top of the focused field. A focused editable field is the reliable
      // keyboard signal on that platform.
      const viewportShrank = !!window.visualViewport &&
        window.innerHeight - window.visualViewport.height > 120;
      // Same tolerant read as applicationAi: a host without the platform id
      // is simply not Android, never a crash in the shell's keyboard probe.
      const androidKeyboard = Capacitor.getPlatform?.() === "android" && isEditable();
      setKeyboardOpen(viewportShrank || androidKeyboard);
    };
    update();
    window.visualViewport?.addEventListener("resize", update);
    document.addEventListener("focusin", update);
    document.addEventListener("focusout", update);
    return () => {
      window.visualViewport?.removeEventListener("resize", update);
      document.removeEventListener("focusin", update);
      document.removeEventListener("focusout", update);
    };
  }, []);

  const rail = layout === "rail";
  const top = layout === "top";
  // The bottom bar sits where the keyboard appears, so it yields that space.
  // The rail is a column beside the content: the keyboard cannot cover it, and
  // hiding it would widen <main> by 6.5rem and pull it back, so it stays.
  // Fullscreen is not probed here (R19 T3): the shell owns that one listener and
  // passes the value down, so the dock and the nav hide together.
  // (This early return sits AFTER every hook in this component: a conditional
  // return above the hover-intent state changed the hook order the moment the
  // keyboard or fullscreen flipped.)

  // More destinations (phone bar). The four bar destinations stay in place; the
  // rest live in one opaque panel anchored above the bar, so the bar never
  // repeats a destination and never grows an icon-only overflow row. The state
  // is local to the bar: the rail and the temporary drawer keep their own,
  // unchanged navigation.
  const [moreOpen, setMoreOpen] = useState(false);
  // The panel/scrim paint from `data-open` in Shell.nav.css; reduced motion is
  // the stylesheet's transition-free arm.
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  // The panel has no separate close control: the More control itself turns into
  // the X, so opening moves focus to the first destination instead.
  const moreFirstRef = useRef<HTMLAnchorElement>(null);
  const morePanelRef = useRef<HTMLDivElement>(null);
  const moreWasOpen = useRef(false);
  // Closing because the reader chose a destination is navigation, not a
  // dismissal: focus must not jump back to the bar control afterwards.
  const restoreMoreFocus = useRef(true);
  const morePanelId = `fb-nav-more-panel-${layoutScope}-${layout}`;
  const closeMore = useCallback((restoreFocus = true) => {
    restoreMoreFocus.current = restoreFocus;
    setMoreOpen(false);
  }, []);
  // One decision, not a session: Escape, a destination, the close control or
  // the scrim closes it. The listener only exists while the panel is open.
  useEffect(() => {
    if (!moreOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      closeMore();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [moreOpen, closeMore]);
  // `inert` is a boolean property in a browser but only an attribute in jsdom,
  // so write the attribute explicitly instead of relying on the prop alone.
  useEffect(() => {
    morePanelRef.current?.toggleAttribute("inert", !moreOpen);
  }, [moreOpen]);
  // Open moves focus into the panel; close returns it to the control that
  // opened it. The first render must not steal focus from the route.
  useEffect(() => {
    if (moreOpen) {
      restoreMoreFocus.current = true;
      moreFirstRef.current?.focus({ preventScroll: true });
    } else if (moreWasOpen.current && restoreMoreFocus.current) {
      moreButtonRef.current?.focus({ preventScroll: true });
    }
    moreWasOpen.current = moreOpen;
  }, [moreOpen]);
  // A real navigation is a decision too: a panel destination, a back step or a
  // deep link, including a query-only move such as `/search?scope=people`.
  useEffect(() => {
    restoreMoreFocus.current = false;
    setMoreOpen(false);
  }, [pathname, search, hash]);
  // The bar unmounts for the keyboard and fullscreen; never restore an open
  // panel when it returns.
  useEffect(() => {
    if (!fullscreen && !(keyboardOpen && layout === "bottom")) return;
    restoreMoreFocus.current = false;
    setMoreOpen(false);
  }, [fullscreen, keyboardOpen, layout]);

  const belongsTo = (root: string) => pathname === root || pathname.startsWith(`${root}/`);
  // People is a Search scope, so the selection cannot be read from the
  // pathname alone. Recovered is a named secondary destination with its own
  // route, so it is claimed here like the rows beside it.
  const peopleScope = new URLSearchParams(search).get("scope") === "people";
  const selectedPath = activePath ?? (belongsTo("/chats") || belongsTo("/connections") ? "/chats"
    : pathname === "/recovered" ? "/recovered"
    : belongsTo("/settings") || belongsTo("/profile") ? "/settings"
    : belongsTo("/my") ? "/my" : belongsTo("/insights") ? "/insights" : belongsTo("/reactions") ? "/reactions"
    : belongsTo("/saved") ? "/saved" : belongsTo("/notifications") ? "/notifications"
    : pathname === "/search" ? (peopleScope ? "/search?scope=people" : "/search") : pathname);

  // One selection indicator for the whole capsule (demo `.rpill`), measured
  // from the pill and the selected word instead of mounted under the selected
  // link. The rail keeps its own Framer layout pill below.
  const pillRef = useRef<HTMLDivElement>(null);
  const [barLayout, setBarLayout] = useState<ReturnType<typeof computeBottomNavLayout> | null>(null);
  const [barInstant, setBarInstant] = useState(true);
  // Whether the measured pair still clears the floating launcher's corner. The
  // dock owns the same-row alignment only when this is true; otherwise it stacks
  // above the bar. Text scale and the safe-area inset therefore cannot push the
  // navigation pair under the launcher.
  const [bottomClear, setBottomClear] = useState(false);
  const applyBarLayout = useRef<((animate: boolean) => void) | null>(null);
  const barFirstLayout = useRef(true);
  const barHasLayout = useRef(false);
  const activeBarIndex = BAR_NAV.findIndex((destination) => destination.to === selectedPath);
  const barLabels = useMemo(() => BAR_NAV.map((destination) => destination.label), []);
  const barState = useRef({ activeIndex: activeBarIndex });
  barState.current = { activeIndex: activeBarIndex };
  // The 21rem tight tier is expressed in rem, so a text-scale change must
  // re-measure even when the viewport did not move.
  const rootFontPx = useRootFontPx();

  useLayoutEffect(() => {
    const pill = pillRef.current;
    if (!pill) {
      barHasLayout.current = false;
      setBarLayout(null);
      // A bar with no box (unmounted, or not yet laid out) has no measured pair,
      // so the dock must fall back to stacking above it.
      setBottomClear(false);
      return;
    }
    const apply = (animate: boolean) => {
      const row = pill.parentElement;
      // The capsule hugs its content, so its own width cannot be the budget:
      // that would freeze the selected word at whatever the previous selection
      // needed. The budget is the row minus the More control, its gap and the
      // capsule's inline padding. The fallback keeps a host without layout
      // (jsdom) on the old pill measurement.
      const more = row?.querySelector<HTMLElement>(".fb-nav-more");
      // `|| 52`, not `??`: a control that has not been laid out yet reports 0,
      // and a zero would credit the row with room the More control occupies.
      const budget = (row?.clientWidth ?? 0) - (more?.offsetWidth || 52) - 8 - 6;
      const inner = budget > 0 ? budget : pill.clientWidth - 6;
      if (!(inner > 0)) {
        barHasLayout.current = false;
        setBarLayout(null);
        setBottomClear(false);
        setBarInstant(false);
        return;
      }
      const tight = (row?.clientWidth ?? 0) > 0 && row!.clientWidth <= 21 * rootFontPx;
      // Measure with the font the selected word is actually painted in: the
      // tight tier and the reader's text scale both change it.
      const paintedLabel = pill.querySelector<HTMLElement>(".fb-nav-link-active .fb-nav-label");
      const painted = paintedLabel ? getComputedStyle(paintedLabel) : null;
      const weight = painted ? Number(painted.fontWeight) || 650 : 650;
      const spacing = painted && painted.letterSpacing !== "normal" ? painted.letterSpacing : "-0.01em";
      const measure = (text: string, fallbackSize: string) => measureNavigationText(
        text,
        painted?.fontSize || fallbackSize,
        weight,
        spacing,
        painted?.fontFamily,
      );
      const build = (expandAll: boolean) => computeBottomNavLayout({
        container: inner,
        activeIndex: barState.current.activeIndex,
        labels: barLabels,
        tight,
        expandAll,
        measureText: measure,
      });
      // The launcher owns the bottom-right corner, so the centred pair has to
      // keep 12px clear of it. Read its real box, which already includes the
      // safe-area right inset; with no launcher mounted only the viewport's own
      // 12px gutter applies.
      const viewportWidth = typeof window === "undefined" ? 0 : window.innerWidth;
      const dockRail = typeof document === "undefined"
        ? null
        : document.querySelector<HTMLElement>(".fb-chat-dock-rail");
      const dockRect = dockRail && typeof dockRail.getBoundingClientRect === "function"
        ? dockRail.getBoundingClientRect()
        : null;
      const rightLimit = dockRect && dockRect.width > 0
        ? dockRect.left - 12
        : viewportWidth - 12;
      const moreWidth = more?.offsetWidth || 52;
      const pairWidth = (widths: readonly number[]) =>
        6 + widths.reduce((total, width) => total + width, 0) + 8 + moreWidth;
      const clearsLauncher = (widths: readonly number[]) => {
        if (viewportWidth <= 0) return false;
        const width = pairWidth(widths);
        const left = (viewportWidth - width) / 2;
        return left >= 12 && left + width <= rightLimit;
      };
      // Name every destination only when the four boxes fit the row and the
      // resulting pair still clears the launcher. The helper checks the row
      // budget; this second check owns the corner, text scale and safe area.
      let next = build(viewportWidth > 0);
      if (next.expanded && !clearsLauncher(next.widths)) next = build(false);
      setBarLayout(next);
      setBottomClear(clearsLauncher(next.widths));
      barHasLayout.current = true;
      // The effective preference, not the OS media query alone: an explicit
      // "full" override must keep the motion even when the OS asks to reduce.
      setBarInstant(!animate || shouldReduceMotion());
    };
    applyBarLayout.current = apply;
    apply(false);
    const onResize = () => apply(false);
    window.addEventListener("resize", onResize);
    const observer = typeof ResizeObserver === "function"
      ? new ResizeObserver(() => apply(false))
      : null;
    observer?.observe(pill);
    // The launcher is a different node from the own pill and it changes on its
    // own: a route can mount or unmount it, and expanding or tucking a rail
    // changes its box from 48px to the full 122px actions capsule. Its box is
    // the corner the centred pair must clear, so a stale read would keep the
    // wide labels on a row that now intersects it. Watch the node itself and
    // rebind when a route swaps it.
    let railObserver: ResizeObserver | null = null;
    let observedRail: HTMLElement | null = null;
    const bindRail = () => {
      const nextRail = typeof document === "undefined"
        ? null
        : document.querySelector<HTMLElement>(".fb-chat-dock-rail");
      if (nextRail === observedRail) return;
      railObserver?.disconnect();
      railObserver = null;
      observedRail = nextRail;
      if (nextRail && typeof ResizeObserver === "function") {
        railObserver = new ResizeObserver(() => apply(false));
        railObserver.observe(nextRail);
      }
      apply(false);
    };
    bindRail();
    const railHost = pill.closest(".fb-app-viewport") ?? document.body;
    const railWatcher = typeof MutationObserver === "function"
      ? new MutationObserver(bindRail)
      : null;
    railWatcher?.observe(railHost, { childList: true, subtree: true });
    return () => {
      window.removeEventListener("resize", onResize);
      observer?.disconnect();
      railObserver?.disconnect();
      railWatcher?.disconnect();
      applyBarLayout.current = null;
    };
  }, [barLabels, rail, layout, fullscreen, keyboardOpen, rootFontPx]);

  // A selection change travels from the visible state. The first paint, a
  // resize and a bar that had no box yet (a secondary route) commit with
  // transitions off, so the bar never flies in from a guess.
  useLayoutEffect(() => {
    const first = barFirstLayout.current;
    barFirstLayout.current = false;
    applyBarLayout.current?.(!first && barHasLayout.current);
  }, [activeBarIndex]);

  useEffect(() => {
    if (!barInstant || !barLayout) return;
    if (typeof requestAnimationFrame !== "function") { setBarInstant(false); return; }
    const frame = requestAnimationFrame(() => setBarInstant(false));
    return () => cancelAnimationFrame(frame);
  }, [barInstant, barLayout]);

  const railPinned = rail && (drawer || railPinnedState);
  // Hovering the icon rail must not open the named
  // panel instantly. A press is usually navigation, not a request to see the
  // overlay expanded, so the pointer has to rest for two seconds before the
  // panel opens. Any press inside the rail cancels the pending expansion.
  const [hoverExpanded, setHoverExpanded] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const cancelHoverExpand = useCallback(() => {
    if (hoverTimer.current !== null) {
      clearTimeout(hoverTimer.current);
      hoverTimer.current = null;
    }
    setHoverExpanded(false);
  }, []);
  const scheduleHoverExpand = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === "touch" || railPinned || hoverTimer.current !== null) return;
    hoverTimer.current = setTimeout(() => {
      hoverTimer.current = null;
      setHoverExpanded(true);
    }, 2000);
  };
  useEffect(() => () => {
    if (hoverTimer.current !== null) clearTimeout(hoverTimer.current);
  }, []);
  useEffect(() => { if (railPinned) cancelHoverExpand(); }, [railPinned, cancelHoverExpand]);
  useEffect(() => {
    if (railPinned || hoverExpanded) dismissHoverLabel();
  }, [railPinned, hoverExpanded, dismissHoverLabel]);
  if (fullscreen || (keyboardOpen && layout === "bottom")) return null;
  const renderDestination = (destination: NavRow, index: number) => {
    const { label, icon: Icon, to } = destination;
    const selected = selectedPath === to;
    const body = <>
      {(rail || top) && selected && (
        <motion.span
          // One layout id per layout and mounted nav: a rail and a bar briefly
          // coexist at the breakpoint, and fixtures would share the pill.
          layoutId={`fb-nav-active-${layout}-${layoutScope}`}
          className="fb-nav-active-bg bg-primary-container"
          transition={motionSprings.snappy}
          aria-hidden="true"
        />
      )}
      <Icon
        size={layout === "bottom" ? 24 : 22}
        strokeWidth={selected ? 2.5 : 2}
        className="fb-nav-icon"
        aria-hidden="true"
      />
      {rail ? (
        railPinned
          ? <span className="fb-nav-label">{label}</span>
          : <span className="fb-nav-label sr-only">{label}</span>
      ) : top ? (
        // The app-level header names every destination. It is a header, not a
        // toolbar, so there is no collapsing word and no tooltip: the label is
        // the control.
        <span className="fb-nav-label">{label}</span>
      ) : (
        // Every bottom word stays mounted and collapses to zero width, so the
        // bar expands it toward the measured selection instead of popping a
        // label into the DOM. The link's aria-label is the accessible name.
        <span className="fb-nav-label" aria-hidden={selected ? undefined : true}>{label}</span>
      )}
    </>;
    const trigger = (
      <MotionLink
        key={to}
        to={to}
        aria-label={label}
        aria-current={selected ? "page" : undefined}
        {...(rail ? hoverLabel(label, "right") : {})}
        onClick={() => {
          if (selected) {
            notifyTabTap();
            if (to === "/") requestHistorySuppression("/");
          }
        }}
        whileTap={pressFeedback.iconButton}
        transition={{ duration: motionDurations.instant }}
        className={`fb-nav-link ${selected ? `fb-nav-link-active${layout === "bottom" ? "" : " text-on-primary-container"}` : "text-on-surface-variant"}`}
        style={layout === "bottom" && barLayout ? { width: `${barLayout.widths[index]}px` } : undefined}
      >
        {body}
      </MotionLink>
    );
    // The rail and the top header name their destinations themselves, so only
    // the bar keeps a tooltip.
    if (rail || top) return trigger;
    return <TooltipTrigger key={label} delay={350}>
      <Focusable>{trigger}</Focusable><Tooltip placement="top" className="fb-nav-tooltip">{label}</Tooltip>
    </TooltipTrigger>;
  };

  const railPrimary = NAV.map(renderDestination);
  const barItems = BAR_NAV.map((destination, index) => renderDestination(destination, index));
  // The temporary drawer keeps its secondary destinations behind one named
  // menu: its narrow panel cannot afford nine rows at once. The trigger wears
  // the same 48px row as a destination and names itself in the expanded panel,
  // so "More" is never an unlabelled glyph. Its pointer-only name grows to the
  // right like the rows above it; a top name would sit on its neighbour.
  const moreActive = NAV_MORE.some((destination) => selectedPath === destination.to);
  const moreRow = (
    <ActionMenu
      key="fb-nav-more"
      label="More"
      triggerClassName={`fb-nav-link ${moreActive ? `fb-nav-link-active${layout === "bottom" ? "" : " text-on-primary-container"}` : "text-on-surface-variant"}`}
      placement="bottom start"
      labelPlacement="right"
      icon={<>
        {moreActive && (
          <motion.span
            layoutId={`fb-nav-active-${layout}-${layoutScope}`}
            className={`fb-nav-active-bg${layout === "bottom" ? "" : " bg-primary-container"}`}
            transition={motionSprings.snappy}
            aria-hidden="true"
          />
        )}
        <MoreHorizontal size={22} className="fb-nav-icon" aria-hidden="true" />
        <span className={`fb-nav-label${railPinned ? "" : " sr-only"}`}>More</span>
      </>}
      items={NAV_MORE.map((destination) => {
        const Icon = destination.icon;
        return {
          id: destination.to,
          label: destination.label,
          icon: <Icon size={18} aria-hidden="true" />,
          onAction: () => navigate(destination.to),
        };
      })}
    />
  );

  // The disclosure card shared by the bottom bar and the app-level top header:
  // one panel, one set of destinations, one close affordance. It is not built
  // into the rail's in-flow list, which names its destinations directly.
  const moreDisclosure = <>
    {/* Both stay mounted so closed geometry is stable; `data-open` owns the
        paint, and the closed state is inert and non-interactive. */}
    <div
      className="fb-nav-scrim"
      aria-hidden="true"
      data-open={moreOpen ? "true" : "false"}
      onClick={() => closeMore()}
    />
    {/* A closed panel must not claim `role="dialog"`: the shell's typing guard
        and HoverLabel treat any mounted dialog as an open layer. */}
    <div
      ref={morePanelRef}
      id={morePanelId}
      className="fb-nav-panel"
      role={moreOpen ? "dialog" : undefined}
      aria-label="More destinations"
      aria-hidden={!moreOpen || undefined}
      inert={!moreOpen || undefined}
      data-open={moreOpen ? "true" : "false"}
    >
      {/* The panel follows the compact tool-grid treatment: square tiles
          over their labels, four to a row, with Create report as the leading
          action tile. There is no heading and no in-panel close control: the
          More control itself is the X, so the panel holds only destinations. */}
      <div className="fb-nav-panel-grid">
        <Link
          ref={moreFirstRef}
          to="/report"
          className="fb-nav-panel-cell fb-nav-panel-cell-create"
          style={{ "--i": 0 } as CSSProperties}
          onClick={() => closeMore(false)}
        >
          <span className="fb-nav-panel-tile">
            <Plus size={22} aria-hidden="true" />
          </span>
          <span className="fb-nav-panel-cell-label">Create report</span>
        </Link>
        {PANEL_NAV.map((destination, index) => {
          const { to, label, icon: Icon } = destination;
          const selected = selectedPath === to;
          return (
            <Link
              key={to}
              to={to}
              aria-current={selected ? "page" : undefined}
              className={`fb-nav-panel-cell ${selected ? "fb-nav-panel-cell-current" : ""}`}
              style={{ "--i": index + 1 } as CSSProperties}
              onClick={() => closeMore(false)}
            >
              <span className="fb-nav-panel-tile">
                <Icon size={22} aria-hidden="true" />
              </span>
              <span className="fb-nav-panel-cell-label">{label}</span>
            </Link>
          );
        })}
      </div>
    </div>
  </>;

  if (rail) {
    return (
      <motion.nav
        aria-label="Primary"
        data-layout="rail"
        data-drawer={drawer ? "true" : undefined}
        data-pinned={railPinned ? "true" : "false"}
        data-hover-expanded={hoverExpanded ? "true" : "false"}
        className="fb-nav-rail shrink-0"
        onPointerEnter={scheduleHoverExpand}
        onPointerLeave={() => { cancelHoverExpand(); dismissHoverLabel(); }}
        onPointerDown={() => { cancelHoverExpand(); dismissHoverLabel(); }}
        variants={fadeVariants}
        initial="hidden"
        animate="visible"
        exit="exit"
        transition={{ duration: motionDurations.fast, ease: motionEasings.out }}
      >
        <div className="fb-nav-rail-head">
          {drawer ? <>
            {/* A temporary drawer is already named: its head identifies the app
                and offers the one control it needs, a close button. */}
            <span className="fb-nav-brand fb-nav-brand-static">
              <BrandMark size={28} shape="tile" alt="" className="fb-nav-brand-mark" />
              <span className="fb-nav-wordmark">Norfold</span>
            </span>
            <button type="button" className="fb-nav-drawer-close" data-nav-drawer-close
              aria-label="Close navigation" onClick={onCloseDrawer}>
              <X size={20} aria-hidden="true" />
            </button>
          </> : <>
            {/* The app mark is the expand/collapse control
                and sits in the head at every width. The wordmark joins it only
                when the panel is named (pinned, hover- or focus-expanded);
                collapsed, the rail shows only its mark, never a reserved strip
                beside it.
                aria-pressed keeps the control a stateful toggle for assistive
                tech and existing tests. */}
            <button
              type="button"
              className="fb-nav-brand"
              aria-pressed={railPinned}
              aria-label={railPinned ? "Collapse navigation" : "Expand navigation"}
              onClick={toggleRailPin}
            >
              <BrandMark size={28} shape="tile" alt="" className="fb-nav-brand-mark" />
              <span className="fb-nav-wordmark">Norfold</span>
            </button>
          </>}
        </div>
        {/* The rail scrolls, the identity control never does: Settings lives
            inside that control (R1), so it has to stay reachable however many
            destinations the rail carries. */}
        <div className="fb-nav-rail-scroll">
          {/* The in-flow column has room to name every destination, so the
              secondary rows follow the primaries under a hairline. Only the
              temporary phone drawer, whose panel is narrower than the screen,
              keeps the named More disclosure. */}
          <div className="fb-nav-rail-list">
            {railPrimary}
            {drawer ? moreRow : (
              <>
                <div className="fb-nav-rail-divider" role="presentation" aria-hidden="true" />
                {NAV_MORE.map(renderDestination)}
              </>
            )}
          </div>
        </div>
        {drawer
          ? <OverlayDepthProvider depth={4}><AccountMenu onOpenSettings={onOpenSettings} /></OverlayDepthProvider>
          : <AccountMenu onOpenSettings={onOpenSettings} />}
        {railPinned && !drawer && <div role="separator" aria-orientation="vertical" aria-label="Resize navigation"
          aria-valuenow={railWidthState} aria-valuemin={RAIL_WIDTH_MIN} aria-valuemax={RAIL_WIDTH_MAX}
          aria-valuetext={`${railWidthState} pixels`} tabIndex={0} className="fb-nav-rail-resize"
          onPointerDown={onResizeStart} onPointerMove={onResizeMove} onPointerUp={onResizeEnd}
          onPointerCancel={onResizeEnd} onKeyDown={onResizeKey} />}
      </motion.nav>
    );
  }

  if (top) {
    return (
      <motion.nav
        aria-label="Primary"
        data-layout="top"
        className="fb-nav-top shrink-0"
        variants={fadeUpVariants}
        initial="hidden"
        animate="visible"
        exit="exit"
        transition={{ duration: motionDurations.fast, ease: motionEasings.out }}
      >
        <div className="fb-nav-top-inner">
          <div className="fb-nav-top-links">{barItems}</div>
          <motion.button
            ref={moreButtonRef}
            type="button"
            className="fb-nav-top-more"
            aria-label={moreOpen ? "Close destinations" : "More destinations"}
            aria-expanded={moreOpen}
            aria-controls={morePanelId}
            data-open={moreOpen ? "true" : "false"}
            onClick={() => setMoreOpen((open) => !open)}
            whileTap={pressFeedback.iconButton}
            transition={{ duration: motionDurations.instant }}
          >
            <Plus size={20} className="fb-nav-top-more-icon" aria-hidden="true" />
            <span className="fb-nav-top-more-label">More</span>
          </motion.button>
        </div>
        {moreDisclosure}
      </motion.nav>
    );
  }

  // `data-clear` is the measured answer to "does the pair clear the launcher?".
  // The dock's stylesheet reads it to choose same-row instead of guessing from
  // width, so text scale and the safe-area inset are honoured.
  return (
    <motion.nav
      aria-label="Primary"
      data-layout="bottom"
      data-floating={floating ? "true" : "false"}
      data-clear={bottomClear ? "true" : undefined}
      className="fb-nav-slot shrink-0"
      variants={fadeUpVariants}
      initial="hidden"
      animate="visible"
      exit="exit"
      transition={{ duration: motionDurations.fast, ease: motionEasings.out }}
    >
      {moreDisclosure}
      <div className="fb-nav-row">
        <div
          ref={pillRef}
          className={`fb-nav-pill${barLayout ? " measured" : ""}${barInstant ? " instant" : ""}`}
          data-expanded={barLayout?.expanded ? "true" : undefined}
        >
          {/* One indicator for the capsule, not one per selected link. Its
              left/width come from the measured layout and slide on the demo's
              curve; the rail keeps its own per-row pill. */}
          <span
            className="fb-nav-active-bg"
            aria-hidden="true"
            data-visible={activeBarIndex >= 0 ? "true" : "false"}
            style={barLayout
              ? { left: `${barLayout.indicatorLeft}px`, width: `${barLayout.indicatorWidth}px` }
              : undefined}
          />
          {barItems}
        </div>
        <motion.button
          ref={moreButtonRef}
          type="button"
          className="fb-nav-more bg-primary text-on-primary"
          aria-label={moreOpen ? "Close destinations" : "More destinations"}
          aria-expanded={moreOpen}
          aria-controls={morePanelId}
          data-open={moreOpen ? "true" : "false"}
          onClick={() => setMoreOpen((open) => !open)}
          whileTap={pressFeedback.iconButton}
          transition={{ duration: motionDurations.instant }}
        >
          <Plus size={24} className="fb-nav-more-icon" aria-hidden="true" />
        </motion.button>
      </div>
    </motion.nav>
  );
}
