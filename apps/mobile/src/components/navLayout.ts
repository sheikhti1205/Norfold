/**
 * Primary-navigation layout.
 *
 * `auto` uses the app-level top header in Chats (the list, and a wide active
 * thread) and the legacy responsive navigation elsewhere: the rail where a side
 * column fits, the bottom bar otherwise. `top` always keeps the app-level
 * header; `bottom` always keeps the bar, floating over a wide canvas instead of
 * turning into a rail; `rail` is the reader's choice on every width: it renders
 * the in-flow column where there is room and a temporary overlay drawer on a
 * phone. It is no longer silently exchanged for the bottom bar — the navigation
 * style is the reader's decision, not one this module makes for them. The
 * stored preference is never rewritten by a resize or a route change; it only
 * decides what renders.
 *
 * The width gate is `useWideViewport` (the single owner of the rail breakpoint,
 * derived from `COMPACT_MAX_PX` in `responsive.ts`); this module only decides
 * how the stored preference resolves against it. One resolver, no second media
 * query, no parallel nav system. `Shell` turns a rail on a narrow viewport into
 * the drawer; the resolver itself only names the chosen style.
 */
import { createContext, createElement, useContext, useSyncExternalStore, type ReactNode } from "react";
import { APPEARANCE_EVENT, APPEARANCE_STORAGE_KEY, loadAppearance, useAppearance, type NavLayout } from "../appearance";
import { useWideViewport } from "./responsive";

/**
 * What the stored preference renders as at this viewport width, without route
 * context. Automatic is the legacy responsive answer: the rail where a side
 * column fits, the bottom bar on a phone. `Shell` uses the route-aware resolver
 * below, which gives Chats the app-level top header under Automatic.
 */
export function resolveNavLayout(
  preference: NavLayout,
  wideViewport: boolean,
): NavLayout {
  if (preference === "auto") return wideViewport ? "rail" : "bottom";
  return preference;
}

/** The three route families Automatic treats differently. */
export type NavRoute = "chat-list" | "chat-thread" | "other";

/**
 * Classify the current pathname for the navigation resolver. The chat list is
 * the exact `/chats` address (and its legacy `/connections` redirect); both
 * `/chats/:id` and the legacy `/connections/:id` are active conversation
 * threads.
 */
export function navRouteFor(pathname: string): NavRoute {
  if (
    pathname === "/chats" || pathname === "/chats/"
    || pathname === "/connections" || pathname === "/connections/"
  ) return "chat-list";
  if (pathname.startsWith("/chats/") || pathname.startsWith("/connections/")) return "chat-thread";
  return "other";
}

/**
 * Route-aware Automatic: Chats uses the app-level top header — the list at
 * every width, an active thread once the workspace is wide enough for the
 * three panes. Every other route keeps Automatic's existing responsive
 * behaviour (rail where it fits, bottom bar on a phone). An explicit Top,
 * Bottom or Side choice is returned unchanged; a route or resize never rewrites
 * the stored preference.
 */
export function resolveNavLayoutForRoute(
  preference: NavLayout,
  wideViewport: boolean,
  route: NavRoute,
): NavLayout {
  if (preference !== "auto") return preference;
  if (route === "chat-list") return "top";
  if (route === "chat-thread" && wideViewport) return "top";
  return wideViewport ? "rail" : "bottom";
}

/**
 * The layout the shell should render right now.
 *
 * With a pathname the resolver is route-aware (Automatic becomes Top in Chats);
 * without one it keeps the legacy responsive answer, which is what the
 * settings setup preview and the visual fixture read.
 */
export function useNavLayout(pathname?: string): NavLayout {
  const { settings } = useAppearance();
  const wideViewport = useWideViewport();
  if (pathname === undefined) return resolveNavLayout(settings.navLayout, wideViewport);
  return resolveNavLayoutForRoute(settings.navLayout, wideViewport, navRouteFor(pathname));
}

/**
 * The stored layout without re-applying the appearance.
 *
 * Route chrome (TopUtilities) lives inside the fixture's review surface, where
 * one page-wide text hold must remain the only root-font-size writer. Reading
 * the same preference through a side-effect-free subscription keeps that owner
 * singular while still reacting to a layout change.
 */
function subscribeToStoredLayout(onChange: () => void): () => void {
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === APPEARANCE_STORAGE_KEY) onChange();
  };
  window.addEventListener(APPEARANCE_EVENT, onChange);
  window.addEventListener("storage", onStorage);
  return () => {
    window.removeEventListener(APPEARANCE_EVENT, onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useStoredNavLayout(pathname?: string): NavLayout {
  const preference = useSyncExternalStore(
    subscribeToStoredLayout,
    () => loadAppearance().navLayout,
    () => "bottom" as NavLayout,
  );
  const wideViewport = useWideViewport();
  // Route chrome (TopUtilities, the chat dock) must agree with the layout the
  // shell actually paints: with a pathname, Automatic in Chats is the top
  // header, not the rail this hook used to report. Without one it keeps the
  // legacy answer for callers that have no route (setup previews, fixture).
  if (pathname === undefined) return resolveNavLayout(preference, wideViewport);
  return resolveNavLayoutForRoute(preference, wideViewport, navRouteFor(pathname));
}

/**
 * Whether the shell is currently painting an in-flow side rail.
 *
 * The shell's chrome (Home's row, the name anchored beside the rail) needs to
 * know this without repeating the breakpoint, and it must be false wherever a
 * rail is not actually on screen: a phone drawer, a chrome-free route, the dev
 * fixture, or any surface rendered outside the shell. `Shell` owns the answer,
 * so it publishes one value from the same expression that mounts the rail: the
 * outside wordmark cannot outlive the column it belongs to. The default is
 * `false`, which is why a header rendered on its own never grows a stray brand.
 */
const InlineRailContext = createContext(false);

export function useInlineRail(): boolean {
  return useContext(InlineRailContext);
}

export function InlineRailProvider({ show, children }: { show: boolean; children: ReactNode }) {
  return createElement(InlineRailContext.Provider, { value: show }, children);
}
