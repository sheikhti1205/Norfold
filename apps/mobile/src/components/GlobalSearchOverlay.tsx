import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";
import { AnimatePresence, motion } from "framer-motion";
import { Link, useLocation, useNavigate } from "react-router";
import {
  Check,
  ChevronDown,
  Clock,
  FilterX,
  ImageOff,
  Search,
  SlidersHorizontal,
  X,
} from "lucide-react";
import {
  type Category,
  type PostItem,
  type PostStatus,
  type PostType,
  type SearchedProfile,
} from "@norfold/shared";
import { useAuth } from "../auth";
import { fetchFeed, fetchMyReactions } from "../services/posts";
import { useMediaUrl } from "../services/media/privateMedia";
import type { StoredHumanMessage } from "../services/messaging/history";
import type { ConversationProjection, ConversationSummary } from "../services/messaging/conversationIndex";
import { normalizePeopleQuery } from "../services/people";
import { searchMessagingHistory } from "../services/messaging/runtime";
import { useMessaging } from "../services/messaging/useMessaging";
import { fetchAccountIdentities, readCachedAccountIdentities } from "../services/accountLabels";
import { friendlyError } from "../utils/friendlyErrors";
import { searchMessageSnippet } from "../utils/messagePreview";
import { asNlExtractOutcome, nlExtractLive } from "../services/liveNarrowTasks";
import { modalLayerCount } from "../hooks/modalLayers";
import { CATEGORY_OPTIONS } from "./CategoryField";
import { POST_TYPE_OPTIONS, STATUS_OPTIONS, statusLabel } from "./Segmented";
import { UserAvatar } from "./UserAvatar";
import { PostLink } from "./PostNavigation";
import { ReportDatePicker } from "./ReportDatePicker";
import { ReportPhotoPreview } from "./ReportPhotoPreview";
import { SearchField } from "./SearchField";
import { closeGlobalSearch, takeGlobalSearchSeed, useGlobalSearchOpen } from "./globalSearch";
import {
  PersonRow,
  mergePeopleById,
  personMatchesQuery,
  relationshipLabel,
  usePeopleSearch,
  useSuggestedPeople,
} from "./PeopleSearch";
import {
  filterAndOrderReports,
  loadRecoveredCollection,
  peopleDirectoryHref,
  resolveSearchMode,
  resolveSearchScope,
  searchRecoveredPosts,
  searchScopeKey,
  type RecoveredCollection,
  type SearchMode,
} from "./searchScopes";
import { motionDurations, motionEasings, useShouldReduceMotion } from "./uiMotion";
import "./GlobalSearchOverlay.css";

/**
 * The app's one search surface: a magnifier in a top bar opens a floating pill
 * bar - search icon, prompt, filter, close - over a blurred page.
 *
 * The page decides the eligible result types, never the other way round:
 *  - Home / Feed: Reports and People, a two-button row. Reports are the
 *    discoverable reports; People is normal people discovery, connected or not.
 *  - Chats: Messages and People. Messages are the account's own history,
 *    grouped per peer; People are only its connected conversation partners.
 *  - My Reports: the account's own reports only.
 *  - People directory: people only, through the same discovery as Home.
 *  - Recovered: the account's recovery collection only.
 *  - Liked / Disliked: its own collection only; it never falls back to the feed.
 *
 * An empty field shows recent searches; typing replaces that card with live
 * results; no match says so and offers to clear the filters. Switching the
 * result type keeps the typed query so the reader can compare in one open
 * search.
 *
 * The overlay never navigates on open. Picking a result goes to the result. In
 * the report scopes Enter goes to the full `/search` page with the same query
 * and filters (My Reports keeps `scope=mine`); in People mode it opens the
 * People directory with the query; Liked / Disliked opens `/reactions` with the
 * same query and filters, so the fixed collection keeps its own scope while the
 * reader can page through matches. The chat and recovered scopes have no full
 * search page, so Enter focuses the first result there.
 *
 * Filters are one compact pill row, not a form. Each pill opens an app-styled
 * panel and writes its value straight into the pill, so the reader can see the
 * live query without a separate chip summary. Report dates use the item's
 * lost/found date (`event_date`), which is the bound the feed has always
 * supported, through the shared date sheet (`ReportDatePicker`). The chat and
 * people scopes show no report filters; Recovered and Liked / Disliked reuse
 * them over their own collections.
 */

interface SearchFilters {
  type: PostType | "";
  category: Category | "";
  status: PostStatus | "";
  sort: "newest" | "oldest";
  dateFrom: string;
  dateTo: string;
}

type FilterMenuKey = "type" | "category" | "status" | "date" | "sort";
type DatePreset = "any" | "week" | "month" | "year";
type DateBound = "from" | "to";

const EMPTY_FILTERS: SearchFilters = {
  type: "",
  category: "",
  status: "",
  sort: "newest",
  dateFrom: "",
  dateTo: "",
};
const RECENT_KEY = "norfold-search-recent";
const RECENT_LIMIT = 5;

const MENU_TITLES: Record<FilterMenuKey, string> = {
  type: "Type",
  category: "Category",
  status: "Status",
  date: "Date lost or found",
  sort: "Sort",
};

/** The two-button selector's words, in the order the UI shows. */
const MODE_LABELS: Record<SearchMode, string> = {
  reports: "Reports",
  people: "People",
  messages: "Messages",
};

const DATE_PRESETS: readonly { key: DatePreset; label: string }[] = [
  { key: "any", label: "Any date" },
  { key: "week", label: "Last 7 days" },
  { key: "month", label: "Last 30 days" },
  { key: "year", label: "This year" },
];

const DAY_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;

function recentStorageKey(accountId: string | undefined) {
  return `${RECENT_KEY}:${accountId ?? "guest"}`;
}

function readRecent(accountId: string | undefined): string[] {
  try {
    const raw = localStorage.getItem(recentStorageKey(accountId));
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((value): value is string => typeof value === "string" && value.trim() !== "").slice(0, RECENT_LIMIT);
  } catch {
    // Storage is an enhancement; a blocked or corrupt store starts empty.
    return [];
  }
}

function writeRecent(accountId: string | undefined, values: string[]) {
  try {
    localStorage.setItem(recentStorageKey(accountId), JSON.stringify(values.slice(0, RECENT_LIMIT)));
  } catch {
    // Private mode or a full quota must not break search.
  }
}

function mergeRecent(values: string[], next: string) {
  const trimmed = next.trim();
  if (!trimmed) return values;
  const key = trimmed.toLowerCase();
  return [trimmed, ...values.filter((value) => value.toLowerCase() !== key)].slice(0, RECENT_LIMIT);
}

/** One debounce, owned here: no search library and no second request policy. */
function useDebounced(value: string, delay: number) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setDebounced(value), delay);
    return () => clearTimeout(timer);
  }, [value, delay]);
  return debounced;
}

type ChatIdentity = Pick<SearchedProfile, "id" | "username" | "displayName" | "avatarUrl">;

/** A readable account name, or null when the public label is absent. */
function identityName(identity: ChatIdentity | undefined): string | null {
  if (!identity) return null;
  return identity.displayName?.trim() || identity.username.trim() || null;
}

/**
 * One line of a message for a result row. A file message reads as its decoded
 * display filename (plus a readable caption) so the encoded marker is never
 * painted; otherwise the collapsed body, or the type an empty body carries.
 */
function messageSnippet(message: StoredHumanMessage): string {
  return searchMessageSnippet(message);
}

/**
 * Public account labels for the chat result rows, read the same way the chats
 * list does: cached names first, then one fetch for the ids that are missing.
 * A missing label never becomes a raw id; the row falls back to "Chat".
 *
 * The read is scoped to the account, auth session and peer set it belongs to.
 * Only the current owner's state is returned, and a lookup that is still out is
 * reported as `pending` rather than pretending the peer set is empty. A failed
 * lookup keeps the cached names and exposes a retry, so a temporary identity
 * read failure is never shown as "no one matched".
 */
function useChatLabels(accountId: string | null, sessionId: string | null, peerIds: string[]) {
  const key = [...new Set(peerIds)].sort().join(",");
  // The account, auth session and peer set the map belongs to.
  const ownerKey = `${accountId ?? ""}\u0000${sessionId ?? ""}\u0000${key}`;
  const ids = useMemo(() => (key ? key.split(",") : []), [key]);
  type LabelState = {
    key: string;
    labels: Map<string, ChatIdentity>;
    pending: boolean;
    failed: boolean;
  };
  // The state a fresh owner starts from: its own cached names, and pending only
  // while a needed name is missing. A fully cached set is already usable, so it
  // must not show "Searching…" just because the refresh is still out.
  const snapshot = useCallback((): LabelState => {
    const labels = accountId
      ? readCachedAccountIdentities(accountId, ids)
      : new Map<string, ChatIdentity>();
    return {
      key: ownerKey,
      labels,
      pending: accountId !== null && labels.size < ids.length,
      failed: false,
    };
  }, [accountId, ids, ownerKey]);
  const [state, setState] = useState<LabelState>(snapshot);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!accountId) {
      setState({ key: ownerKey, labels: new Map<string, ChatIdentity>(), pending: false, failed: false });
      return;
    }
    let cancelled = false;
    const cached = readCachedAccountIdentities(accountId, ids);
    setState({
      key: ownerKey,
      labels: cached,
      pending: cached.size < ids.length,
      failed: false,
    });
    if (ids.length > 0) {
      void fetchAccountIdentities(accountId, ids).then((next) => {
        if (!cancelled) setState({ key: ownerKey, labels: next, pending: false, failed: false });
      }).catch(() => {
        if (cancelled) return;
        // Cached names are still real; a failed lookup is not a deletion.
        // Keep them so message rows and any already-matched peer keep their
        // names, and let the caller offer a retry.
        setState((previous) => ({
          key: ownerKey,
          labels: previous.key === ownerKey ? previous.labels : cached,
          pending: false,
          failed: true,
        }));
      });
    }
    return () => { cancelled = true; };
  }, [accountId, sessionId, ownerKey, ids, attempt]);

  // The current owner's state only. A peer-set or account change reads the new
  // owner's cache synchronously and stays pending until its fetch answers, so
  // the previous set is never painted and an empty map is never mistaken for a
  // completed read.
  const active = state.key === ownerKey ? state : snapshot();
  const retry = useCallback(() => setAttempt((value) => value + 1), []);
  return { labels: active.labels, pending: active.pending, failed: active.failed, retry };
}

/**
 * The account's Recovered collection, read once per open.
 *
 * Recovered membership is a fixed set, not a query: every keystroke and filter
 * change narrows the same rows on the device instead of re-reading the whole
 * collection. The promise is cached for this surface's lifetime and keyed by
 * account, so an account switch never reuses another account's rows. A
 * transient read failure is retryable and is not cached; a report that is
 * genuinely gone is simply absent.
 */
function useRecoveredCollection(accountId: string | null, sessionId: string | null, enabled: boolean) {
  const key = enabled && accountId ? JSON.stringify([accountId, sessionId]) : "";
  const [state, setState] = useState<{
    key: string;
    posts: PostItem[];
    loaded: boolean;
    failed: boolean;
    error: string | null;
  }>({ key: "", posts: [], loaded: false, failed: false, error: null });
  const [attempt, setAttempt] = useState(0);
  const cache = useRef<{ key: string; promise: Promise<RecoveredCollection> } | null>(null);

  useEffect(() => {
    if (!key || !accountId) {
      setState({ key, posts: [], loaded: false, failed: false, error: null });
      return;
    }
    let cancelled = false;
    setState({ key, posts: [], loaded: false, failed: false, error: null });
    let entry = cache.current;
    if (!entry || entry.key !== key) {
      entry = { key, promise: loadRecoveredCollection() };
      cache.current = entry;
    }
    entry.promise.then((result) => {
      if (cancelled) return;
      if (result.retryable) {
        // A partial read is not cached: Try again must read the collection anew.
        cache.current = null;
        setState({
          key,
          posts: result.posts,
          loaded: true,
          failed: true,
          error: "Couldn't read some recovered items. Check your connection and try again.",
        });
        return;
      }
      setState({ key, posts: result.posts, loaded: true, failed: false, error: null });
    }).catch((reason) => {
      if (cancelled) return;
      cache.current = null;
      setState({
        key,
        posts: [],
        loaded: true,
        failed: true,
        error: friendlyError(reason).message,
      });
    });
    return () => { cancelled = true; };
  }, [accountId, attempt, key]);

  const retry = useCallback(() => {
    cache.current = null;
    setAttempt((value) => value + 1);
  }, []);
  const active = state.key === key
    ? state
    : { key, posts: [] as PostItem[], loaded: false, failed: false, error: null };
  return { posts: active.posts, loaded: active.loaded, failed: active.failed, error: active.error, retry };
}

/**
 * The People results inside chat: only the account's own conversation partners,
 * matched on their public display name or username. The query is normalized
 * exactly like the directory's (`@` and case are part of the format the field
 * recommends, not part of the name).
 *
 * A peer whose projection is an explicit REQUEST is left out (not connected
 * yet); connected and unknown projections are kept, because a conversation
 * existing is proof the person is in the account's chat list, and excluding an
 * unknown projection would empty the group whenever projections have not
 * loaded. The effective projection is the live one when it exists, then the
 * persisted cache: a peer who connected after the cache was written is a normal
 * conversation now and must not stay excluded by the stale REQUEST. A peer
 * with no loaded label renders nothing rather than a raw id, and the list is
 * capped at five so the group never outgrows the panel.
 */
function matchedConversationPeople(
  conversations: readonly ConversationSummary[],
  labels: Map<string, ChatIdentity>,
  query: string,
  liveProjections: Readonly<Record<string, ConversationProjection>> | null,
): SearchedProfile[] {
  const needle = normalizePeopleQuery(query);
  if (!needle) return [];
  const seen = new Set<string>();
  const matches: SearchedProfile[] = [];
  for (const conversation of conversations) {
    const peerId = conversation.peerId;
    if (seen.has(peerId)) continue;
    // Connected-or-unknown in, explicit REQUEST out (see the comment above).
    const live = liveProjections?.[conversation.conversationId];
    const projection = live ?? conversation.cachedProjection;
    if (projection?.mode === "REQUEST") continue;
    const identity = labels.get(peerId);
    if (!identity) continue;
    const username = identity.username.trim();
    if (!username) continue;
    const displayName = identity.displayName?.trim() ?? "";
    if (!displayName.toLowerCase().includes(needle) && !username.toLowerCase().includes(needle)) continue;
    seen.add(peerId);
    matches.push({
      id: identity.id,
      username,
      displayName: identity.displayName ?? null,
      avatarUrl: identity.avatarUrl ?? null,
    });
    if (matches.length >= 5) break;
  }
  return matches;
}

/**
 * One peer's messages inside the chat search. The card key is the peer id, not
 * the display text: two accounts with the same name must never share a card,
 * and hits from different people must never be merged.
 */
interface MessageGroup {
  key: string;
  name: string;
  avatarUrl: string | null;
  messages: StoredHumanMessage[];
}

function groupMessagesByPeer(
  messages: readonly StoredHumanMessage[],
  conversationPeers: Map<string, string>,
  labels: Map<string, ChatIdentity>,
): MessageGroup[] {
  const groups = new Map<string, MessageGroup>();
  for (const message of messages) {
    const peerId = conversationPeers.get(message.conversationId);
    const key = peerId ? `peer:${peerId}` : `conversation:${message.conversationId}`;
    let group = groups.get(key);
    if (!group) {
      const identity = peerId ? labels.get(peerId) : undefined;
      group = {
        key,
        name: identityName(identity) ?? "Chat",
        avatarUrl: identity?.avatarUrl ?? null,
        messages: [],
      };
      groups.set(key, group);
    }
    group.messages.push(message);
  }
  return [...groups.values()];
}

/** A parsed calendar day, or null when the string is not a real date. */
function parseDay(value: string): { year: number; month: number; day: number } | null {
  const match = DAY_PATTERN.exec(value);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  const date = new Date(year, month, day);
  if (date.getFullYear() !== year || date.getMonth() !== month || date.getDate() !== day) return null;
  return { year, month, day };
}

/** A date-only bound, judged as a real calendar day rather than any digits. */
function validDay(value: string): boolean {
  return parseDay(value) !== null;
}

/**
 * The bounds the feed may actually use. Each bound is judged on its own, so one
 * impossible day cannot throw away the other valid one; only a reversed range
 * invalidates both. The full `/search` page applies the same validity and range
 * rules; only availability differs on purpose, because this overlay's pickers
 * opt in to future days while `/search` keeps its past-only fields.
 */
function appliedRange(filters: SearchFilters) {
  const fromUsable = !filters.dateFrom || validDay(filters.dateFrom);
  const toUsable = !filters.dateTo || validDay(filters.dateTo);
  const reversed = Boolean(
    fromUsable && toUsable && filters.dateFrom && filters.dateTo &&
    filters.dateFrom > filters.dateTo,
  );
  return {
    from: fromUsable && !reversed ? filters.dateFrom : "",
    to: toUsable && !reversed ? filters.dateTo : "",
    invalid: !fromUsable || !toUsable,
    reversed,
  };
}

function activeFilterCount(filters: SearchFilters) {
  const range = appliedRange(filters);
  return (
    (filters.type ? 1 : 0) +
    (filters.category ? 1 : 0) +
    (filters.status ? 1 : 0) +
    (filters.sort !== "newest" ? 1 : 0) +
    (range.from || range.to ? 1 : 0)
  );
}

function searchParamsFor(query: string, filters: SearchFilters) {
  const params = new URLSearchParams();
  if (query) params.set("q", query);
  if (filters.type) params.set("type", filters.type);
  if (filters.category) params.set("category", filters.category);
  if (filters.status) params.set("status", filters.status);
  if (filters.sort !== "newest") params.set("sort", filters.sort);
  const range = appliedRange(filters);
  if (range.from) params.set("dateFrom", range.from);
  if (range.to) params.set("dateTo", range.to);
  return params;
}

/** Local calendar day, so a date is never shifted by a UTC conversion. */
function isoDay(date: Date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function presetRange(preset: DatePreset): { from: string; to: string } {
  const today = new Date();
  if (preset === "any") return { from: "", to: "" };
  if (preset === "year") {
    return { from: `${today.getFullYear()}-01-01`, to: `${today.getFullYear()}-12-31` };
  }
  const start = new Date(today);
  start.setDate(start.getDate() - (preset === "week" ? 6 : 29));
  return { from: isoDay(start), to: isoDay(today) };
}

function presetFor(filters: SearchFilters): DatePreset | "custom" {
  const { from, to } = appliedRange(filters);
  if (!from && !to) return "any";
  for (const key of ["week", "month", "year"] as const) {
    const preset = presetRange(key);
    if (from === preset.from && to === preset.to) return key;
  }
  return "custom";
}

function shortDay(value: string) {
  const match = DAY_PATTERN.exec(value);
  if (!match) return value;
  const year = Number(match[1]);
  const month = Number(match[2]) - 1;
  const day = Number(match[3]);
  return new Date(year, month, day).toLocaleDateString(undefined, {
    day: "numeric",
    month: "short",
  });
}

function datePillLabel(filters: SearchFilters) {
  const preset = presetFor(filters);
  if (preset === "any") return "Date";
  if (preset !== "custom") {
    return DATE_PRESETS.find((option) => option.key === preset)?.label ?? "Date";
  }
  const range = appliedRange(filters);
  if (!range.from && !range.to) return "Date";
  if (range.from && range.to) return `${shortDay(range.from)} – ${shortDay(range.to)}`;
  if (range.from) return `From ${shortDay(range.from)}`;
  return `Until ${shortDay(range.to)}`;
}

function filterPillName(title: string, value: string, placeholder: string) {
  return value === placeholder ? title : `${title}: ${value}`;
}

/** The route that opened the search surface; an exiting surface keeps it. */
interface SearchEntryLocation {
  key: string;
  pathname: string;
  search: string;
}

export function GlobalSearchOverlay() {
  const open = useGlobalSearchOpen();
  return <AnimatePresence>{open && <SearchSurface />}</AnimatePresence>;
}

function SearchSurface() {
  const { user, authSessionId } = useAuth();
  const accountId = user?.id ?? null;
  const navigate = useNavigate();
  const location = useLocation();
  // The page decides what may be searched, and it is the page that opened this
  // surface. An animate-out keeps the surface mounted after a route change, so
  // the entry location is captured once per opening: the destination's scope
  // must not reinterpret rows that the previous page requested. `/search`
  // carries its place in the `scope` parameter, so the same URL is not silently
  // one scope for everyone.
  const entry = useRef<SearchEntryLocation>({
    key: location.key,
    pathname: location.pathname,
    search: location.search,
  }).current;
  const surfaceStale = location.key !== entry.key;
  const scopeParam = new URLSearchParams(entry.search).get("scope");
  const scope = resolveSearchScope(entry.pathname, scopeParam);
  // The identity of this surface. A new entry (or a new scope) is a new search.
  const scopeKey = searchScopeKey(scope, scopeParam);
  // One typed query survives a mode change, so the reader can compare the same
  // words in Reports and People without typing them twice. The choice is tagged
  // with the surface that owns it: People chosen on Home cannot become the mode
  // of My Reports, which offers no People results, and Chats still opens on
  // Messages.
  const [modeChoice, setModeChoice] = useState<{ key: string; mode: SearchMode }>(() => ({
    key: scopeKey,
    mode: scope.initialMode,
  }));
  const mode: SearchMode = resolveSearchMode(scope, modeChoice, scopeKey);
  const reduceMotion = useShouldReduceMotion();
  const myReports = scope.kind === "my";
  const chatScope = scope.kind === "chats";
  const recoveredScope = scope.kind === "recovered";
  const reactionsScope = scope.kind === "reactions";
  const reportSource = scope.kind === "home" || scope.kind === "my" || scope.kind === "reports";
  // A fixed scope has no selector: `mode` is not a way out of it.
  const reportsMode = mode === "reports" && reportSource;
  const messagesMode = mode === "messages" && chatScope;
  const peopleMode = mode === "people";
  // Home and the standalone People directory share one discovery path.
  const directoryScope = scope.kind === "home" || scope.kind === "people";
  const showsModeSelector = scope.modes.length > 1;
  // Report filters narrow report-like scopes only. People and Messages hide
  // them; Recovered reuses them over its own complete collection, and Liked /
  // Disliked sends them to the reader's own reaction collection so the search
  // and its full-results page agree on ordering and bounds.
  const showsReportFilters = reportsMode || recoveredScope || reactionsScope;
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState<SearchFilters>(EMPTY_FILTERS);
  const filterRevision = useRef(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [openMenu, setOpenMenu] = useState<FilterMenuKey | null>(null);
  // A cleared bound asks for focus here and gets it after the render that
  // empties the field, never in the click handler itself (see the effect).
  const pendingBoundFocus = useRef<DateBound | null>(null);
  const [boundFocusTicket, setBoundFocusTicket] = useState(0);
  const [categoryQuery, setCategoryQuery] = useState("");
  const [recent, setRecent] = useState<string[]>(() => readRecent(user?.id));
  const [results, setResults] = useState<{
    key: string;
    reports: PostItem[];
    messages: StoredHumanMessage[];
  }>({ key: "", reports: [], messages: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [phoneTop, setPhoneTop] = useState<number | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const filterToggle = useRef<HTMLButtonElement>(null);
  const tray = useRef<HTMLDivElement>(null);
  const menuPanel = useRef<HTMLDivElement>(null);
  const pillRefs = useRef<Record<FilterMenuKey, HTMLButtonElement | null>>({
    type: null,
    category: null,
    status: null,
    date: null,
    sort: null,
  });
  const resultsId = useId();
  const groupPrefix = useId();
  const reportsHeadingId = `${groupPrefix}-reports`;
  const recoveredHeadingId = `${groupPrefix}-recovered`;
  const reactionHeadingId = `${groupPrefix}-reactions`;
  const messagesHeadingId = `${groupPrefix}-messages`;
  const peopleHeadingId = `${groupPrefix}-people`;
  const filtersId = useId();
  const dateFromId = `${filtersId}-date-from`;
  const dateToId = `${filtersId}-date-to`;

  // Conversation names and the People group both come from the live conversation
  // list, then from the one account-label read. A conversation the snapshot does
  // not know, or an account with no public label, renders as "Chat" - never as a
  // raw id - and a peer with no label is simply left out of People.
  const messaging = useMessaging();
  // The directory and label inputs are fenced to the messaging runtime's own
  // account. A snapshot for another (or not-yet-opened) account must never feed
  // this surface's Conversations read, labels or People list.
  const chatsOwned = accountId !== null && messaging.accountId === accountId;
  const conversations = chatsOwned ? messaging.conversations ?? [] : [];
  // The same account's runtime is still reading its local index. Its empty
  // conversation list is not proof that no peer matches, so Chat People must
  // stay in a loading state until it opens even when every known label resolved.
  const chatRuntimeOpening = chatsOwned && messaging.status === "opening";
  const conversationPeers = new Map(
    conversations.map((conversation) => [conversation.conversationId, conversation.peerId] as const),
  );
  // Labels are read for every conversation peer, not only the senders in the
  // message results, so the People group and the message rows share one read.
  const chatPeerIds = chatsOwned && chatScope
    ? [...new Set(conversations.map((conversation) => conversation.peerId))]
    : [];
  const chatLabels = useChatLabels(
    chatsOwned && chatScope ? accountId : null,
    chatsOwned && chatScope ? authSessionId : null,
    chatPeerIds,
  );
  // The Recovered collection is read once per open and filtered on the device.
  const recoveredCollection = useRecoveredCollection(accountId, authSessionId, recoveredScope && !surfaceStale);
  // Relationship labels for Home's People mode, when the live projection set
  // belongs to this account. They describe the viewer's own side only.
  const projectionByPeer = new Map(
    messaging.accountId === accountId
      ? Object.values(messaging.currentProjections ?? {}).map((view) => [view.peerId, view] as const)
      : [],
  );

  // A printable keystroke elsewhere in the app opens search with that
  // character already in the field, so the reader never types it twice.
  useEffect(() => {
    const seeded = takeGlobalSearchSeed();
    if (seeded) setQuery(seeded);
  }, []);

  // A card opened from a result portals out of this surface, so its own
  // destinations (the avatar, the name, View full profile) never pass through
  // the result row's click. Taking one still leaves search, and the card's
  // Close stays a card-only dismissal, so the navigation is the signal. The
  // location key changes even when the destination is the page already open.
  // The surface closes on that change; until its exit finishes the result card
  // below stays hidden, so no row from the entry page paints under the
  // destination.
  useEffect(() => {
    if (surfaceStale) closeGlobalSearch();
  }, [surfaceStale]);

  const trimmed = query.trim();
  const deferred = useDebounced(trimmed, 220);
  const settled = useDebounced(trimmed, 400);
  const range = appliedRange(filters);
  const activeCount = activeFilterCount(filters);
  const queryActive = trimmed.length > 0;
  const querySettled = trimmed === deferred;
  // Report filters are a query state of their own in report-like scopes; every
  // other mode needs a word.
  const shouldSearch = showsReportFilters ? queryActive || activeCount > 0 : queryActive;
  // Report scopes send their filters to the feed and must re-query when one
  // changes. Recovered filters narrow a collection already in memory, so they
  // are not a request input there.
  const requestFilterKey = [
    filters.type, filters.category, filters.status, filters.sort, range.from, range.to,
  ].join("\u0001");
  // The identity of the answer the report/message scopes may show. It carries
  // the entry scope and the auth session as well as the account, so neither a
  // route change nor a re-issued session can paint the previous answer. Tagging
  // the stored rows with it also means a query, account or mode change cannot
  // paint the previous result set, even on the frame before the request effect
  // runs.
  const requestKey = [
    accountId ?? "", authSessionId ?? "", scopeKey, mode, deferred, requestFilterKey,
  ].join("\u0001");
  const resultsFresh = !surfaceStale && querySettled && results.key === requestKey;
  const reports = resultsFresh ? results.reports : [];
  const messages = resultsFresh ? results.messages : [];
  // Chat's People mode is the account's own connected conversation partners,
  // matched on their public label. Home and the People directory use the same
  // discovery hook as the directory itself, so an unconnected person can appear
  // there without ever appearing in Chats.
  const chatPeople = !surfaceStale && chatScope && peopleMode
    ? matchedConversationPeople(conversations, chatLabels.labels, trimmed, messaging.currentProjections)
    : [];
  // One discovery hook, the same one the People directory uses. It is asked
  // only while Home or the directory is showing People, so a report search
  // never reads people.
  const directory = usePeopleSearch(
    peopleMode && directoryScope && !surfaceStale ? trimmed : "",
    accountId,
    { limit: 8 },
  );
  // The server allows an exact username match at any length, but name and
  // username-prefix matches need two characters. A one-character query keeps
  // the RPC answer and adds only people the viewer can already see (chats and
  // recent report authors), deduplicated by id — never a widened directory.
  // A bare "@" normalizes away: it is an incomplete query, not a search that
  // found nobody.
  const directoryQuery = normalizePeopleQuery(trimmed);
  const directoryShortQuery = peopleMode && !chatScope && directoryQuery.length === 1;
  const directorySuggestions = useSuggestedPeople(
    peopleMode && directoryScope && !surfaceStale ? accountId : null,
    !surfaceStale && directoryShortQuery,
    authSessionId ?? "",
  );
  const directorySuggestionRows = directoryShortQuery
    ? directorySuggestions.rows
      .map((row) => row.person)
      .filter((person) => personMatchesQuery(person, directoryQuery))
    : [];
  const directoryOwnIds = new Set(directory.items.map((person) => person.id));
  // True only when a suggestion actually added a row the RPC did not return.
  // The short-query hint uses it so an RPC exact match is never described as a
  // chat/report suggestion.
  const shortSuggestionAdded = directorySuggestionRows.some((person) => !directoryOwnIds.has(person.id));
  const shortHint = shortSuggestionAdded
    ? (directoryOwnIds.size > 0
      ? "Showing exact matches plus people from your chats and recent reports."
      : "Showing people from your chats and recent reports.")
    : "Showing exact username matches.";
  const directoryItems = mergePeopleById(directory.items, directorySuggestionRows);
  const peopleItems = chatScope && peopleMode ? chatPeople : directoryItems;
  const messageGroups = groupMessagesByPeer(messages, conversationPeers, chatLabels.labels);
  // Recovered results are a report collection filtered on the device: the same
  // type/category/status/date/sort pills apply as in a report search. The query
  // narrows the collection already read, so typing never re-reads membership.
  const recoveredMatches = recoveredScope
    ? searchRecoveredPosts(recoveredCollection.posts, trimmed)
    : [];
  // Every matching recovery stays in reach: a fixed scope has no wider page to
  // defer a sixth row to, and the result card scrolls.
  const recoveredResults = filterAndOrderReports(recoveredMatches, filters);
  // The people request owns its own pending state: the hook's debounce gap must
  // not look like "no people found". A query that normalizes away ("@") or
  // exceeds the service's limit never starts a request, so it must not leave
  // "Searching…" on screen either.
  const peopleIncomplete = peopleMode && trimmed !== "" && directoryQuery === "";
  const peopleQueryTooLong = peopleMode && !chatScope && directoryQuery.length > 80;
  const directoryRequested = directoryQuery.length > 0 && directoryQuery.length <= 80;
  const directoryPending = peopleMode && !chatScope && accountId !== null && directoryRequested &&
    !directory.loaded && !directory.failed;
  const recoveredPending = recoveredScope && shouldSearch && !recoveredCollection.loaded;
  const activeLoading = peopleMode
    ? (peopleIncomplete
      ? false
      : chatScope
        ? chatLabels.pending || chatRuntimeOpening
        : directory.busy || directoryPending ||
          (directoryShortQuery && directorySuggestions.loading && directory.items.length === 0))
    : recoveredScope
      ? recoveredPending
      : loading || (shouldSearch && !resultsFresh);
  const activeError = peopleMode
    ? (peopleIncomplete
      ? null
      : chatScope
        ? (chatLabels.failed ? "Couldn't load chat names. Check your connection and try again." : null)
        : (!directory.failed ? null : "Couldn't search people. Check your connection and try again."))
    : recoveredScope
      ? (shouldSearch && recoveredCollection.failed ? recoveredCollection.error : null)
      : resultsFresh ? error : null;

  useEffect(() => {
    // Every report-like scope reads the same natural-language filters, Recovered
    // and Liked / Disliked included; People and Messages never narrow by them.
    if (!showsReportFilters || !accountId || !settled || settled !== trimmed) return;
    let cancelled = false;
    const revision = filterRevision.current;
    void nlExtractLive(settled).then((result) => {
      if (cancelled || revision !== filterRevision.current) return;
      const outcome = asNlExtractOutcome(result);
      if (outcome.kind === "failed") return;
      const patch = outcome.patch;
      setFilters((current) => {
        const validFrom = patch.dateFrom === undefined || validDay(patch.dateFrom);
        const validTo = patch.dateTo === undefined || validDay(patch.dateTo);
        const validRange = validFrom && validTo &&
          !(patch.dateFrom && patch.dateTo && patch.dateFrom > patch.dateTo);
        return {
          ...current,
          type: current.type || patch.postType || "",
          category: current.category || patch.category || "",
          status: current.status || patch.status || "",
          dateFrom: !current.dateFrom && !current.dateTo && validRange ? patch.dateFrom || "" : current.dateFrom,
          dateTo: !current.dateFrom && !current.dateTo && validRange ? patch.dateTo || "" : current.dateTo,
        };
      });
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [accountId, showsReportFilters, settled, trimmed]);

  // The phone overlay sits 8px under the measured app bar, not under a guessed
  // height: 200% text makes the bar taller and must move the overlay with it.
  useLayoutEffect(() => {
    const measure = () => {
      if (window.innerWidth >= 600) { setPhoneTop(null); return; }
      // A route transition can keep the outgoing bar mounted; an off-screen bar
      // must not decide the offset. Take the lowest bar the reader can see, so
      // the overlay always clears the one on screen.
      let bottom = 52;
      for (const bar of document.querySelectorAll<HTMLElement>(".fb-app-bar, [data-testid='home-search-row']")) {
        const rect = bar.getBoundingClientRect();
        if (rect.height === 0 || rect.bottom <= 0 || rect.top >= window.innerHeight) continue;
        bottom = Math.max(bottom, rect.bottom);
      }
      setPhoneTop(Math.max(52, Math.round(bottom + 8)));
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  // Escape closes one layer at a time: the shared date sheet first, then the
  // date panel, the filter row, and finally the search. The sheet registers as
  // a modal layer above this surface, so its own topmost handler gets the key;
  // this handler must not close the panel behind it.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      if (modalLayerCount() > 0) return;
      event.preventDefault();
      if (openMenu) {
        const key = openMenu;
        setOpenMenu(null);
        pillRefs.current[key]?.focus();
        return;
      }
      if (filtersOpen) {
        setFiltersOpen(false);
        filterToggle.current?.focus();
        return;
      }
      closeGlobalSearch();
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [filtersOpen, openMenu]);

  // An open filter panel puts focus on its selected option (or the category
  // search field), so a keyboard reader enters the panel instead of tabbing
  // through the remaining pills first.
  useEffect(() => {
    if (!openMenu) return;
    const panel = menuPanel.current;
    if (!panel) return;
    const target = openMenu === "category"
      ? panel.querySelector<HTMLInputElement>("input[type='search']")
      : panel.querySelector<HTMLElement>('[aria-pressed="true"]') ?? panel.querySelector<HTMLElement>("button");
    target?.focus();
  }, [openMenu]);

  // Clearing a bound leaves the reader on the field it emptied, but the hand-off
  // has to wait for the render that empties it. Focus set in the click handler
  // runs against the pre-clear tree, and the date sheet's own focus return still
  // arrives afterwards, taking the reader back to the bound they did not clear.
  useEffect(() => {
    if (boundFocusTicket === 0) return;
    const bound = pendingBoundFocus.current;
    pendingBoundFocus.current = null;
    if (!bound) return;
    document.getElementById(bound === "from" ? dateFromId : dateToId)?.focus();
  }, [boundFocusTicket, dateFromId, dateToId]);

  // A press anywhere outside the filter tray dismisses the panel without
  // dismissing the search surface. The tray stays mounted for the pointerdown
  // that lands on another pill.
  useEffect(() => {
    if (!openMenu) return;
    const onDown = (event: PointerEvent) => {
      if (tray.current?.contains(event.target as Node)) return;
      setOpenMenu(null);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [openMenu]);

  useEffect(() => {
    if (openMenu !== "category") setCategoryQuery("");
  }, [openMenu]);

  // One request policy per selected mode. A late answer is dropped when the
  // query, account, page or mode moves on, and the inactive mode's rows are
  // cleared so a switch never shows the previous result set. Recovered is not
  // here: it reads its collection once and narrows it in memory.
  useEffect(() => {
    if (surfaceStale || !querySettled) return;
    if (peopleMode || recoveredScope || !shouldSearch || !accountId) {
      setResults({ key: requestKey, reports: [], messages: [] });
      setLoading(false);
      setError(null);
      return;
    }
    let cancelled = false;
    setResults({ key: requestKey, reports: [], messages: [] });
    setLoading(true);
    setError(null);
    const request: Promise<{ reports?: PostItem[]; messages?: StoredHumanMessage[] }> =
      reactionsScope
        ? fetchMyReactions({
          reactions: "both",
          q: deferred,
          type: filters.type,
          category: filters.category,
          status: filters.status,
          sort: filters.sort,
          dateFrom: range.from || undefined,
          dateTo: range.to || undefined,
        }).then((page) => ({ reports: page.items.slice(0, 5) }))
        : reportsMode
          ? fetchFeed({
            ...(myReports ? { userId: accountId } : {}),
            q: deferred,
            type: filters.type,
            category: filters.category,
            status: filters.status,
            sort: filters.sort,
            dateFrom: range.from || undefined,
            dateTo: range.to || undefined,
          }).then((page) => ({ reports: page.items.slice(0, 5) }))
          : searchMessagingHistory(accountId, deferred, 40).then((items) => ({ messages: items }));
    request.then((result) => {
      if (cancelled) return;
      setResults({
        key: requestKey,
        reports: result.reports ?? [],
        messages: result.messages ?? [],
      });
      setError(null);
      setLoading(false);
    }).catch((reason) => {
      if (cancelled) return;
      setResults({ key: requestKey, reports: [], messages: [] });
      setError(friendlyError(reason).message);
      setLoading(false);
    });
    return () => { cancelled = true; };
  }, [
    accountId,
    attempt,
    deferred,
    peopleMode,
    querySettled,
    reactionsScope,
    recoveredScope,
    requestFilterKey,
    requestKey,
    shouldSearch,
    surfaceStale,
    myReports,
    reportsMode,
    messagesMode,
  ]);

  // Leaving a report-like mode closes the report filter tray: a hidden tray
  // that still owns focus would be an invisible control.
  useEffect(() => {
    if (showsReportFilters) return;
    setFiltersOpen(false);
    setOpenMenu(null);
  }, [showsReportFilters]);

  function remember(value: string) {
    setRecent((current) => {
      const next = mergeRecent(current, value);
      writeRecent(accountId ?? undefined, next);
      return next;
    });
  }

  function pickRecent(value: string) {
    setQuery(value);
    remember(value);
    input.current?.focus();
  }

  function clearAll() {
    filterRevision.current += 1;
    setQuery("");
    setFilters(EMPTY_FILTERS);
    setFiltersOpen(false);
    setOpenMenu(null);
    input.current?.focus();
  }

  function clearFilters() {
    filterRevision.current += 1;
    setFilters(EMPTY_FILTERS);
    setOpenMenu(null);
    filterToggle.current?.focus();
  }

  function toggleMenu(key: FilterMenuKey) {
    setOpenMenu((current) => (current === key ? null : key));
  }

  function patchFilters(key: FilterMenuKey, patch: Partial<SearchFilters>, close = true) {
    filterRevision.current += 1;
    setFilters((current) => ({ ...current, ...patch }));
    if (!close) return;
    setOpenMenu(null);
    pillRefs.current[key]?.focus();
  }

  function choosePreset(preset: DatePreset) {
    filterRevision.current += 1;
    const next = presetRange(preset);
    setFilters((current) => ({ ...current, dateFrom: next.from, dateTo: next.to }));
    setOpenMenu(null);
    pillRefs.current.date?.focus();
  }

  /** The shared picker commits only on Confirm; its onChange is the one place
   *  a bound reaches the filters, so Cancel leaves the query untouched. */
  function applyDateBound(bound: DateBound, value: string) {
    filterRevision.current += 1;
    setFilters((current) => (
      bound === "from" ? { ...current, dateFrom: value } : { ...current, dateTo: value }
    ));
  }

  /** The picker has no Clear control, so each bound keeps its own: clearing
   *  means "any date" and keeps the reader on the field it emptied. */
  function clearDateBound(bound: DateBound) {
    pendingBoundFocus.current = bound;
    setBoundFocusTicket((ticket) => ticket + 1);
    applyDateBound(bound, "");
  }

  /**
   * Enter submits the way this scope is allowed to grow:
   *  * a report search opens the full `/search` page (My Reports keeps its own
   *    scope; Home keeps the discoverable feed);
   *  * People opens the People directory with the query;
   *  * Liked / Disliked opens `/reactions` with the same query and filters, so
   *    the fixed collection keeps its own scope while the reader can page
   *    through matches past the first rendered row;
   *  * scopes with no full page (Chats, Recovered) stay put and focus the first
   *    result, so the query is never dropped and a fixed scope is never widened.
   */
  function submit() {
    // An unfinished People query ("@" or punctuation the normalizer drops) is
    // not a search: keep it in the field instead of stashing a bare marker in
    // recents or navigating to an empty directory.
    if (peopleMode && trimmed !== "" && normalizePeopleQuery(trimmed) === "") return;
    if (trimmed) remember(trimmed);
    if (reportsMode) {
      const params = searchParamsFor(trimmed, filters);
      if (myReports) params.set("scope", "mine");
      closeGlobalSearch();
      navigate(`/search${params.size ? `?${params}` : ""}`);
      return;
    }
    if (reactionsScope) {
      const params = searchParamsFor(trimmed, filters);
      closeGlobalSearch();
      navigate(`/reactions${params.size ? `?${params}` : ""}`);
      return;
    }
    if (peopleMode && directoryScope) {
      closeGlobalSearch();
      navigate(peopleDirectoryHref(trimmed));
      return;
    }
    document.getElementById(resultsId)?.querySelector<HTMLElement>("a")?.focus();
  }

  function pickResult() {
    if (trimmed) remember(trimmed);
    closeGlobalSearch();
  }

  const searchLabel = messagesMode ? "Search chats"
    : peopleMode ? "Search people"
      : scope.label;
  const searchPlaceholder = messagesMode ? "Search messages…"
    : peopleMode ? "Name or @username"
      : recoveredScope ? "Search recovered items…"
        : reactionsScope ? "Search liked and disliked…"
          : "Search reports…";
  const resultCount = surfaceStale ? 0
    : peopleMode ? peopleItems.length
      : messagesMode ? messages.length
        : recoveredScope ? recoveredResults.length
          : reports.length;
  // Liked / Disliked searches the account's own reaction collection, so it
  // offers the same recent/empty treatment as every other scope.
  // A short People query is answered by the RPC plus a PARTIAL suggestion set,
  // so a zero result is not a definitive "no one matched" — it must never
  // borrow the full-scope empty state.
  const shortNoMatch = directoryShortQuery && shouldSearch && !activeLoading && !activeError && resultCount === 0;
  // The partial suggestion read can fail on its own, with or without an RPC
  // exact match, so it gets its own failure/retry instead of being folded into
  // the directory's error or a no-match claim.
  const shortSuggestionsFailed = directoryShortQuery && !directory.failed && directorySuggestions.failed;
  const showRecent = !shouldSearch;
  const showEmpty = Boolean(accountId) && shouldSearch && !peopleIncomplete && !directoryShortQuery &&
    !activeLoading && !activeError && resultCount === 0;
  const emptyTitle = messagesMode ? "No messages found"
    : peopleMode ? "No people found"
      : recoveredScope ? "No recovered items found"
        : reactionsScope ? "No liked or disliked reports found"
          : "No reports found";
  const emptyHint = peopleQueryTooLong ? "Try a shorter name or username."
    : directoryShortQuery ? "Names need at least two characters. Try a longer name or @username."
      : messagesMode || recoveredScope ? "Try another word."
        : peopleMode ? "Try another name or @username."
          : "Try another search.";
  const signedOutCopy = chatScope ? "Sign in to search chats and people."
    : peopleMode ? "Sign in to search people."
      : recoveredScope ? "Sign in to search recovered items."
        : reactionsScope ? "Sign in to search liked and disliked reports."
          : "Sign in to search reports.";
  const typeValue = filters.type === "LOST" ? "Lost" : filters.type === "FOUND" ? "Found" : "Type";
  const categoryValue = filters.category || "Category";
  const statusValue = filters.status ? statusLabel(filters.status) : "Status";
  const dateValue = datePillLabel(filters);
  const sortValue = filters.sort === "oldest" ? "Oldest" : "Newest";
  const filterToggleName = activeCount > 0 ? `Advanced search, ${activeCount} active` : "Advanced search";

  // A phone cannot fit every pill. The open pill must stay fully visible even
  // when choosing a value widens it — "From Nov 20" is wider than "Date" — so
  // this follows the label, not just the open state.
  const openPillText = openMenu === "type" ? typeValue
    : openMenu === "category" ? categoryValue
      : openMenu === "status" ? statusValue
        : openMenu === "date" ? dateValue
          : openMenu === "sort" ? sortValue
            : null;
  useEffect(() => {
    if (!openMenu) return;
    pillRefs.current[openMenu]?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [openMenu, openPillText]);

  return <>
    <motion.div
      className="fb-search-backdrop"
      initial={{ opacity: 0 }}
      animate={{ opacity: 1 }}
      exit={{ opacity: 0 }}
      transition={{ duration: motionDurations.fast, ease: motionEasings.out }}
      onPointerDown={(event) => { event.preventDefault(); closeGlobalSearch(); }}
    />
    <motion.div
      className="fb-search-overlay"
      role="search"
      aria-label={searchLabel}
      style={phoneTop === null ? undefined : {
        top: phoneTop,
        /* The phone keeps the app-bar offset and safe-area math, but the cap is
           still the smaller of the comfortable viewport share and the space left
           below the bar, so a tall phone window cannot become a full-screen sheet. */
        maxHeight: `min(60vh, calc(100dvh - ${phoneTop}px - 12px))`,
      }}
      initial={{ opacity: 0, scale: 0.985 }}
      animate={{ opacity: 1, scale: 1 }}
      exit={{ opacity: 0, scale: 0.985 }}
      transition={{ duration: motionDurations.fast, ease: motionEasings.out }}
    >
      <div className="fb-search-bar">
        <SearchField
          value={query}
          onChange={setQuery}
          ariaLabel={searchLabel}
          placeholder={searchPlaceholder}
          inputRef={input}
          onClear={() => setQuery("")}
          className="fb-search-overlay-field"
          inputProps={{
            "data-global-search-input": "",
            autoFocus: true,
            autoComplete: "off",
            "aria-controls": shouldSearch && !surfaceStale ? resultsId : undefined,
            onKeyDown: (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                submit();
              } else if (event.key === "ArrowDown" && resultCount > 0) {
                event.preventDefault();
                document.getElementById(resultsId)?.querySelector<HTMLElement>("a")?.focus();
              }
            },
          }}
        />
        {/* Clearing filters is a real control beside the filter button, not
            an underlined link hiding at the end of the pill row. It exists
            only while a filter is in force: a disabled button would spend the
            phone bar's width on nothing. People and Messages have no report
            filters, so neither this nor the toggle is rendered there. */}
        {showsReportFilters && <>
          {activeCount > 0 && <button
            type="button"
            className="fb-search-iconbtn fb-search-clear-filters"
            aria-label="Clear filters"
            onClick={clearFilters}
          >
            <FilterX size={18} aria-hidden="true" />
          </button>}
          <button
            ref={filterToggle}
            type="button"
            className="fb-search-iconbtn fb-search-filter-toggle"
            aria-label={filterToggleName}
            aria-expanded={filtersOpen}
            aria-controls={filtersOpen ? filtersId : undefined}
            data-active={filtersOpen || activeCount > 0 || undefined}
            onClick={() => {
              setOpenMenu(null);
              setFiltersOpen(!filtersOpen);
            }}
          >
            <SlidersHorizontal size={18} aria-hidden="true" />
            {activeCount > 0 && (
              <span className="fb-search-filter-count" aria-hidden="true">{activeCount}</span>
            )}
          </button>
        </>}
        <button
          type="button"
          className="fb-search-iconbtn"
          aria-label="Close search"
          onClick={() => closeGlobalSearch()}
        >
          <X size={18} aria-hidden="true" />
        </button>
      </div>

      {showsModeSelector && <div
        className={reduceMotion ? "fb-search-modes fb-search-modes-instant" : "fb-search-modes"}
        role="group"
        aria-label="Search result type"
      >
        {/* One pill carries the selection and slides between the two options,
            the same one-row treatment as the chat list filter. */}
        <span
          className="fb-search-mode-pill"
          aria-hidden="true"
          style={{ left: scope.modes.indexOf(mode) === 0 ? "4px" : "calc(50% + 4px)" }}
        />
        {scope.modes.map((option) => <button
          key={option}
          type="button"
          className="fb-search-mode"
          aria-pressed={mode === option}
          onClick={() => setModeChoice({ key: scopeKey, mode: option })}
        >
          {MODE_LABELS[option]}
        </button>)}
      </div>}

      {showsReportFilters && filtersOpen && <div
        className="fb-search-filterbar"
        id={filtersId}
        role="group"
        aria-label="Advanced search"
        ref={tray}
      >
        <div className="fb-search-pills">
          <FilterPill
            text={typeValue}
            accessibleName={filterPillName("Type", typeValue, "Type")}
            active={Boolean(filters.type)}
            open={openMenu === "type"}
            controls={`${filtersId}-type`}
            buttonRef={(node) => { pillRefs.current.type = node; }}
            onClick={() => toggleMenu("type")}
          />
          <FilterPill
            text={categoryValue}
            accessibleName={filterPillName("Category", categoryValue, "Category")}
            active={Boolean(filters.category)}
            open={openMenu === "category"}
            controls={`${filtersId}-category`}
            buttonRef={(node) => { pillRefs.current.category = node; }}
            onClick={() => toggleMenu("category")}
          />
          <FilterPill
            text={statusValue}
            accessibleName={filterPillName("Status", statusValue, "Status")}
            active={Boolean(filters.status)}
            open={openMenu === "status"}
            controls={`${filtersId}-status`}
            buttonRef={(node) => { pillRefs.current.status = node; }}
            onClick={() => toggleMenu("status")}
          />
          <FilterPill
            text={dateValue}
            accessibleName={filterPillName("Date", dateValue, "Date")}
            active={Boolean(range.from || range.to)}
            open={openMenu === "date"}
            controls={`${filtersId}-date`}
            buttonRef={(node) => { pillRefs.current.date = node; }}
            onClick={() => toggleMenu("date")}
          />
          <FilterPill
            text={sortValue}
            accessibleName={`Sort: ${sortValue}`}
            active={filters.sort === "oldest"}
            open={openMenu === "sort"}
            controls={`${filtersId}-sort`}
            buttonRef={(node) => { pillRefs.current.sort = node; }}
            onClick={() => toggleMenu("sort")}
          />
        </div>
        {openMenu && <FilterMenu
          menu={openMenu}
          filters={filters}
          filtersId={filtersId}
          menuRef={menuPanel}
          categoryQuery={categoryQuery}
          onCategoryQuery={setCategoryQuery}
          onPatch={patchFilters}
          onPreset={choosePreset}
          dateFromId={dateFromId}
          dateToId={dateToId}
          onApplyBound={applyDateBound}
          onClearBound={clearDateBound}
        />}
      </div>}

      {!surfaceStale && <div className="fb-search-card" aria-live="polite">
        {showRecent && <>
          <p className="fb-search-card-title">Recent searches</p>
          {recent.length === 0
            ? <p className="fb-search-note">No recent searches</p>
            : <ul className="fb-search-list">
              {recent.map((value) => <li key={value}>
                <button type="button" className="fb-gsearch-row" onClick={() => pickRecent(value)}>
                  <Clock size={18} aria-hidden="true" className="fb-gsearch-row-icon" />
                  <span className="fb-gsearch-row-copy"><span className="fb-gsearch-row-title">{value}</span></span>
                </button>
              </li>)}
            </ul>}
        </>}

        {shouldSearch && <>
          {activeLoading && <p className="fb-search-note" role="status">Searching…</p>}
          {activeError && <div className="fb-search-note" role="alert">
            <p>{activeError}</p>
            <button type="button" className="fb-search-reset" onClick={() => {
              if (peopleMode && chatScope) chatLabels.retry();
              else if (peopleMode) directory.retry();
              else if (recoveredScope) recoveredCollection.retry();
              else setAttempt((value) => value + 1);
            }}>Try again</button>
          </div>}
          {/* A bare "@" is an unfinished query, not a search that failed — in
              the directory and in Chat People alike — so say what to type
              instead of claiming nobody matched. */}
          {peopleIncomplete && <p className="fb-search-note">Type a name or username to search people.</p>}
          {directoryShortQuery && resultCount > 0 && <p className="fb-search-note" data-testid="search-people-short-hint">
            Names need at least two characters to search everyone. {shortHint}
          </p>}
          {/* A zero-result short query has only a partial dataset behind it: say
              what the directory needs (or that the partial read failed), never
              "No people found". */}
          {shortNoMatch && !shortSuggestionsFailed && <p className="fb-search-note">
            Names need at least two characters to search everyone. No exact username matched; try a longer name or @username.
          </p>}
          {shortSuggestionsFailed && <div className="fb-search-note" role="alert">
            <p>{resultCount > 0
              ? "Some people from your chats and recent reports couldn't be loaded."
              : "Couldn't load people from your chats and recent reports."}</p>
            <button type="button" className="fb-search-reset" onClick={() => directorySuggestions.retry()}>Try again</button>
          </div>}
          {resultCount > 0 && <div className="fb-search-groups" id={resultsId} role="group" aria-label="Search results">
            {reportsMode && reports.length > 0 && <section className="fb-search-group" aria-labelledby={reportsHeadingId}>
              <h3 className="fb-search-group-title" id={reportsHeadingId}>Reports</h3>
              <ul className="fb-search-list">
                {reports.map((report) => <li key={`report-${report.id}`}>
                  <SearchReportRow report={report} onPick={pickResult} />
                </li>)}
              </ul>
            </section>}

            {reactionsScope && reports.length > 0 && <section className="fb-search-group" aria-labelledby={reactionHeadingId}>
              <h3 className="fb-search-group-title" id={reactionHeadingId}>Liked and disliked</h3>
              <ul className="fb-search-list">
                {reports.map((report) => <li key={`reaction-${report.id}`}>
                  <SearchReportRow report={report} onPick={pickResult} reaction={reactionBadge(report)} />
                </li>)}
              </ul>
            </section>}

            {messagesMode && messageGroups.length > 0 && <section className="fb-search-group" aria-labelledby={messagesHeadingId}>
              <h3 className="fb-search-group-title" id={messagesHeadingId}>Messages</h3>
              {/* One card per peer: the stable peer key separates two accounts
                  with the same display name, and hits from different people
                  are never merged. */}
              <ul className="fb-search-peer-list">
                {messageGroups.map((group) => <li
                  key={group.key}
                  className="fb-search-peer-card"
                  data-testid="search-peer-card"
                >
                  <div className="fb-search-peer-head">
                    <UserAvatar username={group.name} avatarUrl={group.avatarUrl} size={32} />
                    <span className="fb-search-peer-name">{group.name}</span>
                    <span className="fb-search-peer-count">
                      {group.messages.length} {group.messages.length === 1 ? "match" : "matches"}
                    </span>
                  </div>
                  <ul className="fb-search-peer-messages">
                    {group.messages.map((message) => <li key={`message-${message.id}`}>
                      <SearchMessageRow
                        message={message}
                        conversationName={group.name}
                        avatarUrl={group.avatarUrl}
                        senderName={message.authorId === accountId
                          ? "You"
                          : identityName(chatLabels.labels.get(message.authorId)) ?? group.name}
                        onPick={pickResult}
                        compact
                      />
                    </li>)}
                  </ul>
                </li>)}
              </ul>
            </section>}

            {peopleMode && peopleItems.length > 0 && <section className="fb-search-group" aria-labelledby={peopleHeadingId}>
              <h3 className="fb-search-group-title" id={peopleHeadingId}>People</h3>
              <ul className="fb-search-list">
                {peopleItems.map((person) => <PersonRow
                  key={`person-${person.id}`}
                  person={person}
                  relationship={relationshipLabel(projectionByPeer.get(person.id))}
                  onPick={pickResult}
                />)}
              </ul>
            </section>}

            {recoveredScope && recoveredResults.length > 0 && <section className="fb-search-group" aria-labelledby={recoveredHeadingId}>
              <h3 className="fb-search-group-title" id={recoveredHeadingId}>Recovered items</h3>
              <ul className="fb-search-list">
                {recoveredResults.map((report) => <li key={`recovered-${report.id}`}>
                  <SearchReportRow report={report} onPick={pickResult} />
                </li>)}
              </ul>
            </section>}
          </div>}
          {showEmpty && <div className="fb-search-note">
            <p><strong>{emptyTitle}</strong><br />{emptyHint}</p>
            <button type="button" className="fb-search-reset" onClick={clearAll}>Start over</button>
          </div>}
          {!accountId && <p className="fb-search-note">{signedOutCopy}</p>}
        </>}
      </div>}
    </motion.div>
  </>;
}

/**
 * The reader's own reaction on a row, in the page's words.
 *
 * The feed folds a historical LIKE into the canonical LOVE, so the only two
 * values a post row can carry for the caller are LOVE and DISLIKE.
 */
function reactionBadge(report: PostItem): "Liked" | "Disliked" | null {
  const mine = report.reactionSummary?.myReaction ?? null;
  if (mine === "DISLIKE") return "Disliked";
  if (mine === "LOVE" || mine === "LIKE") return "Liked";
  return null;
}

/**
 * One report result. The report's own photo sits in a fixed, avatar-sized box
 * beside the left-aligned title (never a magnifier pinned to the far end), and
 * the one shared hover card from `ReportPhotoPreview` is the only preview on
 * this row. Recent searches keep their own rows; a person's row carries the
 * person card instead.
 */
function SearchReportRow({ report, onPick, reaction }: {
  report: PostItem;
  onPick: () => void;
  /** The reader's own reaction, shown only on Liked / Disliked result rows. */
  reaction?: "Liked" | "Disliked" | null;
}) {
  return <ReportPhotoPreview post={report}>
    <PostLink to={`/posts/${report.id}`} className="fb-gsearch-row" onClick={onPick}>
      <SearchReportThumb report={report} />
      <span className="fb-gsearch-row-copy">
        <span className="fb-gsearch-row-title">{report.title}</span>
        <span className="fb-gsearch-row-meta">
          {reaction && <span data-testid="search-reaction-badge" className="font-semibold">{reaction} · </span>}
          {report.type === "LOST" ? "Lost" : "Found"} · {report.category} · {statusLabel(report.status)}
        </span>
      </span>
    </PostLink>
  </ReportPhotoPreview>;
}

/**
 * One chat-message result. It keeps the report/people row shell - avatar, title,
 * meta line - but the title is the conversation and the meta line is the sender
 * plus the message body. The snippet is its own bidi-isolated line, so an
 * Arabic or Hebrew message keeps its direction inside an LTR row. The
 * conversation name is never a raw id; the caller resolves it, falling back to
 * "Chat".
 */
function SearchMessageRow({
  message,
  conversationName,
  avatarUrl,
  senderName,
  onPick,
  compact = false,
}: {
  message: StoredHumanMessage;
  conversationName: string;
  avatarUrl: string | null;
  senderName: string;
  onPick: () => void;
  /** Inside a peer card the identity is the card head, so the row carries only
   *  the sender and the matched body. */
  compact?: boolean;
}) {
  return <Link
    to={`/chats/${message.conversationId}`}
    className={compact ? "fb-gsearch-row fb-gsearch-row-message" : "fb-gsearch-row"}
    onClick={onPick}
  >
    {!compact && <UserAvatar username={conversationName} avatarUrl={avatarUrl} size={32} />}
    <span className="fb-gsearch-row-copy">
      {!compact && <span className="fb-gsearch-row-title">{conversationName}</span>}
      <span className="fb-gsearch-row-meta fb-gsearch-row-chatmeta">
        <span className="fb-gsearch-row-chatsender">{senderName}</span>
        <span className="fb-gsearch-row-chatsnippet" dir="auto">{messageSnippet(message)}</span>
      </span>
    </span>
  </Link>;
}

/**
 * The row's photo, resolved through the same private-media path as every other
 * report image. The box keeps its geometry while a key is being signed, when a
 * report has no photo, and after a failed load, so the row never shifts and a
 * missing image is never faked.
 */
function SearchReportThumb({ report }: { report: PostItem }) {
  const image = report.attachments.find((item) => item.mimeType.startsWith("image/"));
  const src = useMediaUrl(image?.fileUrl);
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const failed = image !== undefined && failedUrl === image.fileUrl;
  const state = !image ? "none" : failed ? "failed" : src ? "ready" : "loading";
  return <span className="fb-gsearch-row-thumb" data-testid="search-report-thumb" data-state={state} aria-hidden="true">
    {image && src && !failed
      ? <img src={src} alt="" width={32} height={32} loading="lazy" onError={() => setFailedUrl(image.fileUrl)} />
      : failed ? <ImageOff size={16} aria-hidden="true" /> : null}
  </span>;
}

function FilterPill({
  text,
  accessibleName,
  active,
  open,
  controls,
  buttonRef,
  onClick,
}: {
  text: string;
  accessibleName: string;
  active: boolean;
  open: boolean;
  controls: string;
  buttonRef: (node: HTMLButtonElement | null) => void;
  onClick: () => void;
}) {
  return <button
    ref={buttonRef}
    type="button"
    className="fb-search-pill"
    aria-label={accessibleName}
    aria-expanded={open}
    aria-controls={open ? controls : undefined}
    data-active={active ? "true" : undefined}
    data-open={open ? "true" : undefined}
    onClick={onClick}
  >
    <span className="fb-search-pill-text">{text}</span>
    <ChevronDown size={14} aria-hidden="true" className="fb-search-pill-chevron" />
  </button>;
}

function MenuOption({
  selected,
  onSelect,
  children,
}: {
  selected: boolean;
  onSelect: () => void;
  children: ReactNode;
}) {
  return <button
    type="button"
    className="fb-search-menu-option"
    aria-pressed={selected}
    onClick={onSelect}
  >
    <span className="fb-search-menu-option-label">{children}</span>
    <span className="fb-search-menu-check" aria-hidden="true">
      {selected && <Check size={16} />}
    </span>
  </button>;
}

function FilterMenu({
  menu,
  filters,
  filtersId,
  menuRef,
  categoryQuery,
  onCategoryQuery,
  onPatch,
  onPreset,
  dateFromId,
  dateToId,
  onApplyBound,
  onClearBound,
}: {
  menu: FilterMenuKey;
  filters: SearchFilters;
  filtersId: string;
  menuRef: RefObject<HTMLDivElement | null>;
  categoryQuery: string;
  onCategoryQuery: (value: string) => void;
  onPatch: (key: FilterMenuKey, patch: Partial<SearchFilters>, close?: boolean) => void;
  onPreset: (preset: DatePreset) => void;
  dateFromId: string;
  dateToId: string;
  onApplyBound: (bound: DateBound, value: string) => void;
  onClearBound: (bound: DateBound) => void;
}) {
  const title = MENU_TITLES[menu];
  const range = appliedRange(filters);
  const preset = presetFor(filters);
  const categories = CATEGORY_OPTIONS.filter((option) =>
    option.label.toLowerCase().includes(categoryQuery.trim().toLowerCase()),
  );

  return <div
    className="fb-search-menu"
    id={`${filtersId}-${menu}`}
    role="group"
    aria-label={title}
    ref={menuRef}
  >
    <p className="fb-search-menu-title">{title}</p>
    {menu === "category" && <div className="fb-search-menu-search">
      <Search size={16} aria-hidden="true" />
      <input
        type="search"
        value={categoryQuery}
        placeholder="Find a category"
        aria-label="Find a category"
        autoComplete="off"
        onChange={(event) => onCategoryQuery(event.target.value)}
      />
    </div>}
    <div className="fb-search-menu-list">
      {menu === "type" && <>
        <MenuOption selected={!filters.type} onSelect={() => onPatch("type", { type: "" })}>All types</MenuOption>
        {POST_TYPE_OPTIONS.map((option) => <MenuOption
          key={option.value}
          selected={filters.type === option.value}
          onSelect={() => onPatch("type", { type: option.value })}
        >{option.label}</MenuOption>)}
      </>}

      {menu === "category" && <>
        <MenuOption selected={!filters.category} onSelect={() => onPatch("category", { category: "" })}>All categories</MenuOption>
        {categories.map((option) => <MenuOption
          key={option.value}
          selected={filters.category === option.value}
          onSelect={() => onPatch("category", { category: option.value })}
        >{option.label}</MenuOption>)}
        {categories.length === 0 && <p className="fb-search-menu-note">No categories match “{categoryQuery}”.</p>}
      </>}

      {menu === "status" && <>
        <MenuOption selected={!filters.status} onSelect={() => onPatch("status", { status: "" })}>Any status</MenuOption>
        {STATUS_OPTIONS.map((option) => <MenuOption
          key={option.value}
          selected={filters.status === option.value}
          onSelect={() => onPatch("status", { status: option.value })}
        >{option.label}</MenuOption>)}
      </>}

      {menu === "date" && <div className="fb-search-date-options">
        <div className="fb-search-date-presets">
          {DATE_PRESETS.map((option) => <button
            key={option.key}
            type="button"
            className="fb-search-date-preset"
            aria-pressed={preset === option.key}
            onClick={() => onPreset(option.key)}
          >
            <span>{option.label}</span>
            {preset === option.key && <Check size={14} aria-hidden="true" />}
          </button>)}
        </div>
        <div className="fb-search-menu-divider" role="separator" />
        {/* Both bounds are the app's shared date field. A value reaches the
            filter only when the picker's Confirm is pressed, so dismissing the
            sheet changes nothing. allowFuture keeps this filter's existing
            range: search has always allowed future days, unlike the report
            form. */}
        <div className="fb-search-date-fields">
          <div className="fb-search-date-field">
            <div className="fb-search-date-field-head">
              <span className="fb-search-date-field-label">From</span>
              {filters.dateFrom && <button
                type="button"
                className="fb-search-date-clear"
                aria-label="Clear from date"
                onClick={() => onClearBound("from")}
              >
                <X size={16} aria-hidden="true" />
              </button>}
            </div>
            <ReportDatePicker
              id={dateFromId}
              label="From date"
              title="From date"
              description="Show reports on or after this day."
              placeholder="Any date"
              value={filters.dateFrom}
              maxValue={validDay(filters.dateTo) ? filters.dateTo : undefined}
              allowFuture
              onChange={(value) => onApplyBound("from", value)}
            />
          </div>
          <div className="fb-search-date-field">
            <div className="fb-search-date-field-head">
              <span className="fb-search-date-field-label">To</span>
              {filters.dateTo && <button
                type="button"
                className="fb-search-date-clear"
                aria-label="Clear to date"
                onClick={() => onClearBound("to")}
              >
                <X size={16} aria-hidden="true" />
              </button>}
            </div>
            <ReportDatePicker
              id={dateToId}
              label="To date"
              title="To date"
              description="Show reports on or before this day."
              placeholder="Any date"
              value={filters.dateTo}
              minValue={validDay(filters.dateFrom) ? filters.dateFrom : undefined}
              allowFuture
              onChange={(value) => onApplyBound("to", value)}
            />
          </div>
        </div>
        {range.reversed && <p className="fb-search-menu-note fb-search-menu-error" role="alert">
          The start date must be on or before the end date.
        </p>}
        {range.invalid && !range.reversed && <p className="fb-search-menu-note fb-search-menu-error" role="alert">
          Enter a real calendar date.
        </p>}
        <p className="fb-search-menu-note">Matches the date the item was lost or found.</p>
      </div>}

      {menu === "sort" && <>
        <MenuOption selected={filters.sort === "newest"} onSelect={() => onPatch("sort", { sort: "newest" })}>Newest first</MenuOption>
        <MenuOption selected={filters.sort === "oldest"} onSelect={() => onPatch("sort", { sort: "oldest" })}>Oldest first</MenuOption>
      </>}
    </div>
  </div>;
}
