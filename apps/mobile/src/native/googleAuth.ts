/**
 * W0-A (S1) — Google ID-token native bridge facade.
 *
 * Frozen contract from `Communication/INTERFACES.md` (S1). The native side is
 * `GoogleAuthPlugin.java` (Android Credential Manager + Google ID option);
 * this module is the only JS surface the auth service (W0-B) touches.
 *
 * Fail-closed rules pinned by `googleAuth.test.ts`:
 *   - off Android every call fails with `GoogleAuthError` (kind
 *     `unavailable`) before the Capacitor bridge is registered,
 *   - a native availability probe reporting unconfigured/unavailable rejects
 *     with `misconfigured`/`unavailable` and the credential request is never
 *     sent (no fake success is ever produced),
 *   - errors surface as `GoogleAuthError` with our own stable human message —
 *     never raw platform text (which could echo credential material),
 *   - the `idToken` is NEVER logged/printed, and error messages never carry
 *     it.
 *
 * Mode mapping (never combined):
 *   - `signin` → authorized accounts first, then all accounts only after
 *     no_credential; neither attempt requests phone permission,
 *   - `signup` → `filterByAuthorizedAccounts=false` +
 *     `requestVerifiedPhoneNumber=true` (Android only, enforced by the
 *     platform guard above and re-checked natively).
 *
 * Second chance (both modes): when the sheet itself cannot answer — the provider
 * returns a credential, the selector opens with an empty entry list and the
 * request is cancelled — every attempt ends in `no_credential`. A device in that
 * state keeps failing forever on the sheet alone, so the facade then makes ONE
 * bounded call to the native sign-in-intent flow
 * (`signInWithGoogleButton` → `GetSignInWithGoogleOption`), which asks Google
 * Play services directly and never builds that list. It is skipped on every
 * other failure kind, and skipped entirely on a bridge that predates the method.
 */

import { Capacitor, registerPlugin } from "@capacitor/core";

export interface GoogleIdTokenResult {
  idToken: string;
  /** Raw single-use nonce (native-generated, SecureRandom). The caller passes
   *  it as `nonce` to Supabase `signInWithIdToken`; the hashed form went to
   *  Google as the ID-option nonce. NEVER logged/printed. */
  nonce: string;
  email?: string | null;
  /** Display-name SEED only. Never treated as identity. */
  name?: string | null;
  /**
   * Avatar SEED only. Google-hosted URL shown as preview; persistence
   * allowlists Google hosts, else null. Never an arbitrary remote URL.
   */
  avatarUrl?: string | null;
  /**
   * Verified phone ONLY when explicitly requested on sign-up flow.
   * Absent unless legitimately returned. NEVER assumed present.
   */
  phone?: string | null;
}

export type GoogleAuthFailureKind =
  | "cancelled"
  | "unavailable"
  | "misconfigured"
  | "network"
  | "unknown";

export class GoogleAuthError extends Error {
  readonly kind: GoogleAuthFailureKind;

  constructor(kind: GoogleAuthFailureKind, message: string) {
    super(message);
    this.name = "GoogleAuthError";
    this.kind = kind;
  }
}

/** Stable user-facing messages. Never built from platform text. */
const MESSAGES: Record<GoogleAuthFailureKind, string> = {
  cancelled: "Google sign-in was cancelled.",
  unavailable: "Google sign-in is not available on this device.",
  misconfigured: "Google sign-in is not configured yet. Please try another sign-in method.",
  network: "Could not reach Google sign-in. Check your connection and try again.",
  unknown: "Google sign-in failed. Please try again.",
};

interface NativeGoogleAuthBridge {
  isAvailable(): Promise<unknown>;
  signIn(options: Record<string, unknown>): Promise<unknown>;
  /** Optional: reports whether a credential selector is still on screen.
   *  Absent on a bridge built before this method existed. */
  selectorOpen?(): Promise<unknown>;
  /** Optional: starts the sign-in-intent flow, which bypasses the credential
   *  selector entirely. Absent on a bridge built before this method existed. */
  signInWithGoogleButton?(): Promise<unknown>;
}

let bridge: NativeGoogleAuthBridge | null = null;

/**
 * Platform guard runs *before* `registerPlugin` so a browser page (or
 * non-Android native shell) can never reach the Android bridge.
 */
function isAndroidApp(): boolean {
  return Capacitor.isNativePlatform() && Capacitor.getPlatform() === "android";
}

function native(): NativeGoogleAuthBridge {
  if (!isAndroidApp()) {
    throw new GoogleAuthError("unavailable", MESSAGES.unavailable);
  }
  bridge ??= registerPlugin<NativeGoogleAuthBridge>("GoogleAuth");
  return bridge;
}

export function isGoogleAuthAvailable(): boolean {
  return isAndroidApp();
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

function isFailureKind(value: unknown): value is GoogleAuthFailureKind {
  return typeof value === "string" && value in MESSAGES;
}

/**
 * Maps any native rejection onto the shared taxonomy. The native side already
 * sends kind strings; aliases from older/alternate providers collapse onto
 * the same kinds. Anything unrecognized becomes `unknown`. Raw platform text
 * is discarded — the message always comes from `MESSAGES`.
 */
function extractKind(reason: unknown): GoogleAuthFailureKind {
  const record = asRecord(reason);
  // Capacitor has three relevant reject overloads, and they pack differently:
  //   reject(msg, code)                → { message, code }
  //   reject(msg, JSObject data)       → { message, data: { … } }
  //                                      (no `code` KEY: put(name, null) removes it)
  //   reject(msg, code, JSObject data) → { message, code, data: { … } }
  // The native plugin must use the THIRD form (kind in `code`, detail in `data`).
  // Read the nested slot as well, so a future edit that regresses to the two-arg
  // JSObject form cannot silently collapse every signIn-stage rejection onto
  // "unknown" again — that regression is exactly what shipped: it turned a
  // dismissed prompt into an error banner and reported "no Google account" as an
  // unactionable "try again". (The availability probe's `misconfigured` result
  // never reaches this function; it is classified via `availabilityKind`.)
  const topLevel = record["code"];
  const raw = typeof topLevel === "string" ? topLevel : asRecord(record["data"])["code"];
  if (typeof raw !== "string") return "unknown";
  if (isFailureKind(raw)) return raw;
  switch (raw) {
    case "user_cancelled":
    case "dismissed":
      return "cancelled";
    case "no_credential":
      return "unavailable";
    case "network_error":
    case "timeout":
      return "network";
    default:
      return "unknown";
  }
}

function isNoCredential(reason: unknown): boolean {
  const record = asRecord(reason);
  return (typeof record["code"] === "string" ? record["code"] : asRecord(record["data"])["code"]) === "no_credential";
}

/** How long the fallback waits for the first selector to close. */
const SELECTOR_WAIT_BUDGET_MS = 3000;
/** How often it asks the bridge whether the selector is still open. */
const SELECTOR_POLL_MS = 100;

/**
 * Waits (bounded) until the credential selector the first attempt opened has
 * closed. On device the framework error reached JS while the selector was
 * still on screen, so retrying immediately opened a second selector — two
 * requests in flight at once. An unreadable probe, or an older bridge without
 * `selectorOpen`, must not block the bounded fallback.
 */
async function waitForSelectorClosed(android: NativeGoogleAuthBridge): Promise<void> {
  if (typeof android.selectorOpen !== "function") return;
  const deadline = Date.now() + SELECTOR_WAIT_BUDGET_MS;
  while (Date.now() < deadline) {
    let raw: unknown;
    try {
      raw = await android.selectorOpen();
    } catch {
      return;
    }
    if (asRecord(raw)["open"] !== true) return;
    await new Promise<void>((resolve) => setTimeout(resolve, SELECTOR_POLL_MS));
  }
}

function availabilityKind(raw: unknown): GoogleAuthFailureKind {
  const record = asRecord(raw);
  if (record["available"] === true) return "unknown";
  const reason = record["reason"];
  if (reason === "misconfigured") return "misconfigured";
  return "unavailable";
}

function asOptionalString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

/**
 * Avatar preview allowlist: only Google-hosted https URLs pass through.
 * Anything else becomes null so an arbitrary remote URL can never enter the
 * sign-up seed (persistence re-checks the same rule, W0-B).
 */
function sanitizeAvatarUrl(value: unknown): string | null {
  if (typeof value !== "string" || value.length === 0) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  const host = url.hostname.toLowerCase();
  if (host === "googleusercontent.com" || host.endsWith(".googleusercontent.com")) {
    return value;
  }
  return null;
}

async function checkConfigured(android: NativeGoogleAuthBridge): Promise<void> {
  let raw: unknown;
  try {
    raw = await android.isAvailable();
  } catch {
    // An unreadable probe is not a configured provider: fail closed.
    throw new GoogleAuthError("unavailable", MESSAGES.unavailable);
  }
  if (asRecord(raw)["available"] === true) return;
  const kind = availabilityKind(raw);
  throw new GoogleAuthError(kind, MESSAGES[kind]);
}

function normalizeResult(raw: unknown): GoogleIdTokenResult {
  const record = asRecord(raw);
  const idToken = record["idToken"];
  if (typeof idToken !== "string" || idToken.length === 0) {
    // Never resolve an empty "success": callers must not proceed without a token.
    throw new GoogleAuthError("unknown", MESSAGES.unknown);
  }
  const nonce = record["nonce"];
  if (typeof nonce !== "string" || nonce.length === 0) {
    // The raw nonce is required: without it the Supabase server-side
    // nonce check cannot pass, so resolving would only produce a
    // doomed exchange. Fail closed with the same unknown kind.
    throw new GoogleAuthError("unknown", MESSAGES.unknown);
  }
  return {
    idToken,
    nonce,
    email: asOptionalString(record["email"]),
    name: asOptionalString(record["name"]),
    avatarUrl: sanitizeAvatarUrl(record["avatarUrl"]),
    phone: asOptionalString(record["phone"]),
  };
}

/**
 * Runs the credential-sheet attempts for one mode.
 *
 * `signin` asks for accounts already used with this app first and, only after
 * the provider reports none, asks again with every account. `signup` sends a
 * single all-accounts request that also asks for a verified phone number.
 *
 * Returns the raw bridge result, or throws the last rejection. Callers decide
 * what a `no_credential` means; this helper never retries past the sheet.
 */
async function runSheetAttempts(
  android: NativeGoogleAuthBridge,
  mode: "signin" | "signup",
): Promise<unknown> {
  const payload: Record<string, unknown> =
    mode === "signin"
      ? { filterByAuthorizedAccounts: true }
      : { filterByAuthorizedAccounts: false, requestVerifiedPhoneNumber: true };
  try {
    return await android.signIn(payload);
  } catch (reason) {
    if (mode !== "signin" || !isNoCredential(reason)) throw reason;
    // Native mints a fresh nonce per call. The first selector must be gone
    // before the second request, or both are outstanding at once.
    await waitForSelectorClosed(android);
    return await android.signIn({ filterByAuthorizedAccounts: false });
  }
}

export async function startGoogleSignIn(opts: {
  mode: "signin" | "signup";
}): Promise<GoogleIdTokenResult> {
  const android = native();
  await checkConfigured(android);

  let raw: unknown;
  try {
    try {
      raw = await runSheetAttempts(android, opts.mode);
    } catch (reason) {
      // The sheet cannot answer on some devices: the provider returns a
      // credential, the selector opens with an empty entry list and the request
      // is cancelled, which reaches JS as `no_credential`. Retrying the sheet
      // can never help there, so ask the sign-in-intent flow once instead.
      // Never on cancellation, unsupported device, configuration or network
      // errors, and never on a bridge without the method.
      if (!isNoCredential(reason)) throw reason;
      if (typeof android.signInWithGoogleButton !== "function") throw reason;
      // Whatever the failed attempt opened must be gone before the next
      // request, or both are outstanding at once.
      await waitForSelectorClosed(android);
      raw = await android.signInWithGoogleButton();
    }
  } catch (reason) {
    if (reason instanceof GoogleAuthError) throw reason;
    const kind = extractKind(reason);
    throw new GoogleAuthError(kind, MESSAGES[kind]);
  }
  return normalizeResult(raw);
}
