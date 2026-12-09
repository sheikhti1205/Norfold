# Ad-hoc database snapshots

A schema copied inside the database is not a backup. `<repo>/.beads`, sources
and release artifacts live on disk; the hosted database should hold live data
only. When a one-off copy is needed (a wipe, a risky repair), write it somewhere
that expires and delete it when the reason for it has passed — otherwise it
becomes an unmanaged second copy of user data, with none of the retention rules
the product promises.

## `backup_wipe_20261207`

A full snapshot taken inside the hosted database before the 7 December demo-data
wipe.

| Fact | Value |
|---|---|
| Relations | 80 tables, 0 views, 0 functions |
| Owner | `postgres` only |
| API reach | none: `anon`, `authenticated` and `service_role` all lack `USAGE`, and every table grant is `postgres`-only |
| PostgREST | not exposed; `pgrst.db_schemas` is unset, so the API serves `public` |
| Cross-schema references | none in either direction |
| Rows | 754 `chat_mailbox`, 616 `chat_conversation_log`, 438 `chat_message_audience`, 270 `chat_media_delivery_receipts`, 219 `chat_messages`, 87 `_storage_objects` |
| Accounts | 17 in `_auth_users`; 9 exist in `auth.users` today |

So it is unreachable from the API and referenced by nothing. It is also a copy
of eight accounts that no longer exist and of live users' chat rows from before
the wipe.

**Decision (10 December 2026): drop it.** The wipe succeeded; the app has run on
the new data since, and the copy buys no recovery that a current backup would
not. Keeping it conflicts with the promise that a deleted account is gone.

```sql
drop schema backup_wipe_20261207 cascade;
```

This is destructive and needs the operator's approval before it runs. After the
drop, delete this section; the general rule above stays.
