/**
 * staff-delete-account unit tests. Run with
 * `deno test supabase/functions/staff-delete-account/`.
 *
 * Pure orchestration only: a fake store records the call order, so the tests
 * prove which destructive step follows which database receipt. No network, no
 * secrets, no real account.
 */
import { assert, assertEquals } from "jsr:@std/assert";
import {
  ACCOUNT_DELETION_INCOMPLETE_CODE,
  createStaffDeleteHandler,
  handleStaffPurge,
  isUserNotFound,
  LAST_ADMIN_DELETION_CODE,
  LAST_ADMIN_DELETION_REFUSAL,
  normalizeRequestId,
  parseRequestId,
  SELF_PURGE_REFUSAL,
  SELF_PURGE_REFUSED_CODE,
  STAFF_PURGE_PENDING_CODE,
  validatePurgeReceipt,
  type PurgeProgress,
  type PurgeStorageWrite,
  type RpcResult,
  type StaffAuthGate,
  type StaffPurgeStore,
} from "./index.ts";

const REQUEST_ID = "11111111-2222-3333-4444-555555555555";
const UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

interface FakeOptions {
  begin?: RpcResult;
  finish?: RpcResult;
  /** The finish RPC throws instead of returning an error object. */
  finishThrows?: boolean;
  sweepRemoved?: number;
  sweepError?: { message: string; storageRemoved?: number };
  profileError?: string;
  authError?: string;
  progressError?: string;
  /** The service lane refuses to open the sweep receipt. */
  openError?: string;
  /** Its error code; PGRST202 models a backend that predates the function. */
  openErrorCode?: string;
  /** The service lane refuses to settle the count. */
  recordError?: string;
  /** Reported by the receipt read; defaults to the fake's own marker. */
  uncertain?: boolean;
  /** The receipt read fails; the code decides whether the backend has it. */
  receiptError?: string;
  receiptErrorCode?: string;
}

/** The full receipt shape the begin RPC returns, before any stage has run. */
function receipt(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    uid: UID,
    status: "admitted",
    storage_removed: 0,
    profile_deleted: false,
    auth_deleted: false,
    ...overrides,
  };
}

function fakeStore(options: FakeOptions = {}): { store: StaffPurgeStore; calls: string[] } {
  const calls: string[] = [];
  const begun = options.begin ?? { data: receipt(), error: null };
  const begunData =
    begun.data && typeof begun.data === "object" && !Array.isArray(begun.data)
      ? (begun.data as Record<string, unknown>)
      : {};
  let recorded =
    typeof begunData.storage_removed === "number" ? begunData.storage_removed : 0;
  let uncertain = options.uncertain === true;
  // One invocation or two against this store: a sweep consumes the objects it
  // reports, and a refused settle is refused once, so a retry models the real
  // "empty prefix" second pass instead of replaying the same failure.
  let pendingSweep = options.sweepRemoved ?? 0;
  let settleFailures = options.recordError ? 1 : 0;
  return {
    calls,
    store: {
      async begin(requestId: string) {
        calls.push(`begin:${requestId}`);
        return begun;
      },
      async recordProgress(requestId: string, progress: PurgeProgress) {
        const storage = progress.storageRemoved ?? 0;
        calls.push(
          `progress:${requestId}:${storage}:${progress.profileDeleted === true}:${progress.authDeleted === true}`,
        );
        if (options.progressError) {
          return { data: null, error: { message: options.progressError } };
        }
        recorded = Math.max(recorded, storage);
        return { data: null, error: null };
      },
      async recordStorage(requestId: string, uid: string, write: PurgeStorageWrite) {
        calls.push(`storage:${requestId}:${uid}:${write.phase}:${write.storageRemoved}`);
        if (write.phase === "start" && options.openError) {
          return { data: null, error: { code: options.openErrorCode, message: options.openError } };
        }
        if (write.phase === "settle" && settleFailures > 0) {
          settleFailures -= 1;
          return { data: null, error: { message: options.recordError ?? "settle refused" } };
        }
        if (write.phase === "start") return { data: null, error: null };
        if (write.phase === "uncertain") uncertain = true;
        recorded = Math.max(recorded, write.storageRemoved);
        return { data: null, error: null };
      },
      async receipt(requestId: string) {
        calls.push(`receipt:${requestId}`);
        if (options.receiptError) {
          return { data: null, error: { code: options.receiptErrorCode, message: options.receiptError } };
        }
        return {
          data: {
            status: "IN_PROGRESS",
            uid: UID,
            storage_removed: recorded,
            storage_uncertain: uncertain,
            profile_deleted: false,
            auth_deleted: false,
            finished_at: null,
          },
          error: null,
        };
      },
      async finish(requestId: string, storageRemoved: number) {
        calls.push(`finish:${requestId}:${storageRemoved}`);
        if (options.finishThrows) throw new Error("finish transport closed");
        return (
          options.finish ?? {
            data: {
              status: "completed",
              uid: UID,
              storage_removed: recorded + storageRemoved,
              profile_deleted: true,
              auth_deleted: true,
            },
            error: null,
          }
        );
      },
      async sweep(uid: string) {
        calls.push(`sweep:${uid}`);
        if (options.sweepError) {
          throw Object.assign(new Error(options.sweepError.message), {
            storageRemoved: options.sweepError.storageRemoved ?? 0,
          });
        }
        // The first pass deletes what the fixture carries; a retry finds the
        // prefixes empty and counts zero.
        const removed = pendingSweep;
        pendingSweep = 0;
        return { storageRemoved: removed };
      },
      async deleteProfile(uid: string) {
        calls.push(`profile:${uid}`);
        if (options.profileError) throw new Error(options.profileError);
      },
      async deleteAuthUser(uid: string) {
        calls.push(`auth:${uid}`);
        if (options.authError) throw new Error(options.authError);
      },
    },
  };
}

Deno.test("a full purge opens the sweep receipt, settles it, and reports it", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 3 });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(result.body, {
    request_id: REQUEST_ID,
    uid: UID,
    status: "completed",
    storageRemoved: 3,
    storageUncertain: false,
    profileDeleted: true,
    authDeleted: true,
  });
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `storage:${REQUEST_ID}:${UID}:start:0`,
    `sweep:${UID}`,
    `storage:${REQUEST_ID}:${UID}:settle:3`,
    `profile:${UID}`,
    `progress:${REQUEST_ID}:0:true:false`,
    `auth:${UID}`,
    `progress:${REQUEST_ID}:0:false:true`,
    `finish:${REQUEST_ID}:0`,
    `receipt:${REQUEST_ID}`,
  ]);
});

Deno.test("the last-admin refusal is a 409 and nothing is swept", async () => {
  const { store, calls } = fakeStore({
    begin: {
      data: null,
      error: {
        code: "42501",
        details: LAST_ADMIN_DELETION_CODE,
        message: LAST_ADMIN_DELETION_REFUSAL,
      },
    },
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 409);
  assertEquals(result.body.error, LAST_ADMIN_DELETION_REFUSAL);
  assertEquals(result.body.code, LAST_ADMIN_DELETION_CODE);
  assertEquals(calls, [`begin:${REQUEST_ID}`]);
});

Deno.test("a 42501 without the last-admin detail is a 403, never a purge", async () => {
  const { store, calls } = fakeStore({
    begin: { data: null, error: { code: "42501", message: "not authorised" } },
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 403);
  assertEquals(result.body.code, "NOT_AUTHORISED");
  assertEquals(calls, [`begin:${REQUEST_ID}`]);
});

Deno.test("a staff member cannot purge their own account", async () => {
  const { store, calls } = fakeStore({
    begin: { data: null, error: { code: "42501", message: SELF_PURGE_REFUSAL } },
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 409);
  assertEquals(result.body.code, SELF_PURGE_REFUSED_CODE);
  assertEquals(result.body.error, SELF_PURGE_REFUSAL);
  assertEquals(calls, [`begin:${REQUEST_ID}`]);
});

Deno.test("an unreadable admission receipt fails closed before storage", async () => {
  for (const data of [
    null,
    {},
    { uid: UID },
    { uid: UID, status: "weird" },
    { uid: "not-a-uid", status: "admitted" },
    { uid: UID, status: "admitted", extra: 1 },
    receipt({ storage_removed: -1 }),
    receipt({ storage_removed: 1.5 }),
    receipt({ profile_deleted: "true" }),
  ]) {
    const { store, calls } = fakeStore({ begin: { data, error: null } });
    const result = await handleStaffPurge(store, REQUEST_ID);
    assertEquals(result.status, 503);
    assertEquals(calls, [`begin:${REQUEST_ID}`]);
  }
});

Deno.test("request state refusals map to 404/409 with the database's own sentence", async () => {
  const cases: Array<[string, number, string]> = [
    ["deletion request not found", 404, "REQUEST_NOT_FOUND"],
    ["claim the request before purging it", 409, "REQUEST_NOT_READY"],
    ["verify the request before purging it", 409, "REQUEST_NOT_READY"],
    ["no account matches the verified request", 409, "REQUEST_NOT_READY"],
    ["account match is ambiguous", 409, "REQUEST_NOT_READY"],
    ["the verified account could not be identified; verify the request again", 409, "REQUEST_NOT_READY"],
    ["the verified account no longer matches this address; verify the request again", 409, "REQUEST_NOT_READY"],
    ["account profile is already gone and no deletion reservation exists", 409, "REQUEST_NOT_READY"],
    ["another deletion case is already purging this account", 409, "REQUEST_NOT_READY"],
  ];
  for (const [message, status, code] of cases) {
    const { store } = fakeStore({ begin: { data: null, error: { code: "22023", message } } });
    const result = await handleStaffPurge(store, REQUEST_ID);
    assertEquals(result.status, status);
    assertEquals(result.body.error, message);
    assertEquals(result.body.code, code);
  }
});

Deno.test("an unknown database message is replaced, not echoed", async () => {
  const { store } = fakeStore({
    begin: { data: null, error: { code: "22023", message: "connection to 10.0.0.5 refused" } },
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 409);
  assertEquals(result.body.error, "deletion request is not ready");
});

Deno.test("a sweep failure reports partial progress and deletes nothing else", async () => {
  const { store, calls } = fakeStore({ sweepError: { message: "storage list failed: boom", storageRemoved: 7 } });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.storageRemoved, 7);
  assertEquals(result.body.storageCountRecovered, true);
  assertEquals(result.body.storageUncertain, true);
  assertEquals(result.body.profileDeleted, false);
  assertEquals(result.body.authDeleted, false);
  assertEquals(result.body.code, STAFF_PURGE_PENDING_CODE);
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `storage:${REQUEST_ID}:${UID}:start:0`,
    `sweep:${UID}`,
    `storage:${REQUEST_ID}:${UID}:uncertain:7`,
  ]);
});

Deno.test("a profile failure keeps the storage count and does not touch Auth", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 4, profileError: "profile delete failed: boom" });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.storageRemoved, 4);
  assertEquals(result.body.storageUncertain, false);
  assertEquals(result.body.profileDeleted, false);
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `storage:${REQUEST_ID}:${UID}:start:0`,
    `sweep:${UID}`,
    `storage:${REQUEST_ID}:${UID}:settle:4`,
    `profile:${UID}`,
    `receipt:${REQUEST_ID}`,
  ]);
});

Deno.test("a lost progress write stops before the profile and marks the count uncertain", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 3, recordError: "database unavailable" });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.storageRemoved, 3);
  assertEquals(result.body.storageCountRecovered, false);
  assertEquals(result.body.storageUncertain, true);
  assertEquals(result.body.profileDeleted, false);
  assertEquals(result.body.code, STAFF_PURGE_PENDING_CODE);
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `storage:${REQUEST_ID}:${UID}:start:0`,
    `sweep:${UID}`,
    `storage:${REQUEST_ID}:${UID}:settle:3`,
    `storage:${REQUEST_ID}:${UID}:uncertain:0`,
  ]);
});

Deno.test("a failed write then an empty retry still reports uncertainty", async () => {
  // One store across two invocations: the first sweep's count could not be
  // recorded, the second finds an empty prefix and counts zero. The durable
  // marker, not the second total, decides what the caller is told.
  const { store, calls } = fakeStore({ sweepRemoved: 5, recordError: "database unavailable" });
  const first = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(first.status, 502);
  assertEquals(first.body.storageUncertain, true);

  const second = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(second.status, 200);
  assertEquals(second.body.storageUncertain, true);
  assertEquals(second.body.storageRemoved, 0);
  // The retry's own settle write cannot lower the stored total.
  assert(calls.includes(`storage:${REQUEST_ID}:${UID}:settle:0`));
});

Deno.test("an unreadable receipt is reported as uncertain, never as exact", async () => {
  const { store } = fakeStore({ sweepRemoved: 1, receiptError: "connection reset" });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(result.body.storageUncertain, true);
});

Deno.test("a receipt read that PostgREST cannot find is still reported as uncertain", async () => {
  // PGRST202 is also a schema-cache miss, so it cannot be read as "this backend
  // predates the read" and answered with silence: silence reads as exact.
  const { store } = fakeStore({
    sweepRemoved: 1,
    receiptError: "Could not find the function public.norfold_staff_purge_receipt",
    receiptErrorCode: "PGRST202",
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(result.body.storageUncertain, true);
});

Deno.test("a receipt that cannot be opened stops before the sweep", async () => {
  const { store, calls } = fakeStore({ openError: "receipt write refused" });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 503);
  assertEquals(result.body.error, "the purge receipt could not be opened");
  // A count that came from the durable receipt keeps that receipt's confidence.
  assertEquals(result.body.storageUncertain, false);
  assertEquals(calls, [`begin:${REQUEST_ID}`, `storage:${REQUEST_ID}:${UID}:start:0`, `receipt:${REQUEST_ID}`]);
});

Deno.test("a backend without the service lane refuses before sweeping, never using the holder lane", async () => {
  // The holder lane cannot verify a count, so there is no fallback: a sweep
  // whose number cannot be written must not run at all (B03/B04). Nothing is
  // deleted, nothing is recorded, and the caller retries after the migration.
  const { store, calls } = fakeStore({
    openError: "Could not find the function public.norfold_worker_record_purge_progress",
    openErrorCode: "PGRST202",
    receiptError: "Could not find the function public.norfold_staff_purge_receipt",
    receiptErrorCode: "PGRST202",
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 503);
  assertEquals(result.body.error, "the purge receipt could not be opened");
  assertEquals(result.body.storageRemoved, 0);
  // The backend cannot state the confidence, so the field claims no exactness.
  assertEquals(result.body.storageUncertain, true);
  assert(!calls.some((call) => call.startsWith("sweep:")), "storage was swept without a receipt");
  assert(!calls.some((call) => call.startsWith("profile:")), "the profile was deleted without a receipt");
  assert(!calls.some((call) => call.startsWith("progress:")), "the holder lane recorded progress");
});

Deno.test("an Auth failure is reported as pending with the profile receipt", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 2, authError: "auth delete failed: boom" });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.storageRemoved, 2);
  assertEquals(result.body.profileDeleted, true);
  assertEquals(result.body.authDeleted, false);
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `storage:${REQUEST_ID}:${UID}:start:0`,
    `sweep:${UID}`,
    `storage:${REQUEST_ID}:${UID}:settle:2`,
    `profile:${UID}`,
    `progress:${REQUEST_ID}:0:true:false`,
    `auth:${UID}`,
    `receipt:${REQUEST_ID}`,
  ]);
});

Deno.test("completion refuses while the database still sees the account", async () => {
  const { store } = fakeStore({
    sweepRemoved: 2,
    finish: { data: null, error: { code: "55000", message: "account deletion is not complete" } },
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 409);
  assertEquals(result.body.code, ACCOUNT_DELETION_INCOMPLETE_CODE);
  // The refusal is about completion, not the receipt: it still says what was
  // removed and how much to trust that number.
  assertEquals(result.body.request_id, REQUEST_ID);
  assertEquals(result.body.uid, UID);
  assertEquals(result.body.storageRemoved, 2);
  assertEquals(result.body.storageUncertain, false);
});

Deno.test("an unclassified finish failure still reports the stored confidence", async () => {
  // The marker is already up from an earlier failed sweep. A finish that fails
  // must not drop it: a total without its confidence reads as exact.
  const { store } = fakeStore({
    sweepRemoved: 2,
    uncertain: true,
    finish: { data: null, error: { message: "connection reset" } },
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.error, "completion could not be recorded");
  assertEquals(result.body.storageRemoved, 2);
  assertEquals(result.body.storageUncertain, true);
});

Deno.test("a finish that throws still reports the stored confidence", async () => {
  const { store } = fakeStore({ sweepRemoved: 2, uncertain: true, finishThrows: true });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.error, "completion could not be recorded");
  assertEquals(result.body.storageRemoved, 2);
  assertEquals(result.body.storageUncertain, true);
});

Deno.test("a retry that finds both rows gone still sweeps and completes", async () => {
  const { store, calls } = fakeStore({
    begin: {
      data: receipt({ status: "already_deleted", profile_deleted: true, auth_deleted: true }),
      error: null,
    },
    sweepRemoved: 1,
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `storage:${REQUEST_ID}:${UID}:start:0`,
    `sweep:${UID}`,
    `storage:${REQUEST_ID}:${UID}:settle:1`,
    `profile:${UID}`,
    `progress:${REQUEST_ID}:0:true:false`,
    `auth:${UID}`,
    `progress:${REQUEST_ID}:0:false:true`,
    `finish:${REQUEST_ID}:0`,
    `receipt:${REQUEST_ID}`,
  ]);
});

Deno.test("a completed case replays its stored receipts without touching storage", async () => {
  const { store, calls } = fakeStore({
    begin: {
      data: receipt({
        status: "completed",
        storage_removed: 9,
        profile_deleted: true,
        auth_deleted: true,
      }),
      error: null,
    },
    uncertain: true,
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(result.body, {
    request_id: REQUEST_ID,
    uid: UID,
    status: "completed",
    storageRemoved: 9,
    storageUncertain: true,
    profileDeleted: true,
    authDeleted: true,
  });
  assertEquals(calls, [`begin:${REQUEST_ID}`, `receipt:${REQUEST_ID}`]);
});

Deno.test("a retry adds to the durable removal count instead of overwriting it", async () => {
  const { store, calls } = fakeStore({
    begin: {
      data: receipt({
        status: "already_deleted",
        storage_removed: 5,
        profile_deleted: true,
        auth_deleted: true,
      }),
      error: null,
    },
    sweepRemoved: 2,
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(result.body.storageRemoved, 7);
  assertEquals(result.body.storageUncertain, false);
  assert(calls.includes(`storage:${REQUEST_ID}:${UID}:settle:7`));
  assert(calls.includes(`finish:${REQUEST_ID}:0`));
});

Deno.test("normalizeRequestId accepts only a uuid", () => {
  assertEquals(normalizeRequestId(UID.toUpperCase()), UID);
  assertEquals(normalizeRequestId(` ${UID} `), UID);
  for (const value of [null, 1, "", "abc", `${UID}x`]) {
    assertEquals(normalizeRequestId(value), null);
  }
});

Deno.test("parseRequestId takes a request id and nothing else", () => {
  assertEquals(parseRequestId(JSON.stringify({ request_id: UID.toUpperCase() })), UID);
  for (const body of ["", "{", "[]", "null", '{"request_id":1}', '{"uid":"' + UID + '"}', '{"request_id":"' + UID + '","uid":"' + UID + '"}']) {
    assertEquals(parseRequestId(body), null, `expected refusal for ${body}`);
  }
});

Deno.test("validatePurgeReceipt accepts the three statuses and rejects anything else", () => {
  assertEquals(validatePurgeReceipt(receipt()), {
    uid: UID,
    status: "admitted",
    storageRemoved: 0,
    profileDeleted: false,
    authDeleted: false,
  });
  assertEquals(
    validatePurgeReceipt(
      receipt({ status: "completed", storage_removed: 4, profile_deleted: true, auth_deleted: true }),
    ),
    { uid: UID, status: "completed", storageRemoved: 4, profileDeleted: true, authDeleted: true },
  );
  for (const bad of [
    {},
    { uid: UID },
    receipt({ uid: "x" }),
    receipt({ status: "weird" }),
    receipt({ storage_removed: -1 }),
    receipt({ storage_removed: 2.5 }),
    receipt({ profile_deleted: "true" }),
    receipt({ extra: 1 }),
  ]) {
    let threw = false;
    try {
      validatePurgeReceipt(bad);
    } catch {
      threw = true;
    }
    assert(threw, `expected refusal for ${JSON.stringify(bad)}`);
  }
});

Deno.test("a missing Auth user is success on retry; a real failure is not", () => {
  assert(isUserNotFound({ status: 404, message: "User not found" }));
  assert(isUserNotFound({ message: "User not found" }));
  assert(!isUserNotFound({ status: 500, message: "boom" }));
  assert(!isUserNotFound(null));
});

/**
 * HTTP boundary. These run before the auth wrapper, so no project env, JWT or
 * database is needed: the handler must answer a bad body itself.
 */
const BOUNDARY_URL = "https://edge.test/functions/v1/staff-delete-account";

function post(body: BodyInit | null, extra: Record<string, unknown> = {}): Request {
  return new Request(BOUNDARY_URL, { method: "POST", body, ...extra } as RequestInit);
}

Deno.test("a stalled body is refused inside the deadline, not held open", async () => {
  const handler = createStaffDeleteHandler(() => fakeStore().store, {
    bodyTimeoutMs: 25,
  });
  const stalled = new ReadableStream<Uint8Array>({ start() {} });
  const started = Date.now();
  const response = await handler(post(stalled, { duplex: "half" }));
  assertEquals(response.status, 408);
  assertEquals((await response.json()).error, "request body timed out");
  assertEquals(response.headers.get("access-control-allow-origin"), "*");
  assert(Date.now() - started < 2_000, "the handler waited past its deadline");
});

Deno.test("an oversized body is refused with 413 before parsing", async () => {
  const handler = createStaffDeleteHandler(() => fakeStore().store, {
    bodyTimeoutMs: 25,
  });
  const response = await handler(post("x".repeat(2049)));
  assertEquals(response.status, 413);
  assertEquals((await response.json()).error, "request body too large");
});

Deno.test("an invalid body is refused with 422 and never reaches the database", async () => {
  const { store, calls } = fakeStore();
  const handler = createStaffDeleteHandler(() => store, { bodyTimeoutMs: 25 });

  const notUtf8 = await handler(post(new Uint8Array([0xff, 0xfe])));
  assertEquals(notUtf8.status, 422);

  const notJson = await handler(post("{"));
  assertEquals(notJson.status, 422);

  const extraField = await handler(post(JSON.stringify({ request_id: REQUEST_ID, uid: UID })));
  assertEquals(extraField.status, 422);

  const empty = await handler(post(null));
  assertEquals(empty.status, 422);

  assertEquals(calls, []);
});

Deno.test("preflight and a non-POST method are answered before the body", async () => {
  const handler = createStaffDeleteHandler(() => fakeStore().store, {
    bodyTimeoutMs: 25,
  });
  const options = await handler(new Request(BOUNDARY_URL, { method: "OPTIONS" }));
  assertEquals(options.status, 204);
  const get = await handler(new Request(BOUNDARY_URL, { method: "GET" }));
  assertEquals(get.status, 405);
});

/**
 * Auth boundaries. The deployed gate is `withSupabase`; these drive the same
 * handler with a stand-in gate so the handler's own checks run for real: a
 * caller without verified claims never reaches the store, a verified caller
 * does, and a failing store is a 503 rather than a stack trace.
 */
function runWithClaims(claims?: { id?: string }): StaffAuthGate {
  return (_request, run) =>
    run({ userClaims: claims, supabase: {} as never, supabaseAdmin: {} as never });
}

Deno.test("a caller without verified claims is refused before any store call", async () => {
  const { store, calls } = fakeStore();
  const handler = createStaffDeleteHandler(() => store, {
    bodyTimeoutMs: 25,
    authGate: runWithClaims(undefined),
  });
  const response = await handler(post(JSON.stringify({ request_id: REQUEST_ID })));
  assertEquals(response.status, 401);
  assertEquals((await response.json()).error, "missing credentials");
  assertEquals(calls, []);
});

Deno.test("a verified caller runs the purge through the real handler", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 2 });
  const handler = createStaffDeleteHandler(() => store, {
    bodyTimeoutMs: 25,
    authGate: runWithClaims({ id: "staff-user" }),
  });
  const response = await handler(post(JSON.stringify({ request_id: REQUEST_ID })));
  assertEquals(response.status, 200);
  const body = await response.json();
  assertEquals(body.status, "completed");
  assertEquals(body.storageRemoved, 2);
  assertEquals(calls[0], `begin:${REQUEST_ID}`);
  assertEquals(calls.at(-1), `receipt:${REQUEST_ID}`);
  assert(calls.includes(`finish:${REQUEST_ID}:0`));
});

Deno.test("a store that cannot be built is a 503, never a stack trace", async () => {
  const handler = createStaffDeleteHandler(
    () => {
      throw new Error("project environment missing");
    },
    { bodyTimeoutMs: 25, authGate: runWithClaims({ id: "staff-user" }) },
  );
  const response = await handler(post(JSON.stringify({ request_id: REQUEST_ID })));
  assertEquals(response.status, 503);
  assertEquals((await response.json()).error, "account deletion unavailable");
});

Deno.test("a gate refusal without a browser contract still gets CORS", async () => {
  const handler = createStaffDeleteHandler(() => fakeStore().store, {
    bodyTimeoutMs: 25,
    authGate: () => Promise.resolve(new Response("no", { status: 401 })),
  });
  const response = await handler(post(JSON.stringify({ request_id: REQUEST_ID })));
  assertEquals(response.status, 401);
  assertEquals(response.headers.get("access-control-allow-origin"), "*");
});
