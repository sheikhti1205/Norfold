# Data API surface: what is enabled and what was removed

Production project `nfjhpigbsyyoaaktfaev`. This note records the 2026-12-08
review of the GraphQL surface (audit finding NF-FRESH-014) and the checks that
were run against the live project. It is evidence, not a policy wish list.

## Inventory: no GraphQL consumer

Nothing in this repository talks to `/graphql/v1`:

- `apps/mobile/src` has one mention of the word `graphql`, a regex token in
  `services/ai/appKnowledge.ts`, not a client.
- `supabase/functions` has none.
- `scripts` has none.
- `docs/API_DEMO.md` documents `/graphql/v1` as a platform capability, and
  `supabase/migrations/20260914230000_enable_pg_graphql.sql` enabled it in
  Block 10I. Neither is a consumer.

The app and the Edge Functions use PostgREST (`/rest/v1`) and RPC only.

## Removal

`pg_graphql` was disabled from Database → Extensions. The extension object is
owned by `supabase_admin`, and the `postgres` role is not a member of that role
(`pg_has_role('postgres', 'supabase_admin', 'member')` = false), so a migration
cannot drop it; the dashboard is the supported path. `20260914230000` stays in
history as an applied migration, with a superseding note in
`docs/DATABASE_MIGRATION.md`.

## Live verification after removal

Run 2026-12-08 on production:

| Check | Result |
| --- | --- |
| `select count(*) from pg_extension where extname = 'pg_graphql'` | `0` |
| Advisor `pg_graphql_authenticated_table_exposed` | gone (was 12 findings) |
| `select public.is_username_available('norfold_release_probe')` | `true` — RPC path intact |
| Column grants on `public.users` for `authenticated` | `id, username, avatar_url, bio, display_name, created_at, email_verified, phone_verified, location_label, telegram_phone_verified` — no `email`, `phone`, `password_hash` |

Checks made against the surface while it was still enabled, which is why
removal was safe rather than a gamble:

| Check | Result |
| --- | --- |
| `graphql.resolve('{ __schema { types { name } } }')` | `Unknown field "__schema" on type Query` — introspection disabled |
| as `anon`, `usersCollection` | `Unknown field "usersCollection" on type Query` — anonymous sees no type at all |
| as `authenticated`, selecting `users.email` | `Unknown field 'email' on type 'users'` — column grants still bound the schema |
| `graphql.resolve` owner / security | owner `supabase_admin`, `prosecdef` = false — invoker, so RLS applies to the caller |

The GraphQL schema `graphql` still exists as an empty namespace; with the
extension dropped it contains no functions or types.

## Re-enabling

Re-enabling is a deliberate dashboard action, not a code change. If a future
feature needs GraphQL, enable it there, then re-run the anonymous and
authenticated checks above before shipping, and record the result here.
