/**
 * Shared chat external-wake delivery (P11).
 *
 * One implementation for both consumers:
 *   - `push-dispatch` drains the queue on its schedule (backstop);
 *   - `chat-wake` claims only the wake belonging to one message right after
 *     the sender posts it, so a connected recipient learns about it in
 *     seconds instead of on the next ten-minute sweep.
 *
 * The queue, lease and eligibility rules stay in SQL
 * (`20261027030000_chat_external_wake.sql`); this module only performs the FCM
 * step and writes the disposition back. Payloads are data-only. An accepted
 * CHAT_CONNECTED wake carries the sender and a one-line preview so the shade can
 * show who wrote and what they said, plus a single-use reply token so the
 * recipient can answer without opening the app. A CHAT_REQUEST (first approach
 * from a stranger) names the sender and carries a single-use accept/decline token
 * and the relationship epoch it binds to, so the shade can answer it too; the
 * stranger's message text itself stays withheld until acceptance. Every payload
 * also names the message it is about, so a device can keep a notification for a
 * message still in flight apart from another message moving the read position.
 *
 * Timing: devices are delivered concurrently and the Google access token is
 * cached per isolate for its stated lifetime, so a wake costs roughly one
 * eligibility read, one recheck, one mint, one send and one finish — independent
 * of how many devices the recipient has.
 */

import { generateReplyToken, hashToken } from "./replyTokens.ts";

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";
/** Google's access tokens last an hour; renew early so no send rides an expiring one. */
const TOKEN_REFRESH_SKEW_MS = 60_000;
/** Used only when Google did not state a lifetime. */
const TOKEN_ASSUMED_LIFETIME_S = 3600;

/** One device per claim, so a lease never expires while earlier sends run. */
export const CHAT_CLAIM_CHUNK = 1;
export const CHAT_MAX_CLAIMS_PER_INVOCATION = 100;

/** Longest FCM answer text kept as a diagnostic (the column is bounded too). */
const DIAGNOSTIC_LIMIT = 240;

export interface ChatClaim {
  wake_id: string;
  device_id: string;
  claim_token: string;
}

/**
 * Where a request notification's Accept/Decline action is answered, plus the
 * place a minted token is collected so the browser lane can reuse it. Optional:
 * the scheduled lane may have no browser configuration and the immediate lane
 * never sends a browser push.
 */
export interface ChatActionOptions {
  /** Absolute chat-reply endpoint the request actions post to. */
  requestActionUrl?: string;
  /** Raw request token per wake, so the browser lane can reuse the same mint. */
  requestTokens?: Map<string, string>;
}

export interface ChatWakeDelivery {
  wakeId: string;
  recipientId: string;
  conversationId: string;
  kind: "CHAT_REQUEST" | "CHAT_CONNECTED";
  token: string;
  /** Sender name for the recipient's view: 1-64 characters. */
  sender: string;
  /** One-line message text, 1-200 characters; a kind for a non-TEXT message. */
  preview: string;
  /** The message this wake is about, so a client can verify its own notification. */
  messageId: string;
  /** Relationship epoch the notification showed; binds an accept/decline tap. */
  epoch?: string;
}

/** Bounds the notification shade can render; the SQL emits within them. */
const SENDER_MAX = 64;
const PREVIEW_MAX = 200;

export type ChatDisposition = "SENT" | "SUPPRESSED" | "INVALID" | "RETRY";

export interface FcmSendResult {
  ok: boolean;
  prune: boolean;
  status: number;
  /** FCM's error text on failure; undefined when the send succeeded. */
  body?: string;
}

/** Structural view of the service-role client this module needs. */
export interface ChatWakeAdmin {
  rpc(
    name: string,
    args?: Record<string, unknown>,
  ): PromiseLike<{ data: unknown; error: { message: string } | null }>;
  from(table: string): {
    delete(): {
      eq(column: string, value: unknown): {
        eq(column: string, value: unknown): {
          eq(column: string, value: unknown): PromiseLike<{ error: { message: string } | null }>;
        };
      };
    };
  };
}

function base64Url(input: string): string {
  const bytes = new TextEncoder().encode(input);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** RS256-sign `data` with a PKCS#8 PEM private key using WebCrypto (no npm dep). */
async function signRs256(data: string, pem: string): Promise<string> {
  const der = pem
    .split("\n")
    .filter((line) => !line.includes("-----"))
    .join("")
    .replace(/\s+/g, "");
  const raw = Uint8Array.from(atob(der), (char) => char.charCodeAt(0));
  const key = await crypto.subtle.importKey(
    "pkcs8",
    raw,
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, new TextEncoder().encode(data)),
  );
  let binary = "";
  for (const byte of signature) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

interface ChatAccessToken {
  token: string;
  /** Google's own answer, so the cache never outlives the credential. */
  lifetimeSeconds: number;
}

/** Sign one assertion and trade it for an access token at Google. */
async function exchangeChatAccessToken(
  serviceAccount: { client_email: string; private_key: string; token_uri?: string },
  signal?: AbortSignal,
): Promise<ChatAccessToken> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claims = base64Url(
    JSON.stringify({
      iss: serviceAccount.client_email,
      scope: FCM_SCOPE,
      aud: serviceAccount.token_uri ?? GOOGLE_TOKEN_URL,
      iat: now,
      exp: now + 3600,
    }),
  );
  const signature = await signRs256(`${header}.${claims}`, serviceAccount.private_key);
  const assertion = `${header}.${claims}.${signature}`;
  const response = await fetch(serviceAccount.token_uri ?? GOOGLE_TOKEN_URL, {
    method: "POST",
    signal,
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }),
  });
  if (!response.ok) throw new Error("oauth token exchange failed");
  const payload = (await response.json()) as { access_token?: string; expires_in?: unknown };
  if (!payload.access_token) throw new Error("oauth token missing");
  const declaredLifetime = Number(payload.expires_in);
  const lifetimeSeconds = Number.isFinite(declaredLifetime) && declaredLifetime > 0
    ? declaredLifetime
    : TOKEN_ASSUMED_LIFETIME_S;
  return { token: payload.access_token, lifetimeSeconds };
}

/** One exchange, no reuse: a caller that needs a token of its own. */
export async function getChatAccessToken(
  serviceAccount: { client_email: string; private_key: string; token_uri?: string },
  signal?: AbortSignal,
): Promise<string> {
  return (await exchangeChatAccessToken(serviceAccount, signal)).token;
}

/** The sender the cached token belongs to, so a rotated account never reuses it. */
interface CachedChatAccessToken {
  key: string;
  token: string;
  /** Wall clock after which this token must not be used again. */
  expiresAt: number;
}

let cachedChatAccessToken: CachedChatAccessToken | null = null;
let pendingChatAccessToken: { key: string; promise: Promise<string> } | null = null;

function chatAccessTokenKey(account: { client_email?: string; token_uri?: string }): string {
  return `${account.client_email ?? ""}\n${account.token_uri ?? GOOGLE_TOKEN_URL}`;
}

/**
 * The wake path's token: one exchange per isolate, reused by every device and
 * every later invocation until shortly before Google's own expiry. Concurrent
 * callers share the exchange already in flight, so a recipient with several
 * devices authenticates once. A failed exchange is never cached, so the next
 * call tries again instead of inheriting the failure for an hour.
 */
export async function getCachedChatAccessToken(
  serviceAccount: { client_email: string; private_key: string; token_uri?: string },
  signal?: AbortSignal,
): Promise<string> {
  const key = chatAccessTokenKey(serviceAccount);
  const cached = cachedChatAccessToken;
  if (cached && cached.key === key && cached.expiresAt > Date.now()) return cached.token;
  const pending = pendingChatAccessToken;
  if (pending && pending.key === key) return await pending.promise;
  const exchange = (async () => {
    const issued = await exchangeChatAccessToken(serviceAccount, signal);
    const usableMs = issued.lifetimeSeconds * 1000 - TOKEN_REFRESH_SKEW_MS;
    // A token with less than the skew left is still used, but never cached.
    if (usableMs > 0) cachedChatAccessToken = { key, token: issued.token, expiresAt: Date.now() + usableMs };
    return issued.token;
  })();
  pendingChatAccessToken = { key, promise: exchange };
  try {
    return await exchange;
  } finally {
    if (pendingChatAccessToken?.promise === exchange) pendingChatAccessToken = null;
  }
}

export function shouldPruneToken(status: number, body: string): boolean {
  if (status === 404) return true;
  if (status !== 400) return false;
  return /UNREGISTERED|INVALID_ARGUMENT|registration-token-not-registered|requested entity was not found/i.test(
    body,
  );
}

export async function sendFcm(
  projectId: string,
  accessToken: string,
  message: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<FcmSendResult> {
  const response = await fetch(`https://fcm.googleapis.com/v1/projects/${projectId}/messages:send`, {
    method: "POST",
    signal,
    headers: { authorization: `Bearer ${accessToken}`, "content-type": "application/json" },
    body: JSON.stringify({ message }),
  });
  if (response.ok) return { ok: true, prune: false, status: response.status };
  const body = await response.text();
  return { ok: false, prune: shouldPruneToken(response.status, body), status: response.status, body };
}

/**
 * FCM's error text as it may be stored: whitespace-collapsed, bounded, and with
 * the device token removed in case the service ever echoes it back. Null when
 * there is no usable body.
 */
export function fcmErrorDetail(body: string | undefined, token?: string): string | null {
  const collapsed = body?.replace(/\s+/g, " ").trim();
  if (!collapsed) return null;
  const safe = token && collapsed.includes(token) ? collapsed.split(token).join("[token]") : collapsed;
  return safe.slice(0, DIAGNOSTIC_LIMIT);
}

/** `FCM <status> <detail>` for a lane that stores one diagnostic string. */
export function describeFcmFailure(result: FcmSendResult, token?: string): string {
  const detail = fcmErrorDetail(result.body, token);
  const head = `FCM ${result.status}`;
  return detail ? `${head} ${detail}`.slice(0, DIAGNOSTIC_LIMIT) : head;
}

/** True when one delivery row carries every field the FCM payload needs. */
export function isUsableChatDelivery(value: Record<string, unknown>, wakeId: string): boolean {
  const kindOk = value.kind === "CHAT_REQUEST" || value.kind === "CHAT_CONNECTED";
  // A connected wake must name the message it is about: the client checks its
  // own notification against that id, so a half-deployed server may not ship a
  // wake the client cannot verify. A request carries the same key when the
  // reader supplies it, which the payload builder treats as optional.
  const messageIdOk = value.kind !== "CHAT_CONNECTED" ||
    (typeof value.messageId === "string" && value.messageId.length >= 1);
  return (
    value.wakeId === wakeId &&
    typeof value.recipientId === "string" &&
    typeof value.conversationId === "string" &&
    typeof value.token === "string" &&
    kindOk &&
    messageIdOk &&
    typeof value.sender === "string" &&
    value.sender.length >= 1 &&
    value.sender.length <= SENDER_MAX &&
    typeof value.preview === "string" &&
    value.preview.length >= 1 &&
    value.preview.length <= PREVIEW_MAX
  );
}

/** Where a request's Accept/Decline tap is answered: the chat-reply endpoint. */
export interface ChatRequestAction {
  /** Raw single-use accept/decline token minted for this request wake. */
  token?: string;
  /** Absolute chat-reply endpoint a browser worker posts the tap to. */
  actionUrl?: string;
}

/** Data-only; a stable wake ID supports collapse/native dedupe. */
export function buildChatFcmMessage(
  delivery: ChatWakeDelivery,
  replyToken?: string,
  requestAction?: ChatRequestAction,
): Record<string, unknown> {
  const data: Record<string, string> = {
    type: delivery.kind,
    recipientId: delivery.recipientId,
    conversationId: delivery.conversationId,
    notificationId: delivery.wakeId,
  };
  // The message this wake is about is an id, not content, so it rides on both
  // kinds like the ids above: the client needs it to keep a notification for a
  // message still in flight apart from another message moving the read
  // position. Omitted only when an older server did not return it, so a request
  // wake never gains a literal "undefined".
  if (typeof delivery.messageId === "string" && delivery.messageId.length >= 1) {
    data.messageId = delivery.messageId;
  }
  if (delivery.kind === "CHAT_CONNECTED") {
    data.sender = delivery.sender;
    data.preview = delivery.preview;
    if (replyToken) data.replyToken = replyToken;
  } else {
    // A request now names who is asking, so the shade can say so. Its message
    // stays withheld until acceptance, so `preview` is never shipped. The
    // accept/decline action rides only when a token and the epoch it binds to
    // were both produced; a missing token costs the action, not the wake.
    data.sender = delivery.sender;
    if (
      requestAction?.token &&
      typeof delivery.epoch === "string" &&
      delivery.epoch.length >= 1
    ) {
      data.requestActionToken = requestAction.token;
      data.expectedEpoch = delivery.epoch;
    }
    if (requestAction?.actionUrl) data.actionUrl = requestAction.actionUrl;
  }
  return {
    token: delivery.token,
    data,
    // High priority: a chat wake must not wait for a Doze maintenance window,
    // which is exactly what "normal" permits.
    android: { priority: "high", ttl: "86400s", collapse_key: delivery.wakeId },
  };
}

/**
 * Mint and hash one single-use reply token for a claimed wake. Returns the raw
 * value for the FCM payload, or undefined when the database refused or could
 * not answer. Never throws: a wake without a reply action still carries its
 * content, and failing the whole delivery over a missing token would cost the
 * recipient the message itself.
 */
async function issueReplyToken(admin: ChatWakeAdmin, claim: ChatClaim): Promise<string | undefined> {
  try {
    const raw = generateReplyToken();
    const issued = await admin.rpc("norfold_chat_issue_reply_token", {
      p_wake_id: claim.wake_id,
      p_device_id: claim.device_id,
      p_claim_token: claim.claim_token,
      p_token_hash: await hashToken(raw),
    });
    if (issued.error || issued.data !== true) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/**
 * Mint and hash one single-use accept/decline token for a claimed request wake.
 * Modelled line-for-line on `issueReplyToken`; the mint RPC accepts only a
 * CHAT_REQUEST wake. Never throws: a request without an action token still names
 * its sender, and failing the whole delivery over a missing token would cost the
 * recipient the notification itself.
 */
async function issueRequestActionToken(admin: ChatWakeAdmin, claim: ChatClaim): Promise<string | undefined> {
  try {
    const raw = generateReplyToken();
    const issued = await admin.rpc("norfold_chat_issue_request_action_token", {
      p_wake_id: claim.wake_id,
      p_device_id: claim.device_id,
      p_claim_token: claim.claim_token,
      p_token_hash: await hashToken(raw),
    });
    if (issued.error || issued.data !== true) return undefined;
    return raw;
  } catch {
    return undefined;
  }
}

/**
 * One claimed device: re-read eligibility, send once, write the disposition
 * together with its cause. Any failure becomes RETRY so the row is reclaimed
 * after its lease, never a silent loss. Returns the disposition it wrote.
 */
export async function deliverClaimedChatWake(
  admin: ChatWakeAdmin,
  projectId: string,
  senderJson: string,
  claim: ChatClaim,
  tokenCache?: { token: string | null },
  actionOptions?: ChatActionOptions,
): Promise<ChatDisposition> {
  let disposition: ChatDisposition = "RETRY";
  let delivery: ChatWakeDelivery | null = null;
  // Persisted with the disposition so a non-SENT row explains itself: FCM's
  // status when there was an answer, otherwise a short reason. Never the device
  // token, and never the access token.
  let fcmStatus: number | null = null;
  let lastError: string | null = null;
  // Explicitly typed: TypeScript only narrows after a call to a `never`-returning
  // function when the call target carries an annotation, which is what makes
  // `accessToken` a string at the send below.
  const fail: (reason: string) => never = (reason) => {
    lastError = reason;
    throw new Error(reason);
  };
  // Started before the eligibility read, so the token exchange (a JWT sign and a
  // round trip to Google) overlaps that read instead of queueing behind it, and
  // a warm isolate serves it from the module cache without any request. It never
  // rejects: a missing token becomes this device's "oauth" disposition below.
  const pendingToken: Promise<string | null> | null = tokenCache?.token ? null : (async () => {
    try {
      const account = JSON.parse(senderJson) as {
        client_email: string;
        private_key: string;
        token_uri?: string;
      };
      return await getCachedChatAccessToken(account, AbortSignal.timeout(30_000));
    } catch {
      return null;
    }
  })();
  try {
    const result = await admin.rpc("norfold_chat_external_wake_delivery", {
      p_wake_id: claim.wake_id,
      p_device_id: claim.device_id,
      p_claim_token: claim.claim_token,
    });
    if (result.error) fail("eligibility");
    if (result.data === null) {
      disposition = "SUPPRESSED";
    } else {
      const value = result.data as Record<string, unknown>;
      if (!isUsableChatDelivery(value, claim.wake_id)) fail("malformed");
      delivery = value as unknown as ChatWakeDelivery;
      const deviceToken = delivery.token;
      // Awaited only now: the exchange the prefetch started is what the send
      // needs, and every device of this message shares one cached token.
      const accessToken = tokenCache?.token ?? (pendingToken ? await pendingToken : null);
      if (!accessToken) fail("oauth");
      if (tokenCache) tokenCache.token = accessToken;
      // Recheck after OAuth, immediately before the device send.
      const recheck = await admin.rpc("norfold_chat_external_wake_delivery", {
        p_wake_id: claim.wake_id,
        p_device_id: claim.device_id,
        p_claim_token: claim.claim_token,
      });
      if (recheck.error) fail("eligibility");
      if (recheck.data === null) {
        disposition = "SUPPRESSED";
      } else if (JSON.stringify(recheck.data) !== JSON.stringify(value)) {
        fail("eligibility");
      } else {
        // The notification the recipient can answer from. Minted only for an
        // accepted wake and only after the recheck, so no token exists for a
        // wake that was just suppressed. Only the hash reaches the database and
        // only the raw value reaches the device; neither is ever logged.
        // A mint refusal (or a retried wake, whose row already holds another
        // hash) simply means this notification has no reply action: the content
        // still goes out rather than the whole wake being failed over it.
        const replyToken = delivery.kind === "CHAT_CONNECTED"
          ? await issueReplyToken(admin, claim)
          : undefined;
        // A request is answerable from the shade too: mint its accept/decline
        // token the same way, then hand it to the browser lane so a browser-only
        // recipient can reuse the one mint. A refusal costs the action, not the
        // notification.
        const requestActionToken = delivery.kind === "CHAT_REQUEST"
          ? await issueRequestActionToken(admin, claim)
          : undefined;
        if (requestActionToken) actionOptions?.requestTokens?.set(delivery.wakeId, requestActionToken);
        const sent = await sendFcm(
          projectId,
          accessToken,
          buildChatFcmMessage(delivery, replyToken, {
            token: requestActionToken,
            actionUrl: actionOptions?.requestActionUrl,
          }),
          AbortSignal.timeout(30_000),
        );
        fcmStatus = sent.status;
        disposition = sent.ok ? "SENT" : sent.prune ? "INVALID" : "RETRY";
        if (!sent.ok) lastError = fcmErrorDetail(sent.body, deviceToken);
      }
    }
  } catch {
    // Transient failure (OAuth, network, a malformed delivery): RETRY leaves
    // the row reclaimable after the 2-minute lease and bounded by the SQL
    // attempt ceiling (5), so it can never retry forever.
    disposition = "RETRY";
    if (!lastError) lastError = "network";
  }
  // A suppressed wake, or one that failed before the send, never reads the
  // prefetch. Settle it before returning: a live token exchange must not outlive
  // the invocation and be counted against the next one. Awaiting a settled
  // promise is free, and the exchange is bounded by its own 30s timeout.
  if (pendingToken) await pendingToken;
  const finish = await admin.rpc("norfold_finish_chat_external_wake", {
    p_wake_id: claim.wake_id,
    p_device_id: claim.device_id,
    p_claim_token: claim.claim_token,
    p_result: disposition,
    // A SENT row proves the send worked; the SQL clears both columns on SENT.
    p_status: disposition === "SENT" ? null : fcmStatus,
    p_error: disposition === "SENT" ? null : lastError,
  });
  if (finish.error || finish.data !== true) throw new Error("Chat wake disposition unavailable");
  if (disposition === "INVALID" && delivery) {
    // Never prune a token that has changed owner since the eligibility check.
    await admin
      .from("device_tokens")
      .delete()
      .eq("id", claim.device_id)
      .eq("user_id", delivery.recipientId)
      .eq("token", delivery.token);
  }
  return disposition;
}

/**
 * One device's settled result. The drain maps each delivery through this so a
 * hard failure is a counted outcome and never an unobserved rejection.
 */
type DeliveryOutcome =
  | { ok: true; value: ChatDisposition }
  | { ok: false; reason: unknown };

/**
 * Claim and deliver until the claim function returns nothing or `limit` claims
 * have been handled. `claimNext` owns the scope: the scheduler claims any due
 * wake, `chat-wake` claims only the wakes of one message.
 *
 * Claims stay sequential — each lease is taken just as its device is about to be
 * delivered, so no lease ages while it waits — but the NEXT claim is issued
 * before this chunk is delivered. That round trip overlaps the sends, and the
 * claim that finally answers "nothing left" is answered while the last device is
 * still in flight, so it costs the caller nothing.
 *
 * Deliveries run concurrently, one promise per claimed device: a recipient with
 * three devices costs one send's latency, not three. Each device keeps its own
 * disposition and its own finish write, so one failure (an FCM rejection, an
 * OAuth refusal, an unusable delivery) is isolated to that device and cannot
 * cancel or fail its siblings. A hard failure still reaches the caller once every
 * claimed device has been settled, so the response contract is unchanged.
 */
export async function drainChatWakes(
  admin: ChatWakeAdmin,
  projectId: string,
  senderJson: string,
  claimNext: (limit: number) => Promise<ChatClaim[]>,
  limit: number = CHAT_MAX_CLAIMS_PER_INVOCATION,
  actionOptions?: ChatActionOptions,
): Promise<{ claimed: number; sent: number; failed: number }> {
  const tokenCache: { token: string | null } = { token: null };
  const deliveries: Promise<DeliveryOutcome>[] = [];
  let claimed = 0;
  let claimError: unknown = null;
  let claimFailed = false;
  let pending: Promise<ChatClaim[]> | null = claimNext(CHAT_CLAIM_CHUNK);
  while (pending) {
    let batch: ChatClaim[];
    try {
      batch = await pending;
    } catch (error) {
      // Keep the sends already claimed: an abandoned claim costs that device a
      // whole lease before the scheduler can reclaim it, and the caller is told
      // the truth after work it cannot un-start has been settled.
      claimError = error;
      claimFailed = true;
      break;
    }
    pending = null;
    if (batch.length === 0) break;
    if (claimed + batch.length < limit) pending = claimNext(CHAT_CLAIM_CHUNK);
    for (const claim of batch) {
      if (claimed >= limit) break;
      claimed += 1;
      deliveries.push(
        deliverClaimedChatWake(admin, projectId, senderJson, claim, tokenCache, actionOptions).then(
          (value) => ({ ok: true as const, value }),
          (reason: unknown) => ({ ok: false as const, reason }),
        ),
      );
    }
  }
  let sent = 0;
  let failed = 0;
  let firstFailure: unknown = null;
  let deliveryFailed = false;
  for (const outcome of await Promise.all(deliveries)) {
    if (!outcome.ok) {
      failed += 1;
      if (!deliveryFailed) {
        deliveryFailed = true;
        firstFailure = outcome.reason;
      }
    } else if (outcome.value === "SENT") sent += 1;
    else if (outcome.value !== "SUPPRESSED") failed += 1;
  }
  if (claimFailed) throw claimError;
  if (deliveryFailed) throw firstFailure;
  return { claimed, sent, failed };
}
