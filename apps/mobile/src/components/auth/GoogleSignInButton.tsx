import { useEffect, useRef, useState } from "react";
import { Browser } from "@capacitor/browser";
import { Button } from "../Button";
// S1 (W0-A) + S2 (W0-B): READ-ONLY imports of the real modules. Availability
// now resolves a strategy: Android Credential Manager (native), browser OAuth
// (web), or unavailable (hidden). Tests inject fakes at the seam.
import {
  startGoogleSignIn,
  type GoogleIdTokenResult,
} from "../../native/googleAuth";
import {
  GOOGLE_FAILURE_COPY,
  classifyNativeKind,
  isGoogleFailureClass,
  type GoogleFailureClass,
} from "../../services/auth/googleFailureClasses";
import {
  googleAuthStrategy,
  closeGoogleBrowserTab,
  signInWithGoogleBrowserFallback,
  signInWithGoogleIdToken,
  signInWithGoogleWebOAuth,
  type GoogleAuthStrategy,
  type GoogleProfileSeed,
  type GoogleSignInOutcome,
} from "../../services/auth/googleSignIn";

export type { GoogleIdTokenResult, GoogleProfileSeed, GoogleSignInOutcome, GoogleAuthStrategy };

/**
 * W0-C (S3) — "Continue with Google" affordance, platform-strategy aware.
 *
 * Android: native Credential Manager → ID token + nonce → Supabase
 * `signInWithIdToken` (unchanged).
 * Web: Supabase `signInWithOAuth` redirect; the `/auth/callback` bridge
 * resolves the outcome after the provider returns.
 * Unavailable (no native bridge AND not a configured browser): the button is
 * not rendered at all (fail closed).
 */

export type GoogleAuthMode = "signin" | "signup";

/**
 * W-E failure kinds: the frozen S1 kinds (`cancelled`/`unavailable`/
 * `misconfigured`/`network`/`unknown`) plus the stable S2 failure classes the
 * exchange seam attaches as `kind` (`provider_rejected`, `rate_limited`,
 * `no_account`, …). Both vocabularies collapse onto `GoogleFailureClass`
 * for rendering — consumer copy comes ONLY from `GOOGLE_FAILURE_COPY`.
 */
export type GoogleAuthFailureKind =
  | "cancelled"
  | "unavailable"
  | "misconfigured"
  | "network"
  | "unknown"
  | GoogleFailureClass;

export interface GoogleSignInSeams {
  strategy: () => GoogleAuthStrategy;
  startGoogleSignIn: (opts: { mode: GoogleAuthMode }) => Promise<GoogleIdTokenResult>;
  signInWithGoogleIdToken: (idToken: string, nonce: string) => Promise<GoogleSignInOutcome>;
  startWebOAuth: (opts?: { returnTo?: string | null }) => Promise<void>;
  /** Android only: complete the same provider in the system browser when
   * Credential Manager has no usable credential. The guard is read right
   * before the tab opens: a cancel during provider preparation must not open
   * a tab that has no completion listener. */
  startBrowserFallback: (opts?: { isCancelled?: () => boolean }) => Promise<void>;
  /** Android only: close the Custom Tab an attempt left behind. Never throws. */
  closeBrowser: () => Promise<void>;
  onBrowserFinished: (callback: () => void) => Promise<() => void>;
}

const WIRED_SEAMS: GoogleSignInSeams = {
  strategy: googleAuthStrategy,
  startGoogleSignIn,
  signInWithGoogleIdToken,
  startWebOAuth: signInWithGoogleWebOAuth,
  startBrowserFallback: signInWithGoogleBrowserFallback,
  closeBrowser: closeGoogleBrowserTab,
  onBrowserFinished: async (callback) => {
    const listener = await Browser.addListener("browserFinished", callback);
    return () => { void listener.remove(); };
  },
};

let activeSeams: GoogleSignInSeams = WIRED_SEAMS;

/** Test hook: pass a partial to override the wired S1/S2/web defaults. */
export function __setGoogleSignInSeams(partial: Partial<GoogleSignInSeams>): void {
  activeSeams = { ...activeSeams, ...partial };
}

/** Restore the wired defaults (tests + safe teardown). */
export function __resetGoogleSignInSeams(): void {
  activeSeams = WIRED_SEAMS;
}

/** Availability probe for conditional rendering (button + divider stay paired). */
export function isGoogleSignInAvailable(): boolean {
  try {
    return activeSeams.strategy() !== "unavailable";
  } catch {
    return false;
  }
}

function failureKindOf(err: unknown): GoogleFailureClass {
  const kind = (err as { kind?: unknown } | null)?.kind;
  // S2-attached stable classes pass through verbatim.
  if (isGoogleFailureClass(kind)) return kind;
  // S1 bridge kinds collapse onto the same classes (see
  // googleFailureClasses.classifyNativeKind). Unknown shapes → try_again.
  return classifyNativeKind(kind);
}

/**
 * Human-mapped errors. Returns null for user cancellation (silent — the user
 * dismissed the prompt, so no error is shown). Copy comes ONLY from the
 * shared taxonomy: NEVER raw provider internals, NEVER the id token/nonce,
 * and no device-blaming language on any outcome.
 */
function humanMessageFor(err: unknown): string | null {
  const cls = failureKindOf(err);
  if (cls === "cancelled_silent") return null;
  return GOOGLE_FAILURE_COPY[cls];
}

export function GoogleSignInButton({
  onDone,
  returnTo,
}: {
  mode: GoogleAuthMode;
  onDone: (outcome: GoogleSignInOutcome) => void | Promise<void>;
  /** Web only: internal route to return to after the OAuth callback. */
  returnTo?: string | null;
}) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  /**
   * Set when Credential Manager cannot serve this account. The browser is a
   * different sign-in surface (it also works where the in-app sheet does not),
   * so it is offered with an explanation instead of being opened silently.
   */
  const [fallbackOffer, setFallbackOffer] = useState(false);
  /** True while the Custom Tab owns the flow; the screen stays cancellable. */
  const [browserRunning, setBrowserRunning] = useState(false);
  const browserCleanup = useRef<(() => void) | null>(null);
  const browserFlow = useRef(false);
  /**
   * Bumped whenever an attempt stops being the current one. The browser
   * fallback awaits provider preparation before it opens a tab, so an attempt
   * that was cancelled in that window has to find its guard stale.
   */
  const browserAttempt = useRef(0);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      browserAttempt.current += 1;
      browserCleanup.current?.();
      browserCleanup.current = null;
      // Leaving the screen mid-flow must not strand an authenticated Custom
      // Tab in this task. A finished flow already cleared the flag.
      if (browserFlow.current) {
        browserFlow.current = false;
        void activeSeams.closeBrowser().catch(() => {});
      }
    };
  }, []);

  let strategy: GoogleAuthStrategy = "unavailable";
  try {
    strategy = activeSeams.strategy();
  } catch {
    strategy = "unavailable";
  }

  // Fail closed: no strategy, no button. (Hooks above stay unconditional.)
  if (strategy === "unavailable") return null;

  async function onPress() {
    if (pending) return;
    setError(null);
    setNotice(null);
    setFallbackOffer(false);
    setPending(true);

    // Web: hand off to the browser OAuth redirect. The page navigates away and
    // the /auth/callback bridge finishes the flow; there is no in-page outcome.
    if (strategy === "web-oauth") {
      try {
        await activeSeams.startWebOAuth({ returnTo: returnTo ?? null });
        // Keep pending=true: the browser is leaving the page.
      } catch (err) {
        setError(humanMessageFor(err));
        setPending(false);
      }
      return;
    }

    // Android native: Credential Manager token → Supabase ID-token exchange.
    let outcome: GoogleSignInOutcome;
    try {
      // The id token AND raw nonce go straight to the service seam and are
      // never logged, printed, or embedded in any error/message. The nonce is
      // required: S2 is never called without one (no downgrade to
      // skip-nonce-check).
      // One consumer entry, including the sign-up form. No signup-only phone
      // permission request; missing profiles continue through normal completion.
      const token = await activeSeams.startGoogleSignIn({ mode: "signin" });
      if (!token.nonce) {
        throw Object.assign(
          new Error("Google sign-in failed. Please try again."),
          { kind: "unknown" as GoogleAuthFailureKind },
        );
      }
      outcome = await activeSeams.signInWithGoogleIdToken(token.idToken, token.nonce);
    } catch (err) {
      const cls = failureKindOf(err);
      // Credential Manager has no usable credential on this device: no
      // authorized account, an older Play Services, or a package/signing
      // certificate that the Android OAuth client does not cover. The same
      // Supabase Google provider works in the system browser, so offer that
      // path instead of dead-ending a fully configured Google account. The
      // offer is explained and cancellable; the browser never opens on its own.
      if (cls === "no_account" || cls === "device_unsupported" || cls === "setup_unavailable") {
        setPending(false);
        setFallbackOffer(true);
        return;
      }
      setError(humanMessageFor(err));
      setPending(false);
      return;
    }
    setPending(false);
    await onDone(outcome);
  }

  function clearBrowserFlow() {
    browserCleanup.current?.();
    browserCleanup.current = null;
    browserFlow.current = false;
  }

  /** Close the Custom Tab without treating its `browserFinished` as the answer. */
  async function cancelBrowserFlow() {
    browserAttempt.current += 1;
    clearBrowserFlow();
    if (mounted.current) {
      setBrowserRunning(false);
      setPending(false);
      setNotice(null);
    }
    await activeSeams.closeBrowser().catch(() => {});
  }

  async function onContinueInBrowser() {
    if (pending) return;
    const attempt = ++browserAttempt.current;
    setFallbackOffer(false);
    setError(null);
    setNotice(null);
    setPending(true);
    try {
      const remove = await activeSeams.onBrowserFinished(() => {
        clearBrowserFlow();
        if (mounted.current) {
          setBrowserRunning(false);
          setPending(false);
          // No App-Link callback arrived: the tab was closed or the return
          // path never fired. Say so and let the button go idle.
          setNotice("Google sign-in didn't complete. Try again.");
        }
      });
      if (!mounted.current) {
        remove();
        return;
      }
      browserCleanup.current = remove;
      browserFlow.current = true;
      setBrowserRunning(true);
      await activeSeams.startBrowserFallback({
        isCancelled: () => browserAttempt.current !== attempt || !mounted.current,
      });
    } catch (fallbackErr) {
      clearBrowserFlow();
      await activeSeams.closeBrowser().catch(() => {});
      if (mounted.current) {
        setBrowserRunning(false);
        setError(humanMessageFor(fallbackErr));
        setPending(false);
      }
    }
  }

  return (
    <div className="flex flex-col gap-2">
      <Button
        type="button"
        variant="outline"
        size="lg"
        loading={pending}
        onClick={onPress}
        className="w-full bg-surface"
      >
        <span aria-hidden="true" className="flex h-5 w-5 items-center justify-center">
          <svg viewBox="0 0 24 24" className="h-5 w-5" focusable="false">
            <path
              fill="#4285F4"
              d="M23.5 12.27c0-.85-.08-1.66-.22-2.45H12v4.64h6.45a5.52 5.52 0 0 1-2.39 3.62v3h3.87c2.26-2.09 3.57-5.16 3.57-8.81z"
            />
            <path
              fill="#34A853"
              d="M12 24c3.24 0 5.96-1.07 7.94-2.91l-3.87-3c-1.08.72-2.45 1.15-4.07 1.15-3.13 0-5.78-2.11-6.73-4.96H1.29v3.1A12 12 0 0 0 12 24z"
            />
            <path
              fill="#FBBC05"
              d="M5.27 14.28A7.2 7.2 0 0 1 4.89 12c0-.79.14-1.56.38-2.28v-3.1H1.29a12 12 0 0 0 0 10.76l3.98-3.1z"
            />
            <path
              fill="#EA4335"
              d="M12 4.77c1.76 0 3.34.61 4.58 1.8l3.44-3.44A11.98 11.98 0 0 0 12 0 12 12 0 0 0 1.29 6.62l3.98 3.1C6.22 6.88 8.87 4.77 12 4.77z"
            />
          </svg>
        </span>
        Continue with Google
      </Button>
      {fallbackOffer && (
        <div
          className="rounded-m3-sm border border-outline-variant bg-surface-container px-3 py-2 text-sm text-on-surface-variant"
          role="status"
        >
          <p>
            Google sign-in will finish in your browser. You'll come back to the app when it's done.
          </p>
          <div className="mt-2 flex flex-wrap gap-2">
            <Button type="button" size="md" variant="outline" onClick={onContinueInBrowser}>
              Continue in browser
            </Button>
            <Button
              type="button"
              size="md"
              variant="text"
              onClick={() => setFallbackOffer(false)}
            >
              Cancel
            </Button>
          </div>
        </div>
      )}
      {browserRunning && (
        <div className="flex flex-col gap-2" role="status">
          <p className="text-sm text-on-surface-variant">
            Finish signing in with Google in your browser, then come back here.
          </p>
          <Button type="button" size="md" variant="text" onClick={() => void cancelBrowserFlow()}>
            Cancel
          </Button>
        </div>
      )}
      {notice && !error && (
        <p className="text-sm text-on-surface-variant" role="status">
          {notice}
        </p>
      )}
      {error && (
        <p
          className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error"
          role="alert"
        >
          {error}
        </p>
      )}
    </div>
  );
}
