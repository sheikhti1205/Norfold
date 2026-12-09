# Account deletion runbook

How a public deletion request is handled, who may handle it, what is kept and
when it is removed. The code is in
`supabase/migrations/20261207170000_deletion_request_workflow.sql`; the engine
proof is `supabase/tests/verify_20261207170000_deletion_request_workflow.sql`.

## Two paths, one purge

1. **Signed in.** Settings → Account → Delete account calls the
   `delete-account` Edge Function. It resolves the caller's own uid, removes
   every owned storage namespace, deletes the profile and then the auth user.
   This is the only code path that deletes an account.
2. **Cannot sign in.** The public page `/delete-account` files a request in
   `account_deletion_requests`. A request is not a deletion. It is handled by
   an operator holding the admin-only `data_delete` capability, and the
   requester still signs in and deletes through path 1 once ownership is
   confirmed.

The workflow deliberately has no "delete by email" RPC. Adding one would create
a second deletion authority with a different failure mode; the authenticated
Function already owns storage cleanup, the profile delete and the auth delete.

## Deploying the worker

`delete-account` is the only function that can destroy data, so it never rides a
shared deploy. It ships through the `Backend deploy` workflow with
`deploy_delete_account: true` and nothing else selected. The step refuses to run
if any other action is also requested.

1. Review the diff under `supabase/functions/delete-account/`.
2. Print the digest the deploy will verify:

   ```bash
   node scripts/delete-account-deployment.mjs --digest
   ```

3. Dispatch `Backend deploy` with `deploy_delete_account: true` and paste that
   digest into `delete_account_digest`.

The step fails closed unless the source still hashes to the digest you reviewed.
After the deploy it reads the function back from the Management API and requires
`status=ACTIVE`, the gateway JWT check on, the `delete-account/index.ts`
entrypoint, an `updated_at` inside the last 15 minutes, and no-credentials
`POST` answering `401`. It prints the digest, version and `updated_at` as the
deployment record. The deletion itself is still only ever executed by a signed-in
account against its own uid.

## Daily check

Run as an operator with `data_delete` (dashboard SQL editor, or `psql` with the
service role; never ship the service key in a client):

```sql
select * from public.norfold_staff_deletion_queue();
select * from public.norfold_staff_deletion_intake_status();
```

The queue returns open cases only, oldest due first, with `overdue` true once
`due_at` (30 days after the request) has passed. The status read returns the
open count and the oldest open request age; it exposes no address. An overdue
row or an open age above 30 days is the alert condition. Do not put an address
in an alert, a ticket title or a metric.

## Handling a request

1. **Claim.** `select public.norfold_staff_claim_deletion_request('<id>');`
   moves the case to `IN_PROGRESS` and records the holder. A case already
   claimed by someone else is refused; the holder releases it with
   `norfold_staff_release_deletion_request` when they cannot continue.
2. **Verify.** Contact the requester out of band and record how:
   `select public.norfold_staff_verify_deletion_request('<id>', 'ACCOUNT_EMAIL_REPLY');`
   The accepted methods are `ACCOUNT_EMAIL_REPLY` (a reply from the address on
   the account), `SECONDARY_CONTACT` (another channel agreed with the
   requester) and `SIGNED_IN_SELF_SERVICE` (the requester signed in and deleted
   through Settings). Only the holder may verify, and a case cannot be
   completed before this step.
3. **Delete.** Ask the requester to sign in (a password reset is enough) and
   use Settings → Account → Delete account. If they cannot authenticate and no
   ownership can be confirmed, the request is rejected instead: a request is
   never a reason to delete an account on an unverified claim.
4. **Close.** After the account is gone, call
   `select public.norfold_staff_complete_deletion_request('<id>', '<what you observed>');`
   The case becomes `COMPLETED`, the address and the requester's typed reason
   are removed immediately, and the closure note is kept on the admin audit
   log. A request that cannot be verified is closed with
   `norfold_staff_reject_deletion_request('<id>', '<reason>')`.

Every transition writes one `admin_audit_log` row with the actor, the previous
and new state, and no requester content.

## Retention and expiry

| Record | When it is removed |
|---|---|
| Address, typed reason and internal note on a terminal request | Immediately on completion or rejection |
| An open request that is never verified | Expired after 90 days, then minimised |
| A terminal request row | Deleted 365 days after it was resolved |
| Admin audit rows (states and actor, no address or reason text) | Kept; they are the accountability record |

Two daily pg_cron jobs run this at 03:41 and 03:47 UTC:

| Job | Statement |
|---|---|
| `norfold-expire-deletion-requests` | `select public.norfold_staff_expire_deletion_requests(90)` |
| `norfold-prune-deletion-requests` | `select public.norfold_staff_prune_deletion_requests(365)` |

If the migration ran while pg_cron was unavailable, both stay manual and the
migration raises a warning. Running the same two statements by hand does the
same work.

Both are `service_role`-only and idempotent. Expiry closes the case as
`REJECTED` with the audit reason `expired without verification`; it does not
delete the account.

## Appeals

A rejection or expiry does not delete data. The person can file a new request
through `/delete-account` once ownership can be verified, or reply to the
closure message. Closing a request is not a sanction and carries no penalty.

## What is still owed

The local full-chain probe proves the state machine, the capability gates, the
address-free audit and both retention passes. A hosted end-to-end run with a
controlled account, every storage bucket, the confirmation step and the expiry
pass is still owed; it belongs in staging, never as a destructive test on
production. Track it with the staging and observability work, and do not claim
the hosted run from the probe output.
