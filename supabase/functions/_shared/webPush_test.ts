/**
 * Browser wake payload tests: a connected conversation names its sender and
 * previews the message within bounds; a request names its sender, never previews
 * the message, and carries the accept/decline action when it can. The ids are
 * always present on both kinds. Run with `deno test supabase/functions/_shared/`.
 *
 * Pure only: `buildWebPushPayload` is a string builder. No network, no database.
 */
// deno-lint-ignore no-import-prefix
import { assertEquals } from "jsr:@std/assert@1.0.19";
import { buildWebPushPayload } from "./webPush.ts";

type PayloadRow = Parameters<typeof buildWebPushPayload>[0];

function parsed(row: PayloadRow): Record<string, unknown> {
  return JSON.parse(buildWebPushPayload(row)) as Record<string, unknown>;
}

function connected(sender: string | null, preview: string | null): PayloadRow {
  return {
    wake_id: "wake-1",
    conversation_id: "conversation-1",
    kind: "CHAT_CONNECTED",
    sender,
    preview,
  };
}

function request(overrides: Partial<PayloadRow> = {}): PayloadRow {
  return {
    wake_id: "wake-1",
    conversation_id: "conversation-1",
    kind: "CHAT_REQUEST",
    sender: "Amina",
    preview: null,
    epoch: "e".repeat(64),
    requestActionToken: "t".repeat(43),
    actionUrl: "https://project.supabase.co/functions/v1/chat-reply",
    ...overrides,
  };
}

Deno.test("a connected wake names its sender and previews the message", () => {
  assertEquals(parsed(connected("Amina", "On my way")), {
    type: "CHAT_CONNECTED",
    conversationId: "conversation-1",
    notificationId: "wake-1",
    sender: "Amina",
    preview: "On my way",
  });
});

Deno.test("a connected wake trims surrounding whitespace", () => {
  const payload = parsed(connected("  Amina  ", "  On my way  "));
  assertEquals(payload.sender, "Amina");
  assertEquals(payload.preview, "On my way");
});

Deno.test("a connected wake keeps values exactly at the bound", () => {
  const sender = "s".repeat(64);
  const preview = "p".repeat(200);
  const payload = parsed(connected(sender, preview));
  assertEquals(payload.sender, sender);
  assertEquals(payload.preview, preview);
});

Deno.test("a connected wake drops blank, oversized and multi-line values", () => {
  const cases: Array<[string, string]> = [
    ["   ", "\n"],
    ["s".repeat(65), "p".repeat(201)],
    ["Amina\nAdmin", "line one\r\nline two"],
  ];
  for (const [sender, preview] of cases) {
    const payload = parsed(connected(sender, preview));
    assertEquals("sender" in payload, false, `sender ${JSON.stringify(sender)} was dropped`);
    assertEquals("preview" in payload, false, `preview ${JSON.stringify(preview)} was dropped`);
  }
});

Deno.test("a connected wake omits missing or non-string values, never a literal null", () => {
  const missing = parsed(connected(null, null));
  assertEquals("sender" in missing, false);
  assertEquals("preview" in missing, false);

  const wrongType = parsed({
    wake_id: "wake-1",
    conversation_id: "conversation-1",
    kind: "CHAT_CONNECTED",
    sender: 42,
    preview: { text: "x" },
  } as unknown as PayloadRow);
  assertEquals("sender" in wrongType, false);
  assertEquals("preview" in wrongType, false);
  assertEquals(JSON.stringify(wrongType).includes("null"), false);
});

Deno.test("a request names its sender, carries the action and never previews the message", () => {
  const payload = parsed(request());
  assertEquals(payload, {
    type: "CHAT_REQUEST",
    conversationId: "conversation-1",
    notificationId: "wake-1",
    sender: "Amina",
    requestActionToken: "t".repeat(43),
    expectedEpoch: "e".repeat(64),
    actionUrl: "https://project.supabase.co/functions/v1/chat-reply",
  });
  // The request is the message: its text is withheld until acceptance.
  assertEquals("preview" in payload, false);
});

Deno.test("a request with no token still names its sender and is still sent", () => {
  const payload = parsed(request({ requestActionToken: null }));
  assertEquals(payload.sender, "Amina");
  assertEquals("requestActionToken" in payload, false);
  // A partial action (token or epoch alone) is not offered.
  assertEquals("expectedEpoch" in payload, false);
  assertEquals("preview" in payload, false);
});

Deno.test("a request drops a blank, oversized or multi-line token, epoch or URL", () => {
  const wrongType = parsed(request({
    requestActionToken: 7 as unknown as string,
    epoch: { v: "e" } as unknown as string,
    actionUrl: ["u"] as unknown as string,
  }));
  assertEquals("requestActionToken" in wrongType, false);
  assertEquals("expectedEpoch" in wrongType, false);
  assertEquals("actionUrl" in wrongType, false);

  const tooLong = parsed(request({
    requestActionToken: "t".repeat(65),
    epoch: "e".repeat(129),
    actionUrl: `https://project.supabase.co/${"a".repeat(2048)}/chat-reply`,
  }));
  assertEquals("requestActionToken" in tooLong, false);
  assertEquals("expectedEpoch" in tooLong, false);
  assertEquals("actionUrl" in tooLong, false);

  const multiLine = parsed(request({ requestActionToken: "a\nb" }));
  assertEquals("requestActionToken" in multiLine, false);
});

Deno.test("the ids are always present and unchanged on both kinds", () => {
  for (const kind of ["CHAT_CONNECTED", "CHAT_REQUEST"]) {
    const payload = parsed({
      wake_id: "wake-1",
      conversation_id: "conversation-1",
      kind,
      sender: null,
      preview: null,
    });
    assertEquals(payload.type, kind);
    assertEquals(payload.conversationId, "conversation-1");
    assertEquals(payload.notificationId, "wake-1");
  }
});
