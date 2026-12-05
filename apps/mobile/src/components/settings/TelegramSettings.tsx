import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { Browser } from "@capacitor/browser";
import { Capacitor } from "@capacitor/core";
import { Check, Smartphone } from "lucide-react";
import type { PublicUser } from "@norfold/shared";
import { useAuth } from "../../auth";
import { Button } from "../Button";
import { SettingsRow, StatusPill } from "./SettingsPrimitives";
import {
  createTelegramLink,
  getTelegramLinkState,
  TELEGRAM_BOT_URL,
  unlinkTelegram,
} from "../../services/telegram";
import { useTelegramAccount } from "../../hooks/useTelegramAccount";

/**
 * Telegram is the only phone-verification lane. This one row owns the whole
 * state: an unlinked account, a linked account whose number is not shared yet,
 * the waiting window after the bot link was opened, and a verified number with
 * masked display and management behind it. The Profile page renders it once, so
 * the hero chip / status row / connect block no longer compete for the same job.
 *
 * The file keeps its legacy name to keep this change to behaviour rather than a
 * rename; the exported surface is the row.
 */

type Waiting = { token: string; deadline: number };

/** Account reads after the token completes before offering a manual retry. */
const LINK_CHECK_ATTEMPTS = 6;

/**
 * Keep the country prefix and the last four digits; never echo a short value
 * in full. Three leading digits plus four trailing digits need at least one
 * hidden digit between them, so anything under eight digits shows the masked
 * tail only instead of overlapping groups that would reveal every digit.
 */
export function maskPhone(phone: string): string {
  const trimmed = phone.trim();
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length === 0) return "••••";
  if (digits.length <= 4) return "••••";
  const tail = `•••• ${digits.slice(-4)}`;
  if (digits.length < 8) return tail;
  return `${trimmed.startsWith("+") ? "+" : ""}${digits.slice(0, 3)} ${tail}`;
}

function formatDuration(totalSeconds: number): string {
  const safe = Math.max(0, totalSeconds);
  return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`;
}

/**
 * Hold the external window open inside the click that asked for it.
 *
 * The token request is an await, and a window opened after it no longer carries
 * the user's gesture, so desktop Chrome blocks the popup and the row appears to
 * do nothing. Reserving the window here keeps the gesture, then the link is
 * pointed at the one-time deep link once the token arrives. Native opens the
 * in-app browser instead, which is not a popup.
 */
function reserveLinkWindow(): Window | null {
  if (typeof window === "undefined" || typeof window.open !== "function") return null;
  if (Capacitor.isNativePlatform()) return null;
  try {
    return window.open("", "_blank");
  } catch {
    return null;
  }
}

export function PhoneNumberRow() {
  const { user, authSessionId } = useAuth();
  if (!user) return null;
  // Remount on account OR auth-session replacement so a waiting token, a
  // confirmation, a message or a busy flag can never cross identities. The keyed
  // child also owns every timer and listener it started, so the old lifetime is
  // cleaned up; a same-account sign-in on a new session is a new lifetime.
  return <PhoneNumberRowInner key={`${user.id}:${authSessionId ?? ""}`} user={user} />;
}

function PhoneNumberRowInner({ user }: { user: PublicUser }) {
  const { state, refresh } = useTelegramAccount(user.id);
  const [waiting, setWaiting] = useState<Waiting | null>(null);
  const [linkCompleted, setLinkCompleted] = useState(false);
  const [linkChecks, setLinkChecks] = useState(0);
  const [busy, setBusy] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [message, setMessage] = useState("");
  const [now, setNow] = useState(Date.now());
  // Layout cleanup runs synchronously in the commit that removes this instance,
  // unlike a passive cleanup that can be deferred past an in-flight microtask.
  // An old account/session therefore cannot open a deep link or publish state
  // after the replacement commit.
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const cancelWaiting = useCallback(() => {
    setMessage("");
    setWaiting(null);
  }, []);

  // Poll the link token while the reader is in Telegram. Expiry, a successful
  // link and transient check failures all settle back into this one row.
  useEffect(() => {
    if (!waiting) return;
    let alive = true;
    // A completed token is terminal for this effect. Without this latch the
    // countdown tick could still fire "expired" between the link response and
    // the cleanup that unmounts the wait.
    let settled = false;
    let failures = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const expire = () => {
      if (!alive || !mounted.current || settled) return;
      settled = true;
      setWaiting(null);
      setMessage("This connection expired. Please try again.");
    };
    const tick = setInterval(() => {
      // A timer that outlives the commit that removed this instance must not
      // publish anything; layout cleanup has already flipped this flag.
      if (!mounted.current) return;
      if (Date.now() >= waiting.deadline) expire();
      else setNow(Date.now());
    }, 1000);
    const schedule = (delay: number) => {
      if (mounted.current && !settled && alive && Date.now() + delay < waiting.deadline) {
        timer = setTimeout(() => {
          void check();
        }, delay);
      }
    };
    async function check() {
      if (!mounted.current || !alive || settled || !waiting || Date.now() >= waiting.deadline) return;
      try {
        const result = await getTelegramLinkState(waiting.token);
        if (!mounted.current || !alive || settled || Date.now() >= waiting.deadline) return;
        if (result.state === "expired") {
          expire();
          return;
        }
        if (result.state === "linked") {
          // Stop the countdown before the account read: a slow or failed read
          // must never turn a completed token into "expired".
          settled = true;
          setWaiting(null);
          setMessage("");
          setLinkChecks(0);
          setLinkCompleted(true);
          refresh();
          return;
        }
        failures = 0;
        setMessage("");
        schedule(3000);
      } catch {
        if (!mounted.current || !alive || settled || !waiting || Date.now() >= waiting.deadline) return;
        failures += 1;
        setMessage("Could not check the connection. Trying again.");
        schedule(Math.min(3000 * 2 ** Math.min(failures, 4), 48000));
      }
    }
    schedule(3000);
    return () => {
      alive = false;
      clearInterval(tick);
      if (timer) clearTimeout(timer);
    };
  }, [waiting, refresh]);

  // A focus refresh can confirm the account before the token poll does. That is
  // a completion, not an expiry, so end the wait instead of letting the
  // countdown report "expired" over a linked account.
  useEffect(() => {
    if (!waiting) return;
    if (state.status !== "ready" || !state.account.linked) return;
    setWaiting(null);
    setMessage("");
    setLinkCompleted(false);
  }, [state, waiting]);

  // The token is done; the account read is the proof. If it is slow, fails or
  // still returns the pre-link snapshot, retry it instead of leaving the row
  // stuck in the wait or claiming the link expired.
  useEffect(() => {
    if (!linkCompleted) return;
    if (state.status === "ready" && state.account.linked) {
      setLinkCompleted(false);
      setLinkChecks(0);
      return;
    }
    if (linkChecks >= LINK_CHECK_ATTEMPTS) return;
    const timer = setTimeout(() => {
      if (!mounted.current) return;
      setLinkChecks((value) => value + 1);
      refresh();
    }, Math.min(3000 * 2 ** linkChecks, 12000));
    return () => clearTimeout(timer);
  }, [linkCompleted, state, linkChecks, refresh]);

  const account = state.status === "ready" ? state.account : null;
  const linked = account?.linked ?? false;
  // Only a linked account can prove a number: a stray phone field on an
  // unlinked snapshot is not verification.
  const phone = linked ? account?.phone ?? null : null;
  const emailBlocked = !linkCompleted && state.status === "ready" && !linked && !user.emailVerified;
  const seconds = waiting ? Math.max(0, Math.ceil((waiting.deadline - now) / 1000)) : 0;
  const linkExhausted = linkCompleted && linkChecks >= LINK_CHECK_ATTEMPTS
    && !(state.status === "ready" && state.account.linked);

  const badge = linkCompleted
    ? <StatusPill tone="neutral">Finishing…</StatusPill>
    : waiting
      ? <StatusPill tone="neutral">Waiting</StatusPill>
      : state.status === "loading"
        ? <StatusPill tone="neutral">Checking…</StatusPill>
        : state.status === "unavailable"
          ? <StatusPill tone="neutral">Could not check</StatusPill>
          : phone
            ? <StatusPill tone="success"><Check size={12} aria-hidden="true" /> Verified</StatusPill>
            : linked
              ? <StatusPill tone="neutral">Number not shared</StatusPill>
              : <StatusPill tone="neutral">Not verified</StatusPill>;

  const description = linkCompleted
    ? linkExhausted
      ? "Telegram is linked, but we couldn't confirm it yet. Check again."
      : "Telegram is linked. Finishing verification…"
    : waiting
      ? `In Telegram, press Start, then tap Share my number. Expires in ${formatDuration(seconds)}.`
      : state.status === "loading"
        ? "Checking your Telegram connection."
        : state.status === "unavailable"
          ? "Could not check your Telegram connection."
          : phone
            ? maskPhone(phone)
            : linked
              ? "In the bot chat, tap Share my number to verify it."
              : user.emailVerified
                ? "Verify through Telegram. Norfold does not send an SMS code."
                : "Verify your email first, then connect Telegram.";

  function retryLinkCheck() {
    setMessage("");
    setLinkChecks(0);
    refresh();
  }

  async function connect() {
    if (busy || linkCompleted) return;
    // Reserve before the first await so the popup keeps the click's gesture.
    const reserved = reserveLinkWindow();
    const closeReserved = () => {
      try {
        reserved?.close();
      } catch {
        // Already closed by the reader.
      }
    };
    setBusy(true);
    setMessage("");
    try {
      const link = await createTelegramLink();
      // The keyed child unmounts on an account change; this also fences the one
      // paint between the change and that unmount.
      if (!mounted.current) {
        closeReserved();
        return;
      }
      if (Date.parse(link.expiresAt) <= Date.now()) {
        closeReserved();
        setMessage("This connection expired. Please try again.");
        return;
      }
      let opened = false;
      if (reserved) {
        try {
          reserved.location.replace(link.deepLink);
          opened = true;
        } catch {
          // The reserved tab was closed while the token was in flight.
        }
      }
      if (!opened) await Browser.open({ url: link.deepLink });
      // Only the account that opened this link may enter the waiting state.
      if (!mounted.current) return;
      setNow(Date.now());
      setLinkCompleted(false);
      setWaiting({ token: link.token, deadline: Date.parse(link.expiresAt) });
    } catch (error) {
      closeReserved();
      if (mounted.current) {
        setMessage(error instanceof Error && error.message === "verify your email first"
          ? "Verify your email address in account settings, then try connecting Telegram again."
          : "Could not open Telegram. Please try again.");
      }
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function openBot() {
    setMessage("");
    try {
      await Browser.open({ url: TELEGRAM_BOT_URL });
    } catch {
      if (mounted.current) setMessage("Could not open Telegram. Open @Norfold_auth_bot yourself.");
    }
  }

  async function unlink() {
    if (busy) return;
    setBusy(true);
    setMessage("");
    try {
      await unlinkTelegram();
      if (mounted.current) {
        setConfirmUnlink(false);
        setWaiting(null);
        refresh();
      }
    } catch {
      if (mounted.current) setMessage("Could not unlink Telegram. Please try again.");
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  const showActions = linkCompleted
    || waiting != null
    || state.status === "unavailable"
    || linked;

  // The initial "not linked, email verified" state keeps its one action on the
  // row itself. Every later state (waiting, finishing, unavailable, linked)
  // keeps the steps and management under the row.
  const inlineVerify = !linkCompleted && !waiting && state.status === "ready" && !linked && user.emailVerified;

  const rowProps = {
    title: "Phone number",
    icon: Smartphone,
    description,
    badge,
  };

  return (
    <div className={`fb-phone${inlineVerify ? " fb-phone--inline-verify" : ""}`}>
      {emailBlocked
        ? <SettingsRow {...rowProps} route="/verify" />
        : <SettingsRow {...rowProps} />}
      {inlineVerify && (
        <Button
          variant="text"
          className="fb-phone-verify"
          loading={busy}
          onClick={() => { void connect(); }}
        >
          Verify via Telegram
        </Button>
      )}
      {(showActions || message) && (
        <div className="fb-phone-actions">
          {linkCompleted ? (
            // Never disable this while a read is in flight: a hung request
            // would otherwise strand the row with no way to retry.
            <Button variant="outline" onClick={retryLinkCheck}>Check again</Button>
          ) : waiting ? (
            <Button variant="text" onClick={cancelWaiting}>Cancel</Button>
          ) : state.status === "unavailable" ? (
            <Button variant="outline" onClick={refresh}>Retry</Button>
          ) : null}
          {!linkCompleted && !waiting && linked && !confirmUnlink && (
            <>
              {!phone && (
                <Button variant="outline" onClick={() => { void openBot(); }}>
                  Open Telegram
                </Button>
              )}
              <Button variant="text" onClick={() => setConfirmUnlink(true)}>Manage</Button>
            </>
          )}
          {!linkCompleted && !waiting && linked && confirmUnlink && (
            <div className="fb-phone-unlink">
              <p className="fb-account-notice">
                Unlinking Telegram does not sign you out of the app.
                {phone
                  ? " Your phone number will no longer be marked verified."
                  : " You can connect it again later."}
              </p>
              <div className="fb-account-confirm-row">
                <Button variant="outline" loading={busy} onClick={() => { void unlink(); }}>
                  Confirm unlink
                </Button>
                <Button variant="text" disabled={busy} onClick={() => setConfirmUnlink(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
          {message && <p role="status" className="fb-phone-message">{message}</p>}
        </div>
      )}
    </div>
  );
}
