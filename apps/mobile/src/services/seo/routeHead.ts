/**
 * Per-route document head for the static public pages.
 *
 * The served index.html used to carry one static canonical pointing at "/", so
 * every route (the legal pages included) told Google it was a duplicate of the
 * homepage. Search Console reflected exactly that: one indexed URL and one
 * sitemap entry.
 *
 * Only these pages are indexable by product decision. Reports and profiles are
 * user data: every other path gets an explicit noindex and no canonical rather
 * than a wrong one.
 */

export interface RouteHead {
  title: string;
  description: string | null;
  canonical: string | null;
  robots: "index,follow" | "noindex,nofollow";
}

export interface PublicPage {
  /** Exact pathname, no trailing slash. */
  path: string;
  title: string;
  description: string;
}

const SITE_NAME = "Norfold";

/**
 * Canonical origin. A preview host or a `www` alias must never mint a second
 * canonical for the same page, so the origin is a constant rather than the
 * address bar. `findbackapp.social` is the same origin the robots file, the
 * sitemap and the share renderer already publish.
 */
export const CANONICAL_ORIGIN = "https://findbackapp.social";

export const PUBLIC_PAGES: readonly PublicPage[] = [
  {
    path: "/",
    title: "Norfold — lost and found, reunited",
    description:
      "Norfold connects people who have lost something with people who found it. Post a report, compare matches, and arrange the return.",
  },
  {
    path: "/privacy",
    title: "Privacy policy · Norfold",
    description: "What Norfold stores, why it stores it, and how to have it deleted.",
  },
  {
    path: "/terms",
    title: "Terms of use · Norfold",
    description: "The rules for using Norfold, and what the service does and does not promise.",
  },
  {
    path: "/community-guidelines",
    title: "Community guidelines · Norfold",
    description: "How people are expected to behave when posting reports and contacting each other.",
  },
  {
    path: "/delete-account",
    title: "Delete your account · Norfold",
    description: "Request deletion of a Norfold account and the data tied to it, without signing in.",
  },
];

/** Query, hash and trailing slashes never change which page is being read. */
function normalizePath(pathname: string): string {
  const withoutQuery = (pathname.split("?")[0] ?? "").split("#")[0] ?? "";
  const trimmed = withoutQuery.replace(/\/+$/, "");
  return trimmed === "" ? "/" : trimmed;
}

/** Head for one address. Unknown paths are never offered to search engines. */
export function resolveRouteHead(pathname: string, origin: string = CANONICAL_ORIGIN): RouteHead {
  const path = normalizePath(pathname);
  const page = PUBLIC_PAGES.find((candidate) => candidate.path === path);
  if (!page) {
    return { title: SITE_NAME, description: null, canonical: null, robots: "noindex,nofollow" };
  }
  const base = origin.replace(/\/+$/, "");
  return {
    title: page.title,
    description: page.description,
    canonical: path === "/" ? `${base}/` : `${base}${path}`,
    robots: "index,follow",
  };
}

function upsertMeta(
  doc: Document,
  attribute: "name" | "property",
  key: string,
  content: string | null,
): void {
  const selector = `meta[${attribute}="${key}"]`;
  const existing = doc.head.querySelector<HTMLMetaElement>(selector);
  if (content === null) {
    existing?.remove();
    return;
  }
  const tag = existing ?? doc.createElement("meta");
  tag.setAttribute(attribute, key);
  tag.setAttribute("content", content);
  if (!existing) doc.head.appendChild(tag);
}

function upsertCanonical(doc: Document, href: string | null): void {
  const existing = doc.head.querySelector<HTMLLinkElement>('link[rel="canonical"]');
  if (href === null) {
    existing?.remove();
    return;
  }
  const link = existing ?? doc.createElement("link");
  link.setAttribute("rel", "canonical");
  link.setAttribute("href", href);
  if (!existing) doc.head.appendChild(link);
}

/** Write one head descriptor to the document. A no-DOM caller is a no-op. */
export function applyRouteHead(
  head: RouteHead,
  doc: Document | null = typeof document === "undefined" ? null : document,
): void {
  if (!doc) return;
  doc.title = head.title;
  upsertMeta(doc, "name", "description", head.description);
  upsertMeta(doc, "name", "robots", head.robots);
  upsertCanonical(doc, head.canonical);
  upsertMeta(doc, "property", "og:title", head.title);
  upsertMeta(doc, "property", "og:description", head.description);
  upsertMeta(doc, "property", "og:url", head.canonical);
}
