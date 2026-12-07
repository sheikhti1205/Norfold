import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router";
import { BrandMark } from "./BrandMark";
import { PRODUCT_NAME } from "../brand";
import { Button } from "./Button";
import "./auth/AuthShell.css";
import { useAuth } from "../auth";
import {
  acceptCurrentPolicies,
  isPolicyAccepted,
  loadPolicyStatus,
  type PolicyStatus,
} from "../services/policyAcceptance";

/**
 * Blocks the signed-in app until the account has accepted the current Terms
 * and Community Guidelines revision.
 *
 * The database is the authority: this screen only spares the user from meeting
 * `POLICY_ACCEPTANCE_REQUIRED` after composing a report. It therefore fails
 * open on a status read it cannot complete (the app stays usable and the
 * server still gates the write) and fails closed only on an explicit "not
 * accepted" answer.
 *
 * Account deletion, the public legal pages and sign-out stay reachable from
 * here on purpose: a user must be able to leave or read the policy without
 * agreeing to it.
 */
export function PolicyAcceptanceGate({ userId, children }: { userId: string; children: ReactNode }) {
  const [status, setStatus] = useState<PolicyStatus | null>(null);
  const mounted = useRef(true);

  useEffect(() => {
    mounted.current = true;
    setStatus(null);
    void loadPolicyStatus(userId)
      .then((next) => {
        if (mounted.current) setStatus(next);
      })
      .catch(() => {
        // A read failure is not evidence of acceptance or of refusal. Keep the
        // app open; the server refuses the write and the user is told why.
        if (mounted.current) setStatus(null);
      });
    return () => {
      mounted.current = false;
    };
  }, [userId]);

  // Render the app while the status is unknown, so a slow or failed read never
  // stalls a signed-in session. Only an explicit "not accepted" answer blocks.
  if (status === null || isPolicyAccepted(status)) return <>{children}</>;
  return (
    <AcceptanceScreen
      userId={userId}
      requiredVersion={status.requiredVersion}
      onAccepted={setStatus}
    />
  );
}

function AcceptanceScreen({
  userId,
  requiredVersion,
  onAccepted,
}: {
  userId: string;
  requiredVersion: string;
  onAccepted: (status: PolicyStatus) => void;
}) {
  const [agreed, setAgreed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [signingOut, setSigningOut] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { logout } = useAuth();

  async function accept() {
    if (!agreed || saving) return;
    setSaving(true);
    setError(null);
    try {
      onAccepted(await acceptCurrentPolicies(userId));
    } catch {
      setError("Your acceptance could not be saved. Check the connection and try again.");
    } finally {
      setSaving(false);
    }
  }

  async function signOut() {
    if (signingOut) return;
    setSigningOut(true);
    setError(null);
    try {
      await logout();
    } catch {
      setError("Signing out did not complete. Try again.");
      setSigningOut(false);
    }
  }

  return (
    <main className="fb-auth-shell mx-auto flex w-full max-w-md flex-col justify-center gap-6 bg-surface text-on-surface">
      <header className="flex flex-col gap-3">
        <span className="flex items-center gap-2.5">
          <BrandMark size={44} shape="tile" alt="" />
          <span className="text-lg font-semibold tracking-tight">{PRODUCT_NAME}</span>
        </span>
        <h1 className="text-3xl font-semibold tracking-tight">Before you post</h1>
        <p className="text-sm text-on-surface-variant">
          Publishing, commenting, uploading photos and sending messages are for
          people who accept the rules that keep Norfold usable. Please read and
          accept them to continue.
        </p>
      </header>

      <ul className="flex flex-col gap-2 text-sm">
        <li>
          <Link className="inline-flex min-h-[48px] items-center text-primary" to="/terms">
            Terms of use
          </Link>
        </li>
        <li>
          <Link className="inline-flex min-h-[48px] items-center text-primary" to="/community-guidelines">
            Community guidelines
          </Link>
        </li>
        <li>
          <Link className="inline-flex min-h-[48px] items-center text-primary" to="/privacy">
            Privacy policy
          </Link>
        </li>
      </ul>

      <label className="flex items-start gap-3 rounded-m3-md border border-outline-variant bg-surface-container-low p-4 text-sm">
        <input
          type="checkbox"
          className="mt-1 h-5 w-5 shrink-0 accent-primary"
          checked={agreed}
          onChange={(event) => setAgreed(event.target.checked)}
        />
        <span>
          I accept the Terms of use and the Community guidelines.
          <span className="mt-1 block text-xs text-on-surface-variant">
            Revision {requiredVersion}
          </span>
        </span>
      </label>

      {error ? (
        <p role="alert" className="rounded-m3-md border border-error/40 bg-error/10 p-3 text-sm text-error">
          {error}
        </p>
      ) : null}

      <Button size="lg" onClick={() => void accept()} loading={saving} disabled={!agreed}>
        Accept and continue
      </Button>

      <footer className="flex flex-col gap-1 text-xs text-on-surface-variant">
        <Button variant="text" onClick={() => void signOut()} loading={signingOut} className="justify-start px-0">
          Sign out
        </Button>
        <Link className="inline-flex min-h-[48px] items-center text-primary" to="/delete-account">
          Delete my account instead
        </Link>
        <span>
          You can read the documents above without accepting. Publishing stays
          unavailable until you accept.
        </span>
      </footer>
    </main>
  );
}
