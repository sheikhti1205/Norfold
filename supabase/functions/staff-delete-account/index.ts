/**
 * staff-delete-account — Supabase Edge Function (10 December audit, A01).
 *
 * Completes a verified public deletion request for a person who can no longer
 * sign in. This is a SECOND authority, kept deliberately apart from the
 * self-service `delete-account` function:
 *
 *   - `delete-account` takes no account parameter at all. It deletes only the
 *     uid in the caller's own session, so cross-user deletion is impossible by
 *     construction. Its source is frozen by a reviewed digest
 *     (`scripts/delete-account-deployment.mjs`); this change does not alter it.
 *   - this function takes a request id, never an account id. The database
 *     resolves the account from the request's verified address, and only a
 *     caller holding `data_delete` who owns a claimed, verified case may start
 *     it. Every step is audited by the database.
 *
 * Purge order (identical to the self-service sweep, through the shared
 * `_shared/accountPurge.ts` inventory):
 *   1. `norfold_staff_begin_deletion_purge` — authorises, resolves the account,
 *      runs the same atomic deletion admission (last-admin refusal, privilege
 *      removal, durable storage fence) and records the uid on the case, so a
 *      retry after a partial failure targets the same account;
 *   2. every owned storage namespace, offset-0-until-empty;
 *   3. the `public.users` row (cascades the account's owned tables);
 *   4. the Auth identity via `auth.admin.deleteUser` (a 404 is success: a
 *      previous attempt already removed it);
 *   5. `norfold_staff_finish_deletion_purge` — proves BOTH the profile row and
 *      the Auth identity are absent, writes the durable receipts, audits a
 *      fixed code and minimises the case.
 *
 * A case is never closed on a claim: completion is refused by the database
 * until the absence proof holds. A later step never runs after an earlier
 * failure, and the response reports exactly what was removed
 * (`storageRemoved`, `profileDeleted`, `authDeleted`) so partial progress is
 * never presented as complete. When a failed sweep removed objects but that
 * count could not be made durable, `storageCountRecovered` is false and
 * `storageUncertain` is true instead of presenting the number as exact.
 *
 * Storage receipts (10 December re-audit, B03 and B04): the worker opens the
 * receipt before a sweep deletes anything and writes the cumulative total
 * through the service lane. A lost write, a failed sweep or an invocation that
 * died mid-sweep leaves a durable uncertainty marker that the finish, the
 * replay and `norfold_staff_purge_receipt` report, so a later empty retry cannot
 * make a short count look exact. The receipt must exist before the first object
 * is touched: without the service lane the worker refuses and sweeps nothing.
 *
 * Authority:
 *   - gateway JWT verification stays ON; `withSupabase({ auth: "user" })`
 *     verifies the caller again and gives the user-scoped client whose
 *     `auth.uid()` the RPCs check;
 *   - `data_delete` is checked in the database, not here;
 *   - the service-role client only sweeps storage and deletes the two rows the
 *     database has already fenced and authorised.
 *
 * The request body is one request id, bounded in bytes AND in time before the
 * auth wrapper sees it: a stalled stream is answered 408, an oversized one 413
 * and a malformed one 422, so a caller cannot hold an invocation open.
 *
 * Deploy with:
 *   supabase functions deploy staff-delete-account --yes
 * before `20261211000000_deletion_purge_receipt_integrity` is pushed, from the
 * same commit the migration comes from. The worker opens the receipt through the
 * service lane that migration adds, so until it lands a purge that reaches that
 * lane is refused with 503; with the begin/finish RPCs from `20261210030000` live
 * that refusal comes after admission and before any Storage sweep, and where they
 * are not live it comes before anything is written. Replacing the older worker
 * first is the point of that order: the old code sweeps before it writes, and a
 * purge it starts after the migration would look like a clean zero. The
 * migration's header and `docs/runbooks/account-deletion.md` carry the same
 * order; do not narrow this back to the earlier hardening file alone.
 *
 * Pure orchestration (`handleStaffPurge`) is dependency-injected for unit
 * tests: `deno test supabase/functions/staff-delete-account/`.
 */
import { withSupabase } from "npm:@supabase/server@1.6.0";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.116.0";
import { corsHeaders, corsJson, preflight } from "../_shared/cors.js";
import {
  deleteUserProfile,
  sweepUserStorage,
  type AccountPurgeClients,
} from "../_shared/accountPurge.ts";

/**
 * The refusal the database guard raises, byte-for-byte. The database owns the
 * rule (`public.norfold_is_last_admin`); this copy is the sentence the function
 * hands back, and `supabase/tests/last_admin_deletion_guard_parity.test.mjs`
 * asserts every copy is identical so they cannot drift apart.
 */
export const LAST_ADMIN_DELETION_REFUSAL =
  "This is the only admin account. Promote another admin before deleting this one.";
export const LAST_ADMIN_DELETION_CODE = "LAST_ADMIN_DELETION_BLOCKED";
export const SELF_PURGE_REFUSAL =
  "a staff member cannot purge their own account; hand the case to another holder";
export const SELF_PURGE_REFUSED_CODE = "SELF_PURGE_REFUSED";
export const ACCOUNT_DELETION_INCOMPLETE_CODE = "ACCOUNT_DELETION_INCOMPLETE";
export const STAFF_PURGE_PENDING_CODE = "STAFF_PURGE_PENDING";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface RpcError {
  message: string;
  code?: string | null;
  details?: string | null;
}

export interface RpcResult {
  data: unknown;
  error: RpcError | null;
}

/**
 * The receipts the begin RPC may produce. `admitted` carries the uid the
 * database resolved and the progress already recorded for it; `already_deleted`
 * means both rows were already gone on a retry; `completed` means the finish
 * committed and its response was lost, so the stored receipts are replayed.
 */
export interface PurgeReceipt {
  uid: string;
  status: "admitted" | "already_deleted" | "completed";
  storageRemoved: number;
  profileDeleted: boolean;
  authDeleted: boolean;
}

const RECEIPT_KEYS = [
  "uid",
  "status",
  "storage_removed",
  "profile_deleted",
  "auth_deleted",
] as const;

export function validatePurgeReceipt(data: unknown): PurgeReceipt {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("purge receipt unavailable");
  }
  const receipt = data as Record<string, unknown>;
  for (const key of Object.keys(receipt)) {
    if (!(RECEIPT_KEYS as readonly string[]).includes(key)) {
      throw new Error("purge receipt unavailable");
    }
  }
  for (const key of RECEIPT_KEYS) {
    if (!(key in receipt)) throw new Error("purge receipt unavailable");
  }
  const uid = receipt.uid;
  if (typeof uid !== "string" || !UUID_PATTERN.test(uid)) {
    throw new Error("purge receipt unavailable");
  }
  if (
    receipt.status !== "admitted" &&
    receipt.status !== "already_deleted" &&
    receipt.status !== "completed"
  ) {
    throw new Error("purge receipt unavailable");
  }
  const storageRemoved = receipt.storage_removed;
  const profileDeleted = receipt.profile_deleted;
  const authDeleted = receipt.auth_deleted;
  if (
    typeof storageRemoved !== "number" ||
    !Number.isInteger(storageRemoved) ||
    storageRemoved < 0 ||
    typeof profileDeleted !== "boolean" ||
    typeof authDeleted !== "boolean"
  ) {
    throw new Error("purge receipt unavailable");
  }
  return {
    uid,
    status: receipt.status,
    storageRemoved,
    profileDeleted,
    authDeleted,
  };
}

/** One request id, never an account id. */
export function normalizeRequestId(value: unknown): string | null {
  return typeof value === "string" && UUID_PATTERN.test(value.trim()) ? value.trim().toLowerCase() : null;
}

export interface PurgeProgress {
  storageRemoved?: number;
  profileDeleted?: boolean;
  authDeleted?: boolean;
}

/** One Storage sweep's position in the durable receipt (B03/B04). */
export type StoragePhase = "start" | "settle" | "uncertain";

export interface PurgeStorageWrite {
  storageRemoved: number;
  phase: StoragePhase;
}

export interface StaffPurgeStore {
  begin(requestId: string): Promise<RpcResult>;
  /** Holder lane: stage flags only. The storage count is never writable here. */
  recordProgress(requestId: string, progress: PurgeProgress): Promise<RpcResult>;
  /**
   * Service lane: opens, settles or marks one sweep's count. This is the only
   * lane that writes a count, so it must exist: a backend without it cannot
   * produce a receipt and the worker refuses to sweep rather than fall back to
   * the holder lane, which cannot verify anything (B03/B04).
   */
  recordStorage(requestId: string, uid: string, write: PurgeStorageWrite): Promise<RpcResult>;
  /** The durable receipt: count, confidence, flags. */
  receipt(requestId: string): Promise<RpcResult>;
  finish(requestId: string, storageRemoved: number): Promise<RpcResult>;
  sweep(uid: string): Promise<{ storageRemoved: number }>;
  deleteProfile(uid: string): Promise<void>;
  deleteAuthUser(uid: string): Promise<void>;
}

export interface PurgeResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Map a database error onto the caller's contract. Only the fixed sentences
 * this repository's own RPCs raise are echoed; anything else becomes one
 * generic refusal, so a provider or Postgres message never leaks to a caller
 * by accident.
 */
function classifyRpcError(error: RpcError): PurgeResponse | null {
  const message = typeof error.message === "string" ? error.message : "";
  if (error.code === "42501") {
    if (error.details === LAST_ADMIN_DELETION_CODE && message === LAST_ADMIN_DELETION_REFUSAL) {
      return {
        status: 409,
        body: { error: LAST_ADMIN_DELETION_REFUSAL, code: LAST_ADMIN_DELETION_CODE },
      };
    }
    if (message === SELF_PURGE_REFUSAL) {
      return {
        status: 409,
        body: { error: SELF_PURGE_REFUSAL, code: SELF_PURGE_REFUSED_CODE },
      };
    }
    return { status: 403, body: { error: "not authorised", code: "NOT_AUTHORISED" } };
  }
  if (error.code === "22023") {
    if (message === "deletion request not found") {
      return { status: 404, body: { error: message, code: "REQUEST_NOT_FOUND" } };
    }
    const known = [
      "claim the request before purging it",
      "verify the request before purging it",
      "deletion request is closed",
      "no account matches the verified request",
      "account match is ambiguous",
      "the verified account could not be identified; verify the request again",
      "the verified account no longer matches this address; verify the request again",
      "invalid removal count",
      "start the staff purge before completing it",
      "verify the request before completing it",
      "account profile is already gone and no deletion reservation exists",
      "another deletion case is already purging this account",
    ];
    return {
      status: 409,
      body: { error: known.includes(message) ? message : "deletion request is not ready", code: "REQUEST_NOT_READY" },
    };
  }
  if (error.code === "55000") {
    if (message === "account deletion is not complete") {
      return {
        status: 409,
        body: { error: message, code: ACCOUNT_DELETION_INCOMPLETE_CODE },
      };
    }
    return { status: 409, body: { error: "purge state is inconsistent", code: "PURGE_STATE_INCONSISTENT" } };
  }
  return null;
}

/**
 * Full orchestration for one staff purge. Every step that removes Storage
 * objects, the profile row or the auth user happens only after the database
 * returned a valid receipt. Admission is destructive too — it fences the account
 * and drops its roles — and the receipt records that state. From the moment the
 * receipt is open, every failure reports the progress already made instead of a
 * bare error; an admission failure has no count to price and says only that
 * admission could not be confirmed.
 */
export async function handleStaffPurge(
  store: StaffPurgeStore,
  requestId: string,
): Promise<PurgeResponse> {
  let receipt: PurgeReceipt;
  try {
    const begun = await store.begin(requestId);
    if (begun.error) {
      return (
        classifyRpcError(begun.error) ?? {
          status: 503,
          body: { error: "account deletion admission could not be confirmed" },
        }
      );
    }
    receipt = validatePurgeReceipt(begun.data);
  } catch {
    return { status: 503, body: { error: "account deletion admission could not be confirmed" } };
  }

  const uid = receipt.uid;

  // The finish already committed and only its response was lost: replay the
  // stored receipts. Touching storage or Auth again would be pointless work on
  // a closed case. The confidence travels with the count (B03), so a replayed
  // result cannot look more exact than the first attempt.
  if (receipt.status === "completed") {
    return {
      status: 200,
      body: {
        request_id: requestId,
        uid,
        status: "completed",
        storageRemoved: receipt.storageRemoved,
        ...(await uncertaintyField(store, requestId)),
        profileDeleted: receipt.profileDeleted,
        authDeleted: receipt.authDeleted,
      },
    };
  }

  let storageRemoved = receipt.storageRemoved;
  let sweptCount = 0;

  // B03: open the receipt BEFORE the sweep deletes anything. If this invocation
  // dies mid-sweep, the case is left in flight and the receipt read reports the
  // count as a lower bound instead of a clean number.
  const opened = await store.recordStorage(requestId, uid, {
    storageRemoved,
    phase: "start",
  });
  if (opened.error) {
    // Nothing has been swept. The count in the body is the durable one, which
    // this backend may or may not be able to verify: an unreadable receipt is
    // reported as uncertain, never as a bare exact-looking number.
    return {
      status: 503,
      body: {
        error: "the purge receipt could not be opened",
        code: STAFF_PURGE_PENDING_CODE,
        request_id: requestId,
        uid,
        storageRemoved,
        storageUncertain: await readUncertainty(store, requestId),
        profileDeleted: receipt.profileDeleted,
        authDeleted: receipt.authDeleted,
      },
    };
  }

  try {
    const swept = await store.sweep(uid);
    sweptCount = swept.storageRemoved;
    // Persist the cumulative count before the next destructive stage. The
    // worker's total is what the case keeps, so a retry that lists an empty
    // prefix re-sends the same total instead of zero.
    const recorded = await store.recordStorage(requestId, uid, {
      storageRemoved: storageRemoved + sweptCount,
      phase: "settle",
    });
    if (recorded.error) throw new Error("storage removals were not recorded");
    storageRemoved += sweptCount;
  } catch (err) {
    const message = err instanceof Error ? err.message : "storage sweep failed";
    const reported =
      typeof (err as { storageRemoved?: unknown } | null)?.storageRemoved === "number"
        ? (err as { storageRemoved: number }).storageRemoved
        : 0;
    // A sweep that failed partway has already removed `reported` objects and
    // never recorded them. Persist that batch once as the new cumulative total
    // so a retry's durable receipt includes it, and mark the receipt uncertain:
    // the count may still be short, and a later empty retry must not pretend it
    // is exact.
    let storageCountRecovered = true;
    try {
      const recorded = await store.recordStorage(requestId, uid, {
        storageRemoved: receipt.storageRemoved + reported,
        phase: "uncertain",
      });
      storageCountRecovered = !recorded.error;
    } catch {
      storageCountRecovered = false;
    }
    // `sweptCount` is non-zero only when the sweep completed and its progress
    // write failed; that count was never durably recorded, so it is reported
    // but not claimed as recovered.
    if (sweptCount > 0) storageCountRecovered = false;
    return {
      status: 502,
      body: {
        error: message,
        code: STAFF_PURGE_PENDING_CODE,
        request_id: requestId,
        uid,
        storageRemoved: receipt.storageRemoved + Math.max(reported, sweptCount),
        storageCountRecovered,
        storageUncertain: true,
        profileDeleted: receipt.profileDeleted,
        authDeleted: receipt.authDeleted,
      },
    };
  }

  try {
    await store.deleteProfile(uid);
    await recordStage(store, requestId, { profileDeleted: true });
  } catch (err) {
    return {
      status: 502,
      body: {
        error: err instanceof Error ? err.message : "profile delete failed",
        code: STAFF_PURGE_PENDING_CODE,
        request_id: requestId,
        uid,
        storageRemoved,
        ...(await uncertaintyField(store, requestId)),
        profileDeleted: receipt.profileDeleted,
        authDeleted: false,
      },
    };
  }

  try {
    await store.deleteAuthUser(uid);
    await recordStage(store, requestId, { authDeleted: true });
  } catch (err) {
    return {
      status: 502,
      body: {
        error: err instanceof Error ? err.message : "auth delete failed",
        code: STAFF_PURGE_PENDING_CODE,
        request_id: requestId,
        uid,
        storageRemoved,
        ...(await uncertaintyField(store, requestId)),
        profileDeleted: true,
        authDeleted: false,
      },
    };
  }

  let storedReceipts = { storageRemoved };
  try {
    const finished = await store.finish(requestId, 0);
    if (finished.error) {
      const classified = classifyRpcError(finished.error);
      if (classified) {
        // A request-state refusal (the account is not fully gone, the case is
        // closed) is about completion, not about the receipt. The sweep has
        // already run, so the count and its confidence ride along here too:
        // every failure reports the progress already made, and no body carries
        // a total without its confidence (B03). Stage flags stay out because a
        // refusal means the purge did not finish.
        return {
          status: classified.status,
          body: {
            ...classified.body,
            request_id: requestId,
            uid,
            storageRemoved,
            ...(await uncertaintyField(store, requestId)),
          },
        };
      }
      return {
        status: 502,
        body: {
          error: "completion could not be recorded",
          code: STAFF_PURGE_PENDING_CODE,
          request_id: requestId,
          uid,
          storageRemoved,
          // The sweep already ran and its count may be short: the confidence
          // travels with the number here too, because a caller that sees a bare
          // total reads it as exact (B03).
          ...(await uncertaintyField(store, requestId)),
          profileDeleted: true,
          authDeleted: true,
        },
      };
    }
    storedReceipts = readFinishReceipts(finished.data, storageRemoved);
  } catch {
    return {
      status: 502,
      body: {
        error: "completion could not be recorded",
        code: STAFF_PURGE_PENDING_CODE,
        request_id: requestId,
        uid,
        storageRemoved,
        ...(await uncertaintyField(store, requestId)),
        profileDeleted: true,
        authDeleted: true,
      },
    };
  }

  return {
    status: 200,
    body: {
      request_id: requestId,
      uid,
      status: "completed",
      storageRemoved: storedReceipts.storageRemoved,
      ...(await uncertaintyField(store, requestId)),
      profileDeleted: true,
      authDeleted: true,
    },
  };
}

/**
 * B03. The confidence attached to the recorded count, read from the durable
 * receipt.
 *
 * Anything short of a readable boolean is reported as uncertain: a count that
 * cannot be confirmed must never read like a verified one. That includes
 * `PGRST202`, which PostgREST also uses for a schema-cache miss, so it is not
 * evidence that the function is absent — and a backend that lacks this function
 * cannot have produced a sweep receipt in the first place, because the purge
 * refuses to open one without the service lane from the same migration.
 */
export async function readUncertainty(
  store: StaffPurgeStore,
  requestId: string,
): Promise<boolean> {
  try {
    const { data, error } = await store.receipt(requestId);
    if (error) return true;
    if (data && typeof data === "object" && !Array.isArray(data)) {
      const value = (data as Record<string, unknown>).storage_uncertain;
      if (typeof value === "boolean") return value;
    }
  } catch {
    // Reported below.
  }
  return true;
}

/**
 * The body field: present on every body that reports a count, because the default
 * is the safe answer.
 */
async function uncertaintyField(
  store: StaffPurgeStore,
  requestId: string,
): Promise<{ storageUncertain: boolean }> {
  return { storageUncertain: await readUncertainty(store, requestId) };
}

/**
 * Stage flags are best-effort on the row: the finish re-reads both tables, so a
 * lost flag can delay a retry's report but can never make a completion false.
 */
async function recordStage(
  store: StaffPurgeStore,
  requestId: string,
  progress: PurgeProgress,
): Promise<void> {
  try {
    await store.recordProgress(requestId, progress);
  } catch {
    // Ignored on purpose; see above.
  }
}

/** The finish RPC's own receipt wins over the count this invocation computed. */
function readFinishReceipts(data: unknown, fallback: number): { storageRemoved: number } {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const value = (data as Record<string, unknown>).storage_removed;
    if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
      return { storageRemoved: value };
    }
  }
  return { storageRemoved: fallback };
}

export function isUserNotFound(error: { message?: string; status?: number } | null): boolean {
  if (!error) return false;
  return error.status === 404 || error.message === "User not found";
}

/**
 * Typed SDK adapter. `user` carries the caller's JWT (the RPCs read
 * `auth.uid()`); `admin` is the service-role client that only sweeps storage
 * and deletes the rows the database already authorised.
 */
export function staffPurgeStore(user: SupabaseClient, admin: SupabaseClient): StaffPurgeStore {
  const purgeClients = admin as unknown as AccountPurgeClients;
  return {
    begin: async (requestId) => {
      const { data, error } = await user.rpc("norfold_staff_begin_deletion_purge", { p_id: requestId });
      return { data, error };
    },
    recordProgress: async (requestId, progress) => {
      const { data, error } = await user.rpc("norfold_staff_record_purge_progress", {
        p_id: requestId,
        p_storage_removed: progress.storageRemoved ?? 0,
        p_profile_deleted: progress.profileDeleted ?? false,
        p_auth_deleted: progress.authDeleted ?? false,
      });
      return { data, error };
    },
    recordStorage: async (requestId, uid, write) => {
      // B04: the count is written only by the service lane, for the case and
      // account it names. There is no second lane to fall back to: the
      // authenticated holder cannot verify a count, so a missing RPC is a
      // refusal, not a reason to record an unverifiable number. The handler
      // checks this before it sweeps, so the refusal costs nothing.
      const { data, error } = await admin.rpc("norfold_worker_record_purge_progress", {
        p_id: requestId,
        p_purge_account_id: uid,
        p_storage_removed: write.storageRemoved,
        p_phase: write.phase,
      });
      return { data, error };
    },
    receipt: async (requestId) => {
      const { data, error } = await user.rpc("norfold_staff_purge_receipt", { p_id: requestId });
      return { data, error };
    },
    finish: async (requestId, storageRemoved) => {
      const { data, error } = await user.rpc("norfold_staff_finish_deletion_purge", {
        p_id: requestId,
        p_storage_removed: storageRemoved,
      });
      return { data, error };
    },
    sweep: (uid) => sweepUserStorage(purgeClients, uid),
    deleteProfile: (uid) => deleteUserProfile(purgeClients, uid),
    deleteAuthUser: async (uid) => {
      const { error } = await admin.auth.admin.deleteUser(uid);
      // A retry after the identity was already removed must not fail the case.
      if (error && !isUserNotFound(error)) throw new Error(`auth delete failed: ${error.message}`);
    },
  };
}

/**
 * The body is one request id; bound it in bytes AND in time before the auth
 * wrapper buffers it. A 2 KB body from a browser arrives immediately, so a
 * stream that stalls is a failed caller, not a slow one: the handler answers
 * 408 instead of holding the invocation open until the platform kills it.
 */
const MAX_BODY_BYTES = 2048;
export const BODY_READ_TIMEOUT_MS = 10_000;

type BodyRead =
  | { kind: "text"; text: string }
  | { kind: "absent" }
  | { kind: "timed-out" }
  | { kind: "too-large" }
  | { kind: "invalid" };

async function readBodyText(request: Request, timeoutMs: number): Promise<BodyRead> {
  const reader = request.body?.getReader();
  if (!reader) return { kind: "absent" };
  const chunks: Uint8Array[] = [];
  let size = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), timedOut]);
      if (next === "timeout") {
        await reader.cancel().catch(() => {});
        return { kind: "timed-out" };
      }
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_BODY_BYTES) {
        await reader.cancel().catch(() => {});
        return { kind: "too-large" };
      }
      chunks.push(next.value);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return {
      kind: "text",
      text: new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    };
  } catch {
    return { kind: "invalid" };
  }
}

/** Reads `request_id` from a body that was already bounded by `readBodyText`. */
export function parseRequestId(text: string): string | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    const body = parsed as Record<string, unknown>;
    // One field only: a body that also carries a uid is not this contract, and
    // the account is resolved by the database from the request, never here.
    if (Object.keys(body).length !== 1) return null;
    return normalizeRequestId(body.request_id);
  } catch {
    return null;
  }
}

/**
 * What the handler needs from a verified caller: the user-scoped client whose
 * JWT the RPCs read, the service-role client for storage and Auth, and the
 * claims the gateway verified. It is injectable so a test can exercise the
 * handler's own 401 and 503 gates without a live project or a minted JWT.
 */
export interface StaffAuthContext {
  supabase: SupabaseClient;
  supabaseAdmin: SupabaseClient;
  userClaims?: { id?: string } | null;
}

export type StaffAuthGate = (
  request: Request,
  run: (ctx: StaffAuthContext) => Promise<Response>,
) => Promise<Response>;

/** The deployed gate: the gateway and `withSupabase` verify the JWT first. */
const gatewayAuthGate: StaffAuthGate = (request, run) => {
  const handler = withSupabase(
    { auth: "user", cors: "disabled", errors: { detailed: false } },
    (_req, ctx) => run(ctx as unknown as StaffAuthContext),
  );
  return handler(request);
};

export function createStaffDeleteHandler(
  store: (user: SupabaseClient, admin: SupabaseClient) => StaffPurgeStore = staffPurgeStore,
  options: { bodyTimeoutMs?: number; authGate?: StaffAuthGate } = {},
) {
  const bodyTimeoutMs = options.bodyTimeoutMs ?? BODY_READ_TIMEOUT_MS;
  const authGate = options.authGate ?? gatewayAuthGate;
  return async (request: Request): Promise<Response> => {
    // Preflight and method run before the auth wrapper: an OPTIONS request has
    // no JWT, and the wrapper rejects before the callback.
    const preflightResponse = preflight(request);
    if (preflightResponse) return preflightResponse;
    if (request.method !== "POST") return corsJson({ error: "method not allowed" }, 405);

    const body = await readBodyText(request, bodyTimeoutMs);
    if (body.kind === "timed-out") return corsJson({ error: "request body timed out" }, 408);
    if (body.kind === "too-large") return corsJson({ error: "request body too large" }, 413);
    if (body.kind !== "text") return corsJson({ error: "invalid request" }, 422);
    const text = body.text;
    const requestId = parseRequestId(text);
    if (requestId === null) return corsJson({ error: "invalid request" }, 422);
    const verifiedRequestId = requestId;

    const response = await authGate(
      new Request(request.url, { method: "POST", headers: request.headers, body: text, signal: request.signal }),
      async (ctx) => {
        // The gateway verifies the JWT before this callback; a caller without
        // claims is refused here so the database never sees an unauthenticated
        // RPC, and the database re-checks `data_delete` and the case holder.
        if (!ctx.userClaims?.id) return corsJson({ error: "missing credentials" }, 401);
        try {
          const result = await handleStaffPurge(store(ctx.supabase, ctx.supabaseAdmin), verifiedRequestId);
          return corsJson(result.body, result.status);
        } catch {
          return corsJson({ error: "account deletion unavailable" }, 503);
        }
      },
    );
    // The auth wrapper rejects before the callback, so those responses carry no
    // browser contract. Without it Chromium reports an opaque network failure
    // instead of the real 401.
    if (response.headers.has("access-control-allow-origin")) return response;
    const headers = new Headers(response.headers);
    for (const [name, value] of Object.entries(corsHeaders())) headers.set(name, value);
    return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
  };
}

export default { fetch: createStaffDeleteHandler() };
