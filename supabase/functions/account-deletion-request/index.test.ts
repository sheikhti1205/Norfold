/**
 * account-deletion-request unit tests.
 *
 * Run with `deno test supabase/functions/account-deletion-request/`.
 * Pure request handling: the store is a fake, so no network, no database and
 * no secrets are involved.
 *
 * The point of most cases is what the caller CANNOT learn: every well-formed
 * request gets one fixed 202 body, and the only write is asked to file the
 * request. A fake store that records calls also proves the endpoint never
 * receives an account lookup seam it could use.
 */
import { assert, assertEquals } from "jsr:@std/assert";
import {
  deletionRequestSource,
  handleDeletionRequest,
  MAX_BODY_BYTES,
  MAX_REASON_LENGTH,
  normalizeDeletionRequestEmail,
  normalizeDeletionRequestReason,
  RETRY_AFTER_SECONDS,
  type DeletionRequestAdmission,
  type DeletionRequestReceipt,
  type DeletionRequestStore,
} from "./index.ts";

interface RecordedRequest {
  email: string;
  reason: string | null;
}

function fakeStore(
  receipt: DeletionRequestReceipt = { error: null },
  admission: DeletionRequestAdmission = { data: "ADMITTED", error: null },
): { store: DeletionRequestStore; calls: RecordedRequest[]; sources: string[] } {
  const calls: RecordedRequest[] = [];
  const sources: string[] = [];
  return {
    calls,
    sources,
    store: {
      admit: (source) => {
        sources.push(source);
        return Promise.resolve(admission);
      },
      file: (email, reason) => {
        calls.push({ email, reason });
        return Promise.resolve(receipt);
      },
    },
  };
}

function endpoint(): string {
  return "https://example.test/functions/v1/account-deletion-request";
}

function jsonRequest(body: unknown): Request {
  return new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function bodyOf(response: Response): Promise<unknown> {
  return await response.json();
}

Deno.test("answers a browser preflight with the shared CORS contract", async () => {
  const { store } = fakeStore();
  const response = await handleDeletionRequest(new Request(endpoint(), {
    method: "OPTIONS",
    headers: {
      origin: "https://findbackapp.social",
      "access-control-request-method": "POST",
      "access-control-request-headers": "content-type,apikey",
    },
  }), store);

  assertEquals(response.status, 204);
  assertEquals(response.headers.get("access-control-allow-origin"), "*");
  const allowed = (response.headers.get("access-control-allow-headers") ?? "").toLowerCase();
  assert(allowed.includes("content-type"));
  assert(allowed.includes("apikey"));
  assertEquals(response.headers.get("cache-control"), "no-store");
});

Deno.test("refuses a method other than POST", async () => {
  const { store, calls } = fakeStore();
  const response = await handleDeletionRequest(new Request(endpoint(), { method: "GET" }), store);
  assertEquals(response.status, 405);
  assertEquals(await bodyOf(response), { error: "method not allowed" });
  assertEquals(calls.length, 0);
});

Deno.test("requires a JSON content type", async () => {
  const { store, calls } = fakeStore();
  const response = await handleDeletionRequest(new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "text/plain" },
    body: "email=a@example.com",
  }), store);
  assertEquals(response.status, 415);
  assertEquals(calls.length, 0);
});

Deno.test("refuses malformed JSON and a non-object body", async () => {
  const { store, calls } = fakeStore();
  for (const raw of ["{", "[]", "null", '"a@example.com"']) {
    const response = await handleDeletionRequest(new Request(endpoint(), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: raw,
    }), store);
    assertEquals(response.status, raw === "{" ? 400 : 422);
  }
  assertEquals(calls.length, 0);
});

Deno.test("refuses an oversized body before parsing it", async () => {
  const { store, calls } = fakeStore();
  const response = await handleDeletionRequest(new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "x".repeat(MAX_BODY_BYTES + 1),
  }), store);
  assertEquals(response.status, 413);
  assertEquals(calls.length, 0);
});

Deno.test("stops a chunked over-limit upload early and cancels the stream", async () => {
  const { store, calls } = fakeStore();
  let pulls = 0;
  let cancelled = false;
  // No content-length: the size is only knowable from the bytes themselves.
  // Each pull would be 1 KiB, so reaching 8 MiB would take 8192 pulls. The
  // endpoint must stop after the first chunk past the cap.
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulls += 1;
      if (pulls > 8192) {
        controller.close();
        return;
      }
      controller.enqueue(new Uint8Array(1024).fill(0x78));
    },
    cancel() {
      cancelled = true;
    },
  });
  const response = await handleDeletionRequest(new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" }), store);

  assertEquals(response.status, 413);
  assertEquals(await bodyOf(response), { error: "request too large" });
  // Stopped at the cap, not after buffering the whole upload.
  assert(pulls <= 10, `expected an early stop, saw ${pulls} pulls`);
  assert(cancelled, "the body stream must be cancelled, not drained");
  assertEquals(calls.length, 0);
});

Deno.test("answers a stalled body with 408 instead of holding the worker", async () => {
  const { store, calls } = fakeStore();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array(8).fill(0x20));
      // Never closes: the caller opened an upload and walked away.
    },
  });
  const started = Date.now();
  const response = await handleDeletionRequest(new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: stream,
    duplex: "half",
  } as RequestInit & { duplex: "half" }), store, { bodyDeadlineMs: 25 });

  assertEquals(response.status, 408);
  assertEquals(await bodyOf(response), { error: "invalid request" });
  assert(Date.now() - started < 2000, "the deadline must end the read promptly");
  assertEquals(calls.length, 0);
});

Deno.test("accepts a valid request that fills the body exactly to the cap", async () => {
  const { store, calls } = fakeStore();
  const json = JSON.stringify({ email: "person@example.com", reason: "please delete" });
  // JSON tolerates trailing whitespace, so padding to the cap is still valid.
  const padded = json + " ".repeat(MAX_BODY_BYTES - json.length);
  assertEquals(padded.length, MAX_BODY_BYTES);

  const response = await handleDeletionRequest(new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: padded,
  }), store);

  assertEquals(response.status, 202);
  assertEquals(calls, [{ email: "person@example.com", reason: "please delete" }]);
});

Deno.test("refuses a body that is not valid UTF-8", async () => {
  const { store, calls } = fakeStore();
  const response = await handleDeletionRequest(new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: new Uint8Array([0xff, 0xfe, 0x7b, 0x7d]),
  }), store);
  assertEquals(response.status, 400);
  assertEquals(await bodyOf(response), { error: "invalid request" });
  assertEquals(calls.length, 0);
});

Deno.test("refuses a missing, non-string or malformed email", async () => {
  const { store, calls } = fakeStore();
  for (const payload of [
    {},
    { email: null },
    { email: 42 },
    { email: "not an email" },
    { email: "a@b" },
    { email: "two@@example.com" },
    { email: `${"a".repeat(250)}@example.com` },
    { email: "a\u0000b@example.com" },
  ]) {
    const response = await handleDeletionRequest(jsonRequest(payload), store);
    assertEquals(response.status, 422);
    assertEquals(await bodyOf(response), { error: "invalid request" });
  }
  assertEquals(calls.length, 0);
});

Deno.test("refuses an unusable optional reason", async () => {
  const { store, calls } = fakeStore();
  for (const reason of [42, "x".repeat(MAX_REASON_LENGTH + 1), "bad\u0007reason", "bad\u007freason"]) {
    const response = await handleDeletionRequest(
      jsonRequest({ email: "person@example.com", reason }),
      store,
    );
    assertEquals(response.status, 422);
  }
  assertEquals(calls.length, 0);
});

Deno.test("accepts tab, LF and CR in a reason", async () => {
  // The rejected set is C0 minus tab/LF/CR plus DEL: a multi-line reason is
  // still a valid reason, and the text reaches the store unchanged.
  const { store, calls } = fakeStore();
  const reason = "Line one\tTabbed\nLine two\rEnd";
  const response = await handleDeletionRequest(
    jsonRequest({ email: "person@example.com", reason }),
    store,
  );

  assertEquals(response.status, 202);
  assertEquals(calls, [{ email: "person@example.com", reason }]);
});

Deno.test("normalises the address and reason before the single write", async () => {
  const { store, calls } = fakeStore();
  const response = await handleDeletionRequest(
    jsonRequest({ email: "  PERSON@Example.COM  ", reason: "  No longer needed  " }),
    store,
  );

  assertEquals(response.status, 202);
  assertEquals(await bodyOf(response), { ok: true });
  assertEquals(calls, [{ email: "person@example.com", reason: "No longer needed" }]);
});

Deno.test("treats an absent or empty reason as null", async () => {
  const { store, calls } = fakeStore();
  await handleDeletionRequest(jsonRequest({ email: "person@example.com" }), store);
  await handleDeletionRequest(jsonRequest({ email: "person@example.com", reason: "   " }), store);
  assertEquals(calls, [
    { email: "person@example.com", reason: null },
    { email: "person@example.com", reason: null },
  ]);
});

Deno.test("returns the identical response for a known-looking and an unknown-looking address", async () => {
  // The endpoint has no account-lookup seam at all. These two calls differ only
  // in the input string; their observable responses must be byte-identical.
  const { store, calls } = fakeStore();
  const first = await handleDeletionRequest(jsonRequest({ email: "member@example.com" }), store);
  const second = await handleDeletionRequest(jsonRequest({ email: "nobody@example.com" }), store);

  assertEquals(first.status, second.status);
  assertEquals(await bodyOf(first), await bodyOf(second));
  assertEquals(first.headers.get("cache-control"), second.headers.get("cache-control"));
  assertEquals(first.headers.get("x-content-type-options"), "nosniff");
  assertEquals(calls.map((call) => call.email), ["member@example.com", "nobody@example.com"]);
});

Deno.test("does not leak a provider error to the requester", async () => {
  const { store } = fakeStore({ error: { message: "duplicate key value violates unique constraint" } });
  const response = await handleDeletionRequest(jsonRequest({ email: "person@example.com" }), store);
  assertEquals(response.status, 503);
  const text = JSON.stringify(await bodyOf(response));
  assertEquals(text, JSON.stringify({ error: "request unavailable" }));
  assert(!text.includes("duplicate"));
});

Deno.test("a thrown store failure is the same generic 503", async () => {
  const store: DeletionRequestStore = {
    admit: () => Promise.resolve({ data: "ADMITTED", error: null }),
    file: () => {
      throw new Error("network down");
    },
  };
  const response = await handleDeletionRequest(jsonRequest({ email: "person@example.com" }), store);
  assertEquals(response.status, 503);
  assertEquals(await bodyOf(response), { error: "request unavailable" });
});

Deno.test("refuses an over-limit request with 429 and files nothing", async () => {
  for (const status of ["SOURCE_LIMIT", "GLOBAL_LIMIT"]) {
    const { store, calls } = fakeStore({ error: null }, { data: status, error: null });
    const response = await handleDeletionRequest(jsonRequest({ email: "person@example.com" }), store);
    assertEquals(response.status, 429);
    assertEquals(await bodyOf(response), { error: "rate limited" });
    assertEquals(response.headers.get("retry-after"), String(RETRY_AFTER_SECONDS));
    assertEquals(calls.length, 0);
  }
});

Deno.test("an unreadable admission status fails closed as 503", async () => {
  const { store, calls } = fakeStore({ error: null }, { data: null, error: null });
  const response = await handleDeletionRequest(jsonRequest({ email: "person@example.com" }), store);
  assertEquals(response.status, 503);
  assertEquals(await bodyOf(response), { error: "request unavailable" });
  assertEquals(calls.length, 0);
});

Deno.test("a failed admission call is the same generic 503, before any write", async () => {
  const store: DeletionRequestStore = {
    admit: () => Promise.resolve({ data: null, error: { message: "connection reset" } }),
    file: () => {
      throw new Error("must not be called");
    },
  };
  const response = await handleDeletionRequest(jsonRequest({ email: "person@example.com" }), store);
  assertEquals(response.status, 503);
  assertEquals(await bodyOf(response), { error: "request unavailable" });
});

Deno.test("admits against the first forwarded address and nothing else", async () => {
  const { store, calls, sources } = fakeStore();
  await handleDeletionRequest(new Request(endpoint(), {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-forwarded-for": "203.0.113.9, 10.0.0.1",
    },
    body: JSON.stringify({ email: "person@example.com" }),
  }), store);

  assertEquals(sources, ["203.0.113.9"]);
  assertEquals(calls.length, 1);

  const direct = new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json", "x-real-ip": "198.51.100.4" },
    body: JSON.stringify({ email: "person@example.com" }),
  });
  assertEquals(deletionRequestSource(direct), "198.51.100.4");

  const odd = new Request(endpoint(), {
    method: "POST",
    headers: { "content-type": "application/json", "x-forwarded-for": "not-an-ip" },
    body: JSON.stringify({ email: "person@example.com" }),
  });
  assertEquals(deletionRequestSource(odd), "");

  const missing = new Request(endpoint(), { method: "POST" });
  assertEquals(deletionRequestSource(missing), "");
});

Deno.test("normalisers are strict about shape and bounds", () => {
  assertEquals(normalizeDeletionRequestEmail("  A@B.CO  "), "a@b.co");
  assertEquals(normalizeDeletionRequestEmail("a@b"), null);
  assertEquals(normalizeDeletionRequestEmail(7), null);
  assertEquals(normalizeDeletionRequestReason(undefined), { ok: true, reason: null });
  assertEquals(normalizeDeletionRequestReason("  hello  "), { ok: true, reason: "hello" });
  assertEquals(normalizeDeletionRequestReason("x".repeat(MAX_REASON_LENGTH + 1)).ok, false);
});
