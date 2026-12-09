/**
 * W0-B (S2) — Google ID-token service seam.
 *
 * Consumes the native bridge token (S1, W0-A-owned) and signs in through the
 * EXISTING Supabase client + session owner. No second session store.
 *
 * Outcomes:
 * - existing Norfold profile (including identity-linked same-email password
 *   accounts) → `authenticated`, profile preserved untouched;
 * - valid session but no public.users row (the trigger skips creation when
 *   username metadata is absent) → `needsProfile` with an editable
 *   SEED, session KEPT (never signed out for this);
 * - provider/SDK failures → human ApiError messages, never raw internals.
 *
 * No phone number is part of the seed or the completion call: only a Telegram
 * contact share proves ownership, so the app never stages a typed number that
 * could not be verified. Google avatar URLs persist only when they point at
 * Google hosts, else null. The idToken is never logged.
 */
import type { PublicUser } from "@norfold/shared";
import { Capacitor } from "@capacitor/core";
import { Browser } from "@capacitor/browser";
import { getSupabase } from "../supabaseClient";
import { ApiError, cacheSessionToken, getTokenRevision } from "../session";
import { fetchAccountDeletionPending, fetchMe } from "../auth";
import { isGoogleAuthAvailable } from "../../native/googleAuth";
import { AUTH_CALLBACK_PATH, PROD_AUTH_ORIGIN, authCallbackUrl, isAllowedAuthOrigin } from "../../utils/authRedirect";
import { isSafeInternalRoute, rememberAuthReturnTo } from "../../utils/authReturnTo";
// W-E: single owner of the failure-class taxonomy + consumer copy. S2 maps
// every exchange rejection onto a stable class (never raw provider text) and
// attaches it as `kind` so the button can render the matching copy.
import {
  GOOGLE_FAILURE_COPY,
  classifyExchangeError,
  type GoogleFailureClass,
} from "./googleFailureClasses";

/** Same username syntax the registration trigger enforces. */
const USERNAME_PATTERN = /^[A-Za-z0-9_]{3,20}$/;

/**
 * Google-hosted avatar persistence allowlist. Anything else persists as null
 * (never an arbitrary remote URL).
 */
const GOOGLE_AVATAR_HOST_PATTERN = /(^|\.)googleusercontent\.com$/i;

const MAX_AVATAR_URL_LENGTH = 2048;
const MAX_DISPLAY_NAME_LENGTH = 80;

export interface GoogleProfileSeed {
  /** Session owner; prevents a late completion seed being adopted by another account. */
  accountId: string;
  email: string;
  /** Display-name SEED only. Never treated as identity. */
  name: string | null;
  /** Avatar SEED only (Google host or null). Persistence allowlists Google hosts. */
  avatarUrl: string | null;
  /** Local suggestion, NOT claimed — completion UI checks via checkUsername. */
  suggestedUsername: string;
}

export type GoogleSignInOutcome =
  | { status: "authenticated"; user: PublicUser }
  | { status: "needsProfile"; seed: GoogleProfileSeed }
  // The session is valid and its profile is gone, but a durable deletion
  // reservation exists. Offering profile completion would abandon the purge,
  // so this outcome routes to the limited resume screen instead.
  | { status: "deletionPending"; accountId: string };

/**
 * Narrow missing-row check (PostgREST PGRST116 on the users lookup).
 * Code-only — never message-string matching.
 */
export function isProfileMissingError(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  return (err as { code?: unknown }).code === "PGRST116";
}

function normalizeCandidate(value: string): string {
  return value
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "")
    .slice(0, 20)
    .replace(/_+$/g, "");
}

/**
 * Local username suggestion from a Google name or email local-part.
 * Normalized against the username pattern; availability is NOT claimed —
 * the completion UI must check via checkUsername before finalizing.
 */
export function suggestUsername(name: string | null, email: string): string {
  const localPart = email.split("@")[0] ?? "";
  const candidates = [name ?? "", localPart, `${name ?? ""}_${localPart}`];
  for (const raw of candidates) {
    const candidate = normalizeCandidate(raw);
    if (USERNAME_PATTERN.test(candidate)) return candidate;
  }
  return "norfold_user";
}

function sanitizeAvatarUrl(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_AVATAR_URL_LENGTH) return null;
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (!GOOGLE_AVATAR_HOST_PATTERN.test(url.hostname)) return null;
  return trimmed;
}

interface BridgeAuthUser {
  id: string;
  email?: string | null;
  user_metadata?: Record<string, unknown> | null;
}

function metadataString(meta: Record<string, unknown>, key: string): string | null {
  const value = meta[key];
  return typeof value === "string" ? value : null;
}

function seedFromAuthUser(authUser: BridgeAuthUser): GoogleProfileSeed {
  const meta = authUser.user_metadata ?? {};
  const email = typeof authUser.email === "string" ? authUser.email : "";
  const name = metadataString(meta, "name") ?? metadataString(meta, "full_name");
  const avatarUrl = sanitizeAvatarUrl(meta["avatar_url"] ?? meta["picture"] ?? null);
  return { accountId: authUser.id, email, name, avatarUrl, suggestedUsername: suggestUsername(name, email) };
}

/**
 * Failure class attached to S2 exchange errors. The button reads `kind` to
 * render the matching stable copy; anything without a class is `try_again`.
 * The name stays `ApiError` and the message stays human — never provider text.
 */
export type GoogleExchangeFailureKind = GoogleFailureClass;

export function withGoogleFailureKind(
  error: ApiError,
  kind: GoogleFailureClass,
): ApiError & { kind: GoogleFailureClass } {
  const withKind = error as ApiError & { kind?: GoogleFailureClass };
  withKind.kind = kind;
  return withKind as ApiError & { kind: GoogleFailureClass };
}

function mapGoogleSignInError(error: { message?: string; code?: string; status?: number }): ApiError {
  const cls = classifyExchangeError(error);
  const status =
    typeof error.status === "number"
      ? error.status
      : cls === "rate_limited"
        ? 429
        : cls === "setup_unavailable"
          ? 503
          : 400;
  // cancelled_silent can never come out of the classifier; the copy table
  // covers every other class.
  const copy =
    cls === "cancelled_silent" ? GOOGLE_FAILURE_COPY.try_again : GOOGLE_FAILURE_COPY[cls];
  return withGoogleFailureKind(new ApiError(copy, status), cls);
}

/**
 * Resolve the completion seed for the CURRENT session: non-null only when a
 * session is valid AND its public.users row is missing (new Google account or
 * interrupted completion). Narrow PGRST116 probe — no message matching.
 */
export async function getNeedsProfileSeed(expectedUserId?: string): Promise<GoogleProfileSeed | null> {
  const {
    data: { user },
  } = await getSupabase().auth.getUser();
  if (!user) return null;
  if (expectedUserId && user.id !== expectedUserId) return null;
  const probe = await getSupabase().from("users").select("id").eq("id", user.id).single();
  if (probe.error) {
    if (!isProfileMissingError(probe.error)) return null;
    return seedFromAuthUser(user as BridgeAuthUser);
  }
  return null;
}

/**
 * Sign in with a Google ID token from the native bridge (S1).
 * Uses the existing client + setToken; no second session store.
 *
 * `nonce` is the RAW single-use nonce generated natively (S1 `nonce` field):
 * the hashed form went to Google as the ID-option nonce, and Supabase
 * verifies SHA-256(raw) against the token's nonce claim server-side with
 * skip-nonce-check OFF. Never logged.
 */
export async function signInWithGoogleIdToken(idToken: string, nonce: string): Promise<GoogleSignInOutcome> {
  const tokenRevision = getTokenRevision();
  if (!idToken) throw new ApiError("Google sign-in failed. Please try again.", 400);
  if (!nonce) throw new ApiError("Google sign-in failed. Please try again.", 400);
  let data: { session: { access_token: string; user?: { id: string } } | null };
  try {
    const result = await getSupabase().auth.signInWithIdToken({
      provider: "google",
      token: idToken,
      nonce,
    });
    if (result.error) throw mapGoogleSignInError(result.error);
    data = result.data;
  } catch (err) {
    // Transport-level throws (offline/abort) map onto the same taxonomy as
    // returned rejections — the raw error never reaches the UI.
    if (err instanceof ApiError) throw err;
    throw mapGoogleSignInError(err as { message?: string; code?: string; status?: number });
  }
  if (!data.session) throw mapGoogleSignInError({ message: "exchange returned no session" });
  cacheSessionToken(data.session.access_token, tokenRevision);
  return resolveOutcomeForCurrentSession(data.session.user?.id);
}

/**
 * ONE resolver shared by both entry points (native ID-token exchange and web
 * OAuth callback): a valid Supabase Google session is either an existing
 * Norfold profile (authenticated) or a session with no `public.users` row
 * (needsProfile, session KEPT). A password-created profile is never overwritten
 * — this only reads.
 */
async function resolveOutcomeForCurrentSession(expectedUserId?: string): Promise<GoogleSignInOutcome> {
  try {
    return { status: "authenticated", user: await fetchMe(expectedUserId) };
  } catch (err) {
    const seed = await getNeedsProfileSeed(expectedUserId).catch(() => null);
    if (!seed) throw err;
    // A missing profile can mean a new account or an interrupted purge. The
    // reservation decides; a failed read must not be read as "no reservation",
    // because that would offer to recreate a profile over a pending deletion.
    // An unknown answer stays a retryable failure of this sign-in.
    const pending = await fetchAccountDeletionPending().catch(() => null);
    if (pending === null) throw err;
    if (pending) return { status: "deletionPending", accountId: seed.accountId };
    return { status: "needsProfile", seed };
  }
}

/**
 * Resolve the CURRENT stored session into an outcome (used right after the web
 * OAuth callback has been exchanged). Throws when there is no session.
 */
export async function resolveCurrentGoogleSessionOutcome(): Promise<GoogleSignInOutcome> {
  const tokenRevision = getTokenRevision();
  const { data } = await getSupabase().auth.getSession();
  const session = data?.session ?? null;
  if (!session) throw new ApiError("Google sign-in didn't complete. Please try again.", 400);
  cacheSessionToken(session.access_token, tokenRevision);
  return resolveOutcomeForCurrentSession(session.user?.id);
}

/** Which Google strategy this runtime should use. */
export type GoogleAuthStrategy = "android-native" | "web-oauth" | "unavailable";

export interface GoogleStrategyDeps {
  nativeAvailable: () => boolean;
  isBrowser: () => boolean;
  supabaseConfigured: () => boolean;
}

const DEFAULT_STRATEGY_DEPS: GoogleStrategyDeps = {
  nativeAvailable: () => isGoogleAuthAvailable(),
  isBrowser: () => !Capacitor.isNativePlatform(),
  supabaseConfigured: () => {
    try {
      getSupabase();
      return true;
    } catch {
      return false;
    }
  },
};

/**
 * The Android Credential Manager native flow wins on Android; otherwise a
 * browser with a configured Supabase client uses the web OAuth flow; anything
 * else is unavailable (button hidden). Never throws.
 */
export function googleAuthStrategy(deps: GoogleStrategyDeps = DEFAULT_STRATEGY_DEPS): GoogleAuthStrategy {
  try {
    if (deps.nativeAvailable()) return "android-native";
  } catch {
    /* fall through */
  }
  try {
    if (deps.isBrowser() && deps.supabaseConfigured()) return "web-oauth";
  } catch {
    /* fall through */
  }
  return "unavailable";
}

/** Absolute OAuth callback URL for the current browser origin. */
export function googleOAuthRedirectTo(origin: string): string {
  return `${origin.replace(/\/+$/, "")}${AUTH_CALLBACK_PATH}`;
}

/**
 * Browser Google sign-in: hands off to Supabase `signInWithOAuth` (the Google
 * client id/secret live in the Supabase provider config — never in the web
 * bundle). The browser navigates away; the outcome is resolved by the
 * `/auth/callback` bridge. `returnTo` must be a safe internal route.
 */
export async function signInWithGoogleWebOAuth(opts: { returnTo?: string | null } = {}): Promise<void> {
  const origin = typeof window !== "undefined" ? window.location.origin : "";
  if (!origin || !isAllowedAuthOrigin(origin)) {
    throw new ApiError("Google sign-in isn't available on this site.", 400);
  }
  if (opts.returnTo && isSafeInternalRoute(opts.returnTo)) rememberAuthReturnTo(opts.returnTo);
  const { error } = await getSupabase().auth.signInWithOAuth({
    provider: "google",
    options: {
      redirectTo: googleOAuthRedirectTo(origin),
      skipBrowserRedirect: false,
      queryParams: { prompt: "select_account" },
    },
  });
  if (error) throw mapGoogleSignInError(error);
}

/**
 * Dismiss the Custom Tab an attempt left behind. Capacitor rejects when no
 * tab is open; that is the already-clean outcome, not an error to act on.
 */
export async function closeGoogleBrowserTab(): Promise<void> {
  try {
    await Browser.close();
  } catch {
    /* no tab open */
  }
}

/**
 * Android browser fallback for Google sign-in.
 *
 * Credential Manager can answer `NoCredentialException` even when the device
 * has Google accounts: the Android OAuth client must cover this exact package
 * and signing certificate, and a device whose accounts are served outside Play
 * Services exposes none to Credential Manager. Dead-ending there makes a
 * configured Google provider unusable, so the same Supabase Google provider is
 * completed in the system browser instead: the hosted authorize URL opens in a
 * Custom Tab and the App Link `/auth/callback` returns to `AuthLinkBootstrap`,
 * which exchanges the PKCE code exactly once through the same seam. Still no
 * client secret in the app and no second session store.
 */
export async function signInWithGoogleBrowserFallback(
  opts: { isCancelled?: () => boolean } = {},
): Promise<void> {
  if (!Capacitor.isNativePlatform()) {
    await signInWithGoogleWebOAuth();
    return;
  }
  if (opts.isCancelled?.()) return;
  // A failed or abandoned attempt can leave its Custom Tab in this task. Close
  // it first so a fresh attempt never inherits the old tab, its scroll stack,
  // or the page it was parked on.
  await closeGoogleBrowserTab();
  const { data, error } = await getSupabase().auth.signInWithOAuth({
    provider: "google",
    options: {
      // The App Link host, not the WebView origin (`https://localhost`):
      // verified App Links hand the code back to this app.
      redirectTo: authCallbackUrl(PROD_AUTH_ORIGIN),
      skipBrowserRedirect: true,
      queryParams: { prompt: "select_account" },
    },
  });
  if (error) throw mapGoogleSignInError(error);
  const url = typeof data?.url === "string" ? data.url : "";
  if (!url.startsWith("https://")) throw mapGoogleSignInError({ message: "provider url missing" });
  // Provider preparation is a network round trip; the caller may have been
  // cancelled or unmounted while it ran. Opening here would strand a tab with
  // no listener, so stop instead.
  if (opts.isCancelled?.()) return;
  try {
    await Browser.open({ url });
  } catch {
    await closeGoogleBrowserTab();
    throw withGoogleFailureKind(new ApiError(GOOGLE_FAILURE_COPY.try_again, 400), "try_again");
  }
}

/**
 * One-time PKCE codes already exchanged in this page lifetime. The provider
 * code is single-use server-side; a second arrival (refresh/back/StrictMode
 * replay, or a stuck retry loop) must fail closed LOCALLY without a second
 * `exchangeCodeForSession` call. Bounded so the set cannot grow without limit.
 */
const consumedWebCodes = new Set<string>();
const MAX_CONSUMED_WEB_CODES = 50;

function isPlausibleWebCode(clean: string): boolean {
  if (!clean || clean.length > 4096) return false;
  // The bridge passes the extracted `code` only — never a full URL. Anything
  // URL-shaped (or whitespace/control-bearing) is a caller bug: fail closed.
  if (/[:/?#&\s]/.test(clean)) return false;
  for (let i = 0; i < clean.length; i += 1) {
    if (clean.charCodeAt(i) < 0x21) return false;
  }
  return true;
}

/** Test hook: clear the consumed-code latch between cases. */
export function __resetConsumedWebCodesForTests(): void {
  consumedWebCodes.clear();
}

/**
 * Finish the browser OAuth callback: exchange the PKCE code for a session, then
 * resolve the shared outcome. The code is single-use and never logged.
 *
 * Recovery codes NEVER reach this function: the callback bridge routes
 * `/recovery` entries to `exchangeRecoveryCode` and only `/auth/callback`
 * entries here, so the two flows cannot be confused even though both carry a
 * `code` query parameter.
 */
export async function completeGoogleWebCallback(code: string): Promise<GoogleSignInOutcome> {
  const tokenRevision = getTokenRevision();
  const clean = (code ?? "").trim();
  if (!isPlausibleWebCode(clean)) {
    throw withGoogleFailureKind(
      new ApiError(GOOGLE_FAILURE_COPY.try_again, 400),
      "try_again",
    );
  }
  if (consumedWebCodes.has(clean)) {
    // Replay (refresh/back/double-submit): the first exchange already consumed
    // this code server-side. Fail closed as provider-rejected without touching
    // Supabase again — the caller routes back to /auth for a fresh attempt.
    throw withGoogleFailureKind(
      new ApiError(GOOGLE_FAILURE_COPY.provider_rejected, 400),
      "provider_rejected",
    );
  }
  if (consumedWebCodes.size >= MAX_CONSUMED_WEB_CODES) consumedWebCodes.clear();
  consumedWebCodes.add(clean);
  let data: { session: { access_token: string; user?: { id: string } } | null };
  try {
    const result = await getSupabase().auth.exchangeCodeForSession(clean);
    if (result.error) throw mapGoogleSignInError(result.error);
    data = result.data;
  } catch (err) {
    // Transport-level throws (offline/abort) map onto the same taxonomy as
    // returned rejections — the raw error and the code never reach the UI.
    if (err instanceof ApiError) throw err;
    throw mapGoogleSignInError(err as { message?: string; code?: string; status?: number });
  }
  if (!data.session) throw mapGoogleSignInError({ message: "exchange returned no session" });
  cacheSessionToken(data.session.access_token, tokenRevision);
  return resolveOutcomeForCurrentSession(data.session.user?.id);
}

function mapCompletionError(error: { message?: string; code?: string; status?: number }): ApiError {
  const code = error.code ?? "";
  const message = (error.message ?? "").toLowerCase();
  if (
    code === "23505" ||
    message.includes("duplicate key") ||
    message.includes("unique constraint") ||
    message.includes("already exists")
  ) {
    return new ApiError("An account with these details already exists.", 409);
  }
  if (message.includes("invalid username")) {
    return new ApiError("Enter a valid username (3–20 letters, numbers, or underscores).", 400);
  }
  if (message.includes("display name")) {
    return new ApiError("Enter your name (up to 80 characters).", 400);
  }
  if (code === "28000" || message.includes("not authenticated") || message.includes("jwt")) {
    return new ApiError("Your session expired. Sign in again to finish your profile.", 401);
  }
  return new ApiError("Could not save your profile. Check your connection and try again.", error.status ?? 400);
}

/**
 * Finalize a missing social profile via the staged `complete_social_profile`
 * RPC (single insert, on conflict(id) do nothing — an existing profile is
 * never overwritten). Returns the created profile via fetchMe().
 */
export async function completeSocialProfile(input: {
  username: string;
  displayName: string;
  avatarUrl: string | null;
}): Promise<PublicUser> {
  const username = input.username.trim().toLowerCase();
  if (!USERNAME_PATTERN.test(username)) {
    throw new ApiError("Enter a valid username (3–20 letters, numbers, or underscores).", 400);
  }
  const displayName = input.displayName.trim();
  if (!displayName || displayName.length > MAX_DISPLAY_NAME_LENGTH) {
    throw new ApiError("Enter your name (up to 80 characters).", 400);
  }
  const { error } = await getSupabase().rpc("complete_social_profile", {
    p_username: username,
    p_display_name: displayName,
    p_avatar_url: sanitizeAvatarUrl(input.avatarUrl),
  });
  if (error) throw mapCompletionError(error);
  return fetchMe();
}
