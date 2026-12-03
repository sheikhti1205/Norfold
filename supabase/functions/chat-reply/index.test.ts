// Local unit tests for the chat-reply HTTP contract. No network, no Supabase, no
// credential: the RPC is injected as a fake, so the whole request wiring is
// covered without a database.
import { assert, assertEquals } from "jsr:@std/assert";
import {
  handleChatReply,
  reasonFromRaisedError,
  retryAfterSeconds,
  statusForReason,
  type ChatReplyDeps,
} from "./index.ts";

const TOKEN = "A".repeat(43);
const MESSAGE_ID = "0f8fad5b-d9cb-469f-a165-70867728950e";

function post(body: unknown): Request {
  return new Request("https://norfold.invalid/chat-reply", {
    method: "POST",
    body: JSON.stringify(body),
  });
}

function deps(rpc: ChatReplyDeps["rpc"]): ChatReplyDeps {
  return { rpc, hashToken: async () => "hashed" };
}

Deno.test("reason to status mapping stays stable", () => {
  assertEquals(statusForReason("invalid"), 400);
  assertEquals(statusForReason("conversation_unavailable"), 403);
  assertEquals(statusForReason("used"), 409);
  assertEquals(statusForReason("rate_limited"), 429);
  assertEquals(statusForReason("daily_limit"), 429);
  // An unrecognised reason is a refusal, never a success.
  assertEquals(statusForReason("something_else"), 403);
});

Deno.test("both throttling answers carry a truthful retry-after", () => {
  assertEquals(retryAfterSeconds("rate_limited"), 30);
  // Six hours before the UTC day turns over, the wait is not a made-up 30 s.
  const sixHours = Date.UTC(2026, 10, 29, 18, 0, 0);
  assertEquals(retryAfterSeconds("daily_limit", sixHours), 21600);
  assertEquals(retryAfterSeconds("used"), null);
  assertEquals(retryAfterSeconds("invalid"), null);
});

Deno.test("an accepted reply is a bare 200 with ok true", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: { ok: true }, error: null })),
  );
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { ok: true });
});

Deno.test("a consumed token is a 409, not a server fault", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: { ok: false, reason: "used" }, error: null })),
  );
  assertEquals(response.status, 409);
  assertEquals(await response.json(), { ok: false, reason: "used" });
});

Deno.test("a conversation that moved on is a 403", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: { ok: false, reason: "conversation_unavailable" }, error: null })),
  );
  assertEquals(response.status, 403);
  assertEquals(await response.json(), { ok: false, reason: "conversation_unavailable" });
  assertEquals(response.headers.get("retry-after"), null);
});

Deno.test("a malformed stored token is a 400", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: { ok: false, reason: "invalid" }, error: null })),
  );
  assertEquals(response.status, 400);
  assertEquals(await response.json(), { ok: false, reason: "invalid" });
});

Deno.test("a spacing refusal is a 429 with retry-after", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: { ok: false, reason: "rate_limited" }, error: null })),
  );
  assertEquals(response.status, 429);
  assertEquals(response.headers.get("retry-after"), "30");
  assertEquals(await response.json(), { ok: false, reason: "rate_limited" });
});

Deno.test("a daily ceiling is a 429 with a bounded wait, never a bogus 30 s", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: { ok: false, reason: "daily_limit" }, error: null })),
  );
  assertEquals(response.status, 429);
  // The exact value depends on the wall clock; it must always be a positive
  // number of seconds inside one day, and the injected-clock case above pins
  // the arithmetic itself.
  const wait = Number(response.headers.get("retry-after"));
  assert(Number.isInteger(wait) && wait >= 1 && wait <= 86_400);
  assertEquals(await response.json(), { ok: false, reason: "daily_limit" });
});

Deno.test("an RPC failure stays retryable and leaks nothing", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: null, error: { message: "connection reset" } })),
  );
  assertEquals(response.status, 503);
  assertEquals(await response.json(), { ok: false, reason: "unavailable" });
});

Deno.test("a raised interaction limit is an answer, not a retryable fault", async () => {
  assertEquals(reasonFromRaisedError("POST_COOLDOWN: wait 24 seconds"), "rate_limited");
  assertEquals(reasonFromRaisedError("POST_LIMIT_REACHED: today's limit of 3"), "daily_limit");
  assertEquals(reasonFromRaisedError("connection reset"), null);
  const spacing = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: null, error: { message: "POST_COOLDOWN: wait 24 seconds" } })),
  );
  assertEquals(spacing.status, 429);
  assertEquals(spacing.headers.get("retry-after"), "30");
  assertEquals(await spacing.json(), { ok: false, reason: "rate_limited" });
  const daily = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: null, error: { message: "POST_LIMIT_REACHED: today's limit of 3" } })),
  );
  assertEquals(daily.status, 429);
  assertEquals(await daily.json(), { ok: false, reason: "daily_limit" });
});

Deno.test("an answer without ok is refused rather than treated as success", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: null, error: null })),
  );
  assertEquals(response.status, 400);
  assertEquals(await response.json(), { ok: false, reason: "invalid" });
});

Deno.test("the RPC is called with the hashed token, trimmed text and message id", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  await handleChatReply(
    post({ token: TOKEN, text: "  on my way  ", messageId: MESSAGE_ID }),
    deps(async (name, args) => {
      calls.push({ name, args });
      return { data: { ok: true }, error: null };
    }),
  );
  assertEquals(calls.length, 1);
  assertEquals(calls[0]!.name, "norfold_consume_chat_reply_token");
  assertEquals(calls[0]!.args, {
    p_token_hash: "hashed",
    p_text: "on my way",
    p_client_message_id: MESSAGE_ID,
  });
});

Deno.test("malformed input never reaches the RPC", async () => {
  let reached = false;
  const spy = deps(async () => {
    reached = true;
    return { data: { ok: true }, error: null };
  });
  // A token that is not 43 base64url characters.
  assertEquals((await handleChatReply(post({ token: "short", text: "hi", messageId: MESSAGE_ID }), spy)).status, 400);
  // No text at all, and text that is only whitespace.
  assertEquals((await handleChatReply(post({ token: TOKEN, messageId: MESSAGE_ID }), spy)).status, 400);
  assertEquals((await handleChatReply(post({ token: TOKEN, text: "   ", messageId: MESSAGE_ID }), spy)).status, 400);
  // Text beyond the bound the reply body already has.
  assertEquals(
    (await handleChatReply(post({ token: TOKEN, text: "x".repeat(1001), messageId: MESSAGE_ID }), spy)).status,
    400,
  );
  // No message id, and one that is not a UUID.
  assertEquals((await handleChatReply(post({ token: TOKEN, text: "hi" }), spy)).status, 400);
  assertEquals((await handleChatReply(post({ token: TOKEN, text: "hi", messageId: "nope" }), spy)).status, 400);
  // A body that is not JSON at all.
  assertEquals(
    (await handleChatReply(
      new Request("https://norfold.invalid/chat-reply", { method: "POST", body: "{" }),
      spy,
    )).status,
    400,
  );
  assertEquals(reached, false);
});

Deno.test("a browser preflight and a wrong method are answered, not refused by the RPC", async () => {
  let reached = false;
  const spy = deps(async () => {
    reached = true;
    return { data: { ok: true }, error: null };
  });
  const preflightResponse = await handleChatReply(
    new Request("https://norfold.invalid/chat-reply", {
      method: "OPTIONS",
      headers: { origin: "https://findbackapp.social", "access-control-request-method": "POST" },
    }),
    spy,
  );
  assertEquals(preflightResponse.status, 204);
  assertEquals(preflightResponse.headers.get("access-control-allow-origin"), "*");
  assertEquals(
    (await handleChatReply(new Request("https://norfold.invalid/chat-reply", { method: "GET" }), spy)).status,
    405,
  );
  assertEquals(reached, false);
});

Deno.test("every refusal carries the shared CORS contract", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async () => ({ data: { ok: false, reason: "used" }, error: null })),
  );
  assertEquals(response.headers.get("access-control-allow-origin"), "*");
  assertEquals(response.headers.get("cache-control"), "no-store");
  assertEquals(response.headers.get("x-content-type-options"), "nosniff");
});

// ---------------------------------------------------------------------------
// Notification request actions: the same endpoint, a second body shape.
// ---------------------------------------------------------------------------

const EPOCH = "b".repeat(64);

Deno.test("an accepted request is a bare 200 and uses the request RPC", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const response = await handleChatReply(
    post({ token: TOKEN, action: "ACCEPT", expectedEpoch: EPOCH }),
    deps(async (name, args) => {
      calls.push({ name, args });
      return { data: { ok: true, action: "ACCEPT" }, error: null };
    }),
  );
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { ok: true });
  assertEquals(calls.length, 1);
  assertEquals(calls[0]!.name, "norfold_consume_chat_request_action_token");
  assertEquals(calls[0]!.args, {
    p_token_hash: "hashed",
    p_action: "ACCEPT",
    p_expected_epoch: EPOCH,
  });
});

Deno.test("a declined request is a bare 200 with no message id required", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, action: "DECLINE", expectedEpoch: EPOCH }),
    deps(async () => ({ data: { ok: true, action: "DECLINE" }, error: null })),
  );
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { ok: true });
});

Deno.test("an action that is not ACCEPT or DECLINE never reaches the RPC", async () => {
  let reached = false;
  const spy = deps(async () => {
    reached = true;
    return { data: { ok: true }, error: null };
  });
  for (const action of ["BLOCK", "accept", "", 1, null]) {
    const response = await handleChatReply(post({ token: TOKEN, action, expectedEpoch: EPOCH }), spy);
    assertEquals(response.status, 400);
    assertEquals(await response.json(), { ok: false, reason: "invalid" });
  }
  assertEquals(reached, false);
});

Deno.test("a missing, empty or oversized epoch never reaches the RPC", async () => {
  let reached = false;
  const spy = deps(async () => {
    reached = true;
    return { data: { ok: true }, error: null };
  });
  for (const expectedEpoch of [undefined, "", "x".repeat(201), 7]) {
    const response = await handleChatReply(post({ token: TOKEN, action: "ACCEPT", expectedEpoch }), spy);
    assertEquals(response.status, 400);
    assertEquals(await response.json(), { ok: false, reason: "invalid" });
  }
  assertEquals(reached, false);
});

Deno.test("a used action token is a 409, like a used reply token", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, action: "DECLINE", expectedEpoch: EPOCH }),
    deps(async () => ({ data: { ok: false, reason: "used" }, error: null })),
  );
  assertEquals(response.status, 409);
  assertEquals(await response.json(), { ok: false, reason: "used" });
});

Deno.test("a request that moved on is a 409 and never a success", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, action: "ACCEPT", expectedEpoch: EPOCH }),
    deps(async () => ({ data: { ok: false, reason: "stale" }, error: null })),
  );
  assertEquals(response.status, 409);
  assertEquals(await response.json(), { ok: false, reason: "stale" });
  assertEquals(response.headers.get("retry-after"), null);
});

Deno.test("a failed action RPC stays retryable and leaks nothing", async () => {
  const response = await handleChatReply(
    post({ token: TOKEN, action: "ACCEPT", expectedEpoch: EPOCH }),
    deps(async () => ({ data: null, error: { message: "connection reset" } })),
  );
  assertEquals(response.status, 503);
  assertEquals(await response.json(), { ok: false, reason: "unavailable" });
});

Deno.test("a body with no action still takes the unchanged reply path", async () => {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const response = await handleChatReply(
    post({ token: TOKEN, text: "on my way", messageId: MESSAGE_ID }),
    deps(async (name, args) => {
      calls.push({ name, args });
      return { data: { ok: true }, error: null };
    }),
  );
  assertEquals(response.status, 200);
  assertEquals(await response.json(), { ok: true });
  assertEquals(calls.length, 1);
  assertEquals(calls[0]!.name, "norfold_consume_chat_reply_token");
  assertEquals(calls[0]!.args, {
    p_token_hash: "hashed",
    p_text: "on my way",
    p_client_message_id: MESSAGE_ID,
  });
});
