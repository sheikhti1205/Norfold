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
 * from a stranger) stays content-free: nothing of it is shipped before
 * acceptance.
 */

import { generateReplyToken, hashToken } from "./replyTokens.ts";

const FCM_SCOPE = "https://www.googleapis.com/auth/firebase.messaging";
const GOOGLE_TOKEN_URL = "https://oauth2.googleapis.com/token";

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

export async function getChatAccessToken(
  serviceAccount: { client_email: string; private_key: string; token_uri?: string },
  signal?: AbortSignal,
): Promise<string> {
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
  const payload = (await response.json()) as { access_token?: string };
  if (!payload.access_token) throw new Error("oauth token missing");
  return payload.access_token;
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
  return (
    value.wakeId === wakeId &&
    typeof value.recipientId === "string" &&
    typeof value.conversationId === "string" &&
    typeof value.token === "string" &&
    kindOk &&
    typeof value.sender === "string" &&
    value.sender.length >= 1 &&
    value.sender.length <= SENDER_MAX &&
    typeof value.preview === "string" &&
    value.preview.length >= 1 &&
    value.preview.length <= PREVIEW_MAX
  );
}

/** Data-only; a stable wake ID supports collapse/native dedupe. */
export function buildChatFcmMessage(
  delivery: ChatWakeDelivery,
  replyToken?: string,
): Record<string, unknown> {
  const data: Record<string, string> = {
    type: delivery.kind,
    recipientId: delivery.recipientId,
    conversationId: delivery.conversationId,
    notificationId: delivery.wakeId,
  };
  // Content before acceptance is not shipped: a first approach from a stranger
  // stays ids-only whatever the delivery reader returned.
  if (delivery.kind === "CHAT_CONNECTED") {
    data.sender = delivery.sender;
    data.preview = delivery.preview;
    if (replyToken) data.replyToken = replyToken;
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
    const issued = await admin.rpc("findback_chat_issue_reply_token", {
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
): Promise<ChatDisposition> {
  let disposition: ChatDisposition = "RETRY";
  let delivery: ChatWakeDelivery | null = null;
  // Persisted with the disposition so a non-SENT row explains itself: FCM's
  // status when there was an answer, otherwise a short reason. Never the device
  // token, and never the access token.
  let fcmStatus: number | null = null;
  let lastError: string | null = null;
  const fail = (reason: string): never => {
    lastError = reason;
    throw new Error(reason);
  };
  try {
    const result = await admin.rpc("findback_chat_external_wake_delivery", {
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
      if (!tokenCache?.token) {
        try {
          const token = await getChatAccessToken(JSON.parse(senderJson), AbortSignal.timeout(30_000));
          if (tokenCache) tokenCache.token = token;
          else tokenCache = { token };
        } catch {
          fail("oauth");
        }
      }
      const accessToken = tokenCache?.token;
      if (!accessToken) fail("oauth");
      // Recheck after OAuth, immediately before the device send.
      const recheck = await admin.rpc("findback_chat_external_wake_delivery", {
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
        const sent = await sendFcm(
          projectId,
          accessToken,
          buildChatFcmMessage(delivery, replyToken),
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
  const finish = await admin.rpc("findback_finish_chat_external_wake", {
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
 * Claim and deliver until the claim function returns nothing or `limit` claims
 * have been handled. `claimNext` owns the scope: the scheduler claims any due
 * wake, `chat-wake` claims only the wakes of one message.
 */
export async function drainChatWakes(
  admin: ChatWakeAdmin,
  projectId: string,
  senderJson: string,
  claimNext: (limit: number) => Promise<ChatClaim[]>,
  limit: number = CHAT_MAX_CLAIMS_PER_INVOCATION,
): Promise<{ claimed: number; sent: number; failed: number }> {
  let claimed = 0;
  let sent = 0;
  let failed = 0;
  const tokenCache: { token: string | null } = { token: null };
  for (let i = 0; i < limit; i += 1) {
    const batch = await claimNext(CHAT_CLAIM_CHUNK);
    if (batch.length === 0) break;
    for (const claim of batch) {
      claimed += 1;
      const disposition = await deliverClaimedChatWake(admin, projectId, senderJson, claim, tokenCache);
      if (disposition === "SENT") sent += 1;
      else if (disposition !== "SUPPRESSED") failed += 1;
    }
  }
  return { claimed, sent, failed };
}
