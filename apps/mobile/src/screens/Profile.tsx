import {
  Check,
  Copy,
  Pencil,
  UserRound,
} from "lucide-react";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router";
import { useAuth } from "../auth";
import { EmailMark, GoogleMark } from "../components/BrandMarks";
import { Button } from "../components/Button";
import { TextField } from "../components/Fields";
import { announce } from "../components/LiveRegion";
import { useHoverLabel } from "../components/HoverLabel";
import { ProfileAvatarEditor } from "../components/ProfileAvatarEditor";
import { ProfileMutationGate, useProfileMutation } from "../components/ProfileMutationGate";
import { SettingsGroup, SettingsPage, SettingsRow, StatusPill } from "../components/settings";
import { readLinkedProviders } from "../services/accountProviders";
import { updateMyProfile } from "../services/profile";
import {
  AccountSecuritySections,
  PhoneNumberRow,
  SignInPasswordRow,
} from "./AccountSettings";
import {
  fetchReputationTier,
  REPUTATION_TIER_LABELS,
  type ReputationTier,
} from "../services/trust";
import "./Profile.css";
import "./profileWide.css";

const MAX_DISPLAY_NAME = 80;
const MAX_BIO = 280;
const MAX_LOCATION = 60;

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

/**
 * The inline identity editor.
 *
 * Display name, bio and location are the editable public identity, written
 * through the self-only `update_my_profile` RPC. Username and email are fixed
 * by the account and stay information, never inputs. Cancel restores the
 * drafts and closes the editor; a save keeps the editor open with its status
 * so the reader can correct or continue. The account-scoped guard prevents a
 * late answer for a previous account from becoming this one's profile.
 */
function ProfileIdentityEditor({ onClose }: { onClose: () => void }) {
  const { user, setUser } = useAuth();
  const runMutation = useProfileMutation();
  const [displayName, setDisplayName] = useState(user?.displayName ?? "");
  const [bio, setBio] = useState(user?.bio ?? "");
  const [location, setLocation] = useState(user?.locationLabel ?? "");
  const [nameError, setNameError] = useState<string | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  const [saving, setSaving] = useState(false);
  const alive = useRef(true);
  const busy = useRef(false);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  if (!user) return null;
  const currentUserId = user.id;

  const trimmedName = displayName.trim();
  const bioLength = bio.trim().length;
  const locationLength = location.trim().length;
  const bioTooLong = bioLength > MAX_BIO;
  const locationTooLong = locationLength > MAX_LOCATION;
  const unchanged =
    trimmedName === (user.displayName ?? "").trim() &&
    bio.trim() === (user.bio ?? "").trim() &&
    location.trim() === (user.locationLabel ?? "").trim();

  async function onSubmit(event: FormEvent) {
    event.preventDefault();
    if (busy.current) return;
    setSaveError(null);
    setSaved(false);
    if (!trimmedName) {
      setNameError("Enter a display name.");
      return;
    }
    if (trimmedName.length > MAX_DISPLAY_NAME) {
      setNameError(`Display name must be ${MAX_DISPLAY_NAME} characters or fewer.`);
      return;
    }
    setNameError(null);
    setSaving(true);
    busy.current = true;
    try {
      const profile = await runMutation(async () => {
        // The editor can close or the account change while this write waits
        // behind a portrait upload; never publish for a lifetime that is gone.
        if (!alive.current) return null;
        return updateMyProfile({
          displayName: trimmedName,
          bio,
          locationLabel: location,
        });
      });
      if (!profile) return;
      if (!alive.current || profile.id !== currentUserId) return;
      setUser(profile);
      setDisplayName(profile.displayName ?? "");
      setBio(profile.bio ?? "");
      setLocation(profile.locationLabel ?? "");
      setSaved(true);
      announce("Profile saved.");
    } catch {
      if (!alive.current) return;
      setSaveError("Could not save your profile. Check your connection and try again.");
    } finally {
      busy.current = false;
      if (alive.current) setSaving(false);
    }
  }

  function cancel() {
    if (busy.current) return;
    setDisplayName(user.displayName ?? "");
    setBio(user.bio ?? "");
    setLocation(user.locationLabel ?? "");
    setNameError(null);
    setSaveError(null);
    setSaved(false);
    onClose();
  }

  return (
    <SettingsGroup
      title="Edit profile"
      description="Display name, bio and location. Username and email can't be changed here."
      className="fb-profile-identity"
    >
      <form className="fb-profile-identity-form" onSubmit={(event) => void onSubmit(event)} noValidate>
        {saveError && (
          <p className="fb-profile-identity-error" role="alert">{saveError}</p>
        )}
        {saved && (
          <p className="fb-profile-identity-status" role="status">Profile saved.</p>
        )}

        <TextField
          label="Display name"
          value={displayName}
          onChange={(event) => {
            setDisplayName(event.target.value);
            setNameError(null);
            setSaved(false);
          }}
          maxLength={MAX_DISPLAY_NAME}
          required
          disabled={saving}
          error={nameError ?? undefined}
          autoFocus
        />

        <div>
          <TextField
            label="Bio"
            value={bio}
            onChange={(event) => {
              setBio(event.target.value);
              setSaved(false);
            }}
            maxLength={MAX_BIO}
            disabled={saving}
            error={bioTooLong ? `Bio must be ${MAX_BIO} characters or fewer.` : undefined}
          />
          <p
            className={`fb-profile-identity-count${bioTooLong ? " is-over" : ""}`}
            aria-live="polite"
          >
            {bioLength}/{MAX_BIO}
          </p>
        </div>

        <TextField
          label="Location"
          value={location}
          onChange={(event) => {
            setLocation(event.target.value);
            setSaved(false);
          }}
          maxLength={MAX_LOCATION}
          placeholder="e.g. Dhaka"
          disabled={saving}
          error={locationTooLong ? `Location must be ${MAX_LOCATION} characters or fewer.` : undefined}
        />

        <div className="fb-profile-identity-actions">
          <Button
            type="submit"
            loading={saving}
            disabled={unchanged || bioTooLong || locationTooLong}
          >
            Save profile
          </Button>
          <Button type="button" variant="text" disabled={saving} onClick={cancel}>
            Cancel
          </Button>
        </div>
      </form>
    </SettingsGroup>
  );
}

/**
 * Profile landing: who you are, what is connected to the account, and the
 * places the account can take you.
 *
 * The portrait's camera opens the canonical media picker directly. Display
 * name, bio and location edit inline on this same surface; the legacy
 * `/profile/edit` address opens that editor here instead of replacing the
 * page with a second form. Sign-in facts (Google, email, password) and the one
 * Phone number row share the "Sign-in & verification" group, so phone
 * verification has a single entry point instead of a hero chip, a status row
 * and a separate Telegram block.
 *
 * Chat settings (contact rules, message preferences, backup) live in Chat only:
 * this page is identity, verification and sign-in security, never a second door
 * to the same controls. The reputation label stays on Profile; ratings and
 * recoveries have their own Settings destination.
 */
export function Profile({ startEditing = false }: { startEditing?: boolean } = {}) {
  const { user } = useAuth();
  const navigate = useNavigate();
  const reputation = useOwnReputation(user?.id);
  const providers = useLinkedProviders(user?.id);
  const [editing, setEditing] = useState(startEditing);
  const editTriggerRef = useRef<HTMLButtonElement | null>(null);
  const restoreEditFocus = useRef(false);
  const { hoverLabel } = useHoverLabel();

  // The editor follows the address: `/profile/edit` opens it, `/profile`
  // closes it, and an account switch never carries the previous account's
  // open editor or draft.
  useEffect(() => {
    setEditing(startEditing);
  }, [startEditing, user?.id]);

  // Cancel must land back on the pencil, not on <body>. The trigger is
  // remounted when the editor closes, so focus it after that commit. A route
  // change or an account switch leaves the flag clear and keeps the page's own
  // focus handling.
  useEffect(() => {
    if (editing || !restoreEditFocus.current) return;
    restoreEditFocus.current = false;
    editTriggerRef.current?.focus();
  }, [editing]);

  if (!user) return null;

  const shown = user.displayName?.trim() || `@${user.username}`;
  const closeEditor = () => {
    if (startEditing) {
      setEditing(false);
      navigate("/profile", { replace: true });
      return;
    }
    restoreEditFocus.current = true;
    setEditing(false);
  };

  const googleLinked = providers.status === "ready" && providers.value.has("google");
  const googleValue = providers.status === "loading"
    ? "Checking…"
    : providers.status === "unavailable"
      ? "Could not check"
      : googleLinked
        ? <StatusPill tone="success"><Check size={12} aria-hidden="true" /> Connected</StatusPill>
        : "Not linked";
  const emailRowProps = {
    title: "Email",
    className: "fb-profile-account-row",
    iconNode: <EmailMark address={user.email} size={16} />,
    description: user.emailVerified ? "Verified" : "Not verified. Verify it to connect Telegram.",
    value: <span title={user.email}>{user.email}</span>,
  };

  return (
    <SettingsPage
      title={startEditing ? "Edit profile" : "Profile"}
      backTo={startEditing ? "/profile" : "/settings"}
      backLabel={startEditing ? "Back to Profile" : "Back to Settings"}
      className="fb-profile fb-profile-wide"
    >
      <ProfileMutationGate key={`${user.id}:mutations`}>
        <div className="fb-profile-wide-grid">
          <div className="fb-profile-wide-pane">
            <div className="fb-profile-overview">
              <section aria-label="Your identity" className="fb-profile-hero">
                <ProfileAvatarEditor key={`${user.id}:avatar`} />
                <div className="fb-profile-name-row">
                  <h2 className="fb-profile-name">{shown}</h2>
                  {!editing && (
                    <button
                      ref={editTriggerRef}
                      type="button"
                      className="fb-profile-name-edit"
                      aria-label="Edit profile"
                      onClick={() => setEditing(true)}
                      {...hoverLabel("Edit profile")}
                    >
                      <Pencil size={15} aria-hidden="true" />
                    </button>
                  )}
                </div>
                <UsernameCopy username={user.username} />
              </section>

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

            {editing && (
              <ProfileIdentityEditor key={`${user.id}:identity`} onClose={closeEditor} />
            )}
          </div>

          <div className="fb-profile-wide-pane">
            <div className="fb-profile-groups">
              <SettingsGroup title="Sign-in & verification">
                <SettingsRow
                  title="Google"
                  className="fb-profile-account-row"
                  iconNode={<GoogleMark size={16} />}
                  value={googleValue}
                />
                {user.emailVerified
                  ? <SettingsRow {...emailRowProps} />
                  : <SettingsRow {...emailRowProps} route="/verify" />}
                <PhoneNumberRow />
                <SignInPasswordRow />
              </SettingsGroup>

              <nav aria-label="Profile actions" className="fb-profile-actions">
                <SettingsGroup title="More">
                  <SettingsRow title="Public profile" icon={UserRound} iconTone="blue" route={`/u/${user.username}`} />
                </SettingsGroup>
              </nav>

              <AccountSecuritySections />
            </div>
          </div>
        </div>
      </ProfileMutationGate>
    </SettingsPage>
  );
}
