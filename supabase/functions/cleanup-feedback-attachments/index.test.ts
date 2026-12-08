import { assertEquals } from "jsr:@std/assert";
import {
  createFeedbackCleanupEndpoint, handleCleanup, handleCleanupRequest, sweepBatch,
  type ClaimRow, type CleanupClients,
} from "./index.ts";

const env = { serviceRoleKey: "synthetic-service", cronSecret: "synthetic-cron" };

function claimRow(key: string): ClaimRow {
  const file = key.split("/").pop() ?? "object.jpg";
  return { attachment_id: file.replace(/\.[a-z]+$/, ""), object_key: key, reason: "ABANDONED" };
}

function fixture() {
  let claims = 0;
  const done: string[] = [];
  const clients: CleanupClients = {
    queue: {
      claim: async () => { claims++; return { rows: [claimRow("synthetic/object.jpg")], error: null }; },
      done: async (_id, key) => { done.push(key); return { error: null }; },
    },
    storage: { from: () => ({ remove: async () => ({ error: null }) }) },
  };
  return { clients, claims: () => claims, done };
}

const request = (body: string, authorized = true) => new Request("https://test.invalid/cleanup", {
  method: "POST", body,
  headers: { "content-type": "application/json", ...authorized ? { "x-cleanup-secret": env.cronSecret } : {} },
});

Deno.test("HTTP max_batches limits the actual number of claimed batches", async () => {
  const f = fixture();
  const response = await handleCleanupRequest(request('{"max_batches":2}'), f.clients, env);
  assertEquals(response.status, 200);
  assertEquals(f.claims(), 2);
  assertEquals((await response.json()).batches, 2);
});

Deno.test("invalid batch controls never start a sweep", async () => {
  for (const value of [0, 11, -1, 1.5, "2", null]) {
    const f = fixture();
    const response = await handleCleanupRequest(request(JSON.stringify({ max_batches: value })), f.clients, env);
    assertEquals(response.status, 400);
    assertEquals(f.claims(), 0);
  }
});

Deno.test("unauthorized malformed request cannot reach storage or queue", async () => {
  const f = fixture();
  const response = await handleCleanupRequest(request("invalid-json", false), f.clients, env);
  assertEquals(response.status, 401);
  assertEquals(f.claims(), 0);
});

Deno.test("complete is false when a key could not be removed", async () => {
  const clients: CleanupClients = {
    queue: {
      claim: async () => ({ rows: [claimRow("synthetic/a.jpg"), claimRow("synthetic/b.jpg")], error: null }),
      done: async () => ({ error: null }),
    },
    storage: {
      from: () => ({
        remove: async (paths) => paths[0] === "synthetic/a.jpg"
          ? { error: { message: "synthetic failure" } }
          : { error: null },
      }),
    },
  };
  const res = await handleCleanup(clients, `Bearer ${env.serviceRoleKey}`, null, env, { maxBatches: 1 });
  assertEquals(res.status, 200);
  assertEquals(res.body.failedKeys, ["synthetic/a.jpg"]);
  assertEquals(res.body.removed, 1);
  // A sweep that left a key behind is not a completed sweep, even at status 200.
  assertEquals(res.body.complete, false);
});

Deno.test("complete requires the queue to drain and every removal to be acked", async () => {
  const remaining = ["synthetic/a.jpg", "synthetic/b.jpg"];
  let acked = 0;
  const clients: CleanupClients = {
    queue: {
      claim: async () => {
        const key = remaining.shift();
        return { rows: key ? [claimRow(key)] : [], error: null };
      },
      done: async () => { acked += 1; return { error: null }; },
    },
    storage: { from: () => ({ remove: async () => ({ error: null }) }) },
  };
  const drained = await handleCleanup(clients, `Bearer ${env.serviceRoleKey}`, null, env, { maxBatches: 5 });
  assertEquals(drained.body.batches, 2);
  assertEquals(acked, 2);
  assertEquals(drained.body.complete, true);
});

Deno.test("a failed acknowledgement keeps the key out of the removed count", async () => {
  const clients: CleanupClients = {
    queue: {
      claim: async () => ({ rows: [claimRow("synthetic/a.jpg")], error: null }),
      done: async () => ({ error: { message: "synthetic ack failure" } }),
    },
    storage: { from: () => ({ remove: async () => ({ error: null }) }) },
  };
  const res = await handleCleanup(clients, `Bearer ${env.serviceRoleKey}`, null, env, { maxBatches: 1 });
  assertEquals(res.body.acked, 0);
  assertEquals(res.body.failedKeys, ["synthetic/a.jpg"]);
  assertEquals(res.body.complete, false);
});

Deno.test("complete is false when the batch budget ends before the queue drains", async () => {
  let claimed = 0;
  const clients: CleanupClients = {
    queue: {
      claim: async () => { claimed += 1; return { rows: [claimRow(`synthetic/${claimed}.jpg`)], error: null }; },
      done: async () => ({ error: null }),
    },
    storage: { from: () => ({ remove: async () => ({ error: null }) }) },
  };
  const res = await handleCleanup(clients, `Bearer ${env.serviceRoleKey}`, null, env, { maxBatches: 2 });
  assertEquals(res.status, 200);
  assertEquals(res.body.batches, 2);
  assertEquals(res.body.complete, false);
});

Deno.test("the time budget stops claiming and leaves unfinished keys leased, never acked", async () => {
  let clock = 0;
  const acked: string[] = [];
  const keys = ["synthetic/1.jpg", "synthetic/2.jpg", "synthetic/3.jpg", "synthetic/4.jpg", "synthetic/5.jpg"];
  const clients: CleanupClients = {
    queue: {
      // A backlog that is always full: only the budget can end this sweep.
      claim: async () => ({ rows: keys.map(claimRow), error: null }),
      done: async (_id, key) => {
        acked.push(key);
        return { error: null };
      },
    },
    storage: {
      from: () => ({
        remove: async () => {
          clock += 20_000;
          return { error: null };
        },
      }),
    },
  };
  const res = await handleCleanup(clients, `Bearer ${env.serviceRoleKey}`, null, env, {
    maxBatches: 3,
    budgetMs: 45_000,
    now: () => clock,
  });
  assertEquals(res.status, 200);
  assertEquals(res.body.stopped, "time-budget");
  assertEquals(res.body.claimed, 5);
  assertEquals(res.body.removed, 3);
  // The two rows the budget did not reach stay leased for the next run.
  assertEquals(res.body.unattempted, 2);
  assertEquals(acked, ["synthetic/1.jpg", "synthetic/2.jpg", "synthetic/3.jpg"]);
  assertEquals(res.body.complete, false);
});

Deno.test("a removal that outlives its slice is reported failed and never acknowledged", async () => {
  const acked: string[] = [];
  const clients: CleanupClients = {
    queue: {
      claim: async () => ({ rows: [claimRow("synthetic/slow.jpg")], error: null }),
      done: async (_id, key) => {
        acked.push(key);
        return { error: null };
      },
    },
    storage: {
      from: () => ({
        remove: () => new Promise<{ error: { message: string } | null }>(() => undefined),
      }),
    },
  };
  const batch = await sweepBatch(clients, 10, {
    perObjectTimeoutMs: 5,
    deadline: Number.POSITIVE_INFINITY,
    now: () => 0,
  });
  assertEquals(batch.claimed, 1);
  assertEquals(batch.removed, []);
  assertEquals(batch.failed, ["synthetic/slow.jpg"]);
  assertEquals(acked, []);
});

Deno.test("production SDK boundary authenticates secret key and honors max_batches", async () => {
  const config = {
    url: "https://project.example.invalid",
    secretKeys: { default: ["sb", "secret", "synthetic_fixture"].join("_") },
    publishableKeys: { default: "sb_publishable_synthetic_fixture" },
  };
  let claims = 0;
  const transport: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    if (path.endsWith("/norfold_claim_feedback_cleanup")) {
      claims++;
      return Response.json([{ attachment_id: "synthetic-id", object_key: "synthetic/object.jpg", reason: "ABANDONED" }]);
    }
    if (path.endsWith("/norfold_feedback_cleanup_done")) return Response.json(null);
    if (req.method === "DELETE") return Response.json([{ name: "synthetic/object.jpg" }]);
    throw new Error("Unexpected operation");
  };
  const endpoint = createFeedbackCleanupEndpoint(config, transport);
  const unauthorized = await endpoint(new Request("https://test.invalid/cleanup", { method: "POST", body: "{}" }));
  assertEquals(unauthorized.status, 401);
  assertEquals(claims, 0);
  const response = await endpoint(new Request("https://test.invalid/cleanup", {
    method: "POST",
    headers: { apikey: config.secretKeys.default, "content-type": "application/json" },
    body: '{"max_batches":2}',
  }));
  assertEquals(response.status, 200);
  assertEquals(claims, 2);
  assertEquals((await response.json()).batches, 2);
});
