import { createCapacitorPushAdapter, createPushController, type PushController } from "./pushNotifications";
import { fetchNotificationPreferences } from "./notificationPreferences";
import { createChatAccountBinding, parseChatPush } from "./chatPush";
import { dismissibleWakes, newestPeerPosition, type ChatUnreadMessage } from "./chatNotifications";

let controller: PushController | null = null;
let accountId: string | null = null;
let sessionId: string | null = null;
let prepared = false;
let generation = 0;
let ownerCurrent: (() => boolean) | null = null;
const adapter = createCapacitorPushAdapter();
const binding = createChatAccountBinding(async (account) => { await adapter.setChatAccount?.(account); });

/** The conversation position each listed wake was first seen at. A wake is only
 *  cleared by a read that reaches past it, so this is the starting point of the
 *  proof, not a cache of what the shade holds. */
const wakeFloors = new Map<string, { conversationId: string; floor: number }>();

export const CHAT_PUSH_BOUND_EVENT = "findback:chat-push-bound";

function chatWake(account: string): void {
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  void import("./messaging/runtime").then(({ invalidateMessaging }) => {
    if (account === accountId && ownerCurrent?.() && binding.isReady(account)) invalidateMessaging(account);
  }).catch(() => {});
}

/**
 * The one route report for native chat presentation. Native cannot read the
 * WebView off the UI thread, so this path is what lets the FCM service suppress
 * a notification only for the conversation actually on screen. The adapter
 * makes it a no-op off-native; a rejected report just leaves native on "no
 * specific screen", which presents the notification instead of hiding it.
 */
export async function reportActiveRoute(route: string): Promise<void> {
  try { await adapter.setActiveRoute?.(route); } catch { /* presence is an enhancement */ }
}

/**
 * A completed in-app read: clear this conversation's notifications only for the
 * wakes this read proves covered.
 *
 * A wake carries no message identity, so the decision cannot be one verdict on
 * the conversation. For each wake the device lists, coverage is proven by the
 * local state alone: nothing the server positioned is unread, no peer row is
 * unpositioned, and a peer message beyond the position the conversation had
 * when that wake was first listed has been read. Anything less keeps the wake -
 * including a wake whose message the device has not received yet, which is the
 * ordering this exists to survive.
 *
 * The list of what is on the device is taken *before* the commit and the state
 * is read *after* it, so a notification posted in between can never be named,
 * and a state read that fails keeps every wake. Account and generation are
 * checked either side of every await.
 */
export async function reportConversationRead(
  account: string,
  conversationId: string,
  commitCompleted: () => Promise<unknown>,
): Promise<void> {
  if (account !== accountId || !ownerCurrent?.() || !binding.isReady(account)) return;
  const epoch = generation;
  const current = () => epoch === generation && account === accountId && ownerCurrent?.() && binding.isReady(account);
  try {
    const arrivals = await adapter.listChatNotifications?.(account, conversationId) ?? [];
    if (!current()) return;
    // The commit must finish before the local state can be evidence; a commit
    // that throws proves nothing and keeps every wake. Its return value is not
    // the decision - one boolean cannot say which wake is covered.
    try { await commitCompleted(); } catch { return; }
    if (!current()) return;
    let messages: readonly ChatUnreadMessage[] = [];
    try {
      ({ messages } = await (await import("./messaging/runtime")).readMessagingThreadState(account, conversationId));
    } catch { return; }
    if (!current()) return;
    const newest = newestPeerPosition(messages, account);
    const listed = arrivals.filter((entry) => entry.conversationId === conversationId);
    for (const entry of listed) {
      if (!wakeFloors.has(entry.notificationId)) wakeFloors.set(entry.notificationId, { conversationId, floor: newest });
    }
    // Forget the positions of wakes this conversation no longer lists; another
    // conversation's entries are somebody else's snapshot and stay untouched.
    const live = new Set(listed.map((entry) => entry.notificationId));
    for (const [id, seen] of wakeFloors) {
      if (seen.conversationId === conversationId && !live.has(id)) wakeFloors.delete(id);
    }
    const floors = new Map<string, number>();
    for (const entry of listed) {
      const seen = wakeFloors.get(entry.notificationId);
      if (seen) floors.set(entry.notificationId, seen.floor);
    }
    const wakes = dismissibleWakes(arrivals, conversationId, messages, account, floors);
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
  const previous = accountId;
  const changed = previous !== owner.accountId || sessionId !== owner.sessionId;
  if (changed) { ++generation; prepared = false; wakeFloors.clear(); }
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
  const cleared = binding.set(null, () => true);
  const stopped = pushController().stop();
  try {
    await Promise.all([cleared, stopped]);
  } catch {
    /* nothing to tear down */
  }
}
