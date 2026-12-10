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
  type RpcResult,
  type StaffPurgeStore,
} from "./index.ts";

const REQUEST_ID = "11111111-2222-3333-4444-555555555555";
const UID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

interface FakeOptions {
  begin?: RpcResult;
  finish?: RpcResult;
  sweepRemoved?: number;
  sweepError?: { message: string; storageRemoved?: number };
  profileError?: string;
  authError?: string;
}

function fakeStore(options: FakeOptions = {}): { store: StaffPurgeStore; calls: string[] } {
  const calls: string[] = [];
  return {
    calls,
    store: {
      async begin(requestId: string) {
        calls.push(`begin:${requestId}`);
        return options.begin ?? { data: { uid: UID, status: "admitted" }, error: null };
      },
      async finish(requestId: string, storageRemoved: number) {
        calls.push(`finish:${requestId}:${storageRemoved}`);
        return options.finish ?? { data: { status: "completed" }, error: null };
      },
      async sweep(uid: string) {
        calls.push(`sweep:${uid}`);
        if (options.sweepError) {
          throw Object.assign(new Error(options.sweepError.message), {
            storageRemoved: options.sweepError.storageRemoved ?? 0,
          });
        }
        return { storageRemoved: options.sweepRemoved ?? 0 };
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

Deno.test("a full purge runs in order and reports every receipt", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 3 });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(result.body, {
    request_id: REQUEST_ID,
    uid: UID,
    status: "completed",
    storageRemoved: 3,
    profileDeleted: true,
    authDeleted: true,
  });
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `sweep:${UID}`,
    `profile:${UID}`,
    `auth:${UID}`,
    `finish:${REQUEST_ID}:3`,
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
  for (const data of [null, {}, { uid: UID }, { uid: UID, status: "weird" }, { uid: "not-a-uid", status: "admitted" }, { uid: UID, status: "admitted", extra: 1 }]) {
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
  assertEquals(result.body.profileDeleted, false);
  assertEquals(result.body.authDeleted, false);
  assertEquals(result.body.code, STAFF_PURGE_PENDING_CODE);
  assertEquals(calls, [`begin:${REQUEST_ID}`, `sweep:${UID}`]);
});

Deno.test("a profile failure keeps the storage count and does not touch Auth", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 4, profileError: "profile delete failed: boom" });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.storageRemoved, 4);
  assertEquals(result.body.profileDeleted, false);
  assertEquals(calls, [`begin:${REQUEST_ID}`, `sweep:${UID}`, `profile:${UID}`]);
});

Deno.test("an Auth failure is reported as pending with the profile receipt", async () => {
  const { store, calls } = fakeStore({ sweepRemoved: 2, authError: "auth delete failed: boom" });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 502);
  assertEquals(result.body.storageRemoved, 2);
  assertEquals(result.body.profileDeleted, true);
  assertEquals(result.body.authDeleted, false);
  assertEquals(calls, [`begin:${REQUEST_ID}`, `sweep:${UID}`, `profile:${UID}`, `auth:${UID}`]);
});

Deno.test("completion refuses while the database still sees the account", async () => {
  const { store } = fakeStore({
    finish: { data: null, error: { code: "55000", message: "account deletion is not complete" } },
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 409);
  assertEquals(result.body.code, ACCOUNT_DELETION_INCOMPLETE_CODE);
});

Deno.test("a retry that finds both rows gone still sweeps and completes", async () => {
  const { store, calls } = fakeStore({
    begin: { data: { uid: UID, status: "already_deleted" }, error: null },
    sweepRemoved: 1,
  });
  const result = await handleStaffPurge(store, REQUEST_ID);
  assertEquals(result.status, 200);
  assertEquals(calls, [
    `begin:${REQUEST_ID}`,
    `sweep:${UID}`,
    `profile:${UID}`,
    `auth:${UID}`,
    `finish:${REQUEST_ID}:1`,
  ]);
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

Deno.test("validatePurgeReceipt rejects extra fields and a non-uuid account", () => {
  assertEquals(validatePurgeReceipt({ uid: UID, status: "admitted" }), { uid: UID, status: "admitted" });
  for (const bad of [{}, { uid: UID }, { uid: "x", status: "admitted" }, { uid: UID, status: "admitted", x: 1 }]) {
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
