/**
 * Account purge primitives shared by the self-service and staff deletion
 * paths.
 *
 * The two paths must sweep exactly the same namespaces and delete the same two
 * rows, so the inventory and the sweep live here once. A namespace added to a
 * future bucket must be added here in the same change; the Node guard
 * supabase/tests/delete_account_bucket_coverage.test.mjs fails otherwise.
 *
 * Storage is swept first because files are unrecoverable once the profile row
 * cascades. Every sweep lists at offset 0 until the prefix is empty: a
 * successful remove shrinks the set, so re-listing 0 always advances and a page
 * past the first is never missed. A full remove that is followed by an
 * identical page is the silent-no-op stall the guard catches.
 */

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

export interface TableAdmin {
  delete(): {
    eq(column: string, value: string): Promise<{
      error: { message: string } | null;
    }>;
  };
}

export interface AccountPurgeClients {
  storage: { from(bucket: string): StorageAdmin };
  from(table: string): TableAdmin;
}

const STORAGE_PAGE_SIZE = 1000;

/**
 * Every storage namespace a user's bytes can live in (FBX-023, and the
 * 10 December audit's A03). Mirrors public.norfold_storage_account() and the
 * fail-closed bucket list in
 * supabase/migrations/20261210030000_account_deletion_hardening.sql.
 *
 * Key shapes:
 *   norfold-images/<uid>/…              legacy report photos
 *   norfold-images/avatars/<uid>/…      avatars
 *   norfold-comment-media/<uid>/…       comment attachments
 *   norfold-report-media/<uid>/…        current private report photos
 *   norfold-chat-files/files/<uid>/…    private chat documents
 *   norfold-feedback-attachments/<uid>/ feedback attachments
 */
export const OWNED_STORAGE_NAMESPACES: readonly {
  bucket: string;
  prefixFor(uid: string): string;
}[] = [
  { bucket: "norfold-images", prefixFor: (uid: string) => `${uid}/` },
  { bucket: "norfold-images", prefixFor: (uid: string) => `avatars/${uid}/` },
  { bucket: "norfold-comment-media", prefixFor: (uid: string) => `${uid}/` },
  { bucket: "norfold-report-media", prefixFor: (uid: string) => `${uid}/` },
  { bucket: "norfold-chat-files", prefixFor: (uid: string) => `files/${uid}/` },
  { bucket: "norfold-feedback-attachments", prefixFor: (uid: string) => `${uid}/` },
];

async function sweepNamespace(
  bucket: StorageAdmin,
  prefix: string,
  progress: { removed: number },
  depth = 0,
): Promise<void> {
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
 * Sweeps every registered namespace for one account. Throws with the count of
 * already-removed objects on the error so a mid-sweep failure is reported as
 * partial progress, never as "nothing was deleted".
 */
export async function sweepUserStorage(
  clients: AccountPurgeClients,
  uid: string,
): Promise<{ storageRemoved: number }> {
  const progress = { removed: 0 };
  try {
    for (const namespace of OWNED_STORAGE_NAMESPACES) {
      await sweepNamespace(clients.storage.from(namespace.bucket), namespace.prefixFor(uid), progress);
    }
  } catch (err) {
    throw Object.assign(err instanceof Error ? err : new Error("storage sweep failed"), {
      storageRemoved: progress.removed,
    });
  }
  return { storageRemoved: progress.removed };
}

/** Removes the profile row, which cascades every table that references it. */
export async function deleteUserProfile(clients: AccountPurgeClients, uid: string): Promise<void> {
  const deleted = await clients.from("users").delete().eq("id", uid);
  if (deleted.error) throw new Error(`profile delete failed: ${deleted.error.message}`);
}
