# Why switching screens takes a second

Status: 11 December 2026. Measurements come from Sentry project
`findback_capacitor` and from reading the client. The sample is small, and the
limits are stated at the end.

## The short answer

Switching between Home, My reports and Settings is not slow because the app is a
web view. It is slow because each screen does network work when it mounts, and
because a page of photos used to cost one Storage signing request per photo.

A native rewrite would not remove either cost. It would improve cold start and
animation smoothness, which are not what the traces show.

## What the traces show

Fourteen days of production data held six navigation spans and nine pageloads.
Per route:

| Route | p50 | p95 | Spans |
|---|---|---|---|
| `/` | 5488 ms | — | 1 |
| `/chats` | 384 ms | 392 ms | 2 |
| `/verify` | 1005 ms | — | — |
| `/search` | 12 ms | — | — |
| `/auth` | 52 ms | — | — |

The one Home navigation, trace `5a391345aef549738eb3e290cea7bdb5` on
30 November, carried 47 spans. The expensive ones:

| Work | Calls | Total span time | Slowest |
|---|---|---|---|
| Sign a report photo | 7 | 8401 ms | 1269 ms |
| Device enrolment | 1 | 2166 ms | 2166 ms |
| Load a signed photo | 4 | 6067 ms | 1965 ms |
| Updates catalogue | 1 | 1198 ms | 1198 ms |
| Feed query | 2 | 661 ms | 338 ms |
| Chat exchange | 7 | 1452 ms | 279 ms |
| Main UI thread blocked | 8 | 1335 ms | 441 ms |

The navigation span is 5488 ms while the spans inside it sum to more than that,
because requests overlapped. So the total is not 8.4 s of waiting; the page
waited on the slowest of seven parallel signing calls, and every one of them
competed for the same connections.

`/chats` at 384 ms is the shape a warm switch should have. Home took 5488 ms on
a session that Sentry recorded as a slow network.

## Where the time goes

**Signing.** `apps/mobile/src/services/media/privateMedia.ts` resolved each
stored key with its own `createSignedUrl` call. A feed page mounts all of its
photos in one commit, so one page produced one Storage round trip per photo,
each around a second on a phone network.

**Mount-time requests.** Each screen fetches what it needs when it mounts.
Settings calls `fetchMyRole()` and `fetchNotificationPreferences()` on every
visit and caches neither. The utility bar calls `fetchUnreadCount()` on every
mount, and Home mounts its own bar.

**Images.** Four signed photos in that trace averaged 1.5 s each and the slowest
took 1965 ms, then had to be decoded. Feed and My reports cards already use
`loading="lazy"`, so off-screen photos are not fetched, but a tall list still
decodes what is on screen.

**Main thread.** Eight long animation frames blocked the UI for 1335 ms in
total, the longest for 441 ms. A blocked thread is why a switch feels stuck even
after the data has arrived.

**What is already cached.** Home and My reports both restore from a session
cache: `useFeed` returns the previous items immediately, keeps them for five
minutes, refreshes in the background and restores the scroll position. A return
visit inside that window should not wait on the feed query at all. The remaining
wait on a return visit is a mount-time request that has no cache, plus images.

## What changed on 11 December

`d596fe03` batches signing. Keys that arrive within 20 ms ride one
`createSignedUrls` call, so a page of photos costs one request instead of one
per photo. A single key still uses the single-key call, and a client without
the list call falls back to one request per key. `28b1eb01` narrowed a nullable
path that the type checker rejected, and `4345ca0b` made a test wait for its
second key so the mock counts stayed per case.

That removes six of seven signing round trips on a page. It does not remove the
photo downloads, the mount-time RPCs or the main-thread work.

## Would a native rewrite fix it

No, not the part you feel.

A native app removes the WebView boot, the JavaScript parse and the bridge, so
cold start and gesture smoothness improve. Everything measured here survives
that rewrite. The seven signing requests came from the data layer, not the
renderer. The 2166 ms device enrolment is a server function. The 1–2 s image
transfers are bytes over a phone network. Settings would still ask the server
for a role and notification preferences on every visit unless someone caches
them.

The lag is a data-flow and image problem. Rewriting the UI in Kotlin or Swift
costs months and leaves it in place. Fix the cache, the request count and the
decode path instead.

## What is still uncached, in order of expected gain

1. **Settings.** Two server round trips on every visit. `fetchMyRole()` changes
   only when a role is granted, and notification preferences change only when
   you change them. Both can come from a session cache with a background
   refresh, the way the feed already does.
2. **The unread count.** The bar fetches it on mount, on focus, on visibility
   change and on every inbox event. A switch between two screens that both show
   the bar pays for it twice in a row. One session-scoped value with the same
   refresh triggers would remove the duplicate.
3. **Image decode.** `decoding="async"` is missing on the feed and My reports
   images. If the list renders every loaded card, `content-visibility: auto`
   with `contain-intrinsic-size` would skip layout for off-screen cards. Both
   need a before-and-after frame measurement to justify; neither is proven yet.
4. **Chat exchange.** Seven calls totalling 1452 ms appeared in the Home trace.
   Worth checking whether Home opens a conversation it never shows.

## What this evidence can and cannot prove

Six navigations in fourteen days is not a percentile. The 5488 ms Home
navigation is one session that Sentry recorded on a slow network, and `/chats`
measured 384–392 ms across two sessions. The span composition is trustworthy
because it is a full trace; the p50 and p95 figures are not.

Confirming the batch fix needs more navigations in Sentry after the build
reaches a device. Until then the claim is narrow: one page of photos now makes
one signing request instead of one per photo, and CI proves the build.
