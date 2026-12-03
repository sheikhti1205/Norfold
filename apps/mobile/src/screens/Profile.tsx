import {
  Camera,
  Check,
  CircleAlert,
  CircleCheck,
  Copy,
  Pencil,
  UserRound,
  X,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link } from "react-router";
import type { PublicUser } from "@norfold/shared";
import { useAuth } from "../auth";
import { EmailMark, GoogleMark } from "../components/BrandMarks";
import { announce } from "../components/LiveRegion";
import { useHoverLabel } from "../components/HoverLabel";
import { UserAvatar } from "../components/UserAvatar";
import { SettingsGroup, SettingsPage, SettingsRow, StatusPill } from "../components/settings";
import { readLinkedProviders } from "../services/accountProviders";
import { updateMyProfile } from "../services/profile";
import { useTelegramAccount } from "../hooks/useTelegramAccount";
import { AccountSecuritySections, MobileNumberRow } from "./AccountSettings";
import {
  fetchReputationTier,
  REPUTATION_TIER_LABELS,
  type ReputationTier,
} from "../services/trust";
import "./Profile.css";
import "./profileWide.css";

/** Account-scoped async state: a previous account's answer is never shown. */
type AccountState<T> =
  | { accountId: string; status: "loading" }
  | { accountId: string; status: "ready"; value: T }
  | { accountId: string; status: "unavailable" };

function scoped<T>(state: AccountState<T>, userId: string | undefined): AccountState<T> {
  return state.accountId === (userId ?? "") ? state : { accountId: userId ?? "", status: "loading" };
}

/**
 * Own-profile reputation. The tier is a SERVER-owned label (NEW / NORMAL /
 * TRUSTED): this reads it and never derives, averages or caches a score.
 */
function useOwnReputation(userId: string | undefined) {
  const [state, setState] = useState<
    { accountId: string; status: "loading" } | { accountId: string; status: "ready"; tier: ReputationTier } | { accountId: string; status: "unavailable" }
  >({ accountId: userId ?? "", status: "loading" });
  useEffect(() => {
    let cancelled = false;
    const accountId = userId ?? "";
    if (!accountId) return;
    setState({ accountId, status: "loading" });
    void fetchReputationTier(accountId)
      .then((tier) => {
        if (!cancelled) setState({ accountId, status: "ready", tier });
      })
      .catch(() => {
        if (!cancelled) setState({ accountId, status: "unavailable" });
      });
    return () => {
      cancelled = true;
    };
  }, [userId]);
  return state.accountId === (userId ?? "") ? state : { accountId: userId ?? "", status: "loading" as const };
}

/** Sign-in providers linked to this account, from its own session snapshot. */
function useLinkedProviders(userId: string | undefined) {
  const [state, setState] = useState<AccountState<ReadonlySet<string>>>({
    accountId: userId ?? "",
    status: "loading",
  });
  useEffect(() => {
    let cancelled = false;
    const accountId = userId ?? "";
    if (!accountId) return;
    setState({ accountId, status: "loading" });
    void readLinkedProviders().then((providers) => {
      if (cancelled) return;
      setState(providers
        ? { accountId, status: "ready", value: providers }
        : { accountId, status: "unavailable" });
    });
    return () => {
      cancelled = true;
    };
  }, [userId]);
  return scoped(state, userId);
}

/**
 * The account's name, editable in place.
 *
 * The name is the primary identity on this page, so editing it takes one press
 * on the name itself instead of sending the reader to a form with eight fields.
 * The write still goes through the same self-only `update_my_profile` RPC, and
 * the untouched bio/location are sent as they are so a name edit cannot quietly
 * clear another field.
 */
function ProfileName({ user }: { user: PublicUser }) {
  const { setUser } = useAuth();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(user.displayName?.trim() ?? "");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const { hoverLabel } = useHoverLabel();

  useEffect(() => {
    setDraft(user.displayName?.trim() ?? "");
    setEditing(false);
    setError(null);
  }, [user.id, user.displayName]);

  useEffect(() => {
    if (editing) input.current?.focus({ preventScroll: true });
  }, [editing]);

  const shown = user.displayName?.trim() || `@${user.username}`;

  const save = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    const next = draft.trim();
    if (next === "") {
      setError("Enter a name.");
      return;
    }
    if (next.length > 80) {
      setError("Use 80 characters or fewer.");
      return;
    }
    if (next === (user.displayName ?? "").trim()) {
      setEditing(false);
      setError(null);
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const profile = await updateMyProfile({
        displayName: next,
        bio: user.bio ?? "",
        locationLabel: user.locationLabel ?? "",
      });
      // A late answer for a previous account must not become this one's name.
      if (profile.id !== user.id) return;
      setUser(profile);
      setEditing(false);
      announce("Name updated.");
    } catch {
      setError("Could not save your name. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  };

  if (!editing) {
    return (
      <div className="fb-profile-name-row">
        <h2 className="fb-profile-name">{shown}</h2>
        <button
          type="button"
          className="fb-profile-name-edit"
          aria-label="Edit name"
          onClick={() => {
            setDraft(user.displayName ?? "");
            setError(null);
            setEditing(true);
          }}
          {...hoverLabel("Edit name")}
        >
          <Pencil size={15} aria-hidden="true" />
        </button>
      </div>
    );
  }

  return (
    <form className="fb-profile-name-form" onSubmit={(event) => void save(event)} noValidate>
      <div className="fb-profile-name-field">
        <input
          ref={input}
          value={draft}
          maxLength={80}
          aria-label="Your name"
          autoComplete="name"
          disabled={busy}
          onChange={(event) => setDraft(event.target.value)}
        />
        <button type="submit" className="fb-profile-name-save" aria-label="Save name" disabled={busy} {...hoverLabel("Save name")}>
          <Check size={16} aria-hidden="true" />
        </button>
        <button
          type="button"
          className="fb-profile-name-cancel"
          aria-label="Cancel name edit"
          disabled={busy}
          onClick={() => {
            setDraft(user.displayName ?? "");
            setError(null);
            setEditing(false);
          }}
        >
          <X size={16} aria-hidden="true" />
        </button>
      </div>
      {error && <p className="fb-profile-name-error" role="alert">{error}</p>}
    </form>
  );
}

/** The handle, copyable on press. Hover is an affordance, never the only way. */
function UsernameCopy({ username }: { username: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (timer.current) clearTimeout(timer.current);
  }, []);

  const copy = async (): Promise<void> => {
    try {
      if (!navigator.clipboard) throw new Error("unavailable");
      await navigator.clipboard.writeText(`@${username}`);
      setCopied(true);
      announce("Username copied.");
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1800);
    } catch {
      announce("Could not copy your username.");
    }
  };

  return (
    <button
      type="button"
      className="fb-profile-handle"
      title="Copy username"
      aria-label={`Copy username @${username}`}
      onClick={() => void copy()}
    >
      <span aria-hidden="true">@{username}</span>
      <Copy size={13} aria-hidden="true" />
      <span className="fb-profile-handle-status" aria-hidden="true">{copied ? "Copied" : ""}</span>
    </button>
  );
}

function VerificationChip({
  verified,
  label,
  actionLabel,
  to,
  onAction,
}: {
  verified: boolean;
  label: string;
  actionLabel: string;
  to?: string;
  onAction?: () => void;
}) {
  if (verified) {
    return (
      <span className="fb-profile-chip fb-profile-chip--ok">
        <CircleCheck size={14} aria-hidden="true" />
        {label}
      </span>
    );
  }
  if (onAction) return (
    <button type="button" className="fb-profile-chip fb-profile-chip--action" onClick={onAction}>
      <CircleAlert size={14} aria-hidden="true" />
      {actionLabel}
    </button>
  );
  return (
    <Link className="fb-profile-chip fb-profile-chip--action" to={to!}>
      <CircleAlert size={14} aria-hidden="true" />
      {actionLabel}
    </Link>
  );
}

/**
 * Profile landing: who you are, what is connected to the account, and the
 * places the account can take you.
 *
 * The enlarged-photo profile headers are the reference:
 * the photo is the centre of the page with its own edit control, the name is
 * large and editable in place, the handle copies on press, and verification is
 * a pair of chips rather than a paragraph. Connected accounts sit directly
 * under the identity so the reader can see what the account holds before
 * navigating away. Sign-in and account controls are on the same screen.
 *
 * Chat settings (contact rules, message preferences, backup) live in Chat only:
 * this page is identity, verification and sign-in security, never a second door
 * to the same controls.
 *
 * The reputation label stays on Profile; ratings and recoveries have their own
 * Settings destination.
 */
export function Profile() {
  const { user } = useAuth();
  const reputation = useOwnReputation(user?.id);
  const providers = useLinkedProviders(user?.id);
  const telegram = useTelegramAccount(user?.id);
  const { hoverLabel } = useHoverLabel();
  const manageTelegram = () => {
    const target = document.getElementById("profile-telegram-settings");
    target?.scrollIntoView({ block: "start", behavior: "auto" });
    target?.focus({ preventScroll: true });
  };
  if (!user) return null;

  const googleLinked = providers.status === "ready" && providers.value.has("google");
  const googleValue = providers.status === "loading"
    ? "Checking…"
    : providers.status === "unavailable"
      ? "Could not check"
      : googleLinked
        ? <StatusPill tone="success"><Check size={12} aria-hidden="true" /> Connected</StatusPill>
        : "Not linked";

  const telegramReady = telegram.status === "ready" ? telegram.account : null;
  const verifiedPhone = telegramReady?.linked ? telegramReady.phone : null;

  return (
    <SettingsPage title="Profile" backTo="/settings" backLabel="Back to Settings" className="fb-profile fb-profile-wide">
      {/* Identity (portrait, name, verification, connected accounts, reputation)
          is the narrow pane; the account controls and the remaining
          destinations share the flexible one. Below 840px the wrapper stacks
          them in this same order, so the phone page is unchanged. */}
      <div className="fb-profile-wide-grid">
        <div className="fb-profile-wide-pane">
          <div className="fb-profile-overview">
            <section aria-label="Your identity" className="fb-profile-hero">
              <div className="fb-profile-portrait">
                <UserAvatar avatarUrl={user.avatarUrl} username={user.username} size={104} />
                <Link to="/profile/edit" aria-label="Change profile photo" className="fb-profile-portrait-edit" {...hoverLabel("Change profile photo")}>
                  <Camera size={16} aria-hidden="true" />
                </Link>
              </div>
              <ProfileName user={user} />
              <UsernameCopy username={user.username} />
              <div className="fb-profile-chips">
                <VerificationChip
                  verified={user.emailVerified}
                  label="Email verified"
                  actionLabel="Verify email"
                  to="/verify"
                />
                <VerificationChip
                  verified={verifiedPhone !== null}
                  label="Mobile verified"
                  actionLabel="Verify mobile"
                  onAction={manageTelegram}
                />
              </div>
            </section>

            <div className="fb-profile-groups">
              <SettingsGroup title="Connected accounts">
                <SettingsRow
                  title="Google"
                  className="fb-profile-account-row"
                  iconNode={<GoogleMark size={16} />}
                  value={googleValue}
                />
                <SettingsRow
                  title="Email"
                  className="fb-profile-account-row"
                  iconNode={<EmailMark address={user.email} size={16} />}
                  value={<span title={user.email}>{user.email}</span>}
                  route={user.emailVerified ? undefined : "/verify"}
                />
                <MobileNumberRow account={telegram} onManage={manageTelegram} />
                {/* Telegram's state and its connect action live in ONE place, the
                    account section below. A second "Telegram / Not connected" row
                    here was the same entry point twice (QA 2026-12-03). */}
              </SettingsGroup>

            </div>
          </div>

          <section aria-label="Reputation" className="fb-profile-reputation">
            {reputation.status === "loading" && (
              <span role="status" className="fb-profile-reputation-note">Checking your reputation…</span>
            )}
            {reputation.status === "unavailable" && (
              <span role="status" className="fb-profile-reputation-note">Your reputation is unavailable right now.</span>
            )}
            {reputation.status === "ready" && (
              <>
                <StatusPill tone={reputation.tier === "TRUSTED" ? "success" : reputation.tier === "NORMAL" ? "accent" : "neutral"}>
                  {REPUTATION_TIER_LABELS[reputation.tier]}
                </StatusPill>
                <span className="fb-profile-reputation-label">Reputation</span>
                <span className="fb-profile-reputation-note">From returned items and ratings</span>
              </>
            )}
          </section>
        </div>

        <div className="fb-profile-wide-pane">
          <div className="fb-profile-groups">
            <AccountSecuritySections />
          </div>

          <nav aria-label="Profile actions" className="fb-profile-actions">
            <SettingsGroup title="More">
              <SettingsRow title="Public profile" icon={UserRound} iconTone="blue" route={`/u/${user.username}`} />
            </SettingsGroup>
          </nav>
        </div>
      </div>
    </SettingsPage>
  );
}
