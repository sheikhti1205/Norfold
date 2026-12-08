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
 * One invocation runs under an explicit wall-clock budget rather than a raw
 * batch count: it stops claiming before the Edge runtime limit, sizes each claim
 * to the time that is left, bounds every single object's removal, and leaves
 * anything it did not finish leased for a later run instead of acknowledging it.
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

/** Batches per invocation (a hard ceiling under the time budget). */
export const MAX_BATCHES_PER_INVOCATION = 10;

/**
 * Wall-clock budget for one invocation, under the Edge 60 s limit: the sweep
 * stops claiming new work well before the runtime would kill it mid-batch.
 */
export const CLEANUP_BUDGET_MS = 45_000;

/** Upper bound for one object's Storage removal before it is left leased. */
export const PER_OBJECT_TIMEOUT_MS = 5_000;

/** Estimated wall clock one object needs, used to size a claim to the budget. */
export const PER_OBJECT_ALLOWANCE_MS = 1_000;

/** No new batch starts with less time than this left. */
export const MIN_CLAIM_WINDOW_MS = 2_000;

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
  /** Claimed rows the budget did not reach; their lease reclaims them later. */
  unattempted: string[];
  /** Claim reasons in this batch, for retry/backlog metrics. */
  reasons: Record<string, number>;
}

export interface CleanupResponse {
  status: number;
  body: Record<string, unknown>;
}

export interface CleanupOptions {
  maxBatches?: number;
  /** Override the wall-clock budget (tests and manual runs). */
  budgetMs?: number;
  /** Clock seam; defaults to `Date.now`. */
  now?: () => number;
}

export interface SweepOptions {
  /** Absolute time (ms, same clock as `now`) after which no row is attempted. */
  deadline?: number;
  now?: () => number;
  perObjectTimeoutMs?: number;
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
 * the removals that succeeded. A failed or timed-out removal stays leased and
 * is reclaimed after the stale-lease window, so no key is lost and none is
 * acked early. The caller's deadline is checked before every row: a batch that
 * runs out of time leaves the rest leased instead of dying mid-request.
 */
export async function sweepBatch(
  clients: CleanupClients,
  limit: number,
  options: SweepOptions = {},
): Promise<BatchResult> {
  const now = options.now ?? Date.now;
  const deadline = options.deadline ?? Number.POSITIVE_INFINITY;
  const perObjectTimeoutMs = options.perObjectTimeoutMs ?? PER_OBJECT_TIMEOUT_MS;
  const claimed = await clients.queue.claim(limit);
  if (claimed.error) throw new Error(`claim failed: ${claimed.error.message}`);
  const rows = claimed.rows ?? [];
  if (rows.length === 0) {
    return { claimed: 0, removed: [], failed: [], acked: 0, unattempted: [], reasons: {} };
  }
  const bucket = clients.storage.from(CLEANUP_BUCKET);
  const removed: string[] = [];
  const failed: string[] = [];
  const unattempted: string[] = [];
  const reasons: Record<string, number> = {};
  for (const row of rows) reasons[row.reason] = (reasons[row.reason] ?? 0) + 1;
  for (const [index, row] of rows.entries()) {
    if (now() >= deadline) {
      unattempted.push(...rows.slice(index).map((pending) => pending.object_key));
      break;
    }
    const budget = Math.min(perObjectTimeoutMs, Math.max(1, deadline - now()));
    if (!(await removeWithDeadline(bucket, row.object_key, budget))) {
      failed.push(row.object_key);
      continue;
    }
    try {
      const ack = await clients.queue.done(row.attachment_id, row.object_key);
      if (ack.error) {
        console.warn(`cleanup-feedback-attachments: acknowledge failed for key: ${row.object_key}`);
        failed.push(row.object_key);
        continue;
      }
      removed.push(row.object_key);
    } catch {
      console.warn(`cleanup-feedback-attachments: acknowledge threw for key: ${row.object_key}`);
      failed.push(row.object_key);
    }
  }
  return { claimed: rows.length, removed, failed, acked: removed.length, unattempted, reasons };
}

/**
 * Remove one object, bounded by `timeoutMs`. The Storage client has no abort
 * signal, so the wait itself is bounded: a removal that outlives its slice is
 * reported failed and never acknowledged. The row keeps its lease and the next
 * run reclaims it, which is the safe outcome for a slow store.
 */
async function removeWithDeadline(
  bucket: CleanupStorageAdmin,
  objectKey: string,
  timeoutMs: number,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      bucket.remove([objectKey]),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("remove timed out")), timeoutMs);
      }),
    ]);
    if (result.error) {
      console.warn(`cleanup-feedback-attachments: storage remove failed for key: ${objectKey}`);
      return false;
    }
    return true;
  } catch {
    console.warn(`cleanup-feedback-attachments: storage remove exceeded its slice for key: ${objectKey}`);
    return false;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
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

async function runAuthorizedCleanup(
  clients: CleanupClients,
  options: CleanupOptions = {},
): Promise<CleanupResponse> {
  const maxBatches = options.maxBatches ?? MAX_BATCHES_PER_INVOCATION;
  const now = options.now ?? Date.now;
  const budgetMs = Math.max(options.budgetMs ?? CLEANUP_BUDGET_MS, MIN_CLAIM_WINDOW_MS);
  const startedAt = now();
  const deadline = startedAt + budgetMs;
  let claimed = 0;
  let removed = 0;
  let acked = 0;
  const failedKeys: string[] = [];
  const unattemptedKeys: string[] = [];
  const reasons: Record<string, number> = {};
  let batches = 0;
  // Only a claim that returns nothing proves the queue drained. Hitting the
  // per-invocation batch or time budget first leaves work for the next run.
  let drained = false;
  let stopped: "drained" | "batch-budget" | "time-budget" = "batch-budget";
  try {
    for (let i = 0; i < maxBatches; i++) {
      const remaining = deadline - now();
      if (remaining < MIN_CLAIM_WINDOW_MS) {
        stopped = "time-budget";
        break;
      }
      // Size the claim to the time that is actually left: a full batch of 100
      // can outlive a nearly-spent budget, and an over-claimed batch strands
      // rows on their lease until the stale window passes.
      const limit = Math.max(
        1,
        Math.min(CLAIM_BATCH_SIZE, Math.floor(remaining / PER_OBJECT_ALLOWANCE_MS)),
      );
      const batch = await sweepBatch(clients, limit, { deadline, now });
      for (const [reason, count] of Object.entries(batch.reasons)) {
        reasons[reason] = (reasons[reason] ?? 0) + count;
      }
      if (batch.claimed === 0) {
        drained = true;
        stopped = "drained";
        break;
      }
      batches += 1;
      claimed += batch.claimed;
      removed += batch.removed.length;
      acked += batch.acked;
      failedKeys.push(...batch.failed);
      unattemptedKeys.push(...batch.unattempted);
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : "cleanup failed";
    return {
      status: 502,
      body: {
        error: message,
        claimed,
        removed,
        acked,
        failedKeys,
        unattempted: unattemptedKeys.length,
        batches,
        stopped: "error",
        elapsedMs: now() - startedAt,
        complete: false,
      },
    };
  }
  const elapsedMs = now() - startedAt;
  console.log(
    `cleanup-feedback-attachments: batches=${batches} claimed=${claimed} removed=${removed} ` +
      `acked=${acked} failed=${failedKeys.length} unattempted=${unattemptedKeys.length} ` +
      `stopped=${stopped} elapsedMs=${elapsedMs} reasons=${JSON.stringify(reasons)}`,
  );
  // `complete` is the honest answer to "is there nothing left to do": the queue
  // drained, every claimed object was removed, every removal was acked, and the
  // budget did not leave a claimed row unattempted.
  const complete = drained && failedKeys.length === 0 && unattemptedKeys.length === 0 && acked === removed;
  return {
    status: 200,
    body: {
      claimed,
      removed,
      acked,
      failedKeys,
      unattempted: unattemptedKeys.length,
      batches,
      stopped,
      elapsedMs,
      reasons,
      complete,
    },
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
