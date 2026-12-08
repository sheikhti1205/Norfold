import { useEffect, useRef, useState } from "react";
import { CheckCheck, MessagesSquare } from "lucide-react";
import { useAuth } from "../auth";
import { SelectField } from "../components/Fields";
import { SettingsGroup, SettingsPage, PreferenceSwitchRow } from "../components/settings";
import {
  CONTACT_RULE_LABELS, CONTACT_RULE_VALUES, createContactRuleWriter, fetchContactRules,
  saveContactRules, type AccountContactRules, type ContactRule, type ContactRuleWriter,
} from "../services/accountRules";
import { fetchMessagingPreferences, setMessagingPreference } from "../services/messaging/runtime";
import { useMessaging } from "../services/messaging/useMessaging";
import type { MessagingPreferences } from "../services/messaging/session";
import { BackupSettings } from "./BackupSettings";
import { MediaSettings } from "./MediaSettings";
import "./MessagingPrivacy.css";

export function MessagingPrivacy() {
  const { user } = useAuth();
  return user ? <MessagingPrivacySession key={user.id} accountId={user.id} /> : null;
}

function MessagingPrivacySession({ accountId }: { accountId: string }) {
  const chat = useMessaging();
  const available = chat.status === "ready" || chat.status === "offline";
  const [preferences, setPreferences] = useState<MessagingPreferences | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!available) return;
    let cancelled = false;
    setError(null);
    void fetchMessagingPreferences(accountId).then((next) => {
      if (!cancelled) setPreferences(next);
    }).catch(() => {
      if (!cancelled) setError("Your message settings could not load. Check your connection and try again.");
    });
    return () => { cancelled = true; };
  }, [accountId, available, attempt]);

  async function change(key: keyof MessagingPreferences, enabled: boolean) {
    if (busy || !preferences) return;
    setBusy(true); setError(null); setSaved(false);
    try {
      const next = await setMessagingPreference(accountId, key, enabled);
      if (alive.current) { setPreferences(next); setSaved(true); }
    } catch {
      // A failed read-back can follow a successful write. Do not assert rollback.
      if (alive.current) setError("Could not confirm your saved setting. Try reloading before changing it again.");
    } finally { if (alive.current) setBusy(false); }
  }
  return <SettingsPage title="Chat" backTo="/settings">
    <SettingsGroup title="Who can message you" description="New people send a request first. Choose who may start one, and whether an allowed request is accepted right away.">
      <ContactRules />
      {preferences && <PreferenceSwitchRow title="Accept new requests automatically" icon={MessagesSquare}
        description="When someone is allowed to message you, accept the request right away instead of waiting. This won’t accept requests you already have."
        checked={preferences.openMessages} disabled={busy || !!error || chat.status !== "ready"}
        onChange={(enabled) => void change("openMessages", enabled)} />}
    </SettingsGroup>
    {/* The row is the section: a heading repeating "Read receipts" directly
        above the same label read as a duplicated control. */}
    {preferences && <SettingsGroup>
      <PreferenceSwitchRow title="Read receipts" icon={CheckCheck}
        description="In accepted chats, both people must enable receipts to see when messages are read. Never shared for message requests."
        checked={preferences.readReceipts} disabled={busy || !!error || chat.status !== "ready"}
        onChange={(enabled) => void change("readReceipts", enabled)} />
    </SettingsGroup>}
    {!preferences && !error && <p role="status" className="text-sm text-on-surface-variant">{chat.status === "error"
      ? "Your chats could not open. Open Chats to retry." : "Loading message settings…"}</p>}
    {busy && <p role="status" className="text-sm text-on-surface-variant">Saving…</p>}
    {saved && <p role="status" className="text-sm text-on-surface-variant">Settings saved.</p>}
    {error && <div><p role="alert" className="text-sm text-error">{error}</p>
      <button type="button" className="min-h-[48px] px-2 underline" disabled={busy} onClick={() => { setSaved(false); setAttempt((value) => value + 1); }}>Reload settings</button></div>}
    <BackupSettings />
    <MediaSettings />
  </SettingsPage>;
}

const CONTACT_RULE_QUESTION = "Who can start a conversation with you";
const CONTACT_RULE_HINT =
  "Applies to new conversations. People you are friends with can always reach you.";

/**
 * The account's contact rules belong to Chat: they decide whether a stranger may
 * open a conversation, and the switch beside them decides whether an allowed
 * approach connects automatically. Profile keeps identity and sign-in only.
 *
 * Two things must be true before a click is allowed to write. First, the
 * server's current row must have been read: until then the control is not
 * rendered at all, because editing from the permissive defaults could overwrite
 * a rule the person set and never touched in this session. Second, overlapping
 * clicks are serialised: the newest choice is the only intent, older responses
 * are discarded instead of rolled back over it, and a failure restores the last
 * value the server confirmed rather than whatever was on screen when the write
 * started.
 */
function ContactRules() {
  /** The server's row, or null until a read has succeeded. */
  const [rules, setRules] = useState<AccountContactRules | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);

  const writer = useRef<ContactRuleWriter | null>(null);
  const alive = useRef(true);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setSaving(false);
    setStatus(null);
    setFailed(false);
    writer.current = null;
    setRules(null);
    void fetchContactRules().then((next) => {
      if (cancelled) return;
      // The queue starts from the server's row, never from the defaults: an
      // account that never set a rule has a row, and a failed read has nothing.
      writer.current = createContactRuleWriter(next, saveContactRules, (applied, problem) => {
        if (!alive.current || cancelled) return;
        setRules(applied);
        setFailed(problem !== null);
        setStatus(problem);
        // The newest queued choice always reports, so this cannot stick true.
        setSaving(false);
      });
      setRules(next);
    }, () => {
      if (cancelled) return;
      // The real values are unknown, so nothing may be written from a guess.
      setFailed(true);
      setStatus("Could not load your contact rules. Reload before changing them.");
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [attempt]);

  function choose(value: ContactRule) {
    const confirmed = rules;
    const queue = writer.current;
    // No confirmed row means no write: the control is not rendered in that
    // state, and this guard keeps that true if it ever is.
    if (!confirmed || !queue) return;
    const next: AccountContactRules = { ...confirmed, messageFrom: value, connectFrom: value };
    setRules(next);
    setFailed(false);
    setStatus(null);
    setSaving(true);
    queue.choose(next);
  }

  // Until the real row is known there is no control to press. The permissive
  // defaults are never shown as if they were the account's setting.
  if (rules === null) {
    return <div className="fb-chat-contact-rule">
      <span role={failed ? "alert" : "status"} className="fb-chat-contact-status">
        {status ?? "Loading your contact rules…"}
      </span>
      {failed && <button
        type="button"
        className="min-h-[48px] px-2 underline"
        disabled={loading}
        onClick={() => setAttempt((value) => value + 1)}
      >
        Reload contact rules
      </button>}
    </div>;
  }

  return <div className="fb-chat-contact-rule">
    <SelectField
      label={CONTACT_RULE_QUESTION}
      value={rules.messageFrom}
      disabled={loading}
      onChange={(value) => choose(value as ContactRule)}
      hint={CONTACT_RULE_HINT}
      triggerClassName="fb-chat-contact-trigger"
      options={CONTACT_RULE_VALUES.map((value) => ({ value, label: CONTACT_RULE_LABELS[value] }))}
    />
    {status
      ? <span role={failed ? "alert" : "status"} className="fb-chat-contact-status">{status}</span>
      : saving
        ? <span role="status" className="fb-chat-contact-status">Saving…</span>
        : null}
  </div>;
}
