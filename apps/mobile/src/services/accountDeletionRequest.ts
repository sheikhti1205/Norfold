import { ApiError } from "./session";
import { getSupabase } from "./supabaseClient";

/**
 * Public account-deletion request (Google Play policy 13327111).
 *
 * This is additive to the authenticated `delete-account` path. It files a
 * request for a person who cannot sign in; it deletes nothing. The server
 * returns the same answer whether or not the address has an account, so this
 * module must not invent a different message from a successful response.
 */

export const MAX_DELETION_REASON_LENGTH = 500;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface NormalizedDeletionReason {
  ok: boolean;
  reason: string | null;
}

/** Trim and lower-case the address; null when it is not a plausible email. */
export function normalizeDeletionEmail(raw: string): string | null {
  const email = raw.trim().toLowerCase();
  if (email.length < 3 || email.length > 254) return null;
  if (!EMAIL_PATTERN.test(email)) return null;
  return email;
}

/** Trim the optional reason and enforce the server's 500-character bound. */
export function normalizeDeletionReason(raw: string): NormalizedDeletionReason {
  const reason = raw.trim();
  if (reason.length > MAX_DELETION_REASON_LENGTH) return { ok: false, reason: null };
  return { ok: true, reason: reason.length === 0 ? null : reason };
}

/**
 * File the request. No bearer token is required: the endpoint is public and
 * ignores a session header if one happens to be attached.
 *
 * A failure is reported as a connection/service problem, never as a statement
 * about the address. The success body is not used to infer account existence.
 */
export async function submitAccountDeletionRequest(rawEmail: string, rawReason: string): Promise<void> {
  const email = normalizeDeletionEmail(rawEmail);
  if (!email) throw new ApiError("Enter a valid email address.", 400);
  const normalizedReason = normalizeDeletionReason(rawReason);
  if (!normalizedReason.ok) {
    throw new ApiError(`Keep the reason under ${MAX_DELETION_REASON_LENGTH} characters.`, 400);
  }

  let failed = false;
  let rateLimited = false;
  try {
    const { error } = await getSupabase().functions.invoke("account-deletion-request", {
      method: "POST",
      body: { email, reason: normalizedReason.reason },
    });
    if (error) {
      // A 429 is a deliberate admission refusal, not a connection problem: say
      // so, because retrying immediately will fail again.
      const context = (error as { context?: { status?: unknown } }).context;
      rateLimited = context?.status === 429;
      failed = !rateLimited;
    }
  } catch {
    failed = true;
  }
  if (rateLimited) {
    throw new ApiError("Too many requests right now. Try again in an hour.", 429);
  }
  if (failed) {
    throw new ApiError("We couldn't send your request. Check your connection and try again.", 503);
  }
}
