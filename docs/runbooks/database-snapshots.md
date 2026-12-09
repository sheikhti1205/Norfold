# Ad-hoc database snapshots

A schema copied inside the database is not a backup. `<repo>/.beads`, sources
and release artifacts live on disk; the hosted database should hold live data
only. When a one-off copy is needed (a wipe, a risky repair), write it somewhere
that expires and delete it when the reason for it has passed — otherwise it
becomes an unmanaged second copy of user data, with none of the retention rules
the product promises.

Before keeping one even briefly, check that it is inert:

- no `USAGE` for `anon`, `authenticated` or `service_role`
- no cross-schema foreign keys in either direction
- not listed in `pgrst.db_schemas`, so PostgREST cannot serve it
- no function, view, policy or cron job mentions it

## Removed: `backup_wipe_20261207`

A full snapshot taken inside the hosted database before the 7 December demo-data
wipe. It was inert by every check above and held 17 auth users against 9 live
accounts, including eight accounts the wipe removed. Dropped on 10 December
2026; the live schema was verified intact afterwards.
