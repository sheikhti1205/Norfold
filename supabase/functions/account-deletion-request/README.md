# account-deletion-request

Public intake for a deletion request. It files a request; it never deletes.

## Contract

`POST /functions/v1/account-deletion-request`

```json
{ "email": "person@example.com", "reason": "optional, max 500 characters" }
```

- No user JWT is required or read. Deploy with `--no-verify-jwt`.
- The body is read as a stream and cut off one byte past 4 KiB, so a chunked
  upload with no `content-length` is refused with `413` before it can be
  buffered. A body that stops arriving is ended after 5 seconds with `408`, and
  a body that is not valid UTF-8 is `400`.
- The address is trimmed, lower-cased, limited to 254 characters and must look
  like one email address.
- A well-formed request always answers `202 { "ok": true }`, whether or not the
  address belongs to an account. Malformed input is refused on its own shape.
- Admission runs before the write: at most 60 requests an hour across the
  service and 5 an hour from one client source. A refusal is `429` with
  `Retry-After`, files nothing, and says nothing about the address. If the
  admission read fails, the answer is `503` (fail closed) and nothing is filed.
- The request is written through the service-role-only RPC
  `norfold_file_account_deletion_request` from migration
  `20261201191000_account_deletion_requests.sql`, behind the admission RPC
  `norfold_admit_deletion_request` from `20261207160000_deletion_intake_admission.sql`.
  Repeat submissions from one address update one open row instead of creating
  more rows.
- The admission counters store no address: a source is kept only as a salted
  HMAC, and the salt is not readable by this function.
- Nothing in this function queries `public.users` or `auth.users`.
- No email is sent. The page tells the requester that we may contact them at
  the address they give.

## Deploy

Only after the migration is live (`20261207160000` for the admission bound;
deploying the function before it answers `503` on every request):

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
