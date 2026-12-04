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

export function PeopleSearch({ query }: { query: string }) {
  const { user } = useAuth();
  const normalized = normalizePeopleQuery(query);
  if (!user) return null;
  return normalized
    ? <PeopleQuery key={JSON.stringify([user.id, normalized])} accountId={user.id} query={normalized} />
    : <SuggestedPeople key={`suggested-${user.id}`} accountId={user.id} />;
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

function PeopleQuery({ query, accountId }: { query: string; accountId: string }) {
  const chat = useMessaging();
  const projections = chat.accountId === accountId ? Object.values(chat.currentProjections ?? {}) : [];
  const source = usePeopleSearch(query, accountId);
  const { items: people, nextCursor, busy, loaded, failed } = source;

  if (query.length > 80) return <p role="status" className="px-4 py-6 text-sm text-on-surface-variant">Try a shorter name or username.</p>;
  return <section aria-label="People results" className="min-w-0 px-3 pb-4">
    <p role="status" className="py-3 text-sm text-on-surface-variant">
      {busy || (!loaded && !failed) ? "Searching people…" : loaded && !people.length ? "No people found." : `${people.length} ${people.length === 1 ? "person" : "people"} shown`}
    </p>
    <ul className="divide-y divide-outline-variant">
      {people.map((person) => {
        const view = projections.find((projection) => projection.peerId === person.id);
        return <PersonRow key={person.id} person={person} relationship={relationshipLabel(view)} />;
      })}
    </ul>
    {failed && <div className="py-3"><p role="alert" className="mb-2 text-sm text-error">Couldn't search people. Check your connection and try again.</p>
      <button type="button" className="fb-surface-button" onClick={source.retry}>Try again</button></div>}
    {!failed && nextCursor && <button type="button" className="fb-surface-button mt-3" disabled={busy} onClick={source.loadMore}>Load more people</button>}
  </section>;
}

/**
 * Default People state: people the viewer can already see.
 *
 * Two honest sources, because no public profile listing exists:
 *   * chat peers — the viewer already sees these identities in Chats;
 *   * authors of the loaded report feed — public authors of visible reports.
 * Both are deduplicated, the viewer is never suggested to themselves, and a
 * blocked author is not resurfaced. When both are empty, the state says so
 * instead of pretending the place is empty.
 */
function SuggestedPeople({ accountId }: { accountId: string }) {
  const chat = useMessaging();
  // Two chat sources, because a cold People page must not claim the place is
  // empty while the messaging runtime is still opening:
  //   * local conversation summaries (already on this device) name the peers;
  //   * the live projection set wins once it arrives and carries the current
  //     relationship state.
  // A viewer-blocked peer is removed by the live projection, never added back.
  const peers = useMemo(() => {
    const map = new Map<string, ConversationProjection | null>();
    if (chat.accountId === accountId) {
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
    }
    return map;
  }, [chat.accountId, chat.conversations, chat.currentProjections, accountId]);
  const projectionById = useMemo(
    () => new Map([...peers].flatMap(([id, view]) => view ? [[id, view] as const] : [])),
    [peers],
  );
  const peerKey = useMemo(() => [...peers.keys()].sort().join(","), [peers]);

  const [reportPeople, setReportPeople] = useState<SearchedProfile[]>([]);
  const [reportsLoaded, setReportsLoaded] = useState(false);
  const [reportsFailed, setReportsFailed] = useState(false);
  // Peer rows belong to a peer set: a conversation change (or a block) must not
  // paint the previous set while the next identity read is out.
  const [peerRows, setPeerRows] = useState<{ key: string; people: SearchedProfile[]; loaded: boolean }>(
    () => ({ key: peerKey, people: [], loaded: peerKey === "" }),
  );
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setReportsLoaded(false);
    setReportsFailed(false);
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
      setReportPeople(people);
    }).catch(() => {
      if (!cancelled) setReportsFailed(true);
    }).finally(() => {
      if (!cancelled) setReportsLoaded(true);
    });
    return () => { cancelled = true; };
  }, [accountId, attempt]);

  useEffect(() => {
    const ids = peerKey ? peerKey.split(",") : [];
    if (ids.length === 0) {
      setPeerRows({ key: peerKey, people: [], loaded: true });
      return;
    }
    let cancelled = false;
    // Keep rows only when they already belong to this peer set.
    setPeerRows((previous) => ({
      key: peerKey,
      people: previous.key === peerKey ? previous.people : [],
      loaded: false,
    }));
    void fetchAccountIdentities(accountId, ids).then(identities => {
      if (cancelled) return;
      setPeerRows({
        key: peerKey,
        people: ids.flatMap(id => {
          const person = identities.get(id);
          return person && person.username ? [normalizePerson(person)] : [];
        }),
        loaded: true,
      });
    }).catch(() => {
      // A chat identity miss must not hide the report authors that did load.
    }).finally(() => {
      if (!cancelled) {
        setPeerRows(previous => previous.key === peerKey ? { ...previous, loaded: true } : previous);
      }
    });
    return () => { cancelled = true; };
  }, [accountId, peerKey, attempt]);

  // Only the current peer set is rendered; a previous set is never read even
  // for the frame before the effect above resets it.
  const peerCurrent = peerRows.key === peerKey
    ? peerRows
    : { key: peerKey, people: [] as SearchedProfile[], loaded: peerKey === "" };
  const peerPeople = peerCurrent.people;
  const peerLoaded = peerCurrent.loaded;

  const rows = useMemo(() => {
    const seen = new Set<string>();
    const next: Array<{ person: SearchedProfile; relationship: string | null }> = [];
    for (const person of peerPeople) {
      if (seen.has(person.id)) continue;
      seen.add(person.id);
      next.push({ person, relationship: relationshipLabel(projectionById.get(person.id)) });
    }
    for (const person of reportPeople) {
      if (seen.has(person.id)) continue;
      seen.add(person.id);
      next.push({ person, relationship: relationshipLabel(projectionById.get(person.id)) });
    }
    return next.slice(0, SUGGESTION_LIMIT);
  }, [peerPeople, reportPeople, projectionById]);

  // A cold People page opens before the chat runtime has read its local
  // index. Until it does, "no one to suggest" is a claim about an empty list
  // the page has not actually read — so the honest state is still loading.
  const chatPending = chat.accountId === accountId && chat.status === "opening";
  const loading = !reportsLoaded || !peerLoaded || chatPending;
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
    ) : loading ? null : reportsFailed ? (
      <div className="flex flex-col items-start gap-2 px-1 py-4">
        <p role="alert" className="text-sm text-error">Couldn't load suggestions.</p>
        <button type="button" className="fb-surface-button" onClick={() => setAttempt(value => value + 1)}>Try again</button>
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
