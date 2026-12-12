# Changelog

Norfold is **beta / pre-public**. The entries below are the user-facing release
record, and version numbers follow the published releases. They track real
evolution and do not imply a stable release.

From 0.17.0 onward these entries carry the same text the app shows in Updates,
which `apps/mobile/src/services/updates/releaseNotes.ts` owns; change the app
notes first, then mirror them here.

## 0.24.0

This release asks Google Play to update an old build before you carry on, and
leaves the chat tab's top bar as you left it.

- When this build is behind the one on Google Play, the app asks Play to bring
  you up to date before you keep using it.
- Chats no longer turns on the top bar by itself. Automatic, top, bottom and side
  navigation are still in Appearance, and only a choice you make there changes
  it.
- Turning motion down in Appearance now stops animation on every screen, not on
  most of them.
- A profile photo you pick now appears in the preview before you save it.
- Avatars, link previews and the map load only from addresses the app trusts.

## 0.23.0

This release asks for an approximate location instead of your precise one, and
says plainly what meeting another reader involves.

- Location now asks for your area, not your exact position. Picking a point on
  the map still sets where a report belongs.
- A page of report photos now takes one signing request instead of one per
  photo, so a busy report page starts loading sooner.
- The terms now describe the risk of meeting someone from a report and name what
  Norfold is not responsible for.

## 0.22.0

This release makes an interrupted account deletion finish cleanly instead of
leaving you stuck.

- If an account deletion stopped after your profile was removed, the app now
  opens a screen that finishes the deletion instead of asking you to set up a
  profile again.
- Deletion stops accepting new file records as soon as it is admitted: a record
  that already reached the database finishes first, and any record that starts
  afterwards is refused. The cleanup does not certify that the bucket ends up
  completely empty.
- If you asked us to delete an account you can no longer sign in to, that
  request can now be carried out from our side.

## 0.21.1

This release fixes the crashes and dead ends around maps, Google sign-in and
chat files.

- Opening a map no longer crashes the screen on Android.
- If the Google account sheet cannot list an account, sign-in now offers
  Google's own page in your browser and says why. Cancelling ends the flow
  instead of opening a browser tab behind you.
- The app checks what a file actually contains before playing it inline, not
  only what its name claims.
- A reply that reaches the screen but cannot be saved to this device now says so
  instead of looking saved.
- When you change who can contact you more than once, your newest choice is the
  one that stays.

## 0.21.0

This release lets you take the Insights page with you, and messages send
reliably again.

- Insights has an Export PDF button. On Android the file is saved to Downloads;
  on the web it downloads to your computer.
- The exported page carries the same counts, charts and rating summary the
  screen shows, so the file cannot disagree with the app.
- Messages send reliably again: a rules check on the server had been rejecting
  every new message.
- New: export your Insights summary as a PDF file.

## 0.20.1

This release fixes signing in with Google on a phone that could not show the
account sheet.

- When the Google account sheet closes without listing an account, the app now
  opens Google's own sign-in page instead of saying sign-in is unavailable.
- Phones where the account sheet already works take the same path as before.

## 0.20.0

This release makes signing in with Google dependable, and the privacy notice now
names every service the app actually contacts.

- Signing in with Google no longer waits forever if the account sheet closes
  without an answer. The app tries once more, then tells you what went wrong
  instead of leaving a spinner.
- The privacy notice separates the map used by the picker from the one used by
  small report previews, and names the services that load pictures and embeds on
  your device.
- You can report a bad AI answer straight from the chat transcript.
- Publishing a report now asks you to accept the rules first.

## 0.19.4

This release brings sign-in and links back into the app: a link that belongs to
Norfold now opens Norfold instead of a browser tab.

- A recovery link, a shared link, or the return step of signing in with Google
  opens the app rather than a browser page.
- The Play build is recognised when Android checks which app owns a Norfold
  link, so the link no longer falls through to the browser.

## 0.19.3

This release fixes opening a report: tapping a report now keeps it open instead
of returning you to the feed.

- A report opened from the feed, a notification, a chat or a shared link stays on
  screen.
- On a phone a report opens as its own page, and Back returns you to the feed
  you left.

## 0.19.2

This release trims the installed app: the build now leaves out code and
resources nothing in Norfold uses, so it takes less space on your phone.

- The app ships without unused code and resources, so the installed size is
  smaller.

## 0.19.1

This release tidies the Updates page on a phone: its heading now fits the header
instead of trailing off.

- The Updates page uses a short name, so its heading is not cut short beside the
  header controls.

## 0.19.0

This release is about the shape of the app: chat, search and settings share one
rounded surface, attachments sit inside the composer, the phone bar spans the
screen, and links arrive already drawn.

- Several photos sent together now all arrive, instead of the first one holding
  back the rest.
- A photo that is still on its way says it is loading instead of claiming it is
  unavailable.
- Documents you pick wait in the composer as a named chip, each with one remove
  control, and are uploaded only when you send.
- Messages, link cards and media never take more than 70% of the conversation
  width, and each keeps its own proportions.
- A link arrives with its preview already drawn, and scrolling back no longer
  opens an empty card while the detail loads.
- Chat lists, conversation info, settings and search results use the same
  rounded surface, with real spacing and inset dividers instead of full-width
  lines.
- Changing mute in a conversation happens in the background: the conversation
  stays readable and its other actions stay available.
- The phone bottom bar spans the whole width, and names every destination only
  when all four names fit.
- Chats can use a top bar, a floating bottom bar or a side rail, chosen in
  Appearance and kept across sessions.
- Profile edits save in place, the camera control opens the photo picker
  directly, and phone verification opens beside the number.
- Reports and feedback accept PDF and plain-text documents, and the attachment
  row names the file and the size it may take.
- An Android update now downloads and installs with its progress shown in place,
  instead of failing as soon as it starts.
- New: send several photos at once and watch each one arrive.
- New: attach PDF or text documents to a report, a chat message or a feedback
  note.
- New: choose automatic, top, bottom or side navigation in Appearance.
- New: find people and past conversations with one shared search that keeps each
  screen's own scope.
- New: receive Android updates inside the app and see the download and install
  progress where you started it.

## 0.18.1

This release is a small fix you can see: photos inside posts and comments load
the first time you open the app.

- Photos inside a post or a comment now come up the first time you open the app,
  instead of staying blank until you open that page again.

## 0.18.0

This release is about moving files and messages in and out of Norfold: share
from another app, save a photo or document to the device, and clear or forward
several messages at once.

- The strip above content no longer starts blank at the top edge: pages begin
  clear of the camera cutout and scroll under it.
- The emoji, sticker and GIF pane keeps the height you chose for each account
  and screen shape, so it reopens where you left it, and you can drag it to a
  new height.
- The picker uses smaller tiles that keep whole columns at any width, and shows
  a larger preview when you hold a tile on a phone or rest on it with a mouse.
- A voice note shows progress on each bar, seeks when you drag the waveform or
  use the arrow keys, and offers a speed control while it plays.
- A link card with no usable picture shows a small site icon instead of an empty
  image area.
- Downloaded models use the same row layout as Settings, with one action at the
  end and a reserved line for download progress.
- A failed Android update now names the cause: the connection, free space,
  install permission, an incompatible build, or a download that could not be
  verified.
- Android updates now download instead of failing as soon as they start.
- New: share a file or photo to Norfold from another app's share sheet.
- New: save a delivered file or photo to your device, or download it on the web.
- New: select several messages in a conversation and delete them for yourself
  in one step.
- New: choose whether the app hides the status and navigation bars in
  Appearance.
- New: select several messages in a conversation and forward them to another
  conversation, one after another.

## 0.17.1

This release updates one of the tools the project uses while it is built.
Nothing you see or do in the app changes.

- A development-only library that reads file patterns during the build was
  updated to a release that fixes a limit on how many patterns one call can
  handle. It is not part of the app that ships.

## 0.17.0

This release is about getting in and staying in touch: sign-up and sign-in
finish in one step, chat keeps both people in time, and an Android phone gives
the whole screen to the page.

- Creating an account saves the password you chose once and keeps you signed in,
  and the confirmation link in the email lands back in the app with you signed
  in.
- Changing your password in Settings saves straight to the account, with no reset
  email and no lost session.
- A sent message appears as soon as the server accepts it instead of waiting for
  the mailbox to refresh, and a dropped connection reconnects on its own.
- Chat notifications name the person and show the message, and they clear when
  you read that conversation.
- On Android the app draws edge to edge and hides the status and navigation
  bars; a swipe from the edge brings them back for a moment.
- The Google Play build is updated by Play alone and no longer installs updates
  itself; the direct download still updates in the app.
- The landscape layout rounds the column beside the navigation rail, so the rail
  and the page no longer meet in a square edge.
- New: reply to a chat straight from its notification.
- New: request account deletion from a public page that works without signing
  in.


## 0.16.0-beta.3

- Chat opens in a compact window that floats over the page you were on. Start
  from the chat button, pick a recent conversation or search for someone, then
  minimize the window to its header, restore it, or open the full Chats screen.
  A minimized window keeps its draft, staged photos and recording.
- The recorder, the preview and the sent note draw the same voice wave, with one
  bar thickness and a visible gap on a narrow phone. The recording clock is a
  single rule that fills over a minute and restarts, and a small mark fills in
  for each minute recorded.

## 0.16.0-beta.2

- Report cards show the status beside the title, and category and location
  appear as icons with the author. Hover, focus or tap an icon for its label.
- A report's page puts its type and recovery state in badges under the title,
  so both are read at a glance instead of as notes in the heading.
- On a computer, resting on a name or avatar opens a short public profile
  preview. Clicking still opens the profile page; touch is unchanged.
- Appearance offers Automatic, bottom bar and side rail navigation, and
  adaptive, colorful or monochrome reactions, with a report preview.
- Menus, popovers and toasts share one lifted surface style; a toast clears the
  phone's home indicator.

## 0.16.0-beta.1

- On-device chat and photo analysis have been removed. AI chat uses your own
  provider key; the local search helper and sentence model remain. Files from
  older downloaded models are found on upgrade and offered for removal.
- Downloaded models now offer Try again when the device cannot be checked;
  unsupported devices are told the helper needs a 64-bit ARM device.
- Rate Norfold once per account and edit your rating later. The average is
  calculated by the server; ratings of reports remain read-only.
- Feed updates no longer identify posts on the shared channel, and individual
  post updates are available only to people who can see that post.
- AI chat distinguishes invalid keys, blocked accounts, exhausted quotas and
  rate limits. Interrupted answers are marked incomplete, and refusals are
  shown without being saved as replies.
- Message order stays stable after reopening or restoring a device backup.
  When the backup limit is reached, the app asks you to remove an old backup.
- Search retries the failed operation, describes empty places more accurately,
  announces which filter a chip clears and keeps distance changes while locating.
- Photo privacy now clears all stripped WebP metadata flags. Animated GIFs keep
  their animation without embedded metadata; oversized GIFs become a still with
  a disclosure that only sampled frames are seen.
- Screen readers announce reaction counts only after your own action changes
  them, without a visible count-update toast.
- Shared-report links work with uppercase letters, and Android update versions
  are ordered correctly for prereleases.
- Web deployment and signed APK builds wait for a successful CI run.

## 0.15.0-beta.2 - APK version bump

- Bump the source version for the next APK; publication and device acceptance
  are not implied.

## 0.15.0-beta.1 — chat finishing

- Replies jump: tapping a reply's quoted reference scrolls to the original and
  rings it visibly, including a quote that names a photo hidden inside an
  album. Reduced motion keeps a static ring instead of animating.
- Photos from one send render as one bubble using the standard 2 / 3 / 4+
  grids. Cells share the canonical photo control and viewer, opening at the
  tapped photo; the first photo owns the caption and the last owns the time
  and receipts.
- Pinned messages: up to three per connected conversation, shared across both
  participants' devices. A compact strip below the chat header jumps to a
  pinned message, Pin/Unpin lives in the existing long-press menu, and an
  unsent message is removed from the pins by the server.
- An unsent message keeps one hidden local copy for 24 hours so it can still
  be reported to staff; it is never rendered, synced or included in backups,
  keeps the body or caption rather than photo/voice bytes, and is deleted when
  the window ends. A reported copy is purged once the server confirms.
- Reporting a person sends the five most recent messages by default, whether
  text, photo, voice or location, and the reporter can select fewer or up to
  twenty. Staff see only the selected excerpts, labelled as not the whole chat;
  the copy is built server-side from the message rows.
- The sender's composition time travels with a send, so both participants
  group the same photo batch and show its clock identically instead of
  measuring upload latency.
- Google sign-in no longer dead-ends when Credential Manager has no usable
  credential: the same Supabase Google provider completes in the system
  browser and returns through the verified `/auth/callback` App Link.
- Device-bound builds (`signeddev` / `release`) now fail closed when the APK is
  not signed by the canonical findback-release certificate, so a debug-signed
  APK can no longer masquerade as an acceptance build.
- Published as the `v0.15.0-beta.1` GitHub prerelease with signed APKs built
  from HEAD `340e201e`; still not a stable public release, domain migration or
  device acceptance. Phone/browser acceptance with real accounts is recorded
  separately.

## 0.14.0-beta.1 — Norfold rebrand

- The consumer product is now **Norfold**; the bird/leaf logo and the current
  production site (`findbackapp.social`) are unchanged. No replacement domain
  was purchased or announced.
- Consumer name, app label, metadata, auth/help/legal/About copy, share
  previews and the README now say Norfold. The accent previously named
  "FindBack Blue" is now "Blue".
- Workspace packages moved to `@norfold/*`; technical identifiers (Android
  application id, Supabase project, `findback_*` SQL, storage buckets,
  migrations) were intentionally kept.
- Published later as the `v0.14.0-beta.1` GitHub prerelease; not device
  acceptance or domain migration.

## 0.13.0-beta.1 — product fit reset (beta checkpoint)

- Relevance-aware server candidate retrieval before the bounded pool; retained
  local Needle/USE ranking and useful web matching.
- Canonical colour roles, Blue default, graphite/light/AMOLED surfaces,
  optional Android12+ System colours and per-device wide navigation choice.
- Truthful recovery journey, sanitized same-domain anonymous report previews,
  explicit privileged role acceptance and launch-gated one-time local reset.
- Retired the unused legacy Node API/reference containers; optional BYOK Chat
  and the existing recovery/private-messaging owners remain.
- Authorized live reset removed10Auth accounts,83product rows,18Storage objects
  and3old sign-in flows;53public tables/four buckets/configuration preserved.
  Only intended2bootstrap email offers and1pending invitation were retained.
- Beta/source checkpoint, not a GitHub Release or native/account acceptance.

## 0.12.0-beta.1 — product coherence (historical source checkpoint)

- Unified phone/desktop navigation, adaptive split views, anchored actions,
  task/confirmation surfaces and a shared zoomable photo viewer.
- Compact reports/comments, contextual desktop report details, shared Create/Edit
  editor, clearer matching/recovery and Settings/Profile organization.
- Reports/People discovery, notification quick view, canonical Chats with request
  flows, mute, personal Archive, report context and explicit static location.
- Removed retired local-generative runtime/lab tooling while retaining on-device
  Smart Search, Needle/USE matching, upgrade cleanup and separate optional cloud Chat.
- Repaired content erasure/exact replay, report-preview revocation, account-bound
  publication and stale editor continuations. Ambiguous already-erased legacy
  send identities fail closed rather than falsely acknowledging changed content.
- Local source/fixture acceptance only. The four migrations were subsequently
  observed hosted at the Product Fit Reset baseline; the old LIVE-PENDING label
  is superseded. No release was created by that version change. Real-account/browser,
  physical Android, Sentry and a photo corpus from real phones remain unverified.

## 0.11.0-beta.2 — functional freeze

- Functional freeze recorded: frozen source, test totals, live migration head,
  deployed function inventory and the named external gates that remain.
- Matching/recovery, private chat R4, trust/staff flows and consumer/native truth
  closed in the preceding interval; this interval reconciles the integrated gates
  and records the freeze.

## 0.11.0-beta.1 — product breadth

- Largest feature interval: matching and recovery, private chat, trust and
  moderation, native integration and backend function work, with a long tail of
  fixes across client and server.
- Cloud functions and runtime deployment sets brought in line with the source.

## 0.10.0-beta.1 — pre-1.0 line correction

- Release bookkeeping, tooling instructions and map/capability work.
- The earlier `1.0.0` label claimed a stable release that never shipped; the project
  stays on the pre-1.0 beta line. Nothing was removed — this period's work is kept
  under the corrected version.

## 0.9.0-beta.1 — assistant landing

- Assistant landing, neutral palette and a security hardening pass.

## 0.8.0-beta.2 — release bookkeeping and dependency reconciliation

- Completion-record reconciliation to the beta.2 bump, non-breaking dependency
  audit fixes, and release/documentation corrections.

## 0.7.0-beta.2 / 0.7.0-beta.1 — capability truth

- Assistant mode unified under account-scoped preferences; user-facing AI and cloud
  connection claims corrected on client and server.

## 0.6.0-beta.1 — account-scoped AI preferences

- AI preferences persisted per account, Help converged onto the intent router and a
  grounded help operation.

## 0.5.0-beta.1 — on-device photo engine

- On-device SmolVLM2 became the default report-photo engine; release-gate tests made
  environment- and timing-independent.

## 0.4.0-beta.3 / .2 / .1 — native release pipeline and design system

- Signed per-ABI Android builds, pinned NDK provisioning and exact per-ABI asset
  checks; settings and appearance design system with contrast and AMOLED handling.

## 0.3.0-beta.1 — AI orchestrator

- Typed-proposal orchestrator contract and the first substantial on-device AI release.

## 0.2.0-beta.3 / .2 / .1 — feed, sharing and report redesign

- Home feed cards and filters, nearby discovery, report redesign with photo-viewer
  fixes, canonical report sharing and App Links.

## 0.1.0-beta.1 — first declared beta

- Signed beta pipeline, strict release preflight, manual backend deploy and the
  first beta release notes.

## 0.1.0-alpha.1 — early app

- Recognizable app: feature screens and routing, feed and comments, API and database
  work, with rapid architectural change.

## 0.0.1-dev.1 — scaffold

- Monorepo scaffold with the local Node API and SQLite store; no usable consumer
  flow yet.

---

Older generated changelog text that attributed later work to earlier intervals, or
listed unimplemented behaviour, is withdrawn rather than silently carried forward.
The original text remains recoverable in Git history.
