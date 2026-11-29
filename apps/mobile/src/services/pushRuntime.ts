import { createCapacitorPushAdapter, createPushController, type PushController } from "./pushNotifications";
import { fetchNotificationPreferences } from "./notificationPreferences";
import { createChatAccountBinding, parseChatPush } from "./chatPush";
import { dismissibleWakes, provenReadThrough, type ChatUnreadMessage } from "./chatNotifications";

let controller: PushController | null = null;
let accountId: string | null = null;
let sessionId: string | null = null;
let prepared = false;
let generation = 0;
let ownerCurrent: (() => boolean) | null = null;
const adapter = createCapacitorPushAdapter();
const binding = createChatAccountBinding(async (account) => { await adapter.setChatAccount?.(account); });

/** The read position each listed wake was measured from. It is recorded once,
 *  before the read that could sweep it, and never overwritten: the proof a wake
 *  needs is that a later read carried the position past this, so re-anchoring it
 *  on every call would make the proof unreachable. */
const wakeFloors = new Map<string, { conversationId: string; floor: number }>();

/** The conversation the router's own route names, or null when it names none.
 *  A push that lands while it is set belongs to a thread the app has on screen. */
let activeConversation: string | null = null;

/** Every conversation the reader can see right now: the router's thread and the
 *  one open dock window, and nothing at all while the app is hidden or a modal
 *  layer covers the screen. This is exactly what native may suppress for. */
let visibleChats: ReadonlySet<string> = new Set();

/** The conversations this process moved into while the reader was looking at the
 *  app: a navigation into a thread, a docked window opened on one, or a first
 *  report that lands directly on one. Only these may clear their own wakes.
 *  Being visible is not the same as being opened - a resume re-shows the thread
 *  the app was hidden on, and that is not an opening. */
const openedChats = new Set<string>();

/** What the reader could see at the last report, or null when they could see no
 *  thread (hidden, or covered). An opening is judged as a change from this. */
let lastSurface: { route: string | null; docked: string | null } | null = null;

/** Set when the reader stopped seeing a surface without navigating - the app was
 *  hidden or a layer covered it. The next report then shows what was already
 *  there, so it reveals rather than opens. */
let revealPending = false;

let capturingFloors = false;

/** The visible WebView is the only place a notification can be judged "seen".
 *  A host without a document (unit tests, web) has no background state. */
function chatForeground(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

/** One uuid shape, so the route pattern and the id check cannot drift apart. */
const UUID_SOURCE = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";
const UUID = new RegExp(`^${UUID_SOURCE}$`);

/** A conversation id, or null for anything that is not one. */
function asUuid(value: string | null | undefined): string | null {
  return typeof value === "string" && UUID.test(value) ? value : null;
}

/**
 * The conversations a report moves the reader into.
 *
 * A change of what is on screen while the reader is looking is an opening: a new
 * route thread, a dock window that just appeared, or a first report that lands
 * straight on a thread. Everything else is the same screen being reported again.
 * Kept pure so the rule can be read without the module's state.
 */
export function openedBy(
  previous: { route: string | null; docked: string | null } | null,
  next: { route: string | null; docked: string | null },
): string[] {
  if (!previous) return [next.route, next.docked].filter((id): id is string => id !== null);
  const opened: string[] = [];
  if (next.route && next.route !== previous.route) opened.push(next.route);
  if (next.docked && next.docked !== previous.docked) opened.push(next.docked);
  return opened;
}

let watchingVisibility = false;

/**
 * Coming back to the app is not opening the chat it was left on.
 *
 * A resume shows the very thread the app was hidden on, so the router reports no
 * change and the read that follows is indistinguishable from the read after an
 * opening. The transition itself is therefore observed here: whatever was opened
 * is closed the moment the app stops being the visible screen, nothing is
 * reported as on screen, and only a new navigation - or the wake's own tap -
 * re-authorizes a dismissal. The screen's own resume hook cannot carry this
 * alone, because it may still be loading when the app comes forward.
 */
function watchVisibility(): void {
  if (watchingVisibility || typeof document === "undefined"
    || typeof document.addEventListener !== "function") return;
  watchingVisibility = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    openedChats.clear();
    revealPending = true;
    lastSurface = null;
    activeConversation = null;
    if (!visibleChats.size) return;
    visibleChats = new Set();
    void Promise.resolve(adapter.setVisibleChats?.([])).catch(() => {});
  });
}

export const CHAT_PUSH_BOUND_EVENT = "findback:chat-push-bound";

export function resetChatWakeFloorsForTests(): void {
  wakeFloors.clear();
  activeConversation = null;
  visibleChats = new Set();
  openedChats.clear();
  lastSurface = null;
  revealPending = false;
}

function chatWake(account: string): void {
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  // If native presented a wake for a thread on screen, the app was not
  // foreground, so its position is still the one before the read this resume
  // will trigger. A suppressed wake is not listed, so this captures nothing.
  for (const conversationId of visibleChats) void captureChatWakeFloors(account, conversationId);
  void import("./messaging/runtime").then(({ invalidateMessaging }) => {
    if (account === accountId && ownerCurrent?.() && binding.isReady(account)) invalidateMessaging(account);
  }).catch(() => {});
}

/** `/chats/<conversationId>` is the only route with a readable thread. */
const CHAT_ROUTE = new RegExp(`^/chats/(${UUID_SOURCE})$`);

/** The conversation a router path shows, or null when it shows another screen. */
export function chatConversationFromPath(pathname: string): string | null {
  return CHAT_ROUTE.exec(pathname)?.[1] ?? null;
}

/**
 * What the reader can actually see, as the one presence report native gets.
 *
 * Native cannot read the WebView off the UI thread, so this report is the only
 * thing that lets the FCM service tell the conversation on screen from the rest
 * of a foregrounded app. It is a visibility fact, not a read: a route, a docked
 * window or a push that names a conversation says nothing about whether its
 * messages were seen, and dismissal still waits for the read path.
 *
 * `route` is the router's thread. `docked` is the conversation a dock window is
 * showing (only one is ever open). `covered` is true while a sheet, dialog,
 * lightbox or menu sits over the thread: the reader is then looking at the
 * layer, not at the messages, so nothing is suppressed and the incoming message
 * is presented instead of vanishing. Anything unknown, malformed, hidden or
 * covered reports nothing, which fails open to a notification.
 *
 * A change while the reader is looking - a navigation, a dock window opening, or
 * a first report landing on a thread - is an opening and authorizes dismissal.
 * A re-report of the same screen, and every report after a hide or a covering
 * layer, authorizes nothing. Entering also captures the read position of any
 * wake the device already holds, because the read that follows moves past it.
 */
export async function reportVisibleChats(surface: {
  route?: string | null;
  docked?: string | null;
  covered?: boolean;
}): Promise<void> {
  watchVisibility();
  const route = asUuid(surface.route);
  const docked = asUuid(surface.docked);
  const next = chatForeground() && !surface.covered ? { route, docked } : null;
  const before = visibleChats;
  activeConversation = route;
  if (!next) {
    // A covering layer or a hidden app shows no thread: nothing is suppressed
    // and nothing can be read through it. What reappears when it goes is what was
    // already there, so it is revealed, never opened; hiding the app additionally
    // revokes every opening, because the reader left the app rather than
    // returning to a thread they had opened.
    visibleChats = new Set();
    revealPending = true;
    lastSurface = null;
  } else {
    if (!revealPending) for (const id of openedBy(lastSurface, next)) openedChats.add(id);
    revealPending = false;
    const shown = new Set<string>();
    if (next.route) shown.add(next.route);
    if (next.docked) shown.add(next.docked);
    visibleChats = shown;
    // A conversation that left the screen keeps its wake until it is opened
    // again; one that is still visible keeps the authorization it already had.
    for (const conversationId of [...openedChats]) if (!shown.has(conversationId)) openedChats.delete(conversationId);
  }
  lastSurface = next;
  try { await adapter.setVisibleChats?.([...visibleChats]); } catch { /* presence is an enhancement */ }
  if (!accountId) return;
  const entered = [...visibleChats].filter((conversationId) => !before.has(conversationId));
  for (const conversationId of entered) await captureChatWakeFloors(accountId, conversationId);
}

/** The conversation's local rows, or null when the store cannot answer. A
 *  caller that gets null keeps every wake rather than judging on nothing. */
async function localMessages(account: string, conversationId: string): Promise<readonly ChatUnreadMessage[] | null> {
  try {
    const { messages } = await (await import("./messaging/runtime")).readMessagingThreadState(account, conversationId);
    return messages;
  } catch {
    return null;
  }
}

/**
 * Record the read position of every wake the device lists for one conversation
 * that has none yet.
 *
 * The report that follows a read cannot anchor the proof: the account layer
 * marks the messages read *before* it calls the report, so the position the
 * report sees is the one the read just reached and a strict advance could never
 * hold. The anchor therefore has to be taken while the conversation still stands
 * before the read. There are five such moments, and each knows the conversation
 * without asking the screen for it: entering its route, opening it from its
 * notification, a push that reaches an already-open thread, the account binding
 * while a route reported before sign-in is still current, and app resume while
 * that route is still on screen. Each records a
 * position only for wakes this process has not recorded one for, and the first
 * observation wins.
 *
 * A capture that loses a race leaves the wake unrecorded, and the report records
 * a position for it instead. That can only delay its dismissal, never bring it
 * forward.
 */
async function captureChatWakeFloors(account: string, conversationId: string): Promise<void> {
  if (capturingFloors) return;
  capturingFloors = true;
  try {
    const epoch = generation;
    const current = () => epoch === generation && account === accountId && ownerCurrent?.() && binding.isReady(account);
    if (!current()) return;
    const arrivals = await adapter.listChatNotifications?.(account, conversationId) ?? [];
    if (!current()) return;
    const pending = arrivals.filter((entry) => entry.conversationId === conversationId
      && !wakeFloors.has(entry.notificationId));
    if (!pending.length) return;
    const messages = await localMessages(account, conversationId);
    if (!messages || !current()) return;
    const floor = provenReadThrough(messages, account);
    for (const entry of pending) {
      if (!wakeFloors.has(entry.notificationId)) wakeFloors.set(entry.notificationId, { conversationId, floor });
    }
  } catch {
    /* no position here; the report anchors the wake when it next lists it */
  } finally {
    capturingFloors = false;
  }
}

/**
 * App resume with a conversation still on screen: a wake the device listed
 * while the WebView was suspended has no captured position, and the state the
 * read this resume triggers would leave behind is already past it. Capture the
 * positions now, from the state the thread stands at before that read, and let
 * the caller hold its read until this resolves. A resume that finds nothing
 * pending records nothing and leaves an earlier capture in place.
 */
export async function captureChatWakeFloorsOnResume(account: string, conversationId: string): Promise<void> {
  // A resume is not an opening. Bringing the app forward must never clear a
  // notification for a chat that was already on screen before it was hidden;
  // only the navigation that follows a real opening re-authorizes it.
  openedChats.clear();
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  await captureChatWakeFloors(account, conversationId);
}

/**
 * A completed in-app read: clear this conversation's notifications only for the
 * wakes this read proves covered.
 *
 * A wake whose payload named its message is proven by that message: the wake is
 * named only once that exact message is in local state and this read marked it
 * read (`dismissibleWakes`). A wake that names nothing - an older server, or an
 * id that was not usable - is proven by movement instead. Each such wake is
 * measured from the read position the conversation stood at while this process
 * could still see it before the read - captured on route
 * entry, on a notification tap, on a push that reaches an already-open thread, at
 * bind when a route was reported before the account existed, or on app resume
 * while the thread is still on screen (`captureChatWakeFloors`). The read covers
 * the wake when the state after it has moved the read position past that floor
 * and nothing the server positioned is still unread.
 *
 * The account layer marks the messages read before this runs, so a wake this
 * report is the first to see cannot be proven by it: it gets a position from the
 * state found here and is swept by the next read that moves past it. That is the
 * slow direction, and it is the only one this rule is allowed to be wrong in. It
 * is also what the dock gets, because opening a docked thread changes no route
 * to capture: a wake listed only there lingers one read instead of clearing on
 * the read that read its message.
 *
 * That is what makes the destructive orderings safe in both directions. A wake
 * whose message the reader has just read is cleared by that same read. A wake
 * whose message has not reached local state clears nothing, so the read that
 * races it leaves the wake in place, and the read that later covers it sweeps
 * it.
 *
 * The list of what is on the device is taken *before* the commit, so a
 * notification posted in between can never be named. A state read that fails or
 * a commit that throws keeps every wake. Account and generation are checked
 * either side of every await.
 */
export async function reportConversationRead(
  account: string,
  conversationId: string,
  commitCompleted: () => Promise<unknown>,
): Promise<void> {
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  const epoch = generation;
  const current = () => epoch === generation && account === accountId && ownerCurrent?.() && binding.isReady(account);
  // Only a chat the reader can see AND has opened may clear its own
  // notifications: foreground, on the visible surface, and an actual opening.
  // A background read pass, a read of another conversation, or a bring-forward
  // still commits, but names no wake.
  const onScreen = () => visibleChats.has(conversationId)
    && openedChats.has(conversationId) && chatForeground();
  try {
    if (!onScreen()) {
      try { await commitCompleted(); } catch { /* the caller's read is its own */ }
      return;
    }
    const arrivals = await adapter.listChatNotifications?.(account, conversationId) ?? [];
    if (!current()) return;
    const listed = arrivals.filter((entry) => entry.conversationId === conversationId);
    // Forget the positions of wakes this conversation no longer lists; another
    // conversation's entries are somebody else's snapshot and stay untouched.
    const live = new Set(listed.map((entry) => entry.notificationId));
    for (const [id, seen] of wakeFloors) {
      if (seen.conversationId === conversationId && !live.has(id)) wakeFloors.delete(id);
    }
    // A wake first seen here has no captured position, so the state found now
    // anchors it. The read that just happened is already reflected here, which
    // only delays the dismissal to the next read that moves past it.
    let anchored = false;
    if (listed.length) {
      const before = await localMessages(account, conversationId);
      if (!current()) return;
      // A store that cannot answer costs the proof, never the read: the commit
      // still runs and the wakes stay, which the caller can re-judge next time.
      if (before) {
        anchored = true;
        const floor = provenReadThrough(before, account);
        for (const entry of listed) {
          if (!wakeFloors.has(entry.notificationId)) wakeFloors.set(entry.notificationId, { conversationId, floor });
        }
      }
    }
    // The commit must finish before its result can be evidence; a commit that
    // throws proves nothing and keeps every wake. Its return value is not the
    // decision - one boolean cannot say which wake is covered.
    try { await commitCompleted(); } catch { return; }
    // Nothing listed, or no state to anchor it: nothing can be named.
    if (!current() || !anchored) return;
    const after = await localMessages(account, conversationId);
    if (!after || !current()) return;
    // The reader can leave the screen or background the app while the commit
    // runs; either one revokes this dismissal without undoing the read.
    if (!onScreen()) return;
    const floors = new Map<string, number>();
    for (const entry of listed) {
      const seen = wakeFloors.get(entry.notificationId);
      if (seen) floors.set(entry.notificationId, seen.floor);
    }
    const wakes = dismissibleWakes(arrivals, conversationId, after, account, floors);
    if (wakes.length) await adapter.dismissChatNotifications?.(account, wakes);
  } catch {
    /* dismissal is an enhancement: the in-app inbox stays the source of truth */
  }
}

/** Taps use this bridge, never FCM action extras. Auth and bind generation are
 * checked both sides of the await; cold cached admission cannot navigate. */
export async function takeChatPushTap(account: string) {
  const epoch = generation;
  if (accountId !== account || !await binding.ready(account)) return null;
  const result = parseChatPush(await adapter.takeChatTap?.(account));
  if (epoch !== generation || accountId !== account || !ownerCurrent?.() || !binding.isReady(account)) return null;
  if (!result || result.recipientId !== account) return null;
  // The tap is consumed before the handler navigates, so this is the last state
  // the conversation stands at before the screen it opens marks the read. A tap
  // is an explicit opening of that conversation.
  openedChats.add(result.conversationId);
  await captureChatWakeFloors(account, result.conversationId);
  chatWake(account);
  return result;
}

export async function listenForChatPushTap(callback: () => void): Promise<() => void> {
  return await adapter.onChatTap?.(callback) ?? (() => {});
}

export async function acknowledgeChatPushTap(account: string, notificationId: string): Promise<void> {
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  await adapter.acknowledgeChatTap?.(account, notificationId);
}

/** Lazily built singleton. The Capacitor adapter is inert outside a native shell. */
export function pushController(): PushController {
  controller ??= createPushController({ adapter,
    isCurrent: () => prepared && accountId !== null && binding.isReady(accountId) && (ownerCurrent?.() ?? false),
    chatAccount: () => accountId, chatWake });
  return controller;
}

/** Best-effort start after sign-in; a denied permission or bridge error never blocks auth. */
export async function startPushNotifications(owner: {
  accountId: string; sessionId: string | null; isCurrent: () => boolean; prepare: () => Promise<void>;
}): Promise<void> {
  watchVisibility();
  const previous = accountId;
  const changed = previous !== owner.accountId || sessionId !== owner.sessionId;
  if (changed) {
    ++generation;
    prepared = false;
    wakeFloors.clear();
    // A real switch forgets what was open under the previous session, so the
    // next account's reader has to open the thread for themselves. The first
    // bind is not a switch: the route may have been reported before the app had
    // any account, and that report is this reader's opening of the screen they
    // are still looking at when the account arrives.
    if (previous !== null) {
      openedChats.clear();
      activeConversation = null;
    }
  }
  const epoch = generation;
  accountId = owner.accountId;
  sessionId = owner.sessionId;
  ownerCurrent = owner.isCurrent;
  const active = () => generation === epoch && accountId === owner.accountId && owner.isCurrent();
  // Fence old controller callbacks synchronously. Native binding has its own
  // serialized lane so a slow token/preferences operation cannot delay clear.
  const push = pushController();
  const stopping = previous !== null && changed ? push.stop() : Promise.resolve();
  void stopping.catch(() => {}); // bound may reject first; still observe stop.
  // Initial session adoption must retain a legitimate cold tap until this
  // account actually binds. An existing session replacement clears immediately.
  const cleared = previous !== null && changed ? binding.set(null, () => generation === epoch) : Promise.resolve();
  try {
    await cleared;
    if (!active() || !owner.sessionId) return;
    await owner.prepare();
    if (!active()) return;
    prepared = true;
    const bound = binding.set(owner.accountId, active);
    await bound;
    if (active() && typeof window !== "undefined") window.dispatchEvent(new Event(CHAT_PUSH_BOUND_EVENT));
    await stopping;
    if (!active()) return;
    // A cold start can report its chat route before the account exists, so the
    // first bind is the last moment that route is still ahead of its read.
    if (activeConversation) await captureChatWakeFloors(owner.accountId, activeConversation);
    if (!active()) return;
    await push.start({
      requestPermission: false,
      isCurrent: active,
      prepare: async () => (await fetchNotificationPreferences()).pushEnabled,
    });
  } catch {
    /* push is an enhancement; the inbox still works without it */
  }
}

export async function stopPushNotifications(): Promise<void> {
  ++generation;
  accountId = null;
  sessionId = null;
  prepared = false;
  ownerCurrent = () => false;
  wakeFloors.clear();
  activeConversation = null;
  visibleChats = new Set();
  openedChats.clear();
  lastSurface = null;
  revealPending = false;
  const cleared = binding.set(null, () => true);
  const stopped = pushController().stop();
  const released = adapter.setVisibleChats?.([]) ?? Promise.resolve();
  try {
    await Promise.all([cleared, stopped, released]);
  } catch {
    /* nothing to tear down */
  }
}
