/**
 * Push dispatch — Supabase Edge Function.
 *
 * Scans `public.notifications` for rows that have not been pushed
 * (`pushed_at is null and deleted_at is null`), honours each recipient's
 * `notification_preferences` and `device_tokens`, sends FCM HTTP v1, then
 * stamps `pushed_at`. Invalid tokens reported by FCM (`UNREGISTERED`,
 * `INVALID_ARGUMENT`) are pruned so they are never retried.
 *
 * Invocation is server-to-server only: callers present
 * `x-norfold-dispatch-secret` matching the `PUSH_DISPATCH_SECRET` function
 * secret. The service-role key is read from the runtime environment
 * (`SUPABASE_SERVICE_ROLE_KEY`) and never leaves this function.
 *
 * Required function environment (set with `supabase secrets set`):
 * - `FIREBASE_SERVICE_ACCOUNT_JSON` — dedicated `findback-push` sender.
 * - `FCM_PROJECT_ID`, `PUBLIC_SHARE_ORIGIN`, `PUSH_DISPATCH_SECRET`.
 * - `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY` — injected by the runtime.
 * - `WEB_PUSH_PUBLIC_KEY` / `WEB_PUSH_PRIVATE_KEY` / `WEB_PUSH_SUBJECT` —
 *   optional VAPID material for the browser lane. Absent means this deployment
 *   sends no browser push; the chat lane then reports `webConfigured: false`
 *   instead of failing.
 */
// Edge deployment has no project-wide import map.
// deno-lint-ignore no-import-prefix
import { createClient } from "npm:@supabase/supabase-js@2.116.0";
import { generateReplyToken, hashToken, REPLY_TOKEN_TTL_MS } from "../_shared/replyTokens.ts";
import { runDispatchLanes, type LaneResponse } from "../_shared/dispatchLanes.ts";
import {
  describeFcmFailure,
  drainChatWakes,
  getChatAccessToken,
  sendFcm,
  type ChatClaim,
} from "../_shared/chatWake.ts";
import { drainWebWakes, readWebPushConfig, type WebPushAdmin, type WebPushConfig } from "../_shared/webPush.ts";

/**
 * Service-role client factory. Lane helpers take `AdminClient` — the exact
 * inferred return type of this call — instead of `ReturnType<typeof createClient>`,
 * whose generic default instantiation loses the RPC argument and row types.
 */
function createAdminClient(url: string, key: string) {
  return createClient(url, key, { auth: { persistSession: false } });
}

type AdminClient = ReturnType<typeof createAdminClient>;

const BATCH_LIMIT = 100;
/** A transient FCM failure keeps a notification pending this many runs. */
const MAX_PUSH_ATTEMPTS = 5;

export interface DispatchNotification {
  id: string;
  user_id: string;
  type: string;
  post_id: string | null;
  comment_id: string | null;
  /** Who performed the action; null only on system STATUS rows. */
  actor_id?: string | null;
  /** Event text stored on the row: report title for reactions, comment body for comments. */
  preview?: string | null;
  created_at: string;
  /** Canonical reaction kind on REACTION rows; null on every other type. */
  reaction_kind?: string | null;
}

export interface PreferenceRow {
  user_id: string;
  push_enabled: number | boolean;
  likes: number | boolean;
  comments: number | boolean;
  mentions: number | boolean;
  status: number | boolean;
}

export interface DeviceTokenRow {
  user_id: string;
  token: string;
}

export interface Delivery {
  notificationId: string;
  userId: string;
  token: string;
  type: string;
  postId: string;
  commentId: string | null;
  /** Validated canonical kind; only set (and only sent) for REACTION rows. */
  reactionKind?: string | null;
}

/**
 * Canonical reaction kinds, mirroring `packages/shared` CANONICAL_REACTION_KINDS.
 * `notifications.reaction_kind` is unconstrained text, so anything outside this
 * set is dropped before it can reach an FCM data payload.
 */
export const CANONICAL_REACTION_KINDS = ["LOVE", "HELPFUL", "SUPPORT", "WOW"] as const;

/** Allowlisted kind or null — arbitrary strings never enter the payload. */
export function sanitizeReactionKind(type: string, kind: string | null | undefined): string | null {
  if (type !== "REACTION" || !kind) return null;
  return (CANONICAL_REACTION_KINDS as readonly string[]).includes(kind) ? kind : null;
}

/** Maps a notification type to its preference column; null means never push. */
export function categoryFor(type: string): keyof Pick<PreferenceRow, "likes" | "comments" | "mentions" | "status"> | null {
  switch (type) {
    case "LIKE":
    case "DISLIKE":
    case "REACTION":
      return "likes";
    case "COMMENT":
      return "comments";
    case "MENTION":
      return "mentions";
    case "STATUS":
      return "status";
    // MODERATION notifications (report approved/rejected) are realtime-only:
    // they are surfaced in-app via the inbox subscription, never pushed, so
    // moderation activity is not leaked to a device lock screen (consumer-first).
    case "MODERATION":
      return null;
    default:
      return null;
  }
}

const BODY: Record<string, string> = {
  LIKE: "Someone liked your report",
  DISLIKE: "Someone disliked your report",
  REACTION: "Someone reacted to your report",
  COMMENT: "New comment on your report",
  MENTION: "You were mentioned in a comment",
  STATUS: "A report you follow was updated",
};

/** Final generic sentence, identical to the in-tab notification copy. */
const GENERIC_BODY = "Open Norfold to see what changed.";

/** Verb phrase per type, mirroring `typeLabel` in screens/Notifications.tsx. */
const TYPE_LABEL: Record<string, string> = {
  LIKE: "liked your report",
  DISLIKE: "disliked your report",
  REACTION: "reacted to your report",
  COMMENT: "commented on your report",
  MENTION: "mentioned you",
  STATUS: "status update",
  MODERATION: "review update",
  ROLE: "access update",
};

const UNKNOWN_LABEL = "sent you an update";

/**
 * Report titles are bounded for a lock screen: Android `BigTextStyle` wraps, so
 * 120 characters keeps a title readable without growing the FCM data payload.
 * `notifications.preview` is already stored at most 200 characters; bound it
 * again so a legacy row cannot bypass the limit.
 */
const POST_TITLE_MAX_LENGTH = 120;
const PREVIEW_MAX_LENGTH = 200;

export interface NotificationCopy {
  title: string;
  body: string;
}

export interface NotificationCopyInput {
  type: string;
  /** True when the row names an actor at all; system STATUS rows do not. */
  hasActor?: boolean;
  actorUsername?: string | null;
  actorDisplayName?: string | null;
  preview?: string | null;
  postTitle?: string | null;
  /** True when recipient and actor have blocked each other. */
  blocked?: boolean;
}

/** First non-blank value, else the generic sentence. */
function firstText(...values: Array<string | null | undefined>): string {
  for (const value of values) {
    const text = value?.trim();
    if (text) return text;
  }
  return GENERIC_BODY;
}

/**
 * One sentence for the OS notification, matching the in-tab
 * `DesktopNotifications.describe` copy so both surfaces name the same actor and
 * report. Blocked pairs get neutral copy that discloses neither.
 *
 * A row that names an actor whose name could not be resolved (a failed lookup,
 * not a STATUS row) keeps the previous content-free `Norfold` / `BODY[type]`
 * wording: a name-update failure degrades the copy, it never blanks or blocks
 * the notification.
 */
export function notificationCopy(input: NotificationCopyInput): NotificationCopy {
  if (input.blocked) {
    return { title: "New activity in Norfold", body: "Open your inbox to review it." };
  }
  const username = input.actorUsername?.trim();
  const displayName = input.actorDisplayName?.trim();
  if (input.hasActor && !username && !displayName) {
    return { title: "Norfold", body: BODY[input.type] ?? GENERIC_BODY };
  }
  const who = username ? `@${username}` : displayName || "Norfold";
  const label = TYPE_LABEL[input.type] ?? UNKNOWN_LABEL;
  return {
    title: `${who} ${label}`,
    body: firstText(input.preview, input.postTitle),
  };
}

/** Collapse whitespace so a multi-line preview stays one FCM data line. */
function collapseWhitespace(value: string | null | undefined): string {
  return (value ?? "").replace(/\s+/g, " ").trim();
}

/** Whitespace-collapsed, length-bounded text; null when there is nothing left. */
function boundedText(value: string | null | undefined, max: number): string | null {
  const text = collapseWhitespace(value);
  if (!text) return null;
  return text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`;
}

function on(value: number | boolean | undefined): boolean {
  return value === undefined ? true : Boolean(value);
}

/**
 * Pure fan-out: one delivery per (notification, eligible device token).
 * Absent preference rows default every category on; push-disabled users get none.
 */
export function planDeliveries(
  notifications: DispatchNotification[],
  preferences: PreferenceRow[],
  tokens: DeviceTokenRow[],
): Delivery[] {
  const prefsByUser = new Map(preferences.map((row) => [row.user_id, row]));
  const tokensByUser = new Map<string, string[]>();
  for (const { user_id, token } of tokens) {
    if (!token) continue;
    const list = tokensByUser.get(user_id) ?? [];
    list.push(token);
    tokensByUser.set(user_id, list);
  }

  const deliveries: Delivery[] = [];
  for (const notification of notifications) {
    const postId = notification.post_id;
    if (!postId) continue;
    const category = categoryFor(notification.type);
    if (!category) continue;
    const prefs = prefsByUser.get(notification.user_id);
    if (prefs && !on(prefs.push_enabled)) continue;
    if (prefs && !on(prefs[category])) continue;
    for (const token of tokensByUser.get(notification.user_id) ?? []) {
      deliveries.push({
        notificationId: notification.id,
        userId: notification.user_id,
        token,
        type: notification.type,
        postId,
        commentId: notification.comment_id ?? null,
        reactionKind: sanitizeReactionKind(notification.type, notification.reaction_kind),
      });
    }
  }
  return deliveries;
}

export interface SendOutcome {
  notificationId: string;
  ok: boolean;
  prune: boolean;
}

export interface DispatchPlan {
  /** Delivered to at least one device, had no eligible device, or failed only
   * terminally: safe to stamp `pushed_at` now. */
  handled: string[];
  /** Nothing delivered and at least one transient failure: keep pending. */
  retry: string[];
}

/**
 * Decides per-notification disposition from the per-delivery results. A
 * notification is only retried when nothing reached a device and at least one
 * failure was transient (not a pruned/invalid token). This is what stops a
 * temporary FCM outage from silently retiring an undelivered notification.
 */
export function planDispatchOutcomes(
  notifications: ReadonlyArray<{ id: string }>,
  results: ReadonlyArray<SendOutcome>,
): DispatchPlan {
  const sent = new Map<string, number>();
  const retryable = new Map<string, number>();
  for (const result of results) {
    if (result.ok) sent.set(result.notificationId, (sent.get(result.notificationId) ?? 0) + 1);
    else if (!result.prune) {
      retryable.set(result.notificationId, (retryable.get(result.notificationId) ?? 0) + 1);
    }
  }
  const handled: string[] = [];
  const retry: string[] = [];
  for (const notification of notifications) {
    const delivered = sent.get(notification.id) ?? 0;
    const transient = retryable.get(notification.id) ?? 0;
    if (delivered > 0 || transient === 0) handled.push(notification.id);
    else retry.push(notification.id);
  }
  return { handled, retry };
}

/**
 * Builds a data-only FCM HTTP v1 `message`. Data-only is required so the app's
 * FirebaseMessagingService can attach the RemoteInput reply action; the system
 * will not auto-display notification payloads. The resolved copy travels in
 * `data` and is rendered by the app (`NotificationPresenter` shows it privately
 * on a locked device).
 */
export function buildFcmMessage(
  delivery: Delivery,
  origin: string,
  copy: NotificationCopy,
  replyToken?: string,
): Record<string, unknown> {
  const data: Record<string, string> = {
    title: copy.title,
    body: copy.body,
    type: delivery.type,
    postId: delivery.postId,
    notificationId: delivery.notificationId,
    url: `${origin}/r/${encodeURIComponent(delivery.postId)}`,
  };
  if (delivery.commentId) data.commentId = delivery.commentId;
  // Canonical reaction kind (LOVE/HELPFUL/SUPPORT/WOW) so the Android
  // payload can render the matching icon; sanitized upstream, only REACTION.
  if (delivery.reactionKind) data.reactionKind = delivery.reactionKind;
  if (replyToken) data.replyToken = replyToken;
  return {
    token: delivery.token,
    data,
    android: { priority: "high", ttl: "86400s" },
  };
}

/**
 * Row shape for a minted reply token. Only the hash is persisted; the raw token
 * travels in the FCM payload. Null when the notification cannot be replied to.
 */
export interface ReplyTokenInsert {
  id: string;
  user_id: string;
  post_id: string;
  parent_comment_id: string;
  notification_id: string;
  token_hash: string;
  created_at: string;
  expires_at: string;
}

export function buildReplyTokenRow(
  notification: DispatchNotification,
  tokenHash: string,
  createdAt: string,
  expiresAt: string,
): ReplyTokenInsert | null {
  if (notification.type !== "COMMENT" || !notification.comment_id || !notification.post_id) {
    return null;
  }
  return {
    id: crypto.randomUUID(),
    user_id: notification.user_id,
    post_id: notification.post_id,
    parent_comment_id: notification.comment_id,
    notification_id: notification.id,
    token_hash: tokenHash,
    created_at: createdAt,
    expires_at: expiresAt,
  };
}

/**
 * Notifications worth minting a reply token for: only those that will actually
 * be pushed. Tokens minted for a user with no eligible device (push disabled,
 * no registered token) would sit unused in `push_reply_tokens` until TTL.
 */
export function notifiableReplyTargets(
  notifications: ReadonlyArray<DispatchNotification>,
  deliveries: ReadonlyArray<Pick<Delivery, "notificationId">>,
): DispatchNotification[] {
  const delivered = new Set(deliveries.map((delivery) => delivery.notificationId));
  return notifications.filter((notification) => delivered.has(notification.id));
}

export function isAuthorized(header: string | null, secret: string | undefined): boolean {
  if (!secret || !header) return false;
  if (header.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < secret.length; i += 1) diff |= header.charCodeAt(i) ^ secret.charCodeAt(i);
  return diff === 0;
}

/** True when FCM says this token can never succeed and should be removed. */
export { shouldPruneToken } from "../_shared/chatWake.ts";

/**
 * The configuration this function needs to send anything. Names only: a value
 * is never echoed, logged or returned.
 */
export const REQUIRED_DISPATCH_CONFIG = [
  "SUPABASE_URL",
  "SUPABASE_SERVICE_ROLE_KEY",
  "FCM_PROJECT_ID",
  "PUBLIC_SHARE_ORIGIN",
  "FIREBASE_SERVICE_ACCOUNT_JSON",
] as const;

/** The names of the configuration that is absent. Empty means "fully set up". */
export function missingDispatchConfig(env: Record<string, string | undefined>): string[] {
  return REQUIRED_DISPATCH_CONFIG.filter((name) => !env[name]?.trim());
}

/**
 * A misconfigured dispatcher fails loudly, in a way an operator can see in the
 * function log, and it never looks like a successful run: the response names
 * the missing configuration and reports that nothing was sent.
 */
export function configurationFailure(missing: string[]): Response {
  console.error(
    `push-dispatch: not configured — missing ${missing.join(", ")}. No notifications were sent.`,
  );
  return Response.json(
    { error: "dispatch not configured", missing, scanned: 0, sent: 0 },
    { status: 503 },
  );
}

/**
 * The scheduler's claim scope: any due wake. Delivery, disposition and token
 * pruning live in `_shared/chatWake.ts`, shared with the `chat-wake` function
 * so both paths cannot drift.
 */
async function dispatchChatWakes(
  admin: AdminClient,
  projectId: string,
  senderJson: string,
  webPush: WebPushConfig | null,
  requestActionUrl: string | undefined,
) {
  // The same mint the FCM lane produces is reused on the browser lane when it is
  // available in this invocation: one token answers the request from either
  // surface, and its absence never blocks the notification.
  const requestTokens = new Map<string, string>();
  const fcm = await drainChatWakes(admin, projectId, senderJson, async (limit) => {
    const { data, error } = await admin.rpc("norfold_claim_chat_external_wakes", { p_limit: limit });
    if (error || !Array.isArray(data)) throw new Error("Chat wake claim unavailable");
    return data as ChatClaim[];
  }, BATCH_LIMIT, { requestActionUrl, requestTokens });
  // Browser delivery is a second channel for the same wakes and never a
  // precondition for the FCM result: a failure here is logged and contained.
  try {
    const web = await drainWebWakes(admin as unknown as WebPushAdmin, webPush, BATCH_LIMIT, requestTokens);
    return { claimed: fcm.claimed, sent: fcm.sent + web.sent, failed: fcm.failed + web.failed };
  } catch (cause) {
    console.error("push-dispatch: browser chat lane failed independently.", cause instanceof Error ? cause.message : "unknown");
    return fcm;
  }
}

/**
 * The legacy report-notification lane: scan pending notifications, resolve
 * eligibility from stored rows, honour preferences and device tokens, mint
 * single-use reply tokens, send FCM, then apply the terminal disposition.
 *
 * Returns the status and body this lane decided. The shared seam merges the
 * additive chat fields and never rewrites this status, and a chat failure can
 * never reach this function.
 */
async function dispatchReportLane(
  admin: AdminClient,
  env: { projectId: string; origin: string; senderJson: string },
): Promise<LaneResponse> {
  const { projectId, origin, senderJson } = env;
  const { data: pending, error: readError } = await admin
    .from("notifications")
    .select("id, user_id, type, post_id, comment_id, actor_id, preview, created_at, reaction_kind")
    .is("pushed_at", null)
    .is("deleted_at", null)
    .order("created_at", { ascending: true })
    .limit(BATCH_LIMIT);
  if (readError) {
    console.error("push-dispatch: could not read pending notifications. No notifications were sent.");
    return { status: 500, body: { error: "read failed", scanned: 0, sent: 0 } };
  }

  const scanned = (pending ?? []) as DispatchNotification[];
  if (scanned.length === 0) return { status: 200, body: { scanned: 0, sent: 0, pruned: 0, failed: 0 } };

  // Service-role scans bypass RLS. Resolve eligibility from the stored row's
  // recipient/subject, never a caller-supplied actor. An unknown answer is not
  // permission and must remain retryable, not become a terminal disposition.
  const allowed = async (id: string): Promise<boolean> => {
    const { data, error } = await admin.rpc("norfold_notification_delivery_allowed", { p_notification_id: id });
    if (error || typeof data !== "boolean") throw new Error("Delivery eligibility unavailable");
    return data;
  };
  const deviceAllowed = async (user: string, token: string): Promise<boolean> => {
    const { data, error } = await admin.rpc("norfold_device_push_allowed", { p_user: user, p_token: token });
    if (error || typeof data !== "boolean") throw new Error("Device eligibility unavailable");
    return data;
  };
  const notifications: DispatchNotification[] = [];
  const suppressed = new Set<string>();
  const deferred = new Set<string>();
  try {
    for (const row of scanned) {
      if (await allowed(row.id)) notifications.push(row);
      else suppressed.add(row.id);
    }
  } catch {
    return { status: 503, body: { error: "eligibility unavailable", scanned: scanned.length, sent: 0 } };
  }
  if (notifications.length === 0) {
    const { error } = await admin.from("notifications").update({ pushed_at: new Date().toISOString() }).in("id", [...suppressed]);
    if (error) return { status: 503, body: { error: "disposition failed", sent: 0 } };
    return { status: 200, body: { scanned: scanned.length, suppressed: suppressed.size, sent: 0, pruned: 0, failed: 0 } };
  }

  const userIds = [...new Set(notifications.map((n) => n.user_id))];
  const [preferenceRead, tokenRead] = await Promise.all([
    admin.from("notification_preferences").select("*").in("user_id", userIds),
    admin.from("device_tokens").select("user_id, token").in("user_id", userIds),
  ]);
  if (preferenceRead.error || tokenRead.error || !Array.isArray(tokenRead.data)) {
    return { status: 503, body: { error: "eligibility unavailable", scanned: scanned.length, sent: 0 } };
  }
  const tokens: DeviceTokenRow[]=[];
  try {
    for (const row of tokenRead.data as DeviceTokenRow[]) {
      if (await deviceAllowed(row.user_id,row.token)) tokens.push(row);
    }
  } catch { return { status: 503, body: { error: "eligibility unavailable", scanned: scanned.length, sent: 0 } }; }

  const deliveries = planDeliveries(
    notifications,
    (preferenceRead.data ?? []) as PreferenceRow[],
    tokens,
  );

  // Resolve names and report titles for the whole batch in two reads, never one
  // query per notification. A lookup failure only degrades the copy: the row is
  // still sent, with the previous `Norfold` / `BODY[type]` wording.
  const deliverable = new Set(deliveries.map((line) => line.notificationId));
  const copyRows = notifications.filter((row) => deliverable.has(row.id));
  const actorIds = [
    ...new Set(copyRows.map((row) => row.actor_id).filter((id): id is string => Boolean(id))),
  ];
  const postIds = [
    ...new Set(copyRows.map((row) => row.post_id).filter((id): id is string => Boolean(id))),
  ];
  const actors = new Map<string, { username: string | null; display_name: string | null }>();
  const postTitles = new Map<string, string>();
  if (actorIds.length > 0) {
    try {
      const { data, error } = await admin
        .from("users")
        .select("id, username, display_name")
        .in("id", actorIds);
      if (error) throw new Error("actor lookup failed");
      for (const row of (data ?? []) as Array<{
        id: string;
        username: string | null;
        display_name: string | null;
      }>) {
        actors.set(row.id, row);
      }
    } catch {
      console.error("push-dispatch: actor lookup failed; sending the fallback report copy.");
    }
  }
  if (postIds.length > 0) {
    try {
      const { data, error } = await admin
        .from("item_posts")
        .select("id, title")
        .in("id", postIds);
      if (error) throw new Error("report title lookup failed");
      for (const row of (data ?? []) as Array<{ id: string; title: string | null }>) {
        const title = boundedText(row.title, POST_TITLE_MAX_LENGTH);
        if (title) postTitles.set(row.id, title);
      }
    } catch {
      console.error("push-dispatch: report title lookup failed; sending the fallback report copy.");
    }
  }
  // One blocked-pair answer per (recipient, actor) within this invocation. An
  // unavailable answer is treated as blocked: the neutral copy discloses
  // nothing, and the row is still sent.
  const blockedPairs = new Map<string, boolean>();
  const isBlocked = async (recipient: string, actor: string | null): Promise<boolean> => {
    if (!actor) return false;
    const key = `${recipient}|${actor}`;
    const cached = blockedPairs.get(key);
    if (cached !== undefined) return cached;
    let blocked = true;
    try {
      const { data, error } = await admin.rpc("norfold_is_blocked_pair", {
        p_a: recipient,
        p_b: actor,
      });
      if (error || typeof data !== "boolean") throw new Error("blocked-pair check unavailable");
      blocked = data;
    } catch {
      console.error("push-dispatch: blocked-pair check failed; sending the neutral report copy.");
    }
    blockedPairs.set(key, blocked);
    return blocked;
  };
  const copyByNotification = new Map<string, NotificationCopy>();
  for (const row of copyRows) {
    const actor = row.actor_id ? actors.get(row.actor_id) : undefined;
    copyByNotification.set(
      row.id,
      notificationCopy({
        type: row.type,
        hasActor: Boolean(row.actor_id),
        actorUsername: actor?.username ?? null,
        actorDisplayName: actor?.display_name ?? null,
        preview: boundedText(row.preview, PREVIEW_MAX_LENGTH),
        postTitle: row.post_id ? postTitles.get(row.post_id) ?? null : null,
        blocked: await isBlocked(row.user_id, row.actor_id ?? null),
      }),
    );
  }

  let accessToken = "";
  try {
    if (deliveries.length>0) accessToken = await getChatAccessToken(JSON.parse(senderJson));
  } catch {
    console.error("push-dispatch: FIREBASE_SERVICE_ACCOUNT_JSON is invalid or FCM authentication failed. No notifications were sent.");
    return { status: 502, body: { error: "fcm auth failed", scanned: notifications.length, sent: 0 } };
  }

  // One single-use reply token per COMMENT notification, shared by that user's
  // devices so a reply sent from any device consumes it once. Only minted for
  // notifications that will actually be pushed (at least one planned
  // delivery): a user with no eligible device must not leave orphan tokens.
  const replyTokens = new Map<string, string>();
  const tokenCreatedAt = new Date().toISOString();
  const tokenExpiresAt = new Date(Date.now() + REPLY_TOKEN_TTL_MS).toISOString();
  for (const notification of notifiableReplyTargets(notifications, deliveries)) {
    if (notification.type !== "COMMENT" || !notification.comment_id || !notification.post_id) continue;
    try {
      if (!await allowed(notification.id)) { suppressed.add(notification.id); continue; }
    } catch { deferred.add(notification.id); continue; }
    const raw = generateReplyToken();
    const row = buildReplyTokenRow(
      notification,
      await hashToken(raw),
      tokenCreatedAt,
      tokenExpiresAt,
    );
    if (!row) continue;
    const { error } = await admin.from("push_reply_tokens").insert(row);
    if (!error) replyTokens.set(notification.id, raw);
  }

  let sent = 0;
  let failed = 0;
  const pruned: string[] = [];
  const outcomes: SendOutcome[] = [];
  // Why each notification is being retried, so the row keeps its own cause
  // instead of one constant string covering every failure in the batch.
  const failureDetails = new Map<string, string>();
  const noteFailure = (id: string, detail: string) => {
    if (!failureDetails.has(id)) failureDetails.set(id, detail);
  };
  for (const delivery of deliveries) {
    if (suppressed.has(delivery.notificationId)) continue;
    if (deferred.has(delivery.notificationId)) {
      outcomes.push({ notificationId: delivery.notificationId, ok: false, prune: false });
      noteFailure(delivery.notificationId, "eligibility");
      continue;
    }
    // Eligibility can change while OAuth or token writes are in flight. Check
    // again immediately before each external send; no stale scan can permit it.
    try {
      if (!await allowed(delivery.notificationId)) {
        suppressed.add(delivery.notificationId);
        await admin.from("push_reply_tokens").delete().eq("notification_id", delivery.notificationId).is("used_at", null);
        replyTokens.delete(delivery.notificationId);
        continue;
      }
      // Token scans are not authority. Enrollment/rebind/revoke and Auth-session
      // deletion are checked through the canonical device owner after OAuth.
      if (!await deviceAllowed(delivery.userId,delivery.token)) continue;
    } catch {
      deferred.add(delivery.notificationId);
      outcomes.push({ notificationId: delivery.notificationId, ok: false, prune: false });
      noteFailure(delivery.notificationId, "eligibility");
      continue;
    }
    const copy = copyByNotification.get(delivery.notificationId) ??
      { title: "Norfold", body: BODY[delivery.type] ?? GENERIC_BODY };
    const result = await sendFcm(
      projectId,
      accessToken,
      buildFcmMessage(delivery, origin, copy, replyTokens.get(delivery.notificationId)),
    );
    outcomes.push({ notificationId: delivery.notificationId, ok: result.ok, prune: result.prune });
    if (result.ok) sent += 1;
    else {
      failed += 1;
      if (result.prune) pruned.push(delivery.token);
      else noteFailure(delivery.notificationId, describeFcmFailure(result, delivery.token));
    }
  }

  // Terminal disposition only: a notification with no eligible device, one
  // delivered anywhere, or only invalid-token failures is stamped. A
  // notification whose only failures were transient stays pending so the next
  // scheduled run retries it, up to MAX_PUSH_ATTEMPTS.
  const { handled, retry } = planDispatchOutcomes(scanned, outcomes);
  const pushedAt = new Date().toISOString();
  if (handled.length > 0) {
    await admin.from("notifications").update({ pushed_at: pushedAt }).in("id", handled);
  }
  let retired = 0;
  if (retry.length > 0) {
    // One call per distinct cause: the batch RPC stores a single `p_error`, and
    // the groups are disjoint, so every id still advances exactly one attempt.
    const groups = new Map<string, string[]>();
    for (const id of retry) {
      const detail = failureDetails.get(id) ?? "temporary FCM failure";
      const group = groups.get(detail);
      if (group) group.push(id);
      else groups.set(detail, [id]);
    }
    for (const [detail, ids] of groups) {
      const { data } = await admin.rpc("norfold_record_push_failure", {
        p_ids: ids,
        p_error: detail,
        p_max_attempts: MAX_PUSH_ATTEMPTS,
      });
      retired += Number(data ?? 0);
    }
  }

  if (pruned.length > 0) {
    await admin.from("device_tokens").delete().in("token", [...new Set(pruned)]);
  }

  return {
    status: 200,
    body: {
      scanned: scanned.length,
      suppressed: suppressed.size,
      sent,
      pruned: pruned.length,
      failed,
      retried: retry.length,
      retired,
    },
  };
}

export default {
  async fetch(req: Request): Promise<Response> {
    const secret = Deno.env.get("PUSH_DISPATCH_SECRET");
    if (!secret?.trim()) return configurationFailure(["PUSH_DISPATCH_SECRET"]);
    if (!isAuthorized(req.headers.get("x-norfold-dispatch-secret"), secret)) {
      return Response.json({ error: "unauthorized" }, { status: 401 });
    }
    if (req.method !== "POST") return Response.json({ error: "method not allowed" }, { status: 405 });

    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    const projectId = Deno.env.get("FCM_PROJECT_ID");
    const origin = Deno.env.get("PUBLIC_SHARE_ORIGIN");
    const senderJson = Deno.env.get("FIREBASE_SERVICE_ACCOUNT_JSON");
    const webPushConfig = readWebPushConfig((name) => Deno.env.get(name));
    // The Accept/Decline tap is answered at this deployment's own chat-reply
    // endpoint, built from the URL the runtime injected. Web only; Android
    // ignores it.
    const baseUrl = supabaseUrl?.trim().replace(/\/+$/, "");
    const chatReplyActionUrl = baseUrl ? `${baseUrl}/functions/v1/chat-reply` : undefined;
    if (webPushConfig && chatReplyActionUrl) webPushConfig.actionUrl = chatReplyActionUrl;
    const missing = missingDispatchConfig({
      SUPABASE_URL: supabaseUrl,
      SUPABASE_SERVICE_ROLE_KEY: serviceKey,
      FCM_PROJECT_ID: projectId,
      PUBLIC_SHARE_ORIGIN: origin,
      FIREBASE_SERVICE_ACCOUNT_JSON: senderJson,
    });
    // A missing credential is a loud, named failure — never a green no-op and
    // never a result that looks like a successful send.
    if (missing.length > 0) return configurationFailure(missing);

    const admin = createAdminClient(supabaseUrl!, serviceKey!);
    // One seam runs both lanes: chat first and additive, then the report lane
    // that owns the status. See `_shared/dispatchLanes.ts`.
    const lanes = await runDispatchLanes({
      dispatchChat: () => dispatchChatWakes(admin, projectId!, senderJson!, webPushConfig, chatReplyActionUrl),
      dispatchReports: () =>
        dispatchReportLane(admin, { projectId: projectId!, origin: origin!, senderJson: senderJson! }),
      log: (message) => console.error(`push-dispatch: ${message}`),
    });
    return Response.json(lanes.body, { status: lanes.status });
  },
};
