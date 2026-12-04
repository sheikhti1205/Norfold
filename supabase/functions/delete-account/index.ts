/**
 * delete-account — Supabase Edge Function (FBA-036).
 *
 * Self-serve account deletion. The caller presents their own session JWT
 * (`Authorization: Bearer <jwt>`); the function resolves the uid from that
 * JWT via `auth.getUser()` and deletes ONLY that uid. There is no uid
 * parameter, so one account can never delete another — cross-user deletion
 * is impossible by construction, and RLS is bypassed only through the
 * service-role client inside this function.
 *
 * Purge order (each step scoped to the JWT uid):
 *   1. every owned storage namespace (OWNED_STORAGE_NAMESPACES: legacy
 *      legacy report photos under `norfold-images/<uid>/`, avatars under
 *      `norfold-images/avatars/<uid>/`, comment attachments under
 *      `norfold-comment-media/<uid>/`, current report photos under
 *      `norfold-report-media/<uid>/`) — offset-0-until-empty sweep with
 *      a no-progress stall guard;
 *   2. `public.users` row — every user-owned table references it
 *      `on delete cascade` (item_posts, comments, reactions, ratings,
 *      verification_challenges, uploads, notifications, device_tokens,
 *      notification_preferences, push_reply_tokens);
 *   3. the auth user via `auth.admin.deleteUser`.
 *
 * A later step never runs after an earlier failure; the response reports
 * exactly what was removed (`storageRemoved`, `profileDeleted`,
 * `authDeleted`) so partial progress is never presented as complete.
 *
 * PRE-FLIGHT: the last admin cannot delete the account. The database trigger
 * (`20261023030000_last_admin_deletion_guard.sql`) refuses that deletion at
 * the profile-row delete — but by then the storage fence is committed and
 * every photo, avatar and comment attachment is already swept, and the fence
 * has no un-fence path. So the function asks the database FIRST, before any
 * destructive step, and answers 409 with the server's own sentence. The
 * trigger stays as the client-independent backstop.
 *
 * Required function environment (set with `supabase secrets set`):
 * - `SUPABASE_URL`, `SUPABASE_SECRET_KEYS` — injected by the runtime.
 *
 * Pure orchestration (`handleDelete`, `purgeUserData`, `extractBearer`) is
 * dependency-injected for unit tests: `deno test supabase/functions/delete-account/`.
 */
import { createAdminClient } from "npm:@supabase/server@1.6.0/core";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.116.0";

const STORAGE_PAGE_SIZE = 1000;

export interface StorageObject {
  name: string;
  /** Supabase folder entries have a null id; they are not removable objects. */
  id: string | null;
}

export interface StorageAdmin {
  list(prefix: string, options: { limit: number; offset: number }): Promise<{
    data: StorageObject[] | null;
    error: { message: string } | null;
  }>;
  remove(paths: string[]): Promise<{ data: { name: string }[] | null; error: { message: string } | null }>;
}

/**
 * Every storage namespace a user's bytes can live in (FBX-023). Registered
 * here so account deletion sweeps ALL of them; a namespace added elsewhere
 * MUST be registered here in the same change, or deletion orphans it.
 *
 * COVERAGE RULE (new bucket/prefix gate, enforced by index.test.ts):
 *   1. Any change that writes user-owned bytes to Storage under a NEW
 *      (bucket, first-prefix-segment) combination MUST append an entry here
 *      in the SAME change — reviewer must reject the change otherwise.
 *      Known-writer inventory: report photos -> ("norfold-images", `<uid>/`),
 *      avatars -> ("norfold-images", `avatars/<uid>/`), comment media ->
 *      ("norfold-comment-media", `<uid>/`).
 *   2. Every prefixFor(uid) MUST embed the uid and MUST end with "/"; a
 *      prefix that is empty, "/", or uid-free would sweep (or miss) another
 *      account's objects and is rejected by test.
 *   3. The sweep lists each namespace at offset 0 until empty (remove
 *      shrinks the set, so re-listing 0 always advances); offset-walking
 *      past page 0 is forbidden — see sweepNamespace and the >2000-object
 *      regression test.
 */
export const OWNED_STORAGE_NAMESPACES: readonly {
  bucket: string;
  prefixFor(uid: string): string;
}[] = [
  { bucket: "norfold-images", prefixFor: (uid: string) => `${uid}/` },
  { bucket: "norfold-images", prefixFor: (uid: string) => `avatars/${uid}/` },
  { bucket: "norfold-comment-media", prefixFor: (uid: string) => `${uid}/` },
  // P11: report photos moved to a private bucket that Storage signs only while
  // the caller can read the owning report. Deletion still sweeps the namespace
  // directly, and the queued report-media sweep covers any object this misses.
  { bucket: "norfold-report-media", prefixFor: (uid: string) => `${uid}/` },
  // 20261112170000: private documents/video/audio per conversation. The object
  // key is `files/<sender uid>/<conversation id>/<uuid>-<name>`, so the account
  // sweep uses the uid segment, not the bucket root.
  { bucket: "norfold-chat-files", prefixFor: (uid: string) => `files/${uid}/` },
  // 20261204101000: private feedback attachments, keyed `<uid>/<uuid>.<ext>`.
  // The sweep removes the caller's own folder; abandoned drafts left by an
  // account that never deletes are separately reclaimed by the feedback
  // cleanup RPCs in the same migration.
  { bucket: "norfold-feedback-attachments", prefixFor: (uid: string) => `${uid}/` },
];

export interface TableAdmin {
  delete(): {
    eq(column: string, value: string): Promise<{
      error: { message: string } | null;
    }>;
  };
}

export interface AuthAdmin {
  deleteUser(uid: string): Promise<{ error: { message: string } | null }>;
}

export interface DeletionAuth {
  getUser(jwt: string): Promise<{
    data: { user: { id: string } | null };
    error: { message: string } | null;
  }>;
  admin: AuthAdmin;
}

export interface DeletionClients {
  /** Atomic admission, not a read check. Never sweep without a valid receipt. */
  beginDeletion(uid: string): Promise<DeletionAdmission>;
  storage: { from(bucket: string): StorageAdmin };
  from(table: string): TableAdmin;
  auth: DeletionAuth;
}

export type DeletionAdmission =
  | { status: "admitted"; user_id: string; admission_id: string }
  | { status: "blocked"; user_id: string; code: "LAST_ADMIN_DELETION_BLOCKED" };

function validateAdmission(data: unknown, uid: string): DeletionAdmission {
  if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("admission unavailable");
  const r = data as Record<string, unknown>;
  if (r.user_id !== uid || Object.keys(r).length !== 3) throw new Error("admission unavailable");
  if (r.status === "blocked" && r.code === "LAST_ADMIN_DELETION_BLOCKED") {
    return { status: "blocked", user_id: uid, code: "LAST_ADMIN_DELETION_BLOCKED" };
  }
  if (r.status === "admitted" && typeof r.admission_id === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(r.admission_id)) {
    return { status: "admitted", user_id: uid, admission_id: r.admission_id };
  }
  throw new Error("admission unavailable");
}

/**
 * The refusal the database guard raises, byte-for-byte. The database owns the
 * rule (public.norfold_is_last_admin); this copy is the sentence the
 * function hands back, and the static guard
 * (supabase/tests/last_admin_deletion_guard_parity.test.mjs) asserts the two
 * copies are identical so they cannot drift apart.
 */
export const LAST_ADMIN_DELETION_REFUSAL =
  "This is the only admin account. Promote another admin before deleting this one.";

export interface PurgeResult {
  storageRemoved: number;
  profileDeleted: boolean;
  authDeleted: boolean;
}

/** Extracts the Bearer JWT; null when absent or malformed (never throws). */
export function extractBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Removes every object under `prefix` with an offset-0-until-empty loop:
 * a successful `remove` shrinks the set, so re-listing offset 0 always
 * advances and a page past the first can never be missed (the old
 * offset-walk left orphans whenever remove shrank the set underneath it).
 * The no-progress stall guard trips when a full remove is followed by an
 * identical page — the silent-no-op case that would otherwise spin
 * forever. Throws with the provider message on any list/remove failure.
 */
async function sweepNamespace(bucket: StorageAdmin, prefix: string, progress: { removed: number }, depth = 0): Promise<void> {
  if (depth > 32) throw new Error("storage folder depth exceeded");
  for (;;) {
    const listed = await bucket.list(prefix, { limit: STORAGE_PAGE_SIZE, offset: 0 });
    if (listed.error) throw new Error(`storage list failed: ${listed.error.message}`);
    const entries = listed.data ?? [];
    if (entries.length === 0) return;
    const before = progress.removed;
    for (const entry of entries) {
      if (!entry.name || entry.name === "." || entry.name === ".." || /[\\/]/.test(entry.name) || entry.name.includes(String.fromCharCode(0))) {
        throw new Error("invalid storage entry");
      }
      if (entry.id === null) await sweepNamespace(bucket, `${prefix}${entry.name}/`, progress, depth + 1);
    }
    const paths = entries.filter((entry) => entry.id !== null).map((entry) => `${prefix}${entry.name}`);
    if (paths.length > 0) {
      const removedNow = await bucket.remove(paths);
      if (removedNow.error) throw new Error(`storage remove failed: ${removedNow.error.message}`);
      const confirmed = new Set((removedNow.data ?? []).map((entry) => entry.name).filter((name) => paths.includes(name)));
      progress.removed += confirmed.size;
      if (confirmed.size !== paths.length) throw new Error("storage sweep stalled: removal not confirmed");
    }
    if (progress.removed === before) throw new Error("storage sweep stalled: no objects removed");
  }
}

/**
 * Removes the user's storage objects across every registered namespace and
 * the profile row. Storage first (files are unrecoverable once the row
 * cascades), then the `users` row which cascades every owned table. Throws
 * on the first failure so the caller can report partial progress honestly;
 * the error carries the count already removed so a mid-sweep failure never
 * reads as "nothing was deleted".
 */
export async function purgeUserData(
  clients: DeletionClients,
  uid: string,
): Promise<{ storageRemoved: number }> {
  const progress = { removed: 0 };
  try {
    for (const namespace of OWNED_STORAGE_NAMESPACES) {
      await sweepNamespace(
        clients.storage.from(namespace.bucket),
        namespace.prefixFor(uid),
        progress,
      );
    }
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error("storage sweep failed"), {
      storageRemoved: progress.removed,
    });
  }
  const deleted = await clients.from("users").delete().eq("id", uid);
  if (deleted.error) {
    // The storage files are already gone: carry the count on the error so
    // the caller reports partial progress instead of zero.
    throw Object.assign(new Error(`profile delete failed: ${deleted.error.message}`), {
      storageRemoved: progress.removed,
    });
  }
  return { storageRemoved: progress.removed };
}

/** Deletes the auth user. Throws with the provider message on failure. */
export async function deleteAuthUser(clients: DeletionClients, uid: string): Promise<void> {
  const { error } = await clients.auth.admin.deleteUser(uid);
  if (error) throw new Error(`auth delete failed: ${error.message}`);
}

export interface DeleteResponse {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Full orchestration: resolve the uid from the JWT, purge, delete auth.
 * Every branch returns an explicit status + body; the uid in the response
 * always echoes the JWT-resolved uid, never a caller-supplied one.
 */
export async function handleDelete(
  clients: DeletionClients,
  authHeader: string | null,
): Promise<DeleteResponse> {
  const jwt = extractBearer(authHeader);
  if (!jwt) return { status: 401, body: { error: "missing credentials" } };
  let verified;
  try { verified = await clients.auth.getUser(jwt); }
  catch { return { status: 503, body: { error: "session verification unavailable" } }; }
  const { data, error } = verified;
  const uid = data?.user?.id ?? null;
  if (error || !uid) return { status: 401, body: { error: "invalid session" } };

  // Admission atomically decides, removes privileges, audits and fences.
  // A lost acknowledgement may follow a commit: retry the same reservation,
  // never infer permission from a timeout or malformed response.
  let admission: DeletionAdmission;
  try {
    admission = validateAdmission(await clients.beginDeletion(uid), uid);
  } catch {
    return { status: 503, body: { error: "account deletion admission could not be confirmed" } };
  }
  if (admission.status === "blocked") {
    return {
      status: 409,
      body: {
        error: LAST_ADMIN_DELETION_REFUSAL,
        code: "LAST_ADMIN_DELETION_BLOCKED",
        uid,
        storageRemoved: 0,
        profileDeleted: false,
        authDeleted: false,
      },
    };
  }

  let storageRemoved = 0;
  try {
    ({ storageRemoved } = await purgeUserData(clients, uid));
  } catch (err) {
    const message = err instanceof Error ? err.message : "purge failed";
    const progress =
      typeof (err as { storageRemoved?: unknown } | null)?.storageRemoved === "number"
        ? (err as { storageRemoved: number }).storageRemoved
        : 0;
    return { status: 502, body: { error: message, code: "ACCOUNT_DELETION_PENDING", uid, storageRemoved: progress, profileDeleted: false, authDeleted: false } };
  }
  try {
    await deleteAuthUser(clients, uid);
  } catch (err) {
    const message = err instanceof Error ? err.message : "auth delete failed";
    return { status: 502, body: { error: message, code: "ACCOUNT_DELETION_PENDING", uid, storageRemoved, profileDeleted: true, authDeleted: false } };
  }
  return { status: 200, body: { uid, storageRemoved, profileDeleted: true, authDeleted: true } };
}

const CORS_HEADERS = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "POST, OPTIONS",
  "access-control-allow-headers": "authorization, apikey, content-type, x-client-info, x-supabase-client-platform, x-supabase-client-platform-version, x-supabase-client-runtime, x-supabase-client-runtime-version",
};

function jsonResponse(response: DeleteResponse): Response {
  return new Response(JSON.stringify(response.body), {
    status: response.status,
    headers: { ...CORS_HEADERS, "content-type": "application/json" },
  });
}

/** Typed SDK adapter: compiler checks the real getUser/admin/storage boundary. */
export function deletionClients(client: SupabaseClient): DeletionClients {
  return {
    beginDeletion: async (uid) => {
      const { data, error } = await client.rpc("norfold_begin_account_deletion", { p_user_id: uid });
      if (error?.code === "42501" && error.details === "LAST_ADMIN_DELETION_BLOCKED" && error.message === LAST_ADMIN_DELETION_REFUSAL) {
        return { status: "blocked", user_id: uid, code: "LAST_ADMIN_DELETION_BLOCKED" };
      }
      if (error) throw new Error("account deletion fence unavailable");
      return validateAdmission(data, uid);
    },
    auth: { getUser: (jwt) => client.auth.getUser(jwt), admin: { deleteUser: (uid) => client.auth.admin.deleteUser(uid) } },
    storage: { from: (bucket) => ({
      list: (prefix, options) => client.storage.from(bucket).list(prefix, options),
      remove: (paths) => client.storage.from(bucket).remove(paths),
    }) },
    from: (table) => ({ delete: () => ({ eq: async (column, value) => await client.from(table).delete().eq(column, value) }) }),
  };
}

export function createDeletionHandler(clients: () => DeletionClients = () => deletionClients(createAdminClient())) {
  return async (req: Request): Promise<Response> => {
    if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS_HEADERS });
    if (req.method !== "POST") return jsonResponse({ status: 405, body: { error: "method not allowed" } });
    if (!extractBearer(req.headers.get("authorization"))) return jsonResponse({ status: 401, body: { error: "missing credentials" } });
    try { return jsonResponse(await handleDelete(clients(), req.headers.get("authorization"))); }
    catch { return jsonResponse({ status: 503, body: { error: "account deletion unavailable" } }); }
  };
}

export default { fetch: createDeletionHandler() };
