/**
 * account-deletion-request — Supabase Edge Function.
 *
 * Public intake for Google Play policy 13327111: a person who can no longer
 * sign in can ask for their account and data to be deleted. This function
 * ONLY files a request. It never deletes anything and never calls
 * `auth.admin.deleteUser`.
 *
 * The authenticated `delete-account` function remains the only deletion path.
 * It is untouched by this function: that path resolves the uid from a session
 * JWT and can delete only that uid.
 *
 * Contract:
 *   - No user JWT is required or read. The handler ignores `Authorization`;
 *     deploy with `--no-verify-jwt` so the gateway does not demand a session.
 *   - The body is `{ email: string, reason?: string | null }`, read as a
 *     stream and cut off one byte past 4 KiB rather than buffered first. The
 *     read also has a deadline, so a stalled upload cannot pin a worker. The
 *     address is trimmed, lower-cased, length-bounded and shape-checked.
 *     The optional reason is trimmed and bounded to 500 characters.
 *   - The function returns the SAME 202 response for every well-formed
 *     request. It never looks up an account, so it cannot be used to learn
 *     whether an address has a Norfold account. Malformed input is refused on
 *     its own shape, never on account state.
 *   - The request is written through the service-role-only RPC
 *     `norfold_file_account_deletion_request`. That RPC normalises again and
 *     coalesces repeat submissions for one address into one open row.
 *
 * No notification email is sent: this repository has no mail helper, and
 * adding a provider integration is outside this change. The page states that
 * we may contact the requester at the address they provide.
 *
 * Deploy with:
 *   supabase functions deploy account-deletion-request --no-verify-jwt --yes
 * after the `20261201191000_account_deletion_requests` migration is live.
 *
 * Pure request handling is injectable for Deno tests:
 *   deno test supabase/functions/account-deletion-request/
 */
import { createAdminClient } from "npm:@supabase/server@1.6.0/core";
import type { SupabaseClient } from "npm:@supabase/supabase-js@2.116.0";
import { corsJson, preflight } from "../_shared/cors.js";

/** The public page and this endpoint share these limits. */
export const MAX_EMAIL_LENGTH = 254;
export const MAX_REASON_LENGTH = 500;
export const MAX_BODY_BYTES = 4096;
/**
 * How long a body may keep arriving. A caller that opens a chunked upload and
 * then stalls holds a worker slot until the platform kills it; this ends the
 * read on our own terms instead.
 */
export const BODY_READ_DEADLINE_MS = 5000;

type BoundedBody =
  | { kind: "ok"; text: string }
  | { kind: "too-large" }
  | { kind: "timeout" }
  | { kind: "unreadable" };

/**
 * Read the request body as a stream and stop at the first byte past the cap.
 *
 * `await req.text()` buffers the whole body before any length check runs, so a
 * chunked request with no `content-length` can make the function hold far more
 * memory than the contract allows. Counting each chunk as it arrives keeps the
 * peak at the cap plus one chunk, and cancelling the reader hands the rest of
 * the upload back to the platform instead of draining it here.
 *
 * The deadline covers a body that trickles or stalls: the race resolves on the
 * timer, the reader is cancelled, and the caller gets a definite answer. Bytes
 * are decoded once at the end with a fatal decoder, so invalid UTF-8 is refused
 * as malformed rather than silently replaced.
 */
async function readBoundedBody(
  req: Request,
  maxBytes: number,
  deadlineMs: number,
): Promise<BoundedBody> {
  const body = req.body;
  if (!body) return { kind: "ok", text: "" };

  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), deadlineMs);
  });

  try {
    for (;;) {
      const step = await Promise.race([reader.read(), deadline]);
      if (step === "timeout") {
        await reader.cancel().catch(() => {});
        return { kind: "timeout" };
      }
      if (step.done) break;
      const chunk = step.value;
      if (!chunk) continue;
      total += chunk.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return { kind: "too-large" };
      }
      chunks.push(chunk);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return { kind: "unreadable" };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  try {
    return { kind: "ok", text: new TextDecoder("utf-8", { fatal: true }).decode(merged) };
  } catch {
    return { kind: "unreadable" };
  }
}

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * The characters an address and a reason may not contain: C0 controls other
 * than tab, LF and CR, plus DEL. Tabs and newlines stay allowed in a reason so
 * a person can write more than one line. Walking code points states that set
 * exactly, without encoding it as a regex character class.
 */
function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x08) return true;
    if (code === 0x0b || code === 0x0c) return true;
    if (code >= 0x0e && code <= 0x1f) return true;
    if (code === 0x7f) return true;
  }
  return false;
}

export interface DeletionRequestReceipt {
  error: { message?: unknown } | null;
}

/**
 * The admission receipt: `data` is the RPC's status word. Anything other than
 * ADMITTED means the request was not filed.
 */
export interface DeletionRequestAdmission {
  data: unknown;
  error: { message?: unknown } | null;
}

/** The one write this function is allowed to perform, and its gate. */
export interface DeletionRequestStore {
  admit(source: string): PromiseLike<DeletionRequestAdmission>;
  file(email: string, reason: string | null): PromiseLike<DeletionRequestReceipt>;
}

/**
 * How long a refused caller is asked to wait. Matches the rolling window in
 * `norfold_deletion_intake_limits()`.
 */
export const RETRY_AFTER_SECONDS = 3600;

/**
 * The client address to admit against. The platform's forwarded header is the
 * first value; a direct `x-real-ip` or Cloudflare header is the fallback. Only
 * an IP-shaped value is passed on, and a missing or odd value becomes "", which
 * counts against the aggregate budget alone. A caller can influence this header
 * on some deployments, which is why the aggregate bound is the one that must
 * hold.
 */
export function deletionRequestSource(req: Request): string {
  const forwarded = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() ?? "";
  const candidate = forwarded
    || (req.headers.get("x-real-ip") ?? "").trim()
    || (req.headers.get("cf-connecting-ip") ?? "").trim();
  return candidate.length > 0 && candidate.length <= 64 && /^[0-9a-fA-F:.]+$/.test(candidate)
    ? candidate
    : "";
}

export interface NormalizedReason {
  ok: boolean;
  reason: string | null;
}

/**
 * Trim, lower-case and validate an address. Returns null for anything that is
 * not a plausible single email address; never consults account state.
 */
export function normalizeDeletionRequestEmail(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const email = value.trim().toLowerCase();
  if (email.length < 3 || email.length > MAX_EMAIL_LENGTH) return null;
  if (/\s/.test(email) || hasControlCharacter(email)) return null;
  if (!EMAIL_PATTERN.test(email)) return null;
  return email;
}

/**
 * Trim an optional reason. `{ ok: false }` means it was present but unusable
 * (wrong type, too long, or containing control characters).
 */
export function normalizeDeletionRequestReason(value: unknown): NormalizedReason {
  if (value === undefined || value === null) return { ok: true, reason: null };
  if (typeof value !== "string") return { ok: false, reason: null };
  const reason = value.trim();
  if (reason.length > MAX_REASON_LENGTH || hasControlCharacter(reason)) {
    return { ok: false, reason: null };
  }
  return { ok: true, reason: reason.length === 0 ? null : reason };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface DeletionRequestOptions {
  /** Override the body-read deadline (tests use a short one). */
  bodyDeadlineMs?: number;
}

/**
 * The whole HTTP contract, independent of how the store was constructed.
 *
 * Every refusal describes the request's own shape. None of them can differ
 * because an account exists: the store is never asked about existence, and a
 * successful write returns one fixed body.
 */
export async function handleDeletionRequest(
  req: Request,
  store: DeletionRequestStore,
  options: DeletionRequestOptions = {},
): Promise<Response> {
  const preflightResponse = preflight(req);
  if (preflightResponse) return preflightResponse;
  if (req.method !== "POST") return corsJson({ error: "method not allowed" }, 405);

  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0) return corsJson({ error: "invalid request" }, 400);
    if (length > MAX_BODY_BYTES) return corsJson({ error: "request too large" }, 413);
  }

  const contentType = req.headers.get("content-type") ?? "";
  if (!/^application\/json\b/i.test(contentType)) {
    return corsJson({ error: "unsupported media type" }, 415);
  }

  const body = await readBoundedBody(
    req,
    MAX_BODY_BYTES,
    options.bodyDeadlineMs ?? BODY_READ_DEADLINE_MS,
  );
  if (body.kind === "too-large") return corsJson({ error: "request too large" }, 413);
  if (body.kind === "timeout") return corsJson({ error: "invalid request" }, 408);
  if (body.kind === "unreadable") return corsJson({ error: "invalid request" }, 400);
  const raw = body.text;

  let payload: unknown;
  try {
    payload = JSON.parse(raw);
  } catch {
    return corsJson({ error: "invalid request" }, 400);
  }
  if (!isPlainObject(payload)) return corsJson({ error: "invalid request" }, 422);

  const email = normalizeDeletionRequestEmail(payload.email);
  if (!email) return corsJson({ error: "invalid request" }, 422);

  const reason = normalizeDeletionRequestReason(payload.reason);
  if (!reason.ok) return corsJson({ error: "invalid request" }, 422);

  // Admission before the write: a flood is refused here and never touches the
  // request row. A database failure to admit fails closed rather than filing
  // an unbounded request.
  let admission: DeletionRequestAdmission;
  try {
    admission = await store.admit(deletionRequestSource(req));
  } catch {
    return corsJson({ error: "request unavailable" }, 503);
  }
  if (admission?.error) return corsJson({ error: "request unavailable" }, 503);
  // Only the two known refusal words are a rate limit. An unreadable or
  // unexpected answer is a broken gate, not a decision, and fails closed.
  if (admission?.data === "SOURCE_LIMIT" || admission?.data === "GLOBAL_LIMIT") {
    return corsJson(
      { error: "rate limited" },
      429,
      { "Retry-After": String(RETRY_AFTER_SECONDS) },
    );
  }
  if (admission?.data !== "ADMITTED") {
    return corsJson({ error: "request unavailable" }, 503);
  }

  try {
    const receipt = await store.file(email, reason.reason);
    if (receipt?.error) return corsJson({ error: "request unavailable" }, 503);
  } catch {
    return corsJson({ error: "request unavailable" }, 503);
  }

  // Identical for a real address and an address with no account. Nothing in
  // this response is derived from account state.
  return corsJson({ ok: true }, 202);
}

/**
 * The admin client is typed at the SDK boundary, before any call: the generated
 * schema in `@supabase/server` does not know this repo's RPCs (there is no
 * `database.types.ts`), so the untyped `SupabaseClient` is what gives `rpc`
 * its `(fn: string, args?: any)` shape. Same widening as
 * `delete-account/index.ts`; the RPC name and payload stay literal here.
 */
function adminStore(client: SupabaseClient = createAdminClient()): DeletionRequestStore {
  return {
    admit: (source) =>
      client.rpc("norfold_admit_deletion_request", {
        p_source: source,
      }),
    file: (email, reason) =>
      client.rpc("norfold_file_account_deletion_request", {
        p_email: email,
        p_reason: reason,
      }),
  };
}

export function createAccountDeletionRequestHandler(
  store: () => DeletionRequestStore = adminStore,
) {
  return async (req: Request): Promise<Response> => {
    try {
      return await handleDeletionRequest(req, store());
    } catch {
      // Never surface a provider or database message to an anonymous caller.
      return corsJson({ error: "request unavailable" }, 503);
    }
  };
}

export default { fetch: createAccountDeletionRequestHandler() };
