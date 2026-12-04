import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Heart, Search, ThumbsDown } from "lucide-react";
import type { Category, PostItem, PostStatus } from "@norfold/shared";
import { useSearchParams } from "react-router";
import { AppBar } from "../components/AppBar";
import { PostLink } from "../components/PostNavigation";
import { PostTypeBadge } from "../components/PostTypeBadge";
import { toggleGlobalSearch } from "../components/globalSearch";
import { EmptyView, ErrorView, Skeleton } from "../components/uiPrimitives";
import { useAuth } from "../auth";
import { fetchMyReactions, type FeedFilters } from "../services/posts";
import { friendlyError } from "../utils/friendlyErrors";
import { timeAgo } from "../utils/dates";

/**
 * Liked / Disliked — the reader's own reaction collection.
 *
 * TWO SECTIONS, ONE BOUNDARY. Liked is the account's LIKE rows (including the
 * historical LOVE alias); Disliked is its DISLIKE rows. Both are read through
 * `fetchMyReactions`, whose SQL takes no user id: membership always comes from
 * the caller's own session, so a report that is merely discoverable — or that
 * only another account reacted to — can never appear here. The two sections
 * share the query and filters that the search overlay writes to the URL, and
 * each keeps its own keyset pagination so a match past the first page is still
 * reachable. There is no mode selector: the collection is fixed.
 */

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** A real calendar day, or "" so an impossible bound is simply absent. */
function validDay(value: string | null): string {
  if (!value || !ISO_DATE.test(value)) return "";
  const day = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().slice(0, 10) === value ? value : "";
}

/**
 * The query and filters the overlay writes to `/reactions`. The page applies
 * the same validity rules as the overlay: a reversed or impossible range is not
 * a filter, so it can neither hide rows nor claim a search is in force.
 */
function readReactionFilters(params: URLSearchParams): FeedFilters {
  const type = params.get("type");
  const from = validDay(params.get("dateFrom"));
  const to = validDay(params.get("dateTo"));
  const reversed = Boolean(from && to && from > to);
  return {
    q: (params.get("q") ?? "").trim() || undefined,
    type: type === "LOST" || type === "FOUND" ? type : "",
    category: (params.get("category") ?? "") as Category | "",
    status: (params.get("status") ?? "") as PostStatus | "",
    sort: params.get("sort") === "oldest" ? "oldest" : "newest",
    dateFrom: reversed ? undefined : from || undefined,
    dateTo: reversed ? undefined : to || undefined,
  };
}

function hasActiveFilters(filters: FeedFilters): boolean {
  return Boolean(
    filters.q || filters.type || filters.category || filters.status ||
    filters.dateFrom || filters.dateTo || filters.sort === "oldest",
  );
}

type ReactionSide = "liked" | "disliked";

interface ReactionCollectionState {
  items: PostItem[];
  total: number;
  loading: boolean;
  loadingMore: boolean;
  error: string | null;
  hasMore: boolean;
  loadMore: () => void;
  retry: () => void;
}

/** Everything the read depends on, so a filter edit starts a new collection. */
function requestSignature(filters: FeedFilters, side: ReactionSide): string {
  return JSON.stringify([
    side,
    filters.q ?? "",
    filters.type ?? "",
    filters.category ?? "",
    filters.status ?? "",
    filters.sort ?? "",
    filters.dateFrom ?? "",
    filters.dateTo ?? "",
  ]);
}

/**
 * One side of the collection, paginated by the server's keyset cursor.
 *
 * A late answer is dropped when the filters move on or the hook unmounts: the
 * generation counter is bumped on every load and on cleanup, so a response from
 * a previous query can never replace the current rows. The account/session fence
 * lives above this hook (the page is keyed by account + auth session), so a
 * sign-in change remounts both sections instead of reusing the prior answers.
 */
function useReactionCollection(filters: FeedFilters, side: ReactionSide): ReactionCollectionState {
  const signature = requestSignature(filters, side);
  // `load` is stable per side; it reads the latest filters through this ref so a
  // "Show more" tap can never paginate with a stale query.
  const filtersRef = useRef(filters);
  filtersRef.current = filters;
  const [items, setItems] = useState<PostItem[]>([]);
  const [total, setTotal] = useState(0);
  const [loading, setLoading] = useState(true);
  const [loadingMore, setLoadingMore] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const cursorRef = useRef<string | null>(null);
  const hasMoreRef = useRef(false);
  const generationRef = useRef(0);

  const load = useCallback(async (cursor: string | null, append: boolean) => {
    const generation = ++generationRef.current;
    if (append) setLoadingMore(true);
    else setLoading(true);
    setError(null);
    try {
      const page = await fetchMyReactions({ ...filtersRef.current, reactions: side }, cursor ?? undefined);
      if (generation !== generationRef.current) return;
      cursorRef.current = page.nextCursor;
      hasMoreRef.current = page.nextCursor !== null;
      setItems((prev) => (append ? [...prev, ...page.items] : page.items));
      if (!append) setTotal(page.total);
    } catch (err) {
      if (generation !== generationRef.current) return;
      setError(friendlyError(err).message);
      if (!append) setItems([]);
    } finally {
      if (generation === generationRef.current) {
        setLoading(false);
        setLoadingMore(false);
      }
    }
  }, [side]);

  useEffect(() => {
    cursorRef.current = null;
    hasMoreRef.current = false;
    setItems([]);
    setTotal(0);
    setError(null);
    void load(null, false);
    return () => { generationRef.current += 1; };
  }, [signature, load]);

  const loadMore = useCallback(() => {
    if (cursorRef.current) void load(cursorRef.current, true);
  }, [load]);
  const retry = useCallback(() => {
    cursorRef.current = null;
    void load(null, false);
  }, [load]);

  return {
    items,
    total,
    loading,
    loadingMore,
    error,
    hasMore: hasMoreRef.current,
    loadMore,
    retry,
  };
}

export function Reactions() {
  const { user, authSessionId } = useAuth();
  if (!user) return <SignedOutReactions />;
  // Fence every section to one account AND one auth session. A replacement
  // session remounts the readers, so no prior account's rows can survive.
  return <ScopedReactions key={`${user.id}:${authSessionId ?? ""}`} />;
}

function SignedOutReactions() {
  return <div className="h-full overflow-y-auto fb-route-scroller">
    <AppBar title="Reactions" backTo="/" backLabel="Back to Home" utilities={false} />
    <EmptyView
      icon={<Heart size={28} aria-hidden />}
      title="Sign in to see your reactions"
      subtitle="Reports you liked or disliked appear here once you sign in."
    />
  </div>;
}

function ScopedReactions() {
  const [params] = useSearchParams();
  const filters = readReactionFilters(params);
  const liked = useReactionCollection(filters, "liked");
  const disliked = useReactionCollection(filters, "disliked");
  const filtered = hasActiveFilters(filters);

  return <div className="h-full overflow-y-auto fb-route-scroller">
    <AppBar
      title="Reactions"
      subtitle="The reports you liked or disliked."
      backTo="/"
      backLabel="Back to Home"
      utilities={false}
      actions={<button
        type="button"
        className="fb-icon-control"
        aria-label="Search liked and disliked reports"
        onClick={(event) => toggleGlobalSearch(event.currentTarget)}
      >
        <Search size={20} aria-hidden="true" />
      </button>}
    />
    <div className="space-y-6 py-5">
      {filtered && <p className="px-4 text-sm text-on-surface-variant" data-testid="reactions-search-note">
        Showing the matches in your search.
      </p>}
      <ReactionSection
        id="liked-reports"
        title="Liked reports"
        emptyTitle="No liked reports yet"
        emptySubtitle="Reports you like appear here."
        icon={<Heart size={18} aria-hidden />}
        state={liked}
      />
      <ReactionSection
        id="disliked-reports"
        title="Disliked reports"
        emptyTitle="No disliked reports yet"
        emptySubtitle="Reports you dislike appear here."
        icon={<ThumbsDown size={18} aria-hidden />}
        state={disliked}
      />
    </div>
  </div>;
}

/**
 * One collection section: its count, its states, and its rows. A failed append
 * keeps the rows already read and offers another try, so a transient error is
 * never mistaken for the end of the collection.
 */
function ReactionSection({
  id,
  title,
  emptyTitle,
  emptySubtitle,
  icon,
  state,
}: {
  id: string;
  title: string;
  emptyTitle: string;
  emptySubtitle: string;
  icon: ReactNode;
  state: ReactionCollectionState;
}) {
  const headingId = `${id}-heading`;
  return <section aria-labelledby={headingId} className="flex flex-col gap-2">
    <div className="flex items-baseline justify-between px-4">
      <h2 id={headingId} className="flex items-center gap-2 text-lg font-semibold text-on-surface">
        <span className="text-on-surface-variant" aria-hidden="true">{icon}</span>
        {title}
      </h2>
      {!state.loading && !state.error && <span className="text-sm text-on-surface-variant">{state.total}</span>}
    </div>

    {state.loading && state.items.length === 0 ? (
      <div className="flex flex-col gap-3 px-4" data-testid={`${id}-loading`}>
        <Skeleton label={`Loading ${title.toLowerCase()}`} height={60} />
        <Skeleton height={60} />
      </div>
    ) : state.error && state.items.length === 0 ? (
      <ErrorView message={state.error} onRetry={state.retry} />
    ) : state.items.length === 0 ? (
      <EmptyView icon={icon} title={emptyTitle} subtitle={emptySubtitle} titleId={`${id}-empty`} />
    ) : (
      <>
        {state.error && <div className="mx-4 flex items-center justify-between gap-3 rounded-m3-sm border border-outline-variant px-3 py-2" role="alert">
          <span className="text-sm text-on-surface-variant">{state.error}</span>
          <button
            type="button"
            onClick={state.retry}
            className="min-h-[44px] shrink-0 text-sm font-medium underline"
          >
            Try again
          </button>
        </div>}
        <ul className="flex flex-col" data-testid={`${id}-list`}>
          {state.items.map((post) => <ReactionRow key={post.id} post={post} />)}
        </ul>
        {state.hasMore && <div className="px-4">
          <button
            type="button"
            onClick={state.loadMore}
            disabled={state.loadingMore}
            className="min-h-[48px] rounded-m3-sm border border-outline-variant px-3 py-2 text-sm font-medium text-on-surface disabled:opacity-60"
          >
            {state.loadingMore ? "Loading more…" : `Show more ${title.toLowerCase()}`}
          </button>
        </div>}
      </>
    )}
  </section>;
}

/** One report in a collection: its type badge, title and a light meta line. */
function ReactionRow({ post }: { post: PostItem }) {
  return <li className="flex items-center border-b border-outline-variant px-4">
    <PostLink
      to={`/posts/${post.id}`}
      className="flex min-h-[60px] min-w-0 flex-1 items-center gap-3 py-2"
    >
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-2">
          <PostTypeBadge type={post.type} />
          <span className="block min-w-0 truncate text-[15px] font-medium text-on-surface">
            {post.title}
          </span>
        </span>
        <span className="block truncate text-xs text-on-surface-variant">
          {post.category} · {timeAgo(post.createdAt)}
        </span>
      </span>
    </PostLink>
  </li>;
}
