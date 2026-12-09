import { useState } from "react";
import { Navigate, useNavigate } from "react-router";
import { useAuth } from "../auth";
import { Button } from "../components/Button";
import { AuthShell } from "../components/auth/AuthShell";
import { friendlyError } from "../utils/friendlyErrors";

/**
 * A02: the limited resume route for a partial self-service deletion.
 *
 * The account still holds a valid Auth session but its Norfold profile row is
 * gone and a durable deletion reservation exists. This route is deliberately
 * NOT `/complete-profile`: offering profile setup would recreate a row for an
 * account whose deletion already began. The only action here is to finish the
 * purge; signing in again afterwards creates a genuinely new account.
 *
 * The server re-verifies the caller from the JWT, so a stale screen cannot
 * delete a different account, and the profile-insert trigger refuses any
 * recreation attempt while the reservation stands.
 */
export function AccountDeletionPendingRoute() {
  const { user, accountDeletionPending, resumeAccountDeletion } = useAuth();
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A live profile (finished sign-in, or a replacement account) is never this
  // screen's business.
  if (user) return <Navigate to="/" replace />;
  if (!accountDeletionPending) return <Navigate to="/auth" replace />;

  async function finishDeletion() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await resumeAccountDeletion();
      navigate("/auth", { replace: true });
    } catch (err) {
      setError(friendlyError(err).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <AuthShell
      title="Finish deleting your account"
      supporting="This account's deletion is already in progress. Profile edits and uploads stay disabled until it finishes."
    >
      <div className="flex flex-col gap-4">
        <p className="text-sm text-on-surface-variant">
          Your profile was removed, but the sign-in for this account still
          exists. Finish deleting it to complete the request. If you want to
          keep using Norfold, let this finish first, then create a new account.
        </p>
        {error ? (
          <p role="alert" className="text-sm text-error">
            {error}
          </p>
        ) : null}
        <Button loading={busy} onClick={() => void finishDeletion()}>
          Finish deleting my account
        </Button>
      </div>
    </AuthShell>
  );
}
