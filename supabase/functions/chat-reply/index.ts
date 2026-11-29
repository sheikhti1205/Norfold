/**
 * Chat reply — Supabase Edge Function.
 *
 * Server-to-server endpoint for the Android notification-shade inline reply on
 * a chat message. The device posts `{ token, text, messageId }`. The token was
 * minted by `chat-wake` or `push-dispatch` when they delivered the
 * CHAT_CONNECTED wake and only the raw value travelled inside the FCM payload;
 * `chat_reply_tokens` holds the SHA-256 hash, one row per (wake, device), and
 * the token is single-use and expires after twelve hours.
 *
 * Consumption is one database transaction (`findback_consume_chat_reply_token`):
 * the token row is locked FOR UPDATE, validated, and the message is written
 * through the same `findback_chat_send_item_internal` the device's own SEND
 * uses, so blocked pairs, conversation state, audience, hints and external
 * wakes are exactly the shipped rules. The token is stamped in the same
 * transaction, so two concurrent replies cannot both succeed and a refused
 * reply never burns the token.
 *
 * `messageId` is chosen by the device, so a POST retried after a lost response
 * is the same message rather than a second one.
 *
 * Deploy with `--no-verify-jwt`; the token is the sole credential. No Supabase
 * session, no user id parameter, and nothing about the request is logged. The
 * only environment it needs (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`) is
 * injected by the runtime.
 */
import { createClient } from "npm:@supabase/supabase-js@2.116.0";
import { corsJson, preflight } from "../_shared/cors.js";
import { hashToken, isWellFormedToken, normalizeReplyBody } from "../_shared/replyTokens.ts";

/**
 * Shape the canonical chat send path already accepts for a client message id
 * (RFC 4122 version 1-8, variant 8/9/a/b). The device mints v4; accepting the
 * same set the send owner accepts keeps this endpoint from inventing a second
 * contract.
 */
const MESSAGE_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** The status for each reason the consume RPC answers with. */
export function statusForReason(reason: string): number {
  switch (reason) {
    case "invalid":
      return 400;
    case "conversation_unavailable":
      return 403;
    case "used":
      return 409;
    case "rate_limited":
    case "daily_limit":
      return 429;
    default:
      // An unrecognised reason is a refusal, never a success.
      return 403;
  }
}

/**
 * Seconds the device should wait before trying again, for the two throttling
 * answers. Both carry the header the reply contract promises: the spacing rule
 * is a 30-second wait, and a day's ceiling is honestly reported as time left
 * until the UTC day it is counted in turns over.
 */
export function retryAfterSeconds(reason: string, now: number = Date.now()): number | null {
  if (reason === "rate_limited") return 30;
  if (reason === "daily_limit") {
    const midnight = new Date(now);
    midnight.setUTCHours(24, 0, 0, 0);
    return Math.max(1, Math.ceil((midnight.getTime() - now) / 1000));
  }
  return null;
}

/**
 * The words the interaction-limit guard raises when it refuses a write, shared
 * with `reply-comment` so a reply refused by the database is classified exactly
 * like a refused post or comment. Today the chat send owner applies no such
 * limit, so this path only fires if that changes; answering 503 there would
 * invite a retry that cannot succeed until the window closes.
 */
const RAISED_REFUSALS: Record<string, string> = {
  POST_COOLDOWN: "rate_limited",
  POST_LIMIT_REACHED: "daily_limit",
};

/** The reason a raised RPC error names, or null when it is a real server fault. */
export function reasonFromRaisedError(message: string): string | null {
  for (const [word, reason] of Object.entries(RAISED_REFUSALS)) {
    if (message.includes(word)) return reason;
  }
  return null;
}

export interface ChatReplyDeps {
  /** Injected so the HTTP wiring is testable without a network. PromiseLike,
   *  not Promise: the real client returns a thenable query builder. */
  rpc: (
    name: string,
    args: Record<string, unknown>,
  ) => PromiseLike<{ data: unknown; error: { message?: unknown } | null }>;
  hashToken: (token: string) => Promise<string>;
}

/** The whole request contract, independent of how the client was constructed. */
export async function handleChatReply(req: Request, deps: ChatReplyDeps): Promise<Response> {
  // A browser preflight must be answered from the shared CORS contract.
  const options = preflight(req);
  if (options) return options;
  if (req.method !== "POST") return corsJson({ error: "method not allowed" }, 405);

  let token: unknown;
  let rawText: unknown;
  let messageId: unknown;
  try {
    const payload = (await req.json()) as Record<string, unknown> | null;
    token = payload?.token;
    rawText = payload?.text;
    messageId = payload?.messageId;
  } catch {
    return corsJson({ ok: false, reason: "invalid" }, 400);
  }
  if (!isWellFormedToken(token)) return corsJson({ ok: false, reason: "invalid" }, 400);
  if (typeof messageId !== "string" || !MESSAGE_ID.test(messageId)) {
    return corsJson({ ok: false, reason: "invalid" }, 400);
  }
  // The same bound the reply body already has: whitespace-trimmed, 1-1000.
  const text = normalizeReplyBody(rawText);
  if (!text) return corsJson({ ok: false, reason: "invalid" }, 400);

  const tokenHash = await deps.hashToken(token);
  const { data, error } = await deps.rpc("findback_consume_chat_reply_token", {
    p_token_hash: tokenHash,
    p_text: text,
    p_client_message_id: messageId,
  });
  // A transport or statement failure proved nothing: the device retries. The
  // one exception is a raised interaction-limit refusal, which is an answer.
  if (error) {
    const raised = reasonFromRaisedError(String(error.message ?? ""));
    if (!raised) return corsJson({ ok: false, reason: "unavailable" }, 503);
    const response = corsJson({ ok: false, reason: raised }, statusForReason(raised));
    const retryAfter = retryAfterSeconds(raised);
    if (retryAfter !== null) response.headers.set("retry-after", String(retryAfter));
    return response;
  }

  const row = (Array.isArray(data) ? data[0] : data) as { ok?: unknown; reason?: unknown } | null;
  if (row?.ok === true) return corsJson({ ok: true }, 200);

  const reason = typeof row?.reason === "string" ? row.reason : "invalid";
  const response = corsJson({ ok: false, reason }, statusForReason(reason));
  const retryAfter = retryAfterSeconds(reason);
  if (retryAfter !== null) response.headers.set("retry-after", String(retryAfter));
  return response;
}

export default {
  async fetch(req: Request): Promise<Response> {
    const supabaseUrl = Deno.env.get("SUPABASE_URL");
    const serviceKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!supabaseUrl || !serviceKey) {
      return corsJson({ ok: false, reason: "not_configured" }, 503);
    }
    const admin = createClient(supabaseUrl, serviceKey, { auth: { persistSession: false } });
    return await handleChatReply(req, {
      rpc: (name, args) => admin.rpc(name, args),
      hashToken,
    });
  },
};
