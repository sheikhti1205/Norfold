# account-deletion-request

Public intake for a deletion request. It files a request; it never deletes.

## Contract

`POST /functions/v1/account-deletion-request`

```json
{ "email": "person@example.com", "reason": "optional, max 500 characters" }
```

- No user JWT is required or read. Deploy with `--no-verify-jwt`.
- The address is trimmed, lower-cased, limited to 254 characters and must look
  like one email address.
- A well-formed request always answers `202 { "ok": true }`, whether or not the
  address belongs to an account. Malformed input is refused on its own shape.
- The request is written through the service-role-only RPC
  `norfold_file_account_deletion_request` from migration
  `20261201191000_account_deletion_requests.sql`. Repeat submissions from one
  address update one open row instead of creating more rows.
- Nothing in this function queries `public.users` or `auth.users`.
- No email is sent. The page tells the requester that we may contact them at
  the address they give.

## Deploy

Only after the migration is live:

```sh
supabase functions deploy account-deletion-request --no-verify-jwt --yes
```

The manual `Backend deploy` workflow exposes
`deploy_account_deletion_request` for this. It also verifies that a malformed
anonymous POST reaches the handler (422) instead of being stopped by the
gateway's JWT check (401).

## Storage and privacy

`public.account_deletion_requests` has RLS enabled with no policy, and every
`anon` / `authenticated` privilege is revoked. The service role is the only
writer. A browser cannot read a request or use the table to test whether an
address has an account.
