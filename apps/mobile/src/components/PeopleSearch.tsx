import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router";
import type { SearchedProfile } from "@norfold/shared";
import { UsersRound } from "lucide-react";
import { useAuth } from "../auth";
import { fetchAccountIdentities } from "../services/accountLabels";
import { useMessaging } from "../services/messaging/useMessaging";
import type { ConversationProjection } from "../services/messaging/conversationIndex";
import { normalizePeopleQuery, searchPeople, type PeopleSearchCursor } from "../services/people";
import { fetchFeed } from "../services/posts";
import { EmptyState } from "./PostCard";
import { UserAvatar } from "./UserAvatar";
import { ProfilePreview } from "./ProfilePreview";

/** Enough to prove the place is populated without becoming a directory dump. */
const SUGGESTION_LIMIT = 12;

/** The one people-discovery request policy, shared by the directory and search. */
export interface PeopleSearchState {
  items: SearchedProfile[];
  nextCursor: PeopleSearchCursor | null;
  busy: boolean;
  loaded: boolean;
  failed: boolean;
  /** Append the next cursor page. */
  loadMore: () => void;
  /** Retry the page that failed (or the first page). */
  retry: () => void;
}

interface PeoplePageState {
  /** The `(account, normalized query)` these rows belong to. */
  key: string;
  items: SearchedProfile[];
  nextCursor: PeopleSearchCursor | null;
  loaded: boolean;
  failed: boolean;
}

const EMPTY_PAGE: PeoplePageState = { key: "", items: [], nextCursor: null, loaded: false, failed: false };

/**
 * One short-lived query per account, with no cross-account result cache.
 *
 * The people directory and the Home search's People mode both read people
 * through this hook, so there is one discovery request policy: normalized
 * input, a debounce, an abortable request and cursor pagination that never
 * appends a duplicate row. An empty query asks nothing and clears the rows —
 * emptiness is the page's default state, not a "no results" claim.
 *
 * The returned rows always belong to the query/account that is current: a
 * response that resolves after the query, the account or the component moved
 * on is dropped, even when the transport ignores the abort signal. The rows are
 * also gated on the current key at render time, so an account or query change
 * cannot paint the previous result set even for the frame before the effect
 * clears it.
 */
export function usePeopleSearch(
  query: string,
  accountId: string | null,
  options: { limit?: number; debounceMs?: number } = {},
): PeopleSearchState {
  const normalized = normalizePeopleQuery(query);
  const limit = options.limit;
  const debounceMs = options.debounceMs ?? 250;
  const key = `${accountId ?? ""}\u0000${normalized}`;
  const [page, setPage] = useState<PeoplePageState>(EMPTY_PAGE);
  const [busy, setBusy] = useState(false);
  const controller = useRef<AbortController | null>(null);
  const pending = useRef(false);

  const load = useCallback(async (cursor: PeopleSearchCursor | null) => {
    const owner = controller.current;
    if (!accountId || !normalized || normalized.length > 80) return;
    if (!owner || owner.signal.aborted || pending.current) return;
    pending.current = true; setBusy(true);
    setPage((previous) => (previous.key === key ? { ...previous, failed: false } : previous));
    try {
      const next = await searchPeople(normalized, { cursor, signal: owner.signal, limit });
      if (owner.signal.aborted || controller.current !== owner) return;
      setPage((previous) => {
        const base = previous.key === key ? previous : { ...EMPTY_PAGE, key };
        return {
          key,
          items: [...new Map(
            (cursor ? [...base.items, ...next.items] : next.items).map((person) => [person.id, person]),
          ).values()],
          nextCursor: next.nextCursor,
          loaded: true,
          failed: false,
        };
      });
    } catch {
      if (!owner.signal.aborted && controller.current === owner) {
        setPage((previous) => (previous.key === key
          ? { ...previous, loaded: true, failed: true }
          : { ...EMPTY_PAGE, key, loaded: true, failed: true }));
      }
    } finally {
      if (!owner.signal.aborted && controller.current === owner) {
        pending.current = false;
        setBusy(false);
      }
    }
  }, [accountId, key, limit, normalized]);

  useEffect(() => {
    const owner = new AbortController();
    controller.current = owner;
    pending.current = false;
    // A new query or account is a new result set: prior rows must not survive
    // the change while the next request is still out.
    setPage({ ...EMPTY_PAGE, key });
    setBusy(false);
    const usable = accountId !== null && normalized !== "" && normalized.length <= 80;
    if (!usable) {
      return () => { owner.abort(); };
    }
    const timer = setTimeout(() => { void load(null); }, debounceMs);
    return () => { clearTimeout(timer); owner.abort(); };
  }, [accountId, debounceMs, key, load, normalized]);

  // The rendered rows are the ones the current key owns; a stale page is not
  // read even before the effect above clears it.
  const active = page.key === key ? page : EMPTY_PAGE;
  const loadMore = useCallback(() => {
    if (page.key === key) void load(page.nextCursor);
  }, [key, load, page.key, page.nextCursor]);
  const retry = useCallback(() => {
    if (page.key === key) void load(page.nextCursor);
  }, [key, load, page.key, page.nextCursor]);

  return {
    items: active.items,
    nextCursor: active.nextCursor,
    busy,
    loaded: active.loaded,
    failed: active.failed,
    loadMore,
    retry,
  };
}

/** A row of already-visible people, with the viewer-authorized relationship. */
export interface SuggestedPersonRow {
  person: SearchedProfile;
  relationship: string | null;
}

export interface SuggestedPeopleState {
  rows: SuggestedPersonRow[];
  loading: boolean;
  failed: boolean;
  retry: () => void;
}

/** Case-insensitive name/username match on the normalized people query. */
export function personMatchesQuery(person: SearchedProfile, query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return false;
  const name = person.displayName?.trim().toLowerCase() ?? "";
  return name.includes(needle) || person.username.trim().toLowerCase().includes(needle);
}

/**
 * The RPC answer first (an exact username can match at any length), then the
 * already-visible rows it does not already carry. Ids dedupe the two sources,
 * so the same person is never shown twice.
 */
export function mergePeopleById(
  primary: readonly SearchedProfile[],
  extra: readonly SearchedProfile[],
): SearchedProfile[] {
  const seen = new Set(primary.map((person) => person.id));
  const merged = [...primary];
  for (const person of extra) {
    if (seen.has(person.id)) continue;
    seen.add(person.id);
    merged.push(person);
  }
  return merged;
}

function normalizePerson(person: {
  id: string;
  username: string;
  displayName?: string | null;
  avatarUrl: string | null;
}): SearchedProfile {
  return {
    id: person.id,
    username: person.username,
    displayName: person.displayName?.trim() || null,
    avatarUrl: person.avatarUrl,
  };
}

/** Viewer-authorized relationship state; never the counterpart's decisions. */
export function relationshipLabel(view: ConversationProjection | undefined): string | null {
  if (!view) return null;
  if (view.ownBlocked) return "Blocked by you";
  if (view.mode === "CONNECTED") return "Friends";
  if (view.request === "INCOMING") return "Message request";
  if (view.request === "OUTGOING") return "Request sent";
  return null;
}

/**
 * People the viewer can already see, from two honest sources:
 *   * chat peers — identities already visible in Chats;
 *   * authors of the loaded report feed — public authors of visible reports.
 *
 * Both are deduplicated, the viewer is never suggested to themselves, and a
 * blocked author/peer is not resurfaced. This is the page's default state and
 * also the only extra source a one-character directory query may merge: the
 * server requires two characters for name and prefix matches, so a short
 * query can still answer from people already on screen without widening
 * visibility. `enabled` keeps the same read out of surfaces that must not load
 * suggestions (a report search).
 */
export function useSuggestedPeople(accountId: string | null, enabled = true, scopeKey = ""): SuggestedPeopleState {
  const chat = useMessaging();
  const active = enabled && accountId !== null;
  // Every activation is its own owner scope. The scope key is synchronous with
  // the render that activated the hook, so state from a previous account, auth
  // session or enable cycle is rejected at render time — never for even one
  // frame before the effects below reset it.
  const activation = useRef(0);
  const wasActive = useRef(active);
  if (active && !wasActive.current) activation.current += 1;
  wasActive.current = active;
  const owner = active && accountId ? `${accountId}\u0000${scopeKey}\u0000${activation.current}` : "";

  // Two chat sources, because a cold People page must not claim the place is
  // empty while the messaging runtime is still opening:
  //   * local conversation summaries (already on this device) name the peers;
  //   * the live projection set wins once it arrives and carries the current
  //     relationship state.
  // A viewer-blocked peer is removed by the live projection, never added back.
  const peers = useMemo(() => {
    const map = new Map<string, ConversationProjection | null>();
    if (!active || chat.accountId !== accountId) return map;
    for (const summary of chat.conversations) {
      if (!summary.peerId || summary.peerId === accountId) continue;
      if (summary.cachedProjection?.ownBlocked) continue;
      map.set(summary.peerId, summary.cachedProjection ?? null);
    }
    for (const view of Object.values(chat.currentProjections ?? {})) {
      if (view.peerId === accountId) continue;
      if (view.ownBlocked) { map.delete(view.peerId); continue; }
      map.set(view.peerId, view);
    }
    return map;
  }, [active, accountId, chat.accountId, chat.conversations, chat.currentProjections]);
  // Every peer the viewer has blocked, whether the block is live or only in the
  // cached projection. The report fallback reads this too: an older feed page
  // that still names a blocked peer as an author must not resurface them.
  const blockedIds = useMemo(() => {
    const blocked = new Set<string>();
    if (!active || chat.accountId !== accountId) return blocked;
    for (const summary of chat.conversations) {
      if (summary.peerId && summary.cachedProjection?.ownBlocked) blocked.add(summary.peerId);
    }
    for (const view of Object.values(chat.currentProjections ?? {})) {
      if (!view.peerId) continue;
      // The live projection supersedes the cache in both directions.
      if (view.ownBlocked) blocked.add(view.peerId);
      else blocked.delete(view.peerId);
    }
    return blocked;
  }, [active, accountId, chat.accountId, chat.conversations, chat.currentProjections]);
  const projectionById = useMemo(() => {
    const map = new Map<string, ConversationProjection>();
    for (const [id, view] of peers) if (view) map.set(id, view);
    return map;
  }, [peers]);
  const peerKey = useMemo(() => [...peers.keys()].sort().join(","), [peers]);
  const peerOwner = `${owner}\u0000${peerKey}`;

  const [reports, setReports] = useState<{ owner: string; people: SearchedProfile[]; loaded: boolean; failed: boolean }>(
    () => ({ owner: "", people: [], loaded: false, failed: false }),
  );
  // Peer rows belong to an owner + peer set: an account switch, a conversation
  // change or a block must not paint the previous set while the next identity
  // read is out.
  const [peerRows, setPeerRows] = useState<{ owner: string; people: SearchedProfile[]; loaded: boolean; failed: boolean }>(
    () => ({ owner: "", people: [], loaded: false, failed: false }),
  );
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!active || !accountId) return;
    let cancelled = false;
    setReports({ owner, people: [], loaded: false, failed: false });
    void fetchFeed({}).then(page => {
      if (cancelled) return;
      const seen = new Set<string>();
      const people: SearchedProfile[] = [];
      for (const item of page.items) {
        const author = item.author;
        if (item.blockedAuthor || !author || author.id === accountId || !author.username || seen.has(author.id)) continue;
        seen.add(author.id);
        people.push(normalizePerson(author));
      }
      // Blocked authors are filtered at render time against the current
      // projection, so a block applies without refetching the feed.
      setReports({ owner, people, loaded: true, failed: false });
    }).catch(() => {
      if (!cancelled) {
        setReports((previous) => ({
          owner,
          people: previous.owner === owner ? previous.people : [],
          loaded: true,
          failed: true,
        }));
      }
    });
    return () => { cancelled = true; };
  }, [accountId, active, owner, attempt]);

  useEffect(() => {
    const ids = active && peerKey ? peerKey.split(",").filter(Boolean) : [];
    if (!active || !accountId || ids.length === 0) {
      setPeerRows({ owner: peerOwner, people: [], loaded: true, failed: false });
      return;
    }
    let cancelled = false;
    // Keep rows only when they already belong to this owner + peer set.
    setPeerRows((previous) => ({
      owner: peerOwner,
      people: previous.owner === peerOwner ? previous.people : [],
      loaded: false,
      failed: false,
    }));
    void fetchAccountIdentities(accountId, ids).then(identities => {
      if (cancelled) return;
      setPeerRows({
        owner: peerOwner,
        people: ids.flatMap(id => {
          const person = identities.get(id);
          return person && person.username ? [normalizePerson(person)] : [];
        }),
        loaded: true,
        failed: false,
      });
    }).catch(() => {
      if (cancelled) return;
      // A failed identity read is a source failure, not an empty peer set.
      // Record it without dropping rows this scope already owns: the report
      // authors that loaded are still valid suggestions.
      setPeerRows((previous) => previous.owner === peerOwner
        ? { ...previous, loaded: true, failed: true }
        : { owner: peerOwner, people: [], loaded: true, failed: true });
    }).finally(() => {
      if (!cancelled) {
        setPeerRows(previous => previous.owner === peerOwner ? { ...previous, loaded: true } : previous);
      }
    });
    return () => { cancelled = true; };
  }, [accountId, active, peerOwner, peerKey, attempt]);

  // Only the current owner + peer set is rendered; a previous one is rejected
  // at render time, before the effects above can reset it.
  const reportsCurrent = reports.owner === owner
    ? reports
    : { owner, people: [] as SearchedProfile[], loaded: false, failed: false };
  const peerCurrent = peerRows.owner === peerOwner
    ? peerRows
    : { owner: peerOwner, people: [] as SearchedProfile[], loaded: peerKey === "", failed: false };
  const peerPeople = peerCurrent.people;
  const peerLoaded = peerCurrent.loaded;
  const peerFailed = peerCurrent.failed;

  const rows = useMemo(() => {
    if (!active) return [];
    const seen = new Set<string>();
    const next: SuggestedPersonRow[] = [];
    for (const person of peerPeople) {
      if (seen.has(person.id) || blockedIds.has(person.id)) continue;
      seen.add(person.id);
      next.push({ person, relationship: relationshipLabel(projectionById.get(person.id)) });
    }
    for (const person of reportsCurrent.people) {
      if (seen.has(person.id) || blockedIds.has(person.id)) continue;
      seen.add(person.id);
      next.push({ person, relationship: relationshipLabel(projectionById.get(person.id)) });
    }
    return next.slice(0, SUGGESTION_LIMIT);
  }, [active, blockedIds, peerPeople, projectionById, reportsCurrent.people]);

  // A cold People page opens before the chat runtime has read its local
  // index. Until it does, "no one to suggest" is a claim about an empty list
  // the page has not actually read — so the honest state is still loading.
  const chatPending = active && chat.accountId === accountId && chat.status === "opening";
  const retry = useCallback(() => setAttempt(value => value + 1), []);
  return {
    rows: active ? rows : [],
    loading: active && (!reportsCurrent.loaded || !peerLoaded || chatPending),
    // Either source failing means the suggestion set is incomplete: callers
    // must not present it as a completed short search. Successful report rows
    // are still returned above.
    failed: active && (reportsCurrent.failed || peerFailed),
    retry,
  };
}

export function PeopleSearch({ query }: { query: string }) {
  const { user, authSessionId } = useAuth();
  const normalized = normalizePeopleQuery(query);
  if (!user) return null;
  // A bare "@" (or punctuation the normalizer drops) is an unfinished query,
  // not an empty directory: say what to type instead of showing suggestions as
  // if nothing was entered. Chat People and the overlay use the same rule.
  if (query.trim() !== "" && normalized === "") {
    return <p role="status" className="px-4 py-6 text-sm text-on-surface-variant">Type a name or username to search people.</p>;
  }
  return normalized
    ? <PeopleQuery key={JSON.stringify([user.id, normalized])} accountId={user.id} query={normalized} sessionKey={authSessionId ?? ""} />
    : <SuggestedPeople key={`suggested-${user.id}`} accountId={user.id} sessionKey={authSessionId ?? ""} />;
}

/**
 * One person row, shared by the People directory and the overlay's Home People
 * mode so the identity/avatar presentation is literally the same surface. The
 * row is the destination under the pointer; on a phone the same tap opens the
 * one person card, whose explicit action reaches the profile. `onPick` lets the
 * overlay remember the query and close itself when the row is taken.
 */
export function PersonRow({
  person,
  relationship,
  onPick,
}: {
  person: SearchedProfile;
  relationship: string | null;
  onPick?: () => void;
}) {
  const name = person.displayName?.trim() || person.username;
  return (
    <li>
      <ProfilePreview person={person} className="w-full" openOnFocus={false}>
        <Link
          to={`/u/${encodeURIComponent(person.username)}`}
          className="flex min-h-[56px] w-full min-w-0 flex-1 items-center gap-3 rounded-m3-sm px-1 py-3 hover:bg-surface-container focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary"
          onClick={(event) => { if (!event.defaultPrevented) onPick?.(); }}
        >
          <UserAvatar username={name} avatarUrl={person.avatarUrl} size={36} />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
            <span className="block font-semibold">{name}</span>{" "}
            <span className="block text-sm text-on-surface-variant">@{person.username}</span>
            {relationship && <span className="block text-xs text-on-surface-variant">{relationship}</span>}
          </span>
        </Link>
      </ProfilePreview>
    </li>
  );
}

/**
 * A one-character directory query still asks the RPC: an exact username may
 * match at any length. Name and username-prefix matches need two characters
 * (the server's rule), so the short answer is completed only with people the
 * viewer can already see — never a widened directory — and the row says what
 * the directory needs instead of claiming nobody matched.
 */
function PeopleQuery({ query, accountId, sessionKey }: { query: string; accountId: string; sessionKey: string }) {
  const chat = useMessaging();
  const projections = chat.accountId === accountId ? Object.values(chat.currentProjections ?? {}) : [];
  const source = usePeopleSearch(query, accountId);
  const { items: directoryPeople, nextCursor, busy, loaded, failed } = source;
  const shortQuery = query.length === 1;
  const suggestions = useSuggestedPeople(accountId, shortQuery, sessionKey);
  const suggestionMatches = useMemo(
    () => shortQuery
      ? suggestions.rows.map((row) => row.person).filter((person) => personMatchesQuery(person, query))
      : [],
    [query, shortQuery, suggestions.rows],
  );
  const people = useMemo(
    () => mergePeopleById(directoryPeople, suggestionMatches),
    [directoryPeople, suggestionMatches],
  );

  if (query.length > 80) return <p role="status" className="px-4 py-6 text-sm text-on-surface-variant">Try a shorter name or username.</p>;
  // A one-character query only read exact usernames plus the viewer's own
  // chats and recent report authors, so an empty result is partial evidence:
  // it is never "No people found", and a failed partial read is a distinct
  // failure with its own retry, not a no-match claim.
  const suggestionsFailed = shortQuery && suggestions.failed;
  const searching = busy || (!loaded && !failed) || (shortQuery && suggestions.loading && people.length === 0);
  const status = searching
    ? "Searching people…"
    : people.length > 0
      ? `${people.length} ${people.length === 1 ? "person" : "people"} shown`
      : failed
        ? "Couldn't search people."
        : suggestionsFailed
          ? "Couldn't load people from your chats and recent reports."
          : shortQuery
            ? "No exact username match. Try a longer name to search everyone."
            : "No people found.";
  return <section aria-label="People results" className="min-w-0 px-3 pb-4">
    <p role="status" className="py-3 text-sm text-on-surface-variant">{status}</p>
    {shortQuery && <p className="pb-2 px-1 text-sm text-on-surface-variant">
      Names need at least two characters to search everyone. {suggestionsFailed
        ? "Exact username matches still work."
        : "Exact username matches and people from your chats and recent reports still appear."}
    </p>}
    <ul className="divide-y divide-outline-variant">
      {people.map((person) => {
        const view = projections.find((projection) => projection.peerId === person.id);
        return <PersonRow key={person.id} person={person} relationship={relationshipLabel(view)} />;
      })}
    </ul>
    {failed && <div className="py-3"><p role="alert" className="mb-2 text-sm text-error">Couldn't search people. Check your connection and try again.</p>
      <button type="button" className="fb-surface-button" onClick={source.retry}>Try again</button></div>}
    {!failed && suggestionsFailed && <div className="py-3"><p role="alert" className="mb-2 text-sm text-error">
      {people.length > 0
        ? "Some people from your chats and recent reports couldn't be loaded."
        : "Couldn't load people from your chats and recent reports. Check your connection and try again, or search for a longer name."}
    </p>
      <button type="button" className="fb-surface-button" onClick={suggestions.retry}>Try again</button></div>}
    {!failed && nextCursor && <button type="button" className="fb-surface-button mt-3" disabled={busy} onClick={source.loadMore}>Load more people</button>}
  </section>;
}

/**
 * Default People state: people the viewer can already see. The read lives in
 * `useSuggestedPeople` so a short directory query can merge the same rows.
 */
function SuggestedPeople({ accountId, sessionKey }: { accountId: string; sessionKey: string }) {
  const { rows, loading, failed, retry } = useSuggestedPeople(accountId, true, sessionKey);
  return <section aria-label="Suggested people" className="min-w-0 pb-6">
    <div className="flex items-baseline justify-between gap-3 px-1 pt-4">
      <h2 className="text-base font-semibold text-on-surface">Suggested people</h2>
      {loading && rows.length === 0 && <span role="status" className="text-xs text-on-surface-variant">Finding people…</span>}
    </div>
    <p className="px-1 pt-0.5 pb-1 text-sm text-on-surface-variant">People from your chats and recent reports.</p>
    {rows.length > 0 ? (
      <ul className="divide-y divide-outline-variant">
        {rows.map(row => <PersonRow key={row.person.id} person={row.person} relationship={row.relationship} />)}
      </ul>
    ) : loading ? null : failed ? (
      <div className="flex flex-col items-start gap-2 px-1 py-4">
        <p role="alert" className="text-sm text-error">Couldn't load suggestions.</p>
        <button type="button" className="fb-surface-button" onClick={retry}>Try again</button>
      </div>
    ) : (
      <EmptyState
        icon={<UsersRound size={20} aria-hidden />}
        title="No one to suggest yet"
        subtitle="People appear here when they share reports or message you. You can still search by name or @username."
      />
    )}
  </section>;
}
