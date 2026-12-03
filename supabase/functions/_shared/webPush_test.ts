/**
 * Browser wake payload tests: a connected conversation names its sender and
 * previews the message within bounds, a request never carries either, and the
 * ids are always present. Run with `deno test supabase/functions/_shared/`.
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

Deno.test("a request never emits sender or preview even when the row carries them", () => {
  const payload = parsed({
    wake_id: "wake-1",
    conversation_id: "conversation-1",
    kind: "CHAT_REQUEST",
    sender: "Amina",
    preview: "On my way",
  });
  assertEquals(payload, {
    type: "CHAT_REQUEST",
    conversationId: "conversation-1",
    notificationId: "wake-1",
  });
  assertEquals("sender" in payload, false);
  assertEquals("preview" in payload, false);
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
