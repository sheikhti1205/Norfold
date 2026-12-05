/**
 * Primary-navigation layout.
 *
 * Automatic uses the rail where a side column fits and Bottom otherwise.
 * Chats can move Bottom to the top without changing the saved layout.
 *
 * The width gate is `useWideViewport` (the single owner of the rail breakpoint,
 * derived from `COMPACT_MAX_PX` in `responsive.ts`); this module only decides
 * how the stored preference resolves against it. One resolver, no second media
 * query, no parallel nav system. `Shell` turns a rail on a narrow viewport into
 * the drawer; the resolver itself only names the chosen style.
 */
import { createContext, createElement, useContext, useSyncExternalStore, type ReactNode } from "react";
import { APPEARANCE_EVENT, APPEARANCE_STORAGE_KEY, DEFAULT_APPEARANCE, loadAppearance, useAppearance, type NavLayout } from "../appearance";
import { useWideViewport } from "./responsive";

/**
 * What the stored preference renders as at this viewport width, without route
 * context. Automatic uses the rail where a side column fits and Bottom otherwise.
 */
export function resolveNavLayout(
  preference: NavLayout,
  wideViewport: boolean,
): NavLayout {
  if (preference === "auto") return wideViewport ? "rail" : "bottom";
  return preference;
}

/** The shell distinguishes a chat list from a conversation-only thread. */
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

/** Apply the optional Chats override only after computing the base layout. */
export function resolveNavLayoutForRoute(
  preference: NavLayout,
  wideViewport: boolean,
  route: NavRoute,
  topNavInChats = DEFAULT_APPEARANCE.topNavInChats,
): NavLayout {
  const layout = resolveNavLayout(preference, wideViewport);
  return topNavInChats && layout === "bottom" && route !== "other" ? "top" : layout;
}

/** The layout the shell should render right now. */
export function useNavLayout(pathname?: string): NavLayout {
  const { settings } = useAppearance();
  const wideViewport = useWideViewport();
  const route = pathname === undefined ? "other" : navRouteFor(pathname);
  return resolveNavLayoutForRoute(settings.navLayout, wideViewport, route, settings.topNavInChats);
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
  const wideViewport = useWideViewport();
  const route = pathname === undefined ? "other" : navRouteFor(pathname);
  return useSyncExternalStore(
    subscribeToStoredLayout,
    () => {
      const { navLayout, topNavInChats } = loadAppearance();
      return resolveNavLayoutForRoute(navLayout, wideViewport, route, topNavInChats);
    },
    () => "bottom" as NavLayout,
  );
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
