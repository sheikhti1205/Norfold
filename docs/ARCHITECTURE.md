# Architecture

Norfold is a monorepo: one React/Capacitor client, a shared validation package,
and one Supabase backend (Postgres, row-level security, Edge Functions, storage).
The course-era Node/Express/GraphQL API and its reference container were retired
after source/workflow non-use proof. Git retains their history, not an active
second backend or demo-auth path.

```
apps/mobile/          React + Capacitor client (Android primary, web build for links/review)
apps/share-preview/   Read-only same-domain Azure HTTP share renderer
packages/shared/      Shared schemas, validation and constants
supabase/migrations/  Ordered SQL migrations (immutable once applied)
supabase/functions/   Deno Edge Functions and shared edge-runtime code
docs/                 Product, architecture, history and acceptance documentation
scripts/              Build, verification and release tooling
```

## Client

- React + TypeScript, Vite, React Router, React Aria Components, Tailwind.
- Shared adaptive shell/overlay/composer/identity owners and one MediaViewer;
  see [DESIGN_SYSTEM.md](DESIGN_SYSTEM.md) for component and route ownership.
- Capacitor wraps the same web build for Android; native plugins cover camera,
  geolocation, push, share, app launcher and browser.
- Local state and durable data live in IndexedDB on web and SQLite on Android. The
  chat store, outbox and restore paths are shared code so both targets behave the
  same way.
- On-device Needle/USE retain Smart Search, structured text tools and stage-two
  matching. No retired local-generative/photo-analysis runtime is reintroduced.
  Optional cloud AI Chat is a separate secondary surface using the user's own
  provider key, not a Norfold server relay.
- The client-side `askAiHelp` service grounds and screens answers using
  `apps/mobile/src/services/ai/appKnowledge.ts`, calls OpenRouter with a
  user-connected key, and supplies a built-in fallback. The current Chat answer
  screen uses a separate provider path and does not call this service.
- Startup waits for the one-time data epoch before importing auth, AI, messaging
  or other persisted owners. Native cleanup and the web marker commit last;
  failure stops startup rather than restoring deleted-account history.

## Public share renderer

- Existing `findbackapp.social` Azure Static Web Apps hosting serves a small
  dependency-free HTTP renderer at `/api/share/:id`. Legacy `/r/:id` links remain.
- HTML/social metadata and SPA JSON use one minimal public SQL projection, not
  full authenticated reports. No free-form contact/location text or photos are
  copied; revocation, moderation and deletion are enforced on fresh requests.
- Publishable configuration only, no visitor credential forwarding, no-store,
  fixed upstream RPC, bounded response/deadline and fail-closed metadata. This is
  not a replacement product API. Deployment/live acceptance is tracked separately.

## Backend (Supabase)

- Postgres with row-level security on every public table; privileged operations go
  through `SECURITY DEFINER` functions with pinned `search_path` and explicit grants.
- Edge Functions: `account-deletion-request`, `chat-media`, `chat-reply`,
  `chat-wake`, `cleanup-chat-files`, `cleanup-chat-media`,
  `cleanup-comment-media`, `cleanup-feedback-attachments`,
  `cleanup-report-media`, `copy-chat-evidence`, `delete-account`,
  `device-enroll`, `push-dispatch`, `reply-comment`, `telegram-auth-webhook`,
  and `trust-maintenance`. `_shared` contains shared edge-runtime code.
- Applied migrations are immutable. Changes are additive, timestamped and verified
  against the hosted migration head before and after deployment.
- `norfold-report-media` and `norfold-comment-media` are private; access uses
  signed URLs scoped to the caller. The visibility and block checks run when a
  URL is signed: an already issued URL keeps working until it expires, and
  hiding or deleting a report does not withdraw it early. The lifetime is what
  the client asks Storage for at signing time (ten minutes for report photos,
  one minute for comment photos), bounded only by Storage's own maximum; it is
  not a server-enforced policy. `norfold-images` remains public for
  profile-public avatars. A public avatar URL is unguessable-by-obscurity at
  best and must be treated as public. Legacy report-photo URLs may also be public.

## Data flow: a report

1. The client retains a local draft and stages prepared photos before publication.
2. An account-bound RPC delegates to the canonical create owner; the server checks
   ownership, validation, visibility and staged-media references. Leaving before
   dispatch cancels publication; an uncertain dispatched result retains uploads
   and prevents blind retry.
3. The invoker/RLS v2 candidate RPC scores category/text/date/location before its
   bounded80 pool. Existing local Needle/USE/visual ranking remains stage two;
   web retains a non-native baseline. Local embeddings are not sent to this RPC.
4. Recovery is confirmed by the current owner of the report. Report ratings are
   read-only; a recovery-participant rating writer remains pending and untested.

## Data flow: private chat

1. A message request is text-only and separate from an accepted connection.
2. After acceptance, still images are allowed through private storage.
3. Each device keeps durable history; the server mailbox is temporary delivery.
4. Delivery is acknowledged only after local persistence, so a lost ACK does not
   duplicate or drop messages.
5. Push notifications wake the app; they do not carry message text.
6. Report-linked subjects resolve authorization live and revoke loaded previews on
   local safety/report invalidation. Static location is explicit and connected-only,
   not tracking. Per-user mute syncs; Archive reuses personal hide semantics.
7. A separate versioned exact-payload identity makes accepted sends replayable
   without retaining their erased body, report reference or coordinates. The
   historical body digest still authenticates bounded moderation evidence from
   durable recipient history. Unreconstructable already-erased legacy identities
   fail closed; reconstructable legacy payloads are backfilled before erasure.

M7-P people search, mute, context/location and forward integrity repair migrations
were observed hosted at the Product Fit Reset baseline. Product Fit Reset adds
matching-v2, sanitized public preview and explicit privileged role acceptance.
Local render/source acceptance does not establish native, real-account or live
service acceptance. No Edge Function deployment accompanies a source commit.

## Trust boundary

- Roles (moderator/admin) are checked server-side for every staff action; the UI
  merely hides what the caller cannot do.
- A confirmed email offer is not an assigned role. Normal account setup precedes
  explicit acceptance under the server's role/deletion lock; signup attachment
  triggers are removed. Replaced/revoked/stale offers cannot confer privilege.
- Moderation, appeals and feedback write durable audit records.
- Account deletion removes the account, reports and photos, and deliberately retains
  limited safety records (reported-content evidence, appeal/moderation/audit) for a
  bounded period.

## Where to look next

- Setup and checks: [DEVELOPMENT.md](DEVELOPMENT.md)
- Data model: [erd/](erd/)
