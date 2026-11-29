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

/** The conversation the last reported route named, or null when it named none.
 *  A push that lands while it is set belongs to a thread the app has on screen. */
let activeConversation: string | null = null;

/** The conversation this process actually opened while the app was foreground.
 *  Being on a chat's route is not the same as opening it: an app brought
 *  forward still reports the route it was backgrounded on, and that must never
 *  authorize a dismissal. Only a route change into the chat (or a notification
 *  tap) sets this, and a resume clears it. */
let openedConversation: string | null = null;

let capturingFloors = false;

/** The visible WebView is the only place a notification can be judged "seen".
 *  A host without a document (unit tests, web) has no background state. */
function chatForeground(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

let watchingVisibility = false;

/**
 * Coming back to the app is not opening the chat it was left on.
 *
 * A resume shows the very thread the app was hidden on, so the router reports no
 * change and the read that follows is indistinguishable from the read after an
 * opening. The transition itself is therefore observed here: whatever was opened
 * is closed the moment the app stops being the visible screen, and only a new
 * navigation - or the wake's own tap - re-authorizes a dismissal. The screen's
 * own resume hook cannot carry this alone, because it may still be loading when
 * the app comes forward.
 */
function watchVisibility(): void {
  if (watchingVisibility || typeof document === "undefined"
    || typeof document.addEventListener !== "function") return;
  watchingVisibility = true;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") openedConversation = null;
  });
}

export const CHAT_PUSH_BOUND_EVENT = "findback:chat-push-bound";

export function resetChatWakeFloorsForTests(): void {
  wakeFloors.clear();
  activeConversation = null;
  openedConversation = null;
}

function chatWake(account: string): void {
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  // If native presented a wake for the thread on screen, the app was not
  // foreground, so its position is still the one before the read this resume
  // will trigger. A suppressed wake is not listed, so this captures nothing.
  if (activeConversation) void captureChatWakeFloors(account, activeConversation);
  void import("./messaging/runtime").then(({ invalidateMessaging }) => {
    if (account === accountId && ownerCurrent?.() && binding.isReady(account)) invalidateMessaging(account);
  }).catch(() => {});
}

/** `/chats/<conversationId>` is the only route with a readable thread. */
const CHAT_ROUTE = /^\/chats\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/;

/** The conversation a router path shows, or null when it shows another screen. */
export function chatConversationFromPath(pathname: string): string | null {
  return CHAT_ROUTE.exec(pathname)?.[1] ?? null;
}

/**
 * The one route report for native chat presentation. Native cannot read the
 * WebView off the UI thread, so this path is what lets the FCM service suppress
 * a notification only for the conversation actually on screen. The adapter
 * makes it a no-op off-native; a rejected report just leaves native on "no
 * specific screen", which presents the notification instead of hiding it.
 *
 * A route *change* into the conversation is the opening that authorizes its
 * dismissal; a re-report of the same route (every resume) authorizes nothing.
 * Entering is also the last moment before its read is marked, so the wake
 * positions for that conversation are captured here.
 */
export async function reportActiveRoute(route: string): Promise<void> {
  watchVisibility();
  const previous = activeConversation;
  const conversationId = CHAT_ROUTE.exec(route)?.[1] ?? null;
  activeConversation = conversationId;
  if (!conversationId || !chatForeground()) openedConversation = null;
  else if (conversationId !== previous) openedConversation = conversationId;
  try { await adapter.setActiveRoute?.(route); } catch { /* presence is an enhancement */ }
  if (conversationId && accountId) await captureChatWakeFloors(accountId, conversationId);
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
  openedConversation = null;
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  await captureChatWakeFloors(account, conversationId);
}

/**
 * A completed in-app read: clear this conversation's notifications only for the
 * wakes this read proves covered.
 *
 * A wake carries no message identity, so its proof is movement rather than a
 * match. Each wake is measured from the read position the conversation stood at
 * while this process could still see it before the read - captured on route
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
  // Only a chat the reader has open AND is looking at may clear its own
  // notifications: foreground, the router's own thread, and an actual opening.
  // A background read pass, a read of another conversation, or a bring-forward
  // still commits, but names no wake.
  const onScreen = () => activeConversation === conversationId
    && openedConversation === conversationId && chatForeground();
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
  openedConversation = result.conversationId;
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
    openedConversation = null;
    if (previous !== null) activeConversation = null;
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
  openedConversation = null;
  const cleared = binding.set(null, () => true);
  const stopped = pushController().stop();
  try {
    await Promise.all([cleared, stopped]);
  } catch {
    /* nothing to tear down */
  }
}
