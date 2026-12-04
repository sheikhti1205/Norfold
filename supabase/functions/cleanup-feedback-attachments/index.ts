/**
 * cleanup-feedback-attachments — Supabase Edge Function (feedback-byte sweep).
 *
 * The feedback channel stores optional files in the private
 * `norfold-feedback-attachments` bucket. Deleting a submission, deleting an
 * account or discarding a draft cascades the metadata row, never the Storage
 * bytes. `norfold_claim_feedback_cleanup` (migration 20261204101000) is the
 * single claim point:
 *
 *   - it tombstones abandoned drafts (`retiring_at` + an exact-key queue row)
 *     under the row lock, so a submit can never link a draft after its bytes are
 *     due for removal;
 *   - it leases already-queued keys (metadata-delete cascades or an earlier
 *     abandoned claim), so two workers cannot both sweep the same key and a
 *     crash is reclaimed after the stale-lease window;
 *   - it adopts orphaned uploads whose bytes landed before the staging RPC, so
 *     a session that died between upload and registration does not strand bytes
 *     forever.
 *
 * This worker removes each claimed object through the Storage API and only then
 * calls `norfold_feedback_cleanup_done`, which clears the exact queue row (the
 * tombstone) and, for a claimed draft, its metadata. A failed removal leaves the
 * row leased; the next run reclaims it. Responses carry counts and object keys
 * only, never a file's content.
 *
 * Production authorization mirrors cleanup-report-media: the canonical server
 * wrapper verifies a secret API key in `apikey`. Anonymous and ordinary user
 * credentials cannot sweep. The legacy pure orchestration adapter below is
 * test-only; its cron/bearer signature is not a deployed HTTP authentication
 * path.
 */
import { withSupabase, type SupabaseEnv } from "npm:@supabase/server@1.6.0";

/** Bucket holding feedback files (sweep target). */
export const CLEANUP_BUCKET = "norfold-feedback-attachments";

/** Rows claimed per batch (the SQL clamp is 1..100). */
export const CLAIM_BATCH_SIZE = 100;

/** Batches per invocation (timeout bound: finish started batches, then stop). */
export const MAX_BATCHES_PER_INVOCATION = 10;

export interface ClaimRow {
  attachment_id: string;
  object_key: string;
  reason: string;
}

export interface QueueAdmin {
  claim(limit: number): Promise<{
    rows: ClaimRow[] | null;
    error: { message: string } | null;
  }>;
  done(attachmentId: string, objectKey: string): Promise<{
    error: { message: string } | null;
  }>;
}

export interface CleanupStorageAdmin {
  remove(paths: string[]): Promise<{ error: { message: string } | null }>;
}

export interface CleanupClients {
  queue: QueueAdmin;
  storage: { from(bucket: string): CleanupStorageAdmin };
}

export interface CleanupEnv {
  serviceRoleKey: string;
  cronSecret: string;
}

export interface BatchResult {
  claimed: number;
  removed: string[];
  failed: string[];
  acked: number;
}

export interface CleanupResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface CleanupOptions {
  maxBatches?: number;
}

/** Extracts the Bearer token; null when absent or malformed (never throws). */
export function extractBearer(header: string | null): string | null {
  if (!header) return null;
  const match = /^Bearer\s+(\S+)$/.exec(header.trim());
  return match ? match[1] : null;
}

/**
 * Internal-only gate: true when the caller proves scheduler identity via the
 * service-role key or the cron secret. User JWTs match neither and are rejected.
 */
export function isAuthorized(
  authHeader: string | null,
  cronHeader: string | null,
  env: CleanupEnv,
): boolean {
  if (env.cronSecret !== "" && cronHeader !== null && cronHeader === env.cronSecret) return true;
  const bearer = extractBearer(authHeader);
  if (env.serviceRoleKey !== "" && bearer !== null && bearer === env.serviceRoleKey) return true;
  return false;
}

/**
 * One claim batch: claim, remove each exact key in isolation, acknowledge only
 * the removals that succeeded. A failed removal stays leased and is reclaimed
 * after the stale-lease window, so no key is lost and none is acked early.
 */
export async function sweepBatch(clients: CleanupClients, limit: number): Promise<BatchResult> {
  const claimed = await clients.queue.claim(limit);
  if (claimed.error) throw new Error(`claim failed: ${claimed.error.message}`);
  const rows = claimed.rows ?? [];
  if (rows.length === 0) return { claimed: 0, removed: [], failed: [], acked: 0 };
  const bucket = clients.storage.from(CLEANUP_BUCKET);
  const removed: string[] = [];
  const failed: string[] = [];
  for (const row of rows) {
    try {
      const { error } = await bucket.remove([row.object_key]);
      if (error) {
        console.warn(`cleanup-feedback-attachments: storage remove failed for key: ${row.object_key}`);
        failed.push(row.object_key);
        continue;
      }
      const ack = await clients.queue.done(row.attachment_id, row.object_key);
      if (ack.error) {
        console.warn(`cleanup-feedback-attachments: acknowledge failed for key: ${row.object_key}`);
        failed.push(row.object_key);
        continue;
      }
      removed.push(row.object_key);
    } catch {
      console.warn(`cleanup-feedback-attachments: storage remove threw for key: ${row.object_key}`);
      failed.push(row.object_key);
    }
  }
  return { claimed: rows.length, removed, failed, acked: removed.length };
}

/**
 * Full orchestration: gate, then bounded claim/remove/ack batches. Every branch
 * returns an explicit status + body carrying counts and storage keys only.
 */
export async function handleCleanup(
  clients: CleanupClients,
  authHeader: string | null,
  cronHeader: string | null,
  env: CleanupEnv,
  options: CleanupOptions = {},
): Promise<CleanupResponse> {
  if (!isAuthorized(authHeader, cronHeader, env)) {
    const missing = extractBearer(authHeader) === null && (cronHeader === null || cronHeader === "");
    return { status: 401, body: { error: missing ? "missing credentials" : "invalid credentials" } };
  }
  return runAuthorizedCleanup(clients, options);
}

async function runAuthorizedCleanup(clients: CleanupClients, options: { maxBatches?: number } = {}): Promise<CleanupResponse> {
  const maxBatches = options.maxBatches ?? MAX_BATCHES_PER_INVOCATION;
  let claimed = 0;
  let removed = 0;
  let acked = 0;
  const failedKeys: string[] = [];
  let batches = 0;
  // Only a claim that returns nothing proves the queue drained. Hitting the
  // per-invocation batch budget first leaves work for the next run.
  let drained = false;
  try {
    for (let i = 0; i < maxBatches; i++) {
      const batch = await sweepBatch(clients, CLAIM_BATCH_SIZE);
      if (batch.claimed === 0) { drained = true; break; }
      batches += 1;
      claimed += batch.claimed;
      removed += batch.removed.length;
      acked += batch.acked;
      failedKeys.push(...batch.failed);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "cleanup failed";
    return {
      status: 502,
      body: { error: message, claimed, removed, acked, failedKeys, batches, complete: false },
    };
  }
  console.log(
    `cleanup-feedback-attachments: batches=${batches} claimed=${claimed} removed=${removed} acked=${acked} failed=${failedKeys.length}`,
  );
  // `complete` is the honest answer to "is there nothing left to do": the queue
  // drained, every claimed object was removed, and every removal was acked.
  const complete = drained && failedKeys.length === 0 && acked === removed;
  return {
    status: 200,
    body: { claimed, removed, acked, failedKeys, batches, complete },
  };
}

function jsonResponse(response: CleanupResponse): Response {
  return new Response(JSON.stringify(response.body), {
    status: response.status,
    headers: { "content-type": "application/json" },
  });
}

/** The scheduled and manual HTTP paths share the same bounded batch control. */
export async function handleCleanupRequest(req: Request, clients: CleanupClients, env: CleanupEnv): Promise<Response> {
  if (req.method !== "POST") return jsonResponse({ status: 405, body: { error: "method not allowed" } });
  const auth = req.headers.get("authorization");
  const cron = req.headers.get("x-cleanup-secret");
  if (!isAuthorized(auth, cron, env)) return jsonResponse({ status: 401, body: { error: "invalid credentials" } });
  return authorizedCleanupRequest(req, clients);
}

async function authorizedCleanupRequest(req: Request, clients: CleanupClients): Promise<Response> {
  let maxBatches = MAX_BATCHES_PER_INVOCATION;
  try {
    const text = await req.text();
    if (text.length > 1024) throw new Error("body too large");
    const body: unknown = text.trim() ? JSON.parse(text) : {};
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("invalid body");
    if ("max_batches" in body) {
      const value = body.max_batches;
      if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_BATCHES_PER_INVOCATION) {
        throw new Error("invalid batch limit");
      }
      maxBatches = value;
    }
  } catch {
    return jsonResponse({ status: 400, body: { error: "max_batches must be an integer from 1 to 10" } });
  }
  return jsonResponse(await runAuthorizedCleanup(clients, { maxBatches }));
}

type CleanupDatabase = {
  public: {
    Tables: Record<string, never>; Views: Record<string, never>;
    Functions: {
      norfold_claim_feedback_cleanup: {
        Args: { p_limit: number };
        Returns: { attachment_id: string; object_key: string; reason: string }[];
      };
      norfold_feedback_cleanup_done: {
        Args: { p_attachment_id: string; p_object_key: string };
        Returns: null;
      };
    };
    Enums: Record<string, never>; CompositeTypes: Record<string, never>;
  };
};

/** The production boundary uses the same secret-key owner as chat maintenance. */
export function createFeedbackCleanupEndpoint(env?: Partial<SupabaseEnv>, transport: typeof fetch = fetch) {
  return withSupabase<CleanupDatabase>({ auth: "secret", cors: false, env,
    errors: { detailed: false }, supabaseOptions: { global: { fetch: transport } },
  }, async (req, ctx): Promise<Response> => {
    if (req.method !== "POST") {
      return new Response(JSON.stringify({ error: "method not allowed" }), {
        status: 405,
        headers: { "content-type": "application/json" },
      });
    }
    const supabase = ctx.supabaseAdmin;
    const clients: CleanupClients = {
      queue: {
        claim: async (limit: number) => {
          const { data, error } = await supabase.rpc("norfold_claim_feedback_cleanup", { p_limit: limit });
          if (error) return { rows: null, error: { message: error.message } };
          return { rows: (data ?? []) as ClaimRow[], error: null };
        },
        done: async (attachmentId: string, objectKey: string) => {
          const { error } = await supabase.rpc("norfold_feedback_cleanup_done", {
            p_attachment_id: attachmentId,
            p_object_key: objectKey,
          });
          return { error: error ? { message: error.message } : null };
        },
      },
      storage: {
        from: (bucket: string) => supabase.storage.from(bucket) as unknown as CleanupStorageAdmin,
      },
    };
    return authorizedCleanupRequest(req, clients);
  });
}

export default { fetch: createFeedbackCleanupEndpoint() };
