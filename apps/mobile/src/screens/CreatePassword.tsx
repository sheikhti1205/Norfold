import { useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "../auth";
import { Button } from "../components/Button";
import { TextField } from "../components/Fields";

export function CreatePassword() {
  const { saveRequiredPassword, confirmRequiredPassword, dismissPasswordSetup, logout } = useAuth();
  const navigate = useNavigate();
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    setError(null);
    setMessage(null);
    if (saved) {
      // The write already happened; retry only the server-authoritative read.
      inFlight.current = true;
      setBusy(true);
      try {
        if (await confirmRequiredPassword()) {
          navigate("/", { replace: true });
          return;
        }
        setError("Your password was saved, but we still couldn't verify it. Check your connection and try again.");
      } catch (err) {
        setError(err instanceof Error ? err.message : "Could not confirm your password. Try again.");
      } finally {
        inFlight.current = false;
        setBusy(false);
      }
      return;
    }
    if (password.length < 8) { setError("Password must be at least 8 characters."); return; }
    if (password !== confirm) { setError("The passwords don't match."); return; }
    inFlight.current = true;
    setBusy(true);
    try {
      const { confirmed } = await saveRequiredPassword(password);
      if (confirmed) {
        navigate("/", { replace: true });
        return;
      }
      setSaved(true);
      setMessage("Your password was saved. We couldn't verify it yet.");
      setError("Try again to finish; your password does not need to be saved twice.");
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save your password. Try again.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  function notNow() {
    if (inFlight.current) return;
    dismissPasswordSetup();
    navigate("/", { replace: true });
  }

  async function signOut() {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await logout();
      navigate("/", { replace: true, state: { showPublic: true } });
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not sign out. Try again.");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  return (
    <main className="mx-auto flex min-h-dvh w-full max-w-md flex-col gap-4 bg-surface px-4 py-8 text-on-surface" style={{ paddingTop: "max(2rem, env(safe-area-inset-top))", paddingBottom: "max(2rem, env(safe-area-inset-bottom))" }}>
      <h1 className="text-xl font-semibold">Create a password</h1>
      <p className="break-words text-sm text-on-surface-variant">
        {saved
          ? "Your password is saved. We're checking the server's record before letting you continue."
          : "Add a password so you have another way to sign in."}
      </p>

      {message && <p role="status" className="break-words rounded-m3-sm border border-outline-variant bg-surface-container-low px-3 py-2 text-sm text-on-surface-variant">{message}</p>}
      {error && <p role="alert" className="break-words rounded-m3-sm border border-error px-3 py-2 text-sm text-error">{error}</p>}

      <form className="flex flex-col gap-4" onSubmit={submit} noValidate>
        {!saved && (
          <>
            <TextField label="New password" type="password" value={password} onChange={(event) => setPassword(event.target.value)} autoComplete="new-password" disabled={busy} hint="At least 8 characters" required />
            <TextField label="Confirm new password" type="password" value={confirm} onChange={(event) => setConfirm(event.target.value)} autoComplete="new-password" disabled={busy} required />
          </>
        )}
        <Button type="submit" loading={busy} size="lg">{saved ? "Try again" : "Save password"}</Button>
        <Button type="button" variant="outline" disabled={busy} size="lg" onClick={notNow}>Not now</Button>
        <Button type="button" variant="text" disabled={busy} onClick={() => void signOut()}>Sign out</Button>
      </form>
    </main>
  );
}
