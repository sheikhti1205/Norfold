# Privacy data flows and Data safety answers

This is the engineering inventory behind the public privacy policy
(`apps/mobile/src/screens/Legal.tsx`, served at `/privacy`) and the Google Play
Data safety form. It is a reference for whoever answers the Console form, not a
second policy: if the two disagree, the published policy and the shipped code
win, and this file is wrong.

Last verified against source: 7 December 2026 (v0.19.x).

## Who operates the service

Norfold is an independent project run by Sheikh Tawsif Bin Aftab at
findbackapp.social. Contact channels: Settings → Send feedback in the app, and
the developer email on the Google Play listing.

## What is stored, and why

| Data | Purpose | Where | Who can see it | Retention | Optional | Source of truth |
|---|---|---|---|---|---|---|
| Email address | Sign-in, account recovery, account notices | Supabase Auth | You; staff for support | Until account deletion, plus safety records below | No (Google sign-in supplies it) | `apps/mobile/src/services/auth.ts`, `supabase/migrations/*auth*` |
| Password | Sign-in | Supabase Auth (hashed) | Nobody; not readable | Until changed or account deleted | No | Supabase GoTrue |
| Google account identifier | Sign-in with Google | Supabase Auth identities | You | Until account deletion | Yes (email sign-in alternative) | Google provider in Supabase Auth |
| Username, display name, bio, avatar, location label | Profile | Postgres `public.users` | Other signed-in readers | Until changed or account deleted | Yes | `supabase/migrations/*users*` |
| Telegram id, username, confirmed phone, verified time | Optional account link and verified badge | Postgres `public.telegram_links` | You; staff | Until unlinked or account deleted | Yes | `supabase/migrations/20261111040000_telegram_auth.sql` |
| Reports: title, description, category, place label, coordinates, status, timestamps | Core feature | Postgres `public.item_posts` | Other signed-in readers with access; a shared link shows a limited preview | Until deleted | No (creating one is optional) | `apps/mobile/src/services/posts.ts` |
| Report photos | Core feature | Private Storage bucket `norfold-report-media` | Signed-in readers who can see the report, via short-lived signed links | Until deleted with the report/account | Yes | `apps/mobile/src/services/postsUpload.ts` |
| Comments, reactions, saves | Core feature | Postgres; attachments in `norfold-comment-media` | Readers who can see the report | Until deleted | Yes | `apps/mobile/src/services/commentAttachments.ts` |
| Private messages | Messaging | Device store is the archive; server delivery queue and private buckets are transport | The two participants | Delivery rows expire; a sweep removes orphaned chat files | Yes | `supabase/migrations/20261028000000_private_chat_media_bucket.sql`, `20261112170000_chat_file_transport.sql` |
| Chat media, files, voice notes | Messaging attachments | Private buckets `norfold-chat-media`, `norfold-chat-files` | The two participants | Transport; expired delivery plus the file sweep | Yes | same migrations |
| AI chat message and context | Optional assistant | Sent to the provider the person chose; held in memory on the device | The chosen provider | Not stored by Norfold | Yes | `apps/mobile/src/screens/Help.tsx`, `apps/mobile/src/services/ai/*` |
| AI provider key | Optional assistant | Device only (Android keystore bridge or browser vault) | You | Until removed | Yes | `apps/mobile/src/services/aiCredentials.ts` |
| AI answer report: digest, optional excerpt, provider/model | Abuse reporting | Postgres `public.ai_answer_reports` | Staff with `reports_review` | Case records | Yes | `supabase/migrations/20261207150000_ai_answer_reports.sql` |
| Crash, error, performance and log metadata | Reliability | Sentry | Engineering | Sentry retention window | Automatic unless the build has no DSN | `apps/mobile/src/services/monitoring/sentry.ts` |
| Push token | Notification delivery | Postgres device tokens; Google FCM | Google; staff for delivery | Until sign-out/uninstall or account deletion | Yes (permission) | `apps/mobile/src/services/deviceTokens.ts` |
| Saved report list, settings, appearance | Feature state | Device; the saved list also syncs to the account | You | Until changed | Yes | `apps/mobile/src/services/*` |
| Moderation reports, appeals, sanctions, audit records | Safety | Postgres | Staff with the matching capability | Evidence up to 90 days; case decisions longer | n/a | `supabase/migrations/20261022173000_moderation_reports_sanctions_appeals.sql` |
| Deletion requests (public intake) | Legal obligation | Postgres `public.account_deletion_requests` | Staff with `data_delete` | Resolved, then minimised | Yes | `supabase/migrations/20261201191000_account_deletion_requests.sql` |
| Deletion-intake admission counters | Abuse protection | Postgres `public.deletion_intake_admissions` (salted HMAC source key) | Nobody; definer RPC only | Two-day rolling prune | n/a | `supabase/migrations/20261207160000_deletion_intake_admission.sql` |

Not collected: advertising id, contacts, calendar, SMS, call log, installed
apps, precise background location, or any analytics/ads SDK. The manifest
requests internet, network state, vibration, notifications, one-time coarse
location for the report pin, and microphone for dictation and voice notes
(`apps/mobile/android/app/src/main/AndroidManifest.xml`).

## Third-party recipients

| Service | Receives | When | Role |
|---|---|---|---|
| Supabase | Account, content, files, moderation and intake records | Always | Hosting processor |
| Sentry | Crash/error/perf/log metadata with redaction, no account identity, no replay, no bodies | When a build ships a DSN | Monitoring processor |
| Google — Sign-in | That a person signed in, and the identity returned | On Google sign-in | Identity provider |
| Google — FCM | Push token and delivery | When notifications are allowed | Delivery processor |
| Google — Maps SDK (Android) | Map tile requests, including the viewed area | When a map is drawn on Android | Map provider |
| Google — Drive | Encrypted backup blob | Only after connecting a separate Google account | Storage, chosen by the person |
| OpenStreetMap tiles / Nominatim | Requested map area; place-search text | When the map falls back to raster tiles, or a place search is submitted | Map and geocoding provider |
| KLIPY | Search text plus a stable customer id derived from the account id (or a random signed-out id) | When the GIF/sticker picker is used | Media provider |
| Telegram | The link exchange a person starts | Only when linking an account | Identity verification |
| AI provider (BYOK) | The prompt and context of an AI chat message | Only when sending an AI message | Chosen by the person |

Link previews: `POST /api/link-preview` on Norfold's own server fetches a URL a
person posts, so the target site sees Norfold's server rather than the device
(`apps/share-preview/link-preview/index.cjs`, `apps/mobile/src/services/linkPreview.ts`).

## Monitoring posture (verified in source)

- `sendDefaultPii: false`, session replay sample rates 0, logs enabled but every
  log passes the same fail-closed sanitizer.
- Request headers, cookies, query strings and bodies are deleted before send.
- Account identity (`user`) is deleted from every event.
- Emails, E.164 phone numbers, bearer tokens, JWTs, image data URLs, blob URLs,
  high-entropy tokens and coordinate-like keys are redacted or withheld.
- An event that still contains a protected shape after scrubbing is discarded,
  never forwarded.
- Network address: like any network request, the report's connection address is
  visible to Sentry. The app does not attach one.

## Data safety answers (to transcribe into the Console form)

Declare these as **collected** and **encrypted in transit**:

| Play category | Data type | Collected | Shared | Optional | Purpose |
|---|---|---|---|---|---|
| Personal info | Email address | Yes | No | No | Account management, app functionality |
| Personal info | Name (username, display name) | Yes | No | Yes | App functionality, account management |
| Personal info | Phone number | Yes | No | Yes | Account management (only when Telegram is linked) |
| Personal info | User IDs | Yes | No | No | Account management, app functionality |
| Photos and videos | Photos, videos | Yes | No | Yes | App functionality |
| Audio | Voice or sound recordings | Yes | No | Yes | App functionality (voice notes, dictation input) |
| Messages | Other in-app messages | Yes | No | Yes | App functionality |
| App activity | In-app search history | Yes | No | Yes | App functionality (place and GIF search) |
| App activity | Other user-generated content | Yes | No | Yes | App functionality |
| App info and performance | Crash logs, diagnostics, other performance data | Yes | No | No | Analytics (reliability) |
| Device or other IDs | Device or other IDs (push token) | Yes | No | Yes | App functionality (notifications) |

Notes for the form:

- "Shared" here means transferred to a third party for its own purposes. The
  services above act on Norfold's behalf; the only user-directed transfers are
  the AI provider a person chooses, Drive backup they connect, and Telegram
  linking they start. KLIPY and the map providers receive a request to render
  content, not an identity; if the Console treats a third-party SDK as a
  recipient, mark those flows as shared with the matching purpose instead.
- No data is used for advertising, profiling or sale. Do not tick those.
- Deletion: in-app account deletion, plus the public intake for people who
  cannot sign in (`/delete-account`). Data safety deletion request URL is the
  public page.
- The app is not directed at children.

## Verification still owed on the Play build

The acceptance for this inventory is a synthetic network trace of the exact
Play build, compared against this table and the published policy:

1. Cold start signed out: Supabase host only, no Sentry if the build has no DSN.
2. Sign-in with Google: Google endpoints, then Supabase.
3. Open a report with photos: Supabase Storage signed URLs (no third-party
   image host).
4. Open the map picker: Google Maps tiles on Android; raster tiles and
   Nominatim only in the fallback and on submit.
5. Open the GIF picker and search: `api.klipy.com` only.
6. Paste a link: Norfold `/api/link-preview`, then the target site from the
   server, not the device.
7. Send an AI message with a key saved: the provider's host only.
8. Trigger a handled error: the Sentry ingest host, with no identity fields.

Record the host list with the run, then compare it to this file and to the
policy text. A host that appears in the trace but not here is drift and blocks
the release.
