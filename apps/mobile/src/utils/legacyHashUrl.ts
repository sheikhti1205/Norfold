/**
 * Continuity for addresses minted by the retired hash router.
 *
 * Every route used to live after `#/`, so an old bookmark, a shared link or a
 * restored tab still arrives as `/#/settings`. Routing now reads ordinary
 * paths, so the hash is rewritten in place once at boot, before anything reads
 * the URL. A hash that is not `#/…` is page structure (`#detail-comments`), not
 * a route, and is left exactly as it is.
 */
export function migrateLegacyHashUrl(
  loc: Pick<Location, "hash" | "origin" | "search"> = window.location,
  replace: (url: string) => void = (url) => window.history.replaceState(window.history.state, "", url),
): string | null {
  if (!loc.hash.startsWith("#/")) return null;
  // The remainder already starts with `/`; resolving it against the origin
  // separates path, query and fragment without trusting a host in the hash.
  const inner = new URL(loc.hash.slice(1), loc.origin);
  // A bare `#/` carries no query of its own, so the address keeps the one it
  // arrived with. Anything else is the route's own query, never both.
  const target = `${inner.pathname}${inner.search || loc.search}${inner.hash}`;
  replace(target);
  return target;
}
