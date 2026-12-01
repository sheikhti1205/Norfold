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
 *   - The body is `{ email: string, reason?: string | null }`.
 *   - The address is trimmed, lower-cased, length-bounded and shape-checked.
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

/** The one write this function is allowed to perform. */
export interface DeletionRequestStore {
  file(email: string, reason: string | null): PromiseLike<DeletionRequestReceipt>;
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
): Promise<Response> {
  const options = preflight(req);
  if (options) return options;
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

  let raw: string;
  try {
    raw = await req.text();
  } catch {
    return corsJson({ error: "invalid request" }, 400);
  }
  if (new TextEncoder().encode(raw).length > MAX_BODY_BYTES) {
    return corsJson({ error: "request too large" }, 413);
  }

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
