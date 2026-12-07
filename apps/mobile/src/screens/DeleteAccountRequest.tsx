import { useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link } from "react-router";
import { Button } from "../components/Button";
import { TextAreaField, TextField } from "../components/Fields";
import { SettingsGroup, SettingsPage } from "../components/settings";
import {
  MAX_DELETION_REASON_LENGTH,
  normalizeDeletionEmail,
  normalizeDeletionReason,
  submitAccountDeletionRequest,
} from "../services/accountDeletionRequest";

/**
 * Public account-deletion request (Google Play policy 13327111).
 *
 * This page is additive to the authenticated in-app path. It must work with no
 * session, explain the same scope and retention the `delete-account` function
 * actually performs, and never state or imply whether an address has an
 * account. The copy and the endpoint share that rule: the success message is
 * conditional ("if that address belongs to a Norfold account") because the
 * server answer is deliberately identical either way.
 */

function Paragraph({ children }: { children: ReactNode }) {
  return <p className="text-sm leading-relaxed text-on-surface-variant">{children}</p>;
}

const SEND_FAILED = "We couldn't send your request. Check your connection and try again.";

export function DeleteAccountRequest({ publicView = false }: { publicView?: boolean }) {
  const [email, setEmail] = useState("");
  const [reason, setReason] = useState("");
  const [emailError, setEmailError] = useState<string | null>(null);
  const [reasonError, setReasonError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sent, setSent] = useState(false);
  const [sentEmail, setSentEmail] = useState("");
  const inFlight = useRef(false);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (inFlight.current) return;
    setEmailError(null);
    setReasonError(null);
    setFormError(null);

    const address = normalizeDeletionEmail(email);
    if (!address) {
      setEmailError("Enter a valid email address.");
      return;
    }
    const normalizedReason = normalizeDeletionReason(reason);
    if (!normalizedReason.ok) {
      setReasonError(`Keep the reason under ${MAX_DELETION_REASON_LENGTH} characters.`);
      return;
    }

    inFlight.current = true;
    setBusy(true);
    try {
      await submitAccountDeletionRequest(address, normalizedReason.reason ?? "");
      if (!alive.current) return;
      setSentEmail(address);
      setSent(true);
    } catch (error) {
      if (!alive.current) return;
      setFormError(error instanceof Error && error.message ? error.message : SEND_FAILED);
    } finally {
      inFlight.current = false;
      if (alive.current) setBusy(false);
    }
  }

  return (
    <SettingsPage
      title="Delete your account"
      description="Ask us to delete a Norfold account and the data that belongs to it."
      backTo={publicView ? "/" : "/settings"}
      backState={publicView ? { showPublic: true } : undefined}
      backLabel={publicView ? "Back to Norfold" : "Back to Settings"}
    >
      <Paragraph>
        Use this page if you cannot sign in. If you can still sign in, delete your account from
        Settings → Account: that path removes the account immediately. A request sent here is
        recorded for review and needs no password.
      </Paragraph>

      <SettingsGroup title="What we delete">
        <Paragraph>
          After the request is reviewed, we delete the account and the data tied to it: your profile
          and sign-in identity; the reports you published and their photos; your comments and
          replies, reactions and ratings; saved reports, notifications, device registrations and
          notification settings; private messages and the chat files you uploaded; and the backup
          key held for your account.
        </Paragraph>
        <Paragraph>
          Deleting from Settings → Account runs these removals when you confirm. A request from this
          page does not remove anything at the moment you press Send.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="What we keep">
        <Paragraph>
          Limited safety records remain after deletion: reported-content evidence for up to 90 days,
          and moderation, appeal and audit records that preserve case decisions. Some decision
          identifiers and the text you supplied in an appeal remain. Copies other people already
          have (screenshots, saved files, their own messages) cannot be erased. An encrypted Google
          Drive backup in a Google account you connected stays in that account; delete it there.
          Private support feedback is deleted with the account.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup title="How long it takes">
        <Paragraph>
          If you delete from Settings → Account, the account, its content and its files are removed
          immediately; if a step fails, the app reports what remains and lets you retry. A request
          sent from this page is aimed to be completed within 30 days of the request. We may
          contact you at the address you give us before deleting, to confirm the request belongs to
          you. If we cannot confirm that, we do not delete the account. Once confirmed, you may be
          asked to sign in — a password reset is enough — and delete from Settings → Account, so the
          same removal runs with you present. A request that stays unverified for 90 days is closed
          without deletion, and you can send a new one.
        </Paragraph>
        <Paragraph>
          The intake is rate limited so one person or one script cannot bury the queue: at most 60
          requests an hour across the service, and 5 an hour from one connection. If you are asked
          to wait, nothing was deleted or lost; send the request again after the wait.
        </Paragraph>
      </SettingsGroup>

      <SettingsGroup
        title="Request deletion"
        description="We use the address only to find and action the request. The answer is the same whether or not that address has an account."
      >
        {sent ? (
          <div role="status" className="flex flex-col gap-2 py-2">
            <h2 className="text-base font-semibold">Request received. Nothing has been deleted yet.</h2>
            <p className="text-sm leading-relaxed text-on-surface-variant">
              We recorded a request for <strong className="break-all">{sentEmail}</strong>. If that
              address belongs to a Norfold account, we will review the request and may contact you
              at that address to confirm it belongs to you. Confirmed requests are normally handled
              within 30 days, and we may ask you to sign in and delete from Settings → Account. If
              we cannot confirm ownership, the account is not deleted. A request that stays
              unverified for 90 days is closed without deletion.
            </p>
          </div>
        ) : (
          <form className="flex flex-col gap-4 py-2" onSubmit={onSubmit} noValidate>
            {formError ? (
              <p role="alert" className="rounded-m3-sm border border-error px-3 py-2 text-sm text-error">
                {formError}
              </p>
            ) : null}
            <TextField
              label="Email address on the account"
              type="email"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              error={emailError ?? undefined}
              hint="Use the address you signed in with, even if you no longer have access to it."
              autoCapitalize="none"
              autoCorrect="off"
              autoComplete="email"
              inputMode="email"
              placeholder="you@example.com"
              disabled={busy}
              required
            />
            <TextAreaField
              label="Reason (optional)"
              value={reason}
              onChange={(event) => setReason(event.target.value)}
              error={reasonError ?? undefined}
              hint="Anything that helps us find the account. Do not include passwords or other sensitive details."
              disabled={busy}
            />
            <Button type="submit" size="lg" loading={busy}>
              Send deletion request
            </Button>
          </form>
        )}
      </SettingsGroup>

      <Paragraph>
        The full retention description is in the{" "}
        <Link to="/privacy" className="underline">Privacy policy</Link>.
      </Paragraph>
    </SettingsPage>
  );
}
