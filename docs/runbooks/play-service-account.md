# Play upload from CI

The `play` job in `.github/workflows/release.yml` uploads the AAB from the GitHub
release that was just published to the **alpha** track, then verifies the track
holds the new versionCode. It reads one secret, `PLAY_SERVICE_ACCOUNT_JSON`.

Without that secret the job does not fail: it prints
`PLAY_SERVICE_ACCOUNT_JSON is not set; the release stays GitHub-only`, writes the
same line to the run summary and exits 0. So the release still completes; only
the Play step is skipped.

## One-time setup

Four steps. The first three need the Google account that administers both the
Cloud project and the Play developer account.

### 1. Enable the API

1. Open <https://console.cloud.google.com/apis/library/androidpublisher.googleapis.com>
   and pick a project (any project works; the app itself lives in Play).
2. Press **Enable** for **Google Play Android Developer API**.

Enabling after a key already exists is fine — the old key starts working.

### 2. Create the service account and its key

1. **IAM & Admin → Service accounts → Create service account**.
2. Name it something recognisable, for example `norfold-play-publisher`. Skip the
   optional Cloud role and the optional user grant: Play permissions are granted
   in Play Console, not through Cloud IAM.
3. Open the new account → **Keys → Add key → Create new key → JSON**. The file
   downloads once. Treat it exactly as a password.

### 3. Invite it in Play Console

Play Console no longer has a "Setup → API access" page; the service account is
invited like a person.

1. Play Console → **Users and permissions → Invite new users**.
2. Paste the service account address (`…@….iam.gserviceaccount.com`).
3. Under **App permissions**, add **com.norfold.app** and give it:
   - **Release apps to testing tracks** — required for an alpha upload;
   - **Manage testing tracks** — required to write the release notes.
4. Account permissions are not needed. Send the invite.

A key that is correct but not invited returns `403 PERMISSION_DENIED` on every
call; this step is the one people skip.

## Prove the key before wiring it into CI

`scripts/publish-to-play.mjs --check` exchanges the key for a token, opens an
edit, reads the alpha track and discards the edit. Nothing is uploaded or
changed, and the Console's own unsubmitted edits are separate transactions, so
this is safe to run while a Play review or a saved change is open.

```powershell
npm run play:check -- --credentials "E:\path\to\norfold-play-publisher.json"
```

Expected output:

```
play: com.norfold.app alpha track holds N release(s): 101087, ...
play: the publishing credential can read the app edit
```

The script prints nothing derived from the key itself.

The same read runs in CI, which is the check that proves the secret the release
workflow will actually use:

```powershell
gh workflow run play-check.yml --ref main
gh run list --workflow play-check.yml --limit 1
```

It fails when the secret is absent, and it prints the alpha track when the key
works. Run it after any key rotation, and once before a release night.

## Store it

```powershell
gh secret set PLAY_SERVICE_ACCOUNT_JSON --repo sheikhti1205/Norfold --body (Get-Content -Raw "E:\path\to\norfold-play-publisher.json")
```

Then delete the local file. Delete the key in Cloud Console instead if it may
have been exposed; a new key means a new secret.

## Check it ran

On the next release, open the run and the **Publish the released AAB to Play**
job. A working run logs:

```
play: edit … opened for com.norfold.app (… bytes, versionCode …)
play: bundle accepted, sha256 …
play: committed edit … to the alpha track (previous highest was …)
```

## When it fails

| Message | Cause |
|---|---|
| `no credentials: set PLAY_SERVICE_ACCOUNT_JSON or pass --credentials <path>` | the secret is missing, or the local file path is wrong |
| token exchange failed: HTTP 400 `invalid_grant` | the key was deleted or rotated, or the machine clock is far off |
| `… has not been used in the project … or it is disabled` | step 1 was skipped, or the API was enabled in a different project |
| `HTTP 403 PERMISSION_DENIED` | step 3 was skipped, or the app permission is not "Release apps to testing tracks" |
| `versionCode … is already on the alpha track; nothing to upload` | an earlier run already uploaded this version; not an error |
| `the uploaded bundle reports versionCode X, not Y` | the AAB and the version code disagree; the edit is refused rather than committed |

## Why it uploads alpha and not production

The job takes the alpha track it is given (`--track alpha`) so a broken build
reaches testers before anyone else. Production promotion stays a Console action
on a track this pipeline never touches.
