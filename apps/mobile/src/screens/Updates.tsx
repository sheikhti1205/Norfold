import { useEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { Capacitor } from "@capacitor/core";
import { ChevronDown, CloudOff, Download, Globe, RefreshCw, Smartphone } from "lucide-react";
import { UpdateChanges } from "../components/UpdateChanges";
import { UpdateJob, formatUpdateSize } from "../components/UpdateJob";
import { nativeUpdates, useNativeUpdateState } from "../services/updates/nativeRuntime";
import { openPlayListing, useDistribution } from "../services/updates/distribution";
import { selectArtifact } from "../services/updates/catalogue";
import { announce } from "../components/LiveRegion";
import {
  PreferenceSwitchRow,
  SettingsGroup,
  SettingIconTile,
  SettingsPage,
  SettingsRow,
  StatusPill,
} from "../components/settings";
import { APP_VERSION } from "../services/appCapabilities";
import type { UpdateCheckFailure, UpdateSnapshot } from "../services/updates/controller";
import type { AndroidRelease, ReleaseHistoryRecord } from "../services/updates/types";
import {
  checkForUpdates,
  markUpdateRead,
  refreshInstalledUpdates,
  setUpdatePopupEnabled,
  useUpdateSnapshot,
} from "../services/updates/runtime";
import { formatTimestamp } from "../utils/dates";
import { readBuildInfo } from "../services/buildInfo";
import { useAuth } from "../auth";
import { fetchMyRole } from "../services/roles";
import { destinationFor, resolveDestination, type DestinationContext } from "../services/destinations";
import { RELEASE_NOTES, releaseNoteFor, type ReleaseNote } from "../services/updates/releaseNotes";
import "./Updates.css";

/**
 * An explicit press must look alive even when the answer comes from cache in
 * under a frame, so the row holds its checking state for at least this long.
 */
export const CHECK_FEEDBACK_MIN_MS = 700;

/** A successful check this recent reads as "just now", not a wall-clock time. */
const CHECK_JUST_NOW_MS = 60_000;

/** One human sentence per failure cause; never a raw transport or provider string. */
export function checkFailureCopy(code: UpdateCheckFailure): string {
  switch (code) {
    case "offline":
      return "No connection. Everything below is the last information saved on this device.";
    case "http":
      return "The update service answered with an error. Try again in a while.";
    case "invalid":
      return "The update information could not be read, so it was ignored.";
    case "untrusted":
      return "The update information did not come from the trusted source, so it was ignored.";
    case "timeout":
      return "The check took too long to answer.";
    case "backoff":
      return "Waiting a little before checking again.";
  }
}

function checkedAt(ms: number | null): string {
  if (ms === null) return "not yet";
  return formatTimestamp(new Date(ms).toISOString());
}

function checkStatusCopy(
  snapshot: UpdateSnapshot,
  native: boolean,
): { label: string; tone: "neutral" | "success" | "warning" | "error" } {
  const check = snapshot.lastCheck;
  if (check === null) return { label: "Not checked yet", tone: "neutral" };
  if (check.status === "error") return { label: "Couldn't check", tone: "warning" };
  if (!native) return { label: "History updated", tone: "neutral" };
  if (snapshot.installed === null) return { label: "Version unavailable", tone: "warning" };
  if (snapshot.eligible !== null) return { label: "Update available", tone: "warning" };
  return { label: "No compatible update", tone: "neutral" };
}

function historyState(
  release: AndroidRelease | ReleaseHistoryRecord,
  snapshot: UpdateSnapshot,
): string | null {
  if ("downloadStatus" in release) {
    return release.downloadStatus === "none" ? "No files published" : "Archived beta";
  }
  if (snapshot.installed !== null && release.versionCode === snapshot.installed.versionCode) {
    return "Installed";
  }
  if (release.id === snapshot.eligible?.id) return "Available";
  if (release.artifacts.length === 0) return "No files published";
  if (!release.accepted) return "Not accepted";
  return null;
}

/**
 * The capabilities a written note names, linked only when the canonical
 * destination resolves for this reader. An unresolved id stays as text, never
 * as a dead control.
 */
function FeatureList({ note, context }: { note: ReleaseNote; context: DestinationContext }) {
  return (
    <ul className="fb-update-list">
      {note.features.map((feature) => {
        const destination = feature.destinationId ? destinationFor(feature.destinationId) : null;
        const resolution = feature.destinationId
          ? resolveDestination(feature.destinationId, context)
          : null;
        return (
          <li key={feature.summary}>
            {feature.summary}
            {destination !== null && resolution?.kind === "available" ? (
              <Link className="fb-update-feature-link" to={resolution.route}>
                {destination.title}
              </Link>
            ) : null}
          </li>
        );
      })}
    </ul>
  );
}

function ChangeList({ changes }: { changes: readonly string[] }) {
  return (
    <ul className="fb-update-list">
      {changes.map((change) => <li key={change}>{change}</li>)}
    </ul>
  );
}

/** The written story for one version: about, what changed, new features. */
function ReleaseNoteBody({
  note,
  context,
}: {
  note: ReleaseNote;
  context: DestinationContext;
}) {
  return (
    <>
      <p className="fb-update-about">{note.about}</p>
      {note.changes.length > 0 ? (
        <>
          <h3 className="fb-update-subheading">What changed</h3>
          <ChangeList changes={note.changes} />
        </>
      ) : null}
      {note.features.length > 0 ? (
        <>
          <h3 className="fb-update-subheading">New features</h3>
          <FeatureList note={note} context={context} />
        </>
      ) : null}
    </>
  );
}

export function Updates() {
  const { user } = useAuth();
  const [role, setRole] = useState<{ userId: string; capabilities: readonly string[] } | null>(null);
  const snapshot = useUpdateSnapshot();
  const distribution = useDistribution();
  const native = Capacitor.isNativePlatform();
  const job = useNativeUpdateState();
  const check = snapshot.lastCheck;
  const status = checkStatusCopy(snapshot, native);
  const [buildGitSha, setBuildGitSha] = useState("");
  const [buildVersionCode, setBuildVersionCode] = useState<number | null>(null);
  // The press owns its own visible state: snapshot.checking is sub-frame for a
  // cached answer, so the row would never render "Checking…" from it.
  const [pressed, setPressed] = useState<"idle" | "checking">("idle");
  const settleTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mounted = useRef(true);
  // Google Play distributes this build, so Play alone installs its updates
  // (policy 9888379). Until the build facts arrive nothing is polled.
  const play = import.meta.env.VITE_NORFOLD_PLAY_BUILD === true || distribution?.distribution === "play";

  useEffect(() => {
    let live = true;
    setRole(null);
    if (user?.id) void fetchMyRole().then((value) => {
      if (live) setRole({ userId: user.id, capabilities: value.capabilities });
    }).catch(() => {});
    return () => { live = false; };
  }, [user?.id]);

  useEffect(() => {
    let live = true;
    void readBuildInfo().then((info) => {
      if (!live) return;
      setBuildGitSha(info.buildGitSha ?? "");
      setBuildVersionCode(info.versionCode ?? null);
    });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    // Read the installed identity, then one bounded check. Both are cheap and
    // cached; a failure is reported, never hidden. In a Play build the check
    // itself is a no-op (see checkForUpdates). The web build installs nothing,
    // so it never checks: this screen is a version history there, not a poll.
    if (!native) return;
    void refreshInstalledUpdates().then(() => checkForUpdates());
  }, [native]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (settleTimer.current !== null) clearTimeout(settleTimer.current);
    };
  }, []);

  // Opening this screen IS seeing the release. Mark it seen so the optional
  // popup cannot ask about a version the reader has just read about.
  useEffect(() => {
    for (const release of snapshot.history) markUpdateRead(release.id);
  }, [snapshot.history]);

  const checking = pressed === "checking";

  const context: DestinationContext = {
    platform: native ? "android" : "web",
    signedIn: !!user,
    capabilities: role && role.userId === user?.id ? role.capabilities : [],
  };
  const catalogueContext = {
    ...context,
    buildGitSha,
    capabilitiesKnown: role !== null && role.userId === user?.id,
    satisfiedPrerequisites: [],
  };

  const installedLine = snapshot.installed !== null
    ? `Android build ${snapshot.installed.versionCode} · ${APP_VERSION}`
    : native
      ? "This build can't confirm its own version"
      : `Web build · ${APP_VERSION}`;

  const checkLine = checking
    ? "Checking for a newer version…"
    : check === null
      ? "Norfold checks for a newer version when you open this screen."
      : check.status === "error"
        ? checkFailureCopy(check.code ?? "offline")
        : check.checkedAt !== null && Date.now() - check.checkedAt < CHECK_JUST_NOW_MS
          ? "Checked just now."
          : `Checked ${checkedAt(check.checkedAt)}.`;

  const announceCheckResult = (next: UpdateSnapshot | null) => {
    announce(
      next === null || next.lastCheck?.status === "error"
        ? "Couldn't check for updates."
        : next.eligible !== null
          ? "A newer version is available."
          : !native ? "Version history updated."
            : next.installed === null ? "This build can't confirm its own version."
              : "No compatible update is available.",
    );
  };

  // The reader asked, so this is a request for a real check, not a background
  // poll: force it past the interval. Backoff still applies, so a failure
  // cannot be hammered. The row then holds "Checking…" for a minimum window
  // even when a cached answer settles in a few milliseconds.
  const onCheckNow = () => {
    if (pressed === "checking") return;
    setPressed("checking");
    announce("Checking for updates.");
    const startedAt = Date.now();
    const settle = (next: UpdateSnapshot | null) => {
      if (!mounted.current) return;
      const remaining = CHECK_FEEDBACK_MIN_MS - (Date.now() - startedAt);
      const finish = () => {
        setPressed("idle");
        announceCheckResult(next);
      };
      if (remaining <= 0) finish();
      else settleTimer.current = setTimeout(finish, remaining);
    };
    void checkForUpdates(true).then(settle, () => settle(null));
  };

  // The story leads with what the reader can install. Without an installable
  // update it describes the build they are running. Only the Android arm
  // reaches this, so the featured story is always about an installable build.
  const eligible = snapshot.eligible;
  const featuredVersion = eligible?.versionName ?? APP_VERSION;
  const featuredRelease = eligible
    ?? snapshot.history.find((release) => release.versionName === APP_VERSION)
    ?? null;
  const featuredNote = releaseNoteFor(featuredVersion);
  const featuredState = eligible !== null
    ? "Available to install"
    : featuredVersion === APP_VERSION ? "This build" : "Published";
  const featuredFeatures = (snapshot.features ?? [])
    .filter((feature) => feature.releaseId === featuredRelease?.id);

  const history = snapshot.history;

  // The exact bytes this device would install, when the catalogue proves them.
  // A missing match makes no size claim on the Download row.
  const eligibleArtifact = eligible !== null && snapshot.installed !== null
    ? selectArtifact(eligible, snapshot.installed)
    : null;
  const eligibleBytes = eligibleArtifact?.bytes ?? null;
  // The Download row is only honest when the catalogue still proves an artifact
  // for the release on offer; otherwise the recovery is a fresh check.
  const downloadable = eligible !== null && eligibleArtifact !== null;
  const runningReleaseId = "releaseId" in job ? job.releaseId : null;
  const runningRelease = runningReleaseId === null ? null
    : eligible?.id === runningReleaseId ? eligible
      : snapshot.history.find((release) => release.id === runningReleaseId) ?? null;
  const runningVersion = runningRelease?.versionName;
  const runningBytes = runningRelease !== null && "artifacts" in runningRelease && snapshot.installed !== null
    ? runningRelease.id === eligible?.id
      ? eligibleBytes
      : selectArtifact(runningRelease, snapshot.installed)?.bytes ?? null
    : null;
  // The operation replaces the Download row rather than opening a second
  // progress surface, so status stays beside the action that started it.
  //
  // One row, but never a stale one: a settled job (installed, cancelled, or
  // failed) about an earlier release must not mask the release this device can
  // download now. Live phases keep their row regardless of what the catalogue
  // publishes mid-operation.
  const jobSettled = job.kind === "installed" || job.kind === "cancelled" || job.kind === "failed";
  const jobSuperseded = jobSettled && eligible !== null && runningReleaseId !== eligible.id;
  const showJob = native && job.kind !== "idle" && !jobSuperseded;
  // A retry reuses the release this device was offered. If the catalogue moved
  // on, or no longer proves an artifact, the honest recovery is a fresh check.
  const retryUpdate = () => {
    if (eligible !== null && eligibleArtifact !== null) {
      void nativeUpdates.download(eligible, snapshot.installed);
      return;
    }
    onCheckNow();
  };

  // Play-distributed build: Google Play owns the update path (policy 9888379),
  // so this screen shows the running build and one action — the Play listing.
  // No catalogue poll, no download row, no installer.
  if (play) {
    const playInstalled = buildVersionCode !== null
      ? `Android build ${buildVersionCode} · ${APP_VERSION}`
      : `Android build · ${APP_VERSION}`;
    return (
      <div data-testid="updates-screen">
        <SettingsPage
          title="Updates & version history"
          description="Google Play installs updates for this build."
          backTo="/settings"
        >
          <SettingsGroup title="This build">
            <SettingsRow
              title={`Norfold ${APP_VERSION}`}
              description={<span data-testid="updates-installed">{playInstalled}</span>}
              icon={Smartphone}
              value={<StatusPill tone="neutral">Installed</StatusPill>}
            />
            <SettingsRow
              title="Google Play"
              description={<span data-testid="updates-play-store">Google Play keeps this app up to date. Open the listing to see whether a newer version is available.</span>}
              icon={Globe}
              value="Open"
              onClick={() => {
                announce("Opening the Google Play listing.");
                void openPlayListing();
              }}
            />
          </SettingsGroup>
        </SettingsPage>
      </div>
    );
  }

  // The web build is deployed, not installed: there is no update to check,
  // offer or install, only the written history of what each release changed.
  // That history is bundled with the build; the remote catalogue is never
  // loaded here, so `snapshot.history` is always empty on web.
  if (!native) {
    // RELEASE_NOTES is written newest-first. File order is display order and
    // must not be re-sorted.
    const writtenHistory = RELEASE_NOTES;
    return (
      <div data-testid="updates-screen">
        <SettingsPage
          title="Updates & version history"
          description="What this build is, and what changed in each published release."
          backTo="/settings"
        >
          <SettingsGroup title="This build">
            <SettingsRow
              title={`Norfold ${APP_VERSION}`}
              description={<span data-testid="updates-installed">This build</span>}
              icon={Globe}
            />
          </SettingsGroup>

          <SettingsGroup
            title="Version history"
            description="Every release written into this build, newest first. Open one to read what changed."
          >
            {writtenHistory.length === 0 ? (
              <SettingsRow
                title="No release notes yet"
                description={<span data-testid="updates-history-empty">No written release notes are bundled with this build.</span>}
                icon={CloudOff}
              />
            ) : (
              <ul className="fb-update-history" data-testid="updates-history">
                {writtenHistory.map((note) => (
                  <li key={note.versionName} data-testid="updates-history-item">
                    <details className="fb-update-version">
                      <summary>
                        <span className="fb-update-version-copy">
                          <span className="fb-update-version-name">{note.versionName}</span>
                          <span className="fb-update-version-about">{note.about}</span>
                        </span>
                        <ChevronDown size={18} aria-hidden="true" className="fb-update-chevron" />
                      </summary>
                      <div className="fb-update-version-body">
                        <ReleaseNoteBody note={note} context={context} />
                      </div>
                    </details>
                  </li>
                ))}
              </ul>
            )}
          </SettingsGroup>
        </SettingsPage>
      </div>
    );
  }

  return (
    <div data-testid="updates-screen">
      <SettingsPage
        title="Updates & version history"
        description="What this build is, and what is newer."
        backTo="/settings"
      >
        <SettingsGroup title="This build">
          <SettingsRow
            title={`Norfold ${APP_VERSION}`}
            description={<span data-testid="updates-installed">{installedLine}</span>}
            icon={native ? Smartphone : Globe}
            value={<StatusPill tone={status.tone}>{status.label}</StatusPill>}
          />
          <SettingsRow
            title={checking ? "Checking…" : "Check now"}
            description={checkLine}
            icon={RefreshCw}
            iconNode={checking ? <SettingIconTile icon={RefreshCw} iconClassName="fb-updates-spin" /> : undefined}
            busy={checking}
            disabled={checking}
            onClick={onCheckNow}
          />
          {showJob ? (
            <UpdateJob
              state={job}
              versionName={runningVersion}
              bytes={runningBytes ?? undefined}
              downloadable={downloadable}
              onInstall={() => void nativeUpdates.install()}
              onCancel={() => void nativeUpdates.cancel()}
              onPermission={() => void nativeUpdates.openPermission()}
              onRetry={retryUpdate}
              onCheck={onCheckNow}
              reportPath="/settings/feedback"
            />
          ) : eligible !== null ? (
            <SettingsRow
              title={`Download ${eligible.versionName}`}
              description={releaseNoteFor(eligible.versionName)?.about
                ?? "A newer Android build is ready to install."}
              icon={Download}
              value={eligibleBytes !== null ? formatUpdateSize(eligibleBytes) : "Download"}
              onClick={() => void nativeUpdates.download(eligible, snapshot.installed)}
            />
          ) : null}
        </SettingsGroup>

        <SettingsGroup title="What this update is about">
          <div className="fb-update-featured" data-testid="updates-featured">
            <div className="fb-update-featured-head">
              <span className="fb-update-featured-version">{featuredVersion}</span>
              <StatusPill tone={featuredState === "Available to install" ? "warning" : "neutral"}>
                {featuredState}
              </StatusPill>
            </div>
            {featuredNote !== null ? (
              <ReleaseNoteBody note={featuredNote} context={context} />
            ) : (
              <p className="fb-update-note">
                Written notes for this version are not in this build yet. The version number and
                release date below are the facts this build can prove.
              </p>
            )}
            {featuredFeatures.length > 0 ? (
              <>
                <h3 className="fb-update-subheading">Announced features</h3>
                <UpdateChanges features={featuredFeatures} context={catalogueContext} />
              </>
            ) : null}
            {featuredRelease !== null ? (
              <p className="fb-update-note">
                Published {formatTimestamp(featuredRelease.publishedAt)}.
              </p>
            ) : null}
          </div>
        </SettingsGroup>

        <SettingsGroup
          title="Update notices"
          description="Off by default: versions and changes stay here in Settings. Turn this on for a quiet card when a newer version is ready, only once per version, and never over something you're doing."
        >
          <PreferenceSwitchRow
            title="Show update notices"
            description="A single dismissible notice when a new version is ready."
            checked={snapshot.popupEnabled}
            onChange={(next) => {
              setUpdatePopupEnabled(next);
              announce(next ? "Update notices on." : "Update notices off.");
            }}
          />
        </SettingsGroup>

        <SettingsGroup
          title="Version history"
          description={native
            ? "Every release this device knows about, newest first. Open one to read what changed."
            : "Web updates are deployed automatically; there is nothing to install here. Open a version to read what changed."}
        >
          {history.length === 0 ? (
            <SettingsRow
              title="No version history yet"
              description={<span data-testid="updates-history-empty">Norfold lists each release here after it checks for updates.</span>}
              icon={CloudOff}
            />
          ) : (
            <ul className="fb-update-history" data-testid="updates-history">
              {history.map((release) => {
                const note = releaseNoteFor(release.versionName);
                const state = historyState(release, snapshot);
                const isFeatured = release.versionName === featuredVersion;
                const features = (snapshot.features ?? [])
                  .filter((feature) => feature.releaseId === release.id);
                return (
                  <li key={release.id} data-testid="updates-history-item">
                    <details className="fb-update-version">
                      <summary>
                        <span className="fb-update-version-copy">
                          <span className="fb-update-version-name">{release.versionName}</span>
                          <span className="fb-update-version-about">
                            {note?.about ?? "No written notes for this version in this build."}
                          </span>
                        </span>
                        {state !== null ? <StatusPill tone="neutral">{state}</StatusPill> : null}
                        <ChevronDown size={18} aria-hidden="true" className="fb-update-chevron" />
                      </summary>
                      <div className="fb-update-version-body">
                        {note !== null ? <ReleaseNoteBody note={note} context={context} /> : null}
                        {!isFeatured && features.length > 0 ? (
                          <>
                            <h3 className="fb-update-subheading">Announced features</h3>
                            <UpdateChanges features={features} context={catalogueContext} />
                          </>
                        ) : null}
                        <p className="fb-update-note">
                          {formatTimestamp(release.publishedAt)}
                          {!("artifacts" in release) || release.artifacts.length === 0
                            ? " · Announcement"
                            : ""}
                        </p>
                      </div>
                    </details>
                  </li>
                );
              })}
            </ul>
          )}
        </SettingsGroup>
      </SettingsPage>
    </div>
  );
}
