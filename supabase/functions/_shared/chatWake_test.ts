/**
 * Shared chat-wake delivery tests: device concurrency, failure isolation and the
 * OAuth access-token cache. Run with `deno test supabase/functions/_shared/`.
 *
 * Synthetic only: a throwaway RSA key generated here, an in-memory RPC fake and
 * a stubbed transport. No deployed credentials, no database, no network.
 */
// deno-lint-ignore no-import-prefix
import { assert, assertEquals } from "jsr:@std/assert@1.0.19";
import { type ChatClaim, type ChatWakeAdmin, drainChatWakes } from "./chatWake.ts";

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

// One throwaway key for every synthetic sender in this file; only the account
// name differs per test, so the module-level token cache can never leak a token
// from one test into another.
const signingKey = await crypto.subtle.generateKey(
  { name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
  true,
  ["sign", "verify"],
);
const signingPem = btoa(
  String.fromCharCode(...new Uint8Array(await crypto.subtle.exportKey("pkcs8", signingKey.privateKey))),
);
let senders = 0;
/** Token-endpoint path of the sender created last; `harness` adopts it. */
let currentTokenPath = "";

/** A sender identity nothing real can match, unique to one test. */
function syntheticSender(): string {
  senders += 1;
  currentTokenPath = `/token/${senders}`;
  return JSON.stringify({
    client_email: `wake-test-${senders}@example.invalid`,
    private_key: signingPem,
    token_uri: `https://oauth.example.invalid${currentTokenPath}`,
  });
}

interface FakeDevice {
  id: string;
  kind?: "CHAT_CONNECTED" | "CHAT_REQUEST";
  /** FCM's answer for this device's send. */
  answer?: "ok" | "throw" | "unregistered";
  /** The finish RPC refuses this device's disposition. */
  finishFails?: boolean;
  /** The eligibility read answers null: the wake is suppressed. */
  suppressed?: boolean;
}

interface HarnessOptions {
  /** How many sends must be in flight together before the transport answers. */
  fcmGate?: number;
  /** Reject every claim call after this many have answered. */
  claimFailureAfter?: number;
}

/** The chain a dead-token prune builds: `delete().eq().eq().eq()`. */
interface PruneChain {
  delete(): PruneChain;
  eq(column: string, value: unknown): PruneChain;
  then<TResult>(onfulfilled: (value: { error: null }) => TResult): Promise<TResult>;
}

function harness(devices: FakeDevice[], options: HarnessOptions = {}) {
  const claims: ChatClaim[] = devices.map((device, index) => ({
    wake_id: "wake-1",
    device_id: device.id,
    claim_token: `claim-${index + 1}`,
  }));
  const byId = new Map(devices.map((device) => [device.id, device]));
  // The sender this harness answers for. A delivery that never reads its token
  // prefetch must still settle it before returning, but the fence stays: an
  // exchange from an earlier test is never this test's exchange.
  const tokenPath = currentTokenPath;
  const stats = {
    claimCalls: 0,
    deliveryReads: 0,
    finishes: [] as Array<{ device: string; result: unknown; status: unknown; error: unknown }>,
    minted: [] as string[],
    sent: [] as string[],
    pruned: [] as Array<Record<string, unknown>>,
    oauth: 0,
    maxInFlight: 0,
  };
  // The only table this module ever touches: the dead-token prune after INVALID.
  const deletion: PruneChain = {
    delete() {
      return deletion;
    },
    eq(column: string, value: unknown) {
      stats.pruned.push({ [column]: value });
      return deletion;
    },
    then<TResult>(onfulfilled: (value: { error: null }) => TResult) {
      return Promise.resolve({ error: null }).then(onfulfilled);
    },
  };
  const delivery = (deviceId: string) => ({
    wakeId: "wake-1",
    recipientId: "recipient-1",
    conversationId: "conversation-1",
    kind: byId.get(deviceId)?.kind ?? "CHAT_CONNECTED",
    token: `device-token-${deviceId}`,
    sender: "Amina",
    preview: "On my way",
    messageId: "message-1",
  });
  const admin: ChatWakeAdmin = {
    rpc(name, args) {
      const call = (args ?? {}) as Record<string, unknown>;
      if (name === "findback_chat_external_wake_delivery") {
        stats.deliveryReads += 1;
        const device = byId.get(String(call.p_device_id));
        return Promise.resolve({ data: device?.suppressed ? null : delivery(String(call.p_device_id)), error: null });
      }
      if (name === "findback_chat_issue_reply_token") {
        stats.minted.push(String(call.p_device_id));
        return Promise.resolve({ data: true, error: null });
      }
      if (name === "findback_finish_chat_external_wake") {
        const device = byId.get(String(call.p_device_id));
        stats.finishes.push({
          device: String(call.p_device_id),
          result: call.p_result,
          status: call.p_status,
          error: call.p_error,
        });
        return Promise.resolve({ data: device?.finishFails !== true, error: null });
      }
      throw new Error(`Unexpected wake RPC ${name}`);
    },
    from(table: string) {
      if (table !== "device_tokens") throw new Error(`Unexpected wake table ${table}`);
      return deletion as unknown as ReturnType<ChatWakeAdmin["from"]>;
    },
  };
  const claimNext = (limit: number) => {
    stats.claimCalls += 1;
    if (options.claimFailureAfter !== undefined && stats.claimCalls > options.claimFailureAfter) {
      return Promise.reject(new Error("claim unavailable"));
    }
    return Promise.resolve(claims.splice(0, limit));
  };
  let inFlight = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const transportGate = options.fcmGate ?? 0;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(new Request(input, init).url);
    if (url.hostname === "oauth.example.invalid") {
      if (url.pathname !== tokenPath) throw new Error(`Stray wake exchange ${url.pathname}`);
      stats.oauth += 1;
      return Response.json({ access_token: "test-only-access", expires_in: 3600 });
    }
    if (url.hostname !== "fcm.googleapis.com") throw new Error(`Unexpected wake transport ${url.hostname}`);
    const body = JSON.parse(String(init?.body ?? "{}")) as { message?: { token?: string } };
    const deviceId = String(body.message?.token ?? "").replace("device-token-", "");
    stats.sent.push(deviceId);
    inFlight += 1;
    stats.maxInFlight = Math.max(stats.maxInFlight, inFlight);
    if (transportGate > 0 && inFlight >= transportGate) release();
    // A serial delivery waits out its own timeout here instead of bringing the
    // third send in alongside it, so the concurrency assertion cannot pass by
    // accident of timing.
    if (transportGate > 0) await Promise.race([gate, delay(250)]);
    inFlight -= 1;
    const device = byId.get(deviceId);
    if (device?.answer === "throw") throw new Error("fcm unreachable");
    if (device?.answer === "unregistered") {
      return Response.json({ error: { message: "Requested entity was not found." } }, { status: 404 });
    }
    return Response.json({ name: "test-message" });
  };
  return {
    admin,
    claimNext,
    stats,
    restore() {
      globalThis.fetch = originalFetch;
    },
  };
}

Deno.test("a recipient's devices are woken together, not one after another", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2" }, { id: "d3" }], { fcmGate: 3 });
  try {
    const result = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext);
    assertEquals(result, { claimed: 3, sent: 3, failed: 0 });
    assertEquals(wake.stats.maxInFlight, 3, "all three device sends were in flight at once");
    assertEquals(wake.stats.finishes.length, 3, "each device's disposition was written once");
    assertEquals(wake.stats.oauth, 1, "three devices of one message share one access token");
  } finally {
    wake.restore();
  }
});

Deno.test("one device's send failure never costs its siblings their wake", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2", answer: "throw" }, { id: "d3" }]);
  try {
    const result = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext);
    assertEquals(result, { claimed: 3, sent: 2, failed: 1 });
    const written = new Map(wake.stats.finishes.map((finish) => [finish.device, finish.result]));
    assertEquals(written.get("d1"), "SENT");
    assertEquals(written.get("d2"), "RETRY");
    assertEquals(written.get("d3"), "SENT");
    assertEquals(wake.stats.finishes.length, 3, "every device still recorded its own result");
  } finally {
    wake.restore();
  }
});

Deno.test("an unregistered device is pruned while its siblings are still sent", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2", answer: "unregistered" }]);
  try {
    const result = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext);
    assertEquals(result, { claimed: 2, sent: 1, failed: 1 });
    const written = new Map(wake.stats.finishes.map((finish) => [finish.device, finish.result]));
    assertEquals(written.get("d1"), "SENT");
    assertEquals(written.get("d2"), "INVALID");
    assertEquals(wake.stats.pruned.length, 3, "the dead row is located by id, owner and token");
  } finally {
    wake.restore();
  }
});

Deno.test("a suppressed wake sends nothing and still writes its disposition", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1", suppressed: true }]);
  try {
    const result = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext);
    assertEquals(result, { claimed: 1, sent: 0, failed: 0 });
    assertEquals(wake.stats.sent, []);
    assertEquals(wake.stats.finishes[0]?.result, "SUPPRESSED");
  } finally {
    wake.restore();
  }
});

Deno.test("a duplicate wake claims nothing and reports zero counts", async () => {
  const sender = syntheticSender();
  const wake = harness([]);
  try {
    const result = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext);
    assertEquals(result, { claimed: 0, sent: 0, failed: 0 });
    assertEquals(wake.stats.claimCalls, 1, "one empty claim ends the drain");
    assertEquals(wake.stats.sent, []);
    assertEquals(wake.stats.oauth, 0, "a wake with no device authenticates nothing");
  } finally {
    wake.restore();
  }
});

Deno.test("a second invocation reuses the access token instead of authenticating again", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2" }]);
  try {
    const first = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext, 1);
    const second = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext, 1);
    assertEquals(first, { claimed: 1, sent: 1, failed: 0 });
    assertEquals(second, { claimed: 1, sent: 1, failed: 0 });
    assertEquals(wake.stats.sent, ["d1", "d2"], "both invocations delivered");
    assertEquals(wake.stats.oauth, 1, "one exchange served both invocations");
  } finally {
    wake.restore();
  }
});

Deno.test("a cached token is exchanged again before it can expire", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2" }, { id: "d3" }]);
  const realNow = Date.now;
  let now = realNow();
  Date.now = () => now;
  try {
    await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext, 1);
    assertEquals(wake.stats.oauth, 1);
    // Still inside the hour, allowing for the renewal skew: reused.
    now += 3_500_000;
    await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext, 1);
    assertEquals(wake.stats.oauth, 1, "a live token is reused without asking Google");
    // Past the skew: renewed before Google's own expiry could bite a send.
    now += 100_000;
    await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext, 1);
    assertEquals(wake.stats.oauth, 2, "an expiring token is renewed");
    assertEquals(wake.stats.sent, ["d1", "d2", "d3"]);
  } finally {
    Date.now = realNow;
    wake.restore();
  }
});

Deno.test("a failed exchange is not cached, so the next wake authenticates again", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2" }]);
  const originalFetch = globalThis.fetch;
  let attempts = 0;
  try {
    // The first wake's token endpoint is down; the second one answers.
    globalThis.fetch = async (input, init) => {
      const url = new URL(new Request(input, init).url);
      if (url.hostname === "oauth.example.invalid") {
        attempts += 1;
        if (attempts === 1) return Response.json({ error: "invalid_grant" }, { status: 400 });
      }
      return await originalFetch(input, init);
    };
    const failed = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext, 1);
    const recovered = await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext, 1);
    assertEquals(failed, { claimed: 1, sent: 0, failed: 1 });
    assertEquals(recovered, { claimed: 1, sent: 1, failed: 0 });
    assertEquals(attempts, 2, "the failure was retried, never cached");
    assertEquals(wake.stats.finishes.map((finish) => finish.result), ["RETRY", "SENT"]);
    assertEquals(wake.stats.finishes[0]?.error, "oauth");
  } finally {
    globalThis.fetch = originalFetch;
    wake.restore();
  }
});

Deno.test("a claim failure still finishes the devices already claimed", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2" }], { claimFailureAfter: 1 });
  try {
    let thrown: unknown = null;
    try {
      await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext);
    } catch (error) {
      thrown = error;
    }
    assertEquals((thrown as Error | null)?.message, "claim unavailable");
    assertEquals(wake.stats.sent, ["d1"], "the device already claimed was still delivered");
    assertEquals(wake.stats.finishes.map((finish) => finish.result), ["SENT"]);
  } finally {
    wake.restore();
  }
});

Deno.test("a disposition that cannot be written fails the invocation after every device settles", async () => {
  const sender = syntheticSender();
  const wake = harness([{ id: "d1" }, { id: "d2", finishFails: true }]);
  try {
    let thrown: unknown = null;
    try {
      await drainChatWakes(wake.admin, "test-project", sender, wake.claimNext);
    } catch (error) {
      thrown = error;
    }
    assert(thrown instanceof Error, "a hard failure still reaches the caller");
    assertEquals(wake.stats.sent.sort(), ["d1", "d2"], "the sibling was still delivered");
    assertEquals(wake.stats.finishes.length, 2, "both devices attempted their finish write");
  } finally {
    wake.restore();
  }
});
