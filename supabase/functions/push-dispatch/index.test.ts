/**
 * push-dispatch unit tests. Run with `deno test supabase/functions/push-dispatch/`.
 * Pure planning/payload/auth only: no network, no secrets, no database.
 */
// deno-lint-ignore no-import-prefix
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import dispatcher from "./index.ts";
import {
  buildFcmMessage,
  buildReplyTokenRow,
  categoryFor,
  configurationFailure,
  isAuthorized,
  missingDispatchConfig,
  notifiableReplyTargets,
  notificationCopy,
  planDeliveries,
  planDispatchOutcomes,
  sanitizeReactionKind,
  shouldPruneToken,
  type Delivery,
  type DispatchNotification,
  type NotificationCopy,
} from "./index.ts";
import {
  buildChatFcmMessage,
  deliverClaimedChatWake,
  isUsableChatDelivery,
  type ChatWakeAdmin,
} from "../_shared/chatWake.ts";

const notification = (overrides: Partial<DispatchNotification> = {}): DispatchNotification => ({
  id: "n1",
  user_id: "u1",
  type: "LIKE",
  post_id: "p1",
  comment_id: null,
  created_at: "2026-10-02T00:00:00.000Z",
  ...overrides,
});

const prefs = (overrides: Record<string, unknown> = {}) => ({
  user_id: "u1",
  push_enabled: 1,
  likes: 1,
  comments: 1,
  mentions: 1,
  status: 1,
  ...overrides,
});

const delivery = (overrides: Partial<Delivery> = {}): Delivery => ({
  notificationId: "n1",
  userId: "u1",
  token: "tok",
  type: "COMMENT",
  postId: "post-9",
  commentId: "c1",
  ...overrides,
});

/** Generic resolved copy for tests that are not about the copy itself. */
const copy = (overrides: Partial<NotificationCopy> = {}): NotificationCopy => ({
  title: "Norfold",
  body: "New comment on your report",
  ...overrides,
});

Deno.test("categoryFor maps every notification type", () => {
  assertEquals(categoryFor("LIKE"), "likes");
  assertEquals(categoryFor("DISLIKE"), "likes");
  assertEquals(categoryFor("REACTION"), "likes");
  assertEquals(categoryFor("COMMENT"), "comments");
  assertEquals(categoryFor("MENTION"), "mentions");
  assertEquals(categoryFor("STATUS"), "status");
  assertEquals(categoryFor("MODERATION"), null);
  assertEquals(categoryFor("UNKNOWN"), null);
});

Deno.test("buildFcmMessage renders a REACTION notification (W1-A FBX-009)", () => {
  const message = buildFcmMessage(
    delivery({ type: "REACTION", commentId: null }),
    "https://findbackapp.social",
    notificationCopy({ type: "REACTION", actorUsername: "ana" }),
  ) as { data: Record<string, string> };
  assertEquals(message.data.type, "REACTION");
  // No row text: a resolved actor falls through to the generic sentence.
  assertEquals(message.data.body, "Open Norfold to see what changed.");
  assertEquals(message.data.title, "@ana reacted to your report");
  // A reaction row stores the report title in `preview`: the title keeps the
  // verb and the body carries the report.
  assertEquals(
    notificationCopy({ type: "REACTION", actorUsername: "ana", preview: "Broken streetlight" }).body,
    "Broken streetlight",
  );
});

Deno.test("planDeliveries defaults to all-on and fans out per token", () => {
  const deliveries = planDeliveries(
    [notification()],
    [],
    [{ user_id: "u1", token: "a" }, { user_id: "u1", token: "b" }],
  );
  assertEquals(deliveries.length, 2);
  assertEquals(deliveries.map((d) => d.token).sort(), ["a", "b"]);
});

Deno.test("planDeliveries honours push and category opt-outs", () => {
  const off = planDeliveries(
    [notification()],
    [prefs({ push_enabled: 0 })],
    [{ user_id: "u1", token: "a" }],
  );
  assertEquals(off, []);

  const noLikes = planDeliveries(
    [notification({ type: "LIKE" })],
    [prefs({ likes: 0 })],
    [{ user_id: "u1", token: "a" }],
  );
  assertEquals(noLikes, []);

  const stillComment = planDeliveries(
    [notification({ type: "COMMENT", comment_id: "c1" })],
    [prefs({ likes: 0 })],
    [{ user_id: "u1", token: "a" }],
  );
  assertEquals(stillComment.length, 1);
  assertEquals(stillComment[0]!.commentId, "c1");
});

Deno.test("planDeliveries skips rows with no report or no device", () => {
  const noPost = planDeliveries([notification({ post_id: null })], [], [{ user_id: "u1", token: "a" }]);
  assertEquals(noPost, []);
  const noDevice = planDeliveries([notification()], [], []);
  assertEquals(noDevice, []);
});

Deno.test("buildFcmMessage is data-only and carries the report URL and resolved copy", () => {
  const message = buildFcmMessage(
    delivery(),
    "https://findbackapp.social",
    notificationCopy({ type: "COMMENT", actorUsername: "ana", preview: "Is this still lost?" }),
  ) as {
    token: string;
    notification?: unknown;
    data: Record<string, string>;
    android: { priority: string };
  };
  assertEquals(message.token, "tok");
  // Data-only: the system must not auto-display this; the app renders it.
  assertEquals(message.notification, undefined);
  // The copy is resolved from the actor and the row, not a constant.
  assertEquals(message.data.title, "@ana commented on your report");
  assertEquals(message.data.body, "Is this still lost?");
  assertEquals(message.data.url, "https://findbackapp.social/r/post-9");
  assertEquals(message.data.postId, "post-9");
  assertEquals(message.data.commentId, "c1");
  assertEquals(message.android.priority, "high");
  assert(!("replyToken" in message.data));
});

Deno.test("notificationCopy names the actor and mirrors every in-tab verb", () => {
  const cases: Array<[string, string]> = [
    ["LIKE", "liked your report"],
    ["DISLIKE", "disliked your report"],
    ["REACTION", "reacted to your report"],
    ["COMMENT", "commented on your report"],
    ["MENTION", "mentioned you"],
    ["STATUS", "status update"],
  ];
  for (const [type, verb] of cases) {
    assertEquals(
      notificationCopy({ type, actorUsername: "ana" }).title,
      `@ana ${verb}`,
      type,
    );
  }
});

Deno.test("notificationCopy keeps a system STATUS row and its preview", () => {
  const copy = notificationCopy({
    type: "STATUS",
    hasActor: false,
    preview: "Your report status changed to MATCHED",
    postTitle: "Broken streetlight",
  });
  assertEquals(copy.title, "Norfold status update");
  // The row's own preview is the sentence; the report title is the fallback.
  assertEquals(copy.body, "Your report status changed to MATCHED");
});

Deno.test("notificationCopy is neutral for a blocked pair", () => {
  const copy = notificationCopy({
    type: "LIKE",
    hasActor: true,
    actorUsername: "ana",
    preview: "Broken streetlight",
    blocked: true,
  });
  assertEquals(copy, { title: "New activity in Norfold", body: "Open your inbox to review it." });
});

Deno.test("notificationCopy falls back from preview to report title to the generic body", () => {
  assertEquals(
    notificationCopy({ type: "LIKE", actorUsername: "ana", preview: "Is this still lost?" }).body,
    "Is this still lost?",
  );
  assertEquals(
    notificationCopy({ type: "LIKE", actorUsername: "ana", postTitle: "Broken streetlight" }).body,
    "Broken streetlight",
  );
  // No row text at all: the in-tab generic sentence, never an empty body.
  assertEquals(
    notificationCopy({ type: "LIKE", actorUsername: "ana" }).body,
    "Open Norfold to see what changed.",
  );
});

Deno.test("notificationCopy keeps the fallback copy when an actor name did not resolve", () => {
  // The row names an actor, but the batch lookup failed: keep the previous
  // content-free wording instead of a blank title or "@undefined".
  assertEquals(
    notificationCopy({ type: "COMMENT", hasActor: true }),
    { title: "Norfold", body: "New comment on your report" },
  );
});

Deno.test("buildFcmMessage includes a reply token only when supplied", () => {
  const token = "A".repeat(43);
  const message = buildFcmMessage(delivery(), "https://findbackapp.social", copy(), token) as {
    data: Record<string, string>;
  };
  assertEquals(message.data.replyToken, token);
});

Deno.test("buildReplyTokenRow is only for comment notifications on a report", () => {
  const created = "2026-10-02T00:00:00.000Z";
  const expires = "2026-10-09T00:00:00.000Z";
  const row = buildReplyTokenRow(
    notification({ type: "COMMENT", comment_id: "c1" }),
    "hash",
    created,
    expires,
  );
  assertEquals(row?.parent_comment_id, "c1");
  assertEquals(row?.post_id, "p1");
  assertEquals(row?.notification_id, "n1");
  assertEquals(row?.token_hash, "hash");
  assertEquals(row?.expires_at, expires);

  assertEquals(buildReplyTokenRow(notification({ type: "LIKE" }), "h", created, expires), null);
  assertEquals(
    buildReplyTokenRow(notification({ type: "COMMENT", comment_id: null }), "h", created, expires),
    null,
  );
  assertEquals(
    buildReplyTokenRow(notification({ type: "COMMENT", comment_id: "c1", post_id: null }), "h", created, expires),
    null,
  );
});

Deno.test("isAuthorized compares the dispatch secret in constant time", () => {
  assert(isAuthorized("s3cret", "s3cret"));
  assert(!isAuthorized("s3cret", "other"));
  assert(!isAuthorized("short", "s3cret-longer"));
  assert(!isAuthorized(null, "s3cret"));
  assert(!isAuthorized("anything", undefined));
});

Deno.test("shouldPruneToken only prunes permanently invalid tokens", () => {
  assert(shouldPruneToken(404, ""));
  assert(shouldPruneToken(400, '{"error":{"details":[{"errorCode":"UNREGISTERED"}]}}'));
  assert(shouldPruneToken(400, "Requested entity was not found."));
  assert(!shouldPruneToken(500, "UNREGISTERED"));
  assert(!shouldPruneToken(429, "quota"));
  assert(!shouldPruneToken(400, "some other invalid request"));
});

Deno.test("buildChatFcmMessage wakes a device at high priority with sender and preview", () => {
  const message = buildChatFcmMessage({
    wakeId: "w1",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_CONNECTED",
    token: "test-device",
    sender: "Amina",
    preview: "I found a blue umbrella by the gate",
    messageId: "m1",
  }) as {
    token: string;
    data: Record<string, string>;
    android: { priority: string; ttl: string; collapse_key: string };
  };
  assertEquals(message.token, "test-device");
  assertEquals(message.data, {
    type: "CHAT_CONNECTED",
    recipientId: "u1",
    conversationId: "c1",
    notificationId: "w1",
    // The message this wake is about: the client verifies its own notification
    // against it. The wake id stays the collapse/dedupe key.
    messageId: "m1",
    sender: "Amina",
    preview: "I found a blue umbrella by the gate",
  });
  // No reply action unless a token was actually minted for this wake.
  assert(!("replyToken" in message.data));
  // "normal" lets Doze defer a chat wake to a maintenance window: the one
  // known payload defect behind a queued wake that never arrives.
  assertEquals(message.android.priority, "high");
  assertEquals(message.android.ttl, "86400s");
  assertEquals(message.android.collapse_key, "w1");
});

Deno.test("buildChatFcmMessage names the request sender without previewing the message", () => {
  const message = buildChatFcmMessage({
    wakeId: "w2",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_REQUEST",
    token: "test-device",
    sender: "Amina",
    preview: "Hi, is this yours?",
    messageId: "m2",
    epoch: "e".repeat(64),
  }, "A".repeat(43)) as { data: Record<string, string> };
  // The sender is named so the shade says who is asking; the message text stays
  // withheld. A reply token is not a request action, so none is shipped here.
  assertEquals(message.data, {
    type: "CHAT_REQUEST",
    recipientId: "u1",
    conversationId: "c1",
    notificationId: "w2",
    messageId: "m2",
    sender: "Amina",
  });
  assertEquals("preview" in message.data, false);
});

Deno.test("buildChatFcmMessage carries the request action token and epoch when supplied", () => {
  const actionToken = "B".repeat(43);
  const epoch = "e".repeat(64);
  const actionUrl = "https://project.supabase.co/functions/v1/chat-reply";
  const message = buildChatFcmMessage({
    wakeId: "w2",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_REQUEST",
    token: "test-device",
    sender: "Amina",
    preview: "Hi, is this yours?",
    messageId: "m2",
    epoch,
  }, undefined, { token: actionToken, actionUrl }) as { data: Record<string, string> };
  assertEquals(message.data.sender, "Amina");
  assertEquals(message.data.requestActionToken, actionToken);
  assertEquals(message.data.expectedEpoch, epoch);
  assertEquals(message.data.actionUrl, actionUrl);
  assertEquals("preview" in message.data, false);
});

Deno.test("buildChatFcmMessage carries the reply token on an accepted wake", () => {
  const token = "A".repeat(43);
  const message = buildChatFcmMessage({
    wakeId: "w1",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_CONNECTED",
    token: "test-device",
    sender: "Amina",
    preview: "On my way",
    messageId: "m1",
  }, token) as { data: Record<string, string> };
  assertEquals(message.data.replyToken, token);
  assertEquals(message.data.messageId, "m1");
  assertEquals(message.data.sender, "Amina");
  assertEquals(message.data.preview, "On my way");
});

Deno.test("a connected delivery must name its message; a request need not", () => {
  const base = {
    wakeId: "w1",
    recipientId: "u1",
    conversationId: "c1",
    token: "test-device",
    sender: "Amina",
    preview: "On my way",
  };
  // A half-deployed server cannot ship a connected wake the client cannot
  // verify against its own notification.
  assert(!isUsableChatDelivery({ ...base, kind: "CHAT_CONNECTED" }, "w1"));
  assert(!isUsableChatDelivery({ ...base, kind: "CHAT_CONNECTED", messageId: "" }, "w1"));
  assert(isUsableChatDelivery({ ...base, kind: "CHAT_CONNECTED", messageId: "m1" }, "w1"));
  // A request stays ids-only and is not required to carry the new key.
  assert(isUsableChatDelivery({ ...base, kind: "CHAT_REQUEST" }, "w1"));
  assert(isUsableChatDelivery({ ...base, kind: "CHAT_REQUEST", messageId: "m2" }, "w1"));
});

Deno.test("a delivery missing sender, preview or the message id is not usable", async () => {
  const base = {
    wakeId: "w1",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_CONNECTED",
    token: "test-device",
    messageId: "m1",
  };
  const withoutMessageId: Record<string, unknown> = { ...base };
  delete withoutMessageId.messageId;
  for (const broken of [
    base,
    { ...base, messageId: "" },
    withoutMessageId,
    { ...base, sender: "", preview: "hi" },
    { ...base, sender: "Amina" },
    { ...base, sender: "Amina", preview: "" },
    { ...base, sender: "A".repeat(65), preview: "hi" },
    { ...base, sender: "Amina", preview: "x".repeat(201) },
  ]) {
    const calls: string[] = [];
    const admin: ChatWakeAdmin = {
      rpc(name) {
        calls.push(name);
        if (name === "norfold_chat_external_wake_delivery") {
          return Promise.resolve({ data: broken, error: null });
        }
        if (name === "norfold_finish_chat_external_wake") {
          return Promise.resolve({ data: true, error: null });
        }
        return Promise.resolve({ data: null, error: null });
      },
      from() {
        throw new Error("unexpected table access");
      },
    };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = () => {
      throw new Error("a malformed delivery must not reach FCM");
    };
    let disposition: string;
    try {
      disposition = await deliverClaimedChatWake(
        admin,
        "test-project",
        "{}",
        { wake_id: "w1", device_id: "d1", claim_token: "claim" },
        { token: "test-only-access" },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
    // Malformed stays retryable, and no reply token was ever minted for it.
    assertEquals(disposition, "RETRY");
    assert(!calls.includes("norfold_chat_issue_reply_token"));
  }
});

Deno.test("a failed chat wake stores FCM's status and answer instead of a silent RETRY", async () => {
  const deliveryRow = {
    wakeId: "w1",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_CONNECTED",
    token: "test-device",
    sender: "Amina",
    preview: "On my way",
    messageId: "m1",
  };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const admin: ChatWakeAdmin = {
    rpc(name, args) {
      calls.push({ name, args: args ?? {} });
      if (name === "norfold_chat_external_wake_delivery") {
        return Promise.resolve({ data: deliveryRow, error: null });
      }
      if (name === "norfold_finish_chat_external_wake") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from() {
      // Only an INVALID disposition may prune a token; RETRY never does.
      throw new Error("unexpected table access");
    },
  };
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    assertEquals(url.hostname, "fcm.googleapis.com");
    // A real Google body carries newlines and runs of spaces.
    return new Response(
      '{"error":{"code":500,"message":"Internal  error\nencountered."}}',
      { status: 500 },
    );
  };
  let disposition: string;
  try {
    disposition = await deliverClaimedChatWake(
      admin,
      "test-project",
      "{}",
      { wake_id: "w1", device_id: "d1", claim_token: "claim" },
      // Pre-minted so the test never performs an OAuth exchange.
      { token: "test-only-access" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assertEquals(disposition, "RETRY");
  const finish = calls.find((call) => call.name === "norfold_finish_chat_external_wake");
  assert(finish, "the disposition is written back");
  assertEquals(finish.args.p_result, "RETRY");
  assertEquals(finish.args.p_status, 500);
  assertEquals(
    finish.args.p_error,
    '{"error":{"code":500,"message":"Internal error encountered."}}',
  );
});

Deno.test("an accepted chat wake mints one hashed reply token and ships it", async () => {
  const deliveryRow = {
    wakeId: "w1",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_CONNECTED",
    token: "test-device",
    sender: "Amina",
    preview: "On my way",
    messageId: "m1",
  };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const admin: ChatWakeAdmin = {
    rpc(name, args) {
      calls.push({ name, args: args ?? {} });
      if (name === "norfold_chat_external_wake_delivery") {
        return Promise.resolve({ data: deliveryRow, error: null });
      }
      if (name === "norfold_chat_issue_reply_token") {
        return Promise.resolve({ data: true, error: null });
      }
      if (name === "norfold_finish_chat_external_wake") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from() {
      throw new Error("unexpected table access");
    },
  };
  const payloads: Array<{ data: Record<string, string> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assertEquals(new URL(new Request(input, init).url).hostname, "fcm.googleapis.com");
    payloads.push((JSON.parse(String(init?.body)).message as { data: Record<string, string> }));
    return Response.json({ name: "test-message" });
  };
  let disposition: string;
  try {
    disposition = await deliverClaimedChatWake(
      admin,
      "test-project",
      "{}",
      { wake_id: "w1", device_id: "d1", claim_token: "claim" },
      { token: "test-only-access" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assertEquals(disposition, "SENT");
  const mint = calls.find((call) => call.name === "norfold_chat_issue_reply_token");
  assert(mint, "an accepted wake asks for a reply token");
  assertEquals(mint.args.p_wake_id, "w1");
  assertEquals(mint.args.p_device_id, "d1");
  assertEquals(mint.args.p_claim_token, "claim");
  const hash = String(mint.args.p_token_hash);
  assert(/^[0-9a-f]{64}$/.test(hash), "only a SHA-256 hex hash is sent to the database");
  assertEquals(payloads.length, 1, "the wake was sent once");
  const data = payloads[0]!.data;
  const token = data.replyToken;
  assert(typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token), "43-char base64url token");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  assertEquals(hash, expected, "the payload token is the hash that was minted");
  assertEquals(data.messageId, "m1");
  assertEquals(data.sender, "Amina");
  assertEquals(data.preview, "On my way");
});

Deno.test("a chat request mints an action token, names the sender and ships no preview", async () => {
  const deliveryRow = {
    wakeId: "w2",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_REQUEST",
    token: "test-device",
    sender: "Amina",
    preview: "Hi, is this yours?",
    messageId: "m2",
    epoch: "e".repeat(64),
  };
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const admin: ChatWakeAdmin = {
    rpc(name, args) {
      calls.push({ name, args: args ?? {} });
      if (name === "norfold_chat_external_wake_delivery") {
        return Promise.resolve({ data: deliveryRow, error: null });
      }
      if (name === "norfold_chat_issue_request_action_token") {
        return Promise.resolve({ data: true, error: null });
      }
      if (name === "norfold_finish_chat_external_wake") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from() {
      throw new Error("unexpected table access");
    },
  };
  const payloads: Array<{ data: Record<string, string> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    payloads.push((JSON.parse(String(init?.body)).message as { data: Record<string, string> }));
    return Response.json({ name: "test-message" });
  };
  try {
    await deliverClaimedChatWake(
      admin,
      "test-project",
      "{}",
      { wake_id: "w2", device_id: "d1", claim_token: "claim" },
      { token: "test-only-access" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  const mint = calls.find((call) => call.name === "norfold_chat_issue_request_action_token");
  assert(mint, "a request wake asks for an action token");
  assertEquals(mint.args.p_wake_id, "w2");
  assertEquals(mint.args.p_device_id, "d1");
  assertEquals(mint.args.p_claim_token, "claim");
  const hash = String(mint.args.p_token_hash);
  assert(/^[0-9a-f]{64}$/.test(hash), "only a SHA-256 hex hash is sent to the database");
  assert(!calls.some((call) => call.name === "norfold_chat_issue_reply_token"), "a request never mints a reply token");
  assertEquals(payloads.length, 1, "the request wake was sent");
  const data = payloads[0]!.data;
  assertEquals(data.sender, "Amina", "the request names who is asking");
  assertEquals("preview" in data, false, "the request's own message stays withheld");
  const token = data.requestActionToken;
  assert(typeof token === "string" && /^[A-Za-z0-9_-]{43}$/.test(token), "43-char base64url token");
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));
  const expected = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  assertEquals(hash, expected, "the payload token is the hash that was minted");
  assertEquals(data.expectedEpoch, "e".repeat(64));
});

Deno.test("a chat request still sends when the action mint refuses", async () => {
  const deliveryRow = {
    wakeId: "w2",
    recipientId: "u1",
    conversationId: "c1",
    kind: "CHAT_REQUEST",
    token: "test-device",
    sender: "Amina",
    preview: "Hi, is this yours?",
    messageId: "m2",
    epoch: "e".repeat(64),
  };
  const calls: string[] = [];
  const admin: ChatWakeAdmin = {
    rpc(name) {
      calls.push(name);
      if (name === "norfold_chat_external_wake_delivery") {
        return Promise.resolve({ data: deliveryRow, error: null });
      }
      if (name === "norfold_chat_issue_request_action_token") {
        // The mint is a compare-and-set; a refusal is an answer, not an error.
        return Promise.resolve({ data: false, error: null });
      }
      if (name === "norfold_finish_chat_external_wake") {
        return Promise.resolve({ data: true, error: null });
      }
      return Promise.resolve({ data: null, error: null });
    },
    from() {
      throw new Error("unexpected table access");
    },
  };
  const payloads: Array<{ data: Record<string, string> }> = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_input, init) => {
    payloads.push((JSON.parse(String(init?.body)).message as { data: Record<string, string> }));
    return Response.json({ name: "test-message" });
  };
  try {
    await deliverClaimedChatWake(
      admin,
      "test-project",
      "{}",
      { wake_id: "w2", device_id: "d1", claim_token: "claim" },
      { token: "test-only-access" },
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
  assert(calls.includes("norfold_chat_issue_request_action_token"), "the mint was attempted");
  assertEquals(payloads.length, 1, "the notification is sent anyway");
  const data = payloads[0]!.data;
  assertEquals(data.sender, "Amina");
  assertEquals("requestActionToken" in data, false, "no token key when the mint refused");
  assertEquals("expectedEpoch" in data, false);
  assertEquals("preview" in data, false);
});

Deno.test("planDispatchOutcomes retires delivered, device-less and terminal-failure rows", () => {
  const notifications = [{ id: "n1" }, { id: "n2" }, { id: "n3" }, { id: "n4" }];
  const plan = planDispatchOutcomes(notifications, [
    { notificationId: "n1", ok: true, prune: false },
    { notificationId: "n2", ok: false, prune: true },
    // n3 has no deliveries at all (no device / preference off)
    { notificationId: "n4", ok: false, prune: false },
  ]);
  assertEquals(plan.handled.sort(), ["n1", "n2", "n3"]);
  assertEquals(plan.retry, ["n4"]);
});

Deno.test("planDispatchOutcomes keeps a notification pending only on transient failure", () => {
  const plan = planDispatchOutcomes(
    [{ id: "n1" }],
    [
      { notificationId: "n1", ok: false, prune: false },
      { notificationId: "n1", ok: false, prune: false },
    ],
  );
  assertEquals(plan.handled, []);
  assertEquals(plan.retry, ["n1"]);
});

Deno.test("planDispatchOutcomes treats a partial send as handled", () => {
  const plan = planDispatchOutcomes(
    [{ id: "n1" }],
    [
      { notificationId: "n1", ok: true, prune: false },
      { notificationId: "n1", ok: false, prune: false },
    ],
  );
  assertEquals(plan.handled, ["n1"]);
  assertEquals(plan.retry, []);
});

Deno.test("sanitizeReactionKind forwards only canonical REACTION kinds", () => {
  assertEquals(sanitizeReactionKind("REACTION", "LOVE"), "LOVE");
  assertEquals(sanitizeReactionKind("REACTION", "HELPFUL"), "HELPFUL");
  assertEquals(sanitizeReactionKind("REACTION", "SUPPORT"), "SUPPORT");
  assertEquals(sanitizeReactionKind("REACTION", "WOW"), "WOW");
  // Legacy kinds and anything unexpected are dropped before the payload.
  assertEquals(sanitizeReactionKind("REACTION", "LIKE"), null);
  assertEquals(sanitizeReactionKind("REACTION", "unknown; drop table"), null);
  assertEquals(sanitizeReactionKind("REACTION", null), null);
  assertEquals(sanitizeReactionKind("REACTION", undefined), null);
  // Non-REACTION types never carry a kind, even if the column is set.
  assertEquals(sanitizeReactionKind("LIKE", "LOVE"), null);
});

Deno.test("planDeliveries carries a validated reaction kind onto each delivery", () => {
  const rows = planDeliveries(
    [notification({ type: "REACTION", reaction_kind: "HELPFUL" })],
    [prefs()],
    [{ user_id: "u1", token: "tok-1" }],
  );
  assertEquals(rows.length, 1);
  assertEquals(rows[0]?.reactionKind, "HELPFUL");
});

Deno.test("planDeliveries drops an unknown reaction kind", () => {
  const rows = planDeliveries(
    [notification({ type: "REACTION", reaction_kind: "EVIL" })],
    [prefs()],
    [{ user_id: "u1", token: "tok-1" }],
  );
  assertEquals(rows[0]?.reactionKind, null);
});

Deno.test("buildFcmMessage carries the reaction kind on REACTION pushes only", () => {
  const withKind = buildFcmMessage(
    delivery({ type: "REACTION", commentId: null, reactionKind: "SUPPORT" }),
    "https://norfold.example",
    copy(),
  );
  assertEquals((withKind.data as Record<string, string>).reactionKind, "SUPPORT");

  const withoutKind = buildFcmMessage(
    delivery({ type: "REACTION", commentId: null }),
    "https://norfold.example",
    copy(),
  );
  assertEquals("reactionKind" in (withoutKind.data as Record<string, string>), false);

  const comment = buildFcmMessage(delivery(), "https://norfold.example", copy());
  assertEquals("reactionKind" in (comment.data as Record<string, string>), false);
});

Deno.test("notifiableReplyTargets only keeps notifications with a planned delivery", () => {
  const rows = [
    notification({ id: "n1", type: "COMMENT", comment_id: "c1" }),
    notification({ id: "n2", type: "COMMENT", comment_id: "c2" }),
  ];
  assertEquals(
    notifiableReplyTargets(rows, [{ notificationId: "n1" }]).map((row) => row.id),
    ["n1"],
  );
  assertEquals(notifiableReplyTargets(rows, []).length, 0);
  assertEquals(notifiableReplyTargets([], [{ notificationId: "n1" }]).length, 0);
});

Deno.test("missingDispatchConfig names every absent credential and nothing else", () => {
  assertEquals(missingDispatchConfig({}), [
    "SUPABASE_URL",
    "SUPABASE_SERVICE_ROLE_KEY",
    "FCM_PROJECT_ID",
    "PUBLIC_SHARE_ORIGIN",
    "FIREBASE_SERVICE_ACCOUNT_JSON",
  ]);
  const complete = {
    SUPABASE_URL: "https://project.supabase.co",
    SUPABASE_SERVICE_ROLE_KEY: "service-role",
    FCM_PROJECT_ID: "project",
    PUBLIC_SHARE_ORIGIN: "https://findbackapp.social",
    FIREBASE_SERVICE_ACCOUNT_JSON: "{}",
  };
  assertEquals(missingDispatchConfig(complete), []);
  // A blank value is as absent as a missing one.
  assertEquals(
    missingDispatchConfig({ ...complete, FIREBASE_SERVICE_ACCOUNT_JSON: "   " }),
    ["FIREBASE_SERVICE_ACCOUNT_JSON"],
  );
});

Deno.test("configurationFailure fails loudly, names the reason and never reports a send", async () => {
  const logs: string[] = [];
  const original = console.error;
  console.error = (...args: unknown[]) => {
    logs.push(args.map((arg) => String(arg)).join(" "));
  };
  let response: Response;
  try {
    response = configurationFailure(["PUSH_DISPATCH_SECRET"]);
  } finally {
    console.error = original;
  }
  assertEquals(response.status, 503);
  const body = await response.json();
  assertEquals(body.error, "dispatch not configured");
  assertEquals(body.missing, ["PUSH_DISPATCH_SECRET"]);
  // Nothing was sent, and the response must not look like a successful run.
  assertEquals(body.sent, 0);
  // The operator sees the reason in the function log.
  assert(logs.length === 1);
  assert(logs[0]!.includes("PUSH_DISPATCH_SECRET"));
});

Deno.test("request with an absent dispatch secret returns 503 before any network call", async () => {
  const original = Deno.env.get;
  Deno.env.get = () => undefined;
  try {
    const response = await dispatcher.fetch(new Request("https://example.test", { method: "POST" }));
    assertEquals(response.status, 503);
    assertEquals((await response.json()).missing, ["PUSH_DISPATCH_SECRET"]);
  } finally { Deno.env.get = original; }
});

Deno.test("authorized request names missing sender credentials and sends nothing", async () => {
  const original = Deno.env.get;
  Deno.env.get = (key: string) => key === "PUSH_DISPATCH_SECRET" ? "test-only" : undefined;
  try {
    const response = await dispatcher.fetch(new Request("https://example.test", {
      method: "POST", headers: { "x-norfold-dispatch-secret": "test-only" },
    }));
    assertEquals(response.status, 503);
    const body = await response.json();
    assert(body.missing.includes("FIREBASE_SERVICE_ACCOUNT_JSON"));
    assertEquals(body.sent, 0);
  } finally { Deno.env.get = original; }
});

// Real fetch handler with in-memory HTTP peers. No live env/key/network access.
async function dispatchFixture(
  states: Array<boolean | "error">,
  deviceStates: Array<boolean | "error"> = [true],
  options: { copyLookupFails?: boolean } = {},
) {
  const key = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048,
    publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"]);
  const bytes = new Uint8Array(await crypto.subtle.exportKey("pkcs8", key.privateKey));
  // Composed at runtime so the repository never contains a literal key header
  // for the secret scanner to flag. The material is a throwaway key generated
  // in this test, never a credential.
  const pem = `${["-----BEGIN", "PRIVATE", "KEY-----"].join(" ")}\n${btoa(String.fromCharCode(...bytes))}\n${["-----END", "PRIVATE", "KEY-----"].join(" ")}`;
  const fakeEnv: Record<string, string> = {
    PUSH_DISPATCH_SECRET: "test-only", SUPABASE_URL: "https://dispatch.invalid",
    SUPABASE_SERVICE_ROLE_KEY: "test-only-not-a-credential", FCM_PROJECT_ID: "test-project",
    PUBLIC_SHARE_ORIGIN: "https://norfold.invalid", FIREBASE_SERVICE_ACCOUNT_JSON: JSON.stringify({
      client_email: "test@example.invalid", private_key: pem,
    }),
  };
  const originalEnv = Deno.env.get;
  const originalFetch = globalThis.fetch;
  const minted: unknown[] = []; const stamped: unknown[] = []; const retiredTokens: string[] = [];
  const payloads: Array<{ data: Record<string, string> }> = [];
  let sent = 0; let checked = 0; let deviceChecked = 0; let retries = 0;
  Deno.env.get = (name) => fakeEnv[name];
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const json = (value: unknown, status = 200) => Response.json(value, { status });
    if (url.hostname === "oauth2.googleapis.com") return json({ access_token: "test-only-access", expires_in: 3600 });
    if (url.hostname === "fcm.googleapis.com") {
      sent++;
      payloads.push((JSON.parse(String(init?.body)).message as { data: Record<string, string> }));
      return json({ name: "test-message" });
    }
    if (url.hostname !== "dispatch.invalid") throw new Error("Unexpected network destination");
    if (url.pathname.endsWith("/rpc/norfold_notification_delivery_allowed")) {
      assertEquals(await request.json(), { p_notification_id: "n1" });
      const state = states[Math.min(checked++, states.length - 1)];
      return state === "error" ? json({ message: "test unavailable" }, 503) : json(state);
    }
    if (url.pathname.endsWith("/rpc/norfold_device_push_allowed")) {
      assertEquals(await request.json(), { p_user: "u1", p_token: "test-device" });
      const state=deviceStates[Math.min(deviceChecked++,deviceStates.length-1)];
      return state === "error" ? json({ message: "test unavailable" },503) : json(state);
    }
    if (url.pathname.endsWith("/rpc/norfold_is_blocked_pair")) {
      assertEquals(await request.json(), { p_a: "u1", p_b: "ana" });
      return json(false);
    }
    if (url.pathname.endsWith("/rpc/norfold_record_push_failure")) { retries++; return json(0); }
    if (url.pathname.endsWith("/notifications")) {
      if (request.method === "GET") {
        return json([notification({
          type: "COMMENT", comment_id: "c1", actor_id: "ana", preview: "Is this still lost?",
        })]);
      }
      stamped.push(await request.json()); return new Response(null, { status: 204 });
    }
    if (url.pathname.endsWith("/users")) {
      if (options.copyLookupFails) return json({ message: "test unavailable" }, 503);
      return json([{ id: "ana", username: "ana", display_name: "Ana" }]);
    }
    if (url.pathname.endsWith("/item_posts")) return json([{ id: "p1", title: "Broken streetlight" }]);
    if (url.pathname.endsWith("/notification_preferences")) return json([prefs()]);
    if (url.pathname.endsWith("/device_tokens")) return json([{ user_id: "u1", token: "test-device" }]);
    if (url.pathname.endsWith("/push_reply_tokens")) {
      if (request.method === "POST") minted.push(await request.json());
      if (request.method === "DELETE") retiredTokens.push(url.search);
      return new Response(null, { status: 204 });
    }
    throw new Error(`Unexpected test route ${url.pathname}`);
  };
  try {
    const response = await dispatcher.fetch(new Request("https://example.invalid", {
      method: "POST", headers: { "x-norfold-dispatch-secret": "test-only" },
    }));
    return { status: response.status, body: await response.json(), checked, deviceChecked, minted, stamped, sent, retries, retiredTokens, payloads };
  } finally { Deno.env.get = originalEnv; globalThis.fetch = originalFetch; }
}

Deno.test("queued notification concealed before scan mints and sends nothing, then retires", async () => {
  const r = await dispatchFixture([false]);
  assertEquals(r.sent, 0); assertEquals(r.minted.length, 0);
  assertEquals(r.checked, 1); assertEquals(r.stamped.length, 1);
});
Deno.test("eligibility RPC error fails closed and leaves pending notification retryable", async () => {
  const r = await dispatchFixture(["error"]);
  assertEquals(r.sent, 0); assertEquals(r.minted.length, 0); assertEquals(r.stamped.length, 0);
  assertEquals(r.status, 503);
});
Deno.test("recipient concealed after scan is checked again before token mint", async () => {
  const r = await dispatchFixture([true, false]);
  assertEquals(r.sent, 0); assertEquals(r.minted.length, 0); assertEquals(r.stamped.length, 1);
});
Deno.test("recipient concealed after token mint is checked before send and token is retired", async () => {
  const r = await dispatchFixture([true, true, false]);
  assertEquals(r.sent, 0); assertEquals(r.minted.length, 1);
  assertEquals(r.retiredTokens.length, 1); assertEquals(r.stamped.length, 1);
});
Deno.test("eligibility failure after token mint sends nothing and retries without terminal stamp", async () => {
  const r = await dispatchFixture([true, true, "error"]);
  assertEquals(r.sent, 0); assertEquals(r.stamped.length, 0); assertEquals(r.retries, 1);
});
Deno.test("eligible recipient gets one token and one send through the actual handler", async () => {
  const r = await dispatchFixture([true]);
  assertEquals(r.checked, 3); assertEquals(r.sent, 1); assertEquals(r.minted.length, 1); assertEquals(r.stamped.length, 1);
});

Deno.test("revoked push installation is filtered before OAuth or reply token mint", async () => {
  const r=await dispatchFixture([true],[false]);
  assertEquals(r.sent,0); assertEquals(r.minted.length,0); assertEquals(r.deviceChecked,1); assertEquals(r.stamped.length,1);
});
Deno.test("push installation revoked during OAuth is rechecked before FCM", async () => {
  const r=await dispatchFixture([true],[true,false]);
  assertEquals(r.sent,0); assertEquals(r.deviceChecked,2);
});
Deno.test("push authority outage before scan or send fails closed without terminal loss", async () => {
  for(const states of [["error"],[true,"error"]] as Array<Array<boolean|"error">>) {
    const r=await dispatchFixture([true],states);
    assertEquals(r.sent,0); assertEquals(r.stamped.length,0);
    assert(r.status===503 || r.retries===1);
  }
});

Deno.test("the report lane ships the resolved copy and stays data-only", async () => {
  const r = await dispatchFixture([true]);
  assertEquals(r.sent, 1);
  const message = r.payloads[0]!;
  assertEquals("notification" in message, false);
  assertEquals(message.data.title, "@ana commented on your report");
  assertEquals(message.data.body, "Is this still lost?");
  assertEquals(message.data.url, "https://norfold.invalid/r/p1");
});

Deno.test("a failed actor lookup still sends the notification with the fallback copy", async () => {
  const r = await dispatchFixture([true], [true], { copyLookupFails: true });
  // The name lookup failing degrades the copy; it never loses the send.
  assertEquals(r.sent, 1);
  assertEquals(r.payloads[0]!.data.title, "Norfold");
  assertEquals(r.payloads[0]!.data.body, "New comment on your report");
});
