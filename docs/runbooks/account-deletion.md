# Account deletion runbook

How a public deletion request is handled, who may handle it, what is kept and
when it is removed. The workflow is in
`supabase/migrations/20261207170000_deletion_request_workflow.sql`, hardened on
10 December by `20261210030000_account_deletion_hardening.sql` and
`20261210040000_deletion_request_retention_atomic.sql`. The engine proofs are
`supabase/tests/verify_20261207170000_deletion_request_workflow.sql` and
`supabase/tests/verify_20261210030000_account_deletion_hardening.sql`.

## Two ways in, one purge

1. **Signed in.** Settings → Account → Delete account calls the
   `delete-account` Edge Function. It resolves the caller's own uid from the
   JWT, removes every owned storage namespace, deletes the profile and then the
   auth user.
2. **Cannot sign in.** The public page `/delete-account` files a request in
   `account_deletion_requests`. A request is not a deletion. A person holding
   the admin-only `data_delete` capability verifies ownership, then either asks
   the requester to sign in and use path 1, or, when they truly cannot sign in,
   runs the `staff-delete-account` Edge Function. That function reuses the same
   reservation and the same sweep as path 1; it is the second way to start the
   purge, not a second purge.

Both paths call `norfold_begin_account_deletion`, so the account gets one
durable reservation, one storage fence and one audit trail. Staff completion is
refused until both the profile row and the Auth identity are gone
(`norfold_staff_finish_deletion_purge` proves absence before it closes the
case).

The storage fence is a trigger on `storage.objects`, and it takes the same
advisory lock that admission takes. The two are therefore serialized: a metadata
write that took the lock first runs to its commit before admission can finish,
and a write that arrives after admission committed sees the fence and is
refused. This is a database-level ordering, not a lock on the bucket: the sweep
then deletes the objects the metadata shows, so the purge does not claim
byte-for-byte storage emptiness. Five distinct buckets are swept, across six key
namespaces (the images bucket holds both the avatar and the legacy image
prefix), and no hosted run proves the bytes are gone for every one of them.
Completion proves the profile row and the Auth identity are gone, not that every
object is. The two-session race test in CI exercises that database boundary for
one bucket; the single-session probe covers six namespaces. Anything left behind
is a residual the report, chat-file and feedback cleanup workers can collect,
not a guarantee this runbook can make.

Two rules keep that second path honest. No caller supplies an account id: the
self-service function reads the uid from its own JWT, and the staff function
takes a request id and lets the database resolve the account from the
request's verified address. And a request is never a reason to delete on an
unverified claim: staff begin refuses a case that is not claimed, not held by
the caller, or not verified.

## Deploying the workers

`delete-account` and `staff-delete-account` can destroy data, so neither rides a
shared deploy. Each ships through the `Backend deploy` workflow as its own
dispatch, with the matching option and nothing else selected:

| Option | Worker |
|---|---|
| `deploy_delete_account: true` + `delete_account_digest` | `delete-account` |
| `deploy_staff_delete_account: true` + `staff_delete_account_digest` | `staff-delete-account` |

1. Review the diff under `supabase/functions/delete-account/` or
   `supabase/functions/staff-delete-account/`.
2. Print the digest the deploy will verify:

   ```bash
   node scripts/delete-account-deployment.mjs --digest delete-account
   node scripts/delete-account-deployment.mjs --digest staff-delete-account
   ```

3. Dispatch `Backend deploy` with that worker selected and paste its digest into
   the matching input.

The step compares the digest with the checked-out source **before** it deploys,
so a stale paste changes nothing. After the deploy it reads the function back
from the Management API and requires `status=ACTIVE`, the gateway JWT check on,
the reviewed entrypoint, an `updated_at` inside the last 15 minutes, and
no-credentials `POST` answering `401`. It prints the digest, version and
`updated_at` as the deployment record.

The readback is tied to the revision this dispatch observed: the script reads the
live revision before the upload and requires a strictly newer one afterwards.
Only a `404` (no function yet) is treated as a first deploy; a function that
exists but reports no positive integer revision is refused before the upload,
because an unreadable baseline would let any later revision pass. A strictly
newer revision proves the revision advanced during this run; it does not by
itself identify which upload produced it. The `backend-deploy` concurrency group
serializes runs of this workflow, not every possible deploy path, so a newer
revision is reported as advancement, not as proof of this bundle.

### Upgrading a database that predates the hardening

`20261210050000` creates a unique partial index on
`account_deletion_requests (purge_account_id)` for open cases. An older database
can hold two open cases bound to the same Auth identity: the earlier admission
function reused a `purge_account_id` already recorded on the case, and an address
that moved to a different Auth account between two admissions produces exactly
that. The index then cannot be created, and because the migration is one
transaction it rolls back whole — nothing is left half-applied, but the push
fails late.

Run this read-only preflight first. Zero rows means the upgrade is clear. The
`backend-deploy` workflow now runs exactly this check
(`scripts/deletion-duplicate-preflight.mjs`) before every lane that pushes
migrations, so a duplicate stops the dispatch before `supabase db push` and
prints the account and case ids.

```sql
select purge_account_id,
       count(*) as open_cases,
       array_agg(id order by requested_at) as case_ids
  from public.account_deletion_requests
 where status = 'IN_PROGRESS'
   and purge_account_id is not null
 group by purge_account_id
having count(*) > 1;
```

Every returned group is two or more open cases bound to the same account. A case
that already carries a `purge_account_id` cannot be re-verified: the verification
RPC refuses it and says to finish or hand off the purge. Reconcile by finishing
the purge on one case; the account is then gone, so the other can be completed as
already deleted or rejected with a note. Only one may stay open. If the right
choice is not clear from the audit trail, leave both open and ask — never delete
a case row to make the index fit; the audit trail is the point. No hosted row has
needed this so far; the preflight exists because the failure would otherwise
surface as a migration error with no explanation.

### Storage policy comments

`20261210050000_account_deletion_hardening_forward.sql` tries to describe the two
`norfold_report_media_*` policies on `storage.objects`. On a database where that
table belongs to `supabase_storage_admin` and the migration role is not a member
— the NOSUPERUSER replay withholds that ownership on purpose — the block raises a
warning and skips instead of failing the migration. A live catalog read on
2026-12-10 at 23:02 Asia/Dhaka showed both comments present, so the hosted
migration role did apply them; that observation is the evidence, not this file,
and neither the runbook nor the migration text can prove the hosted outcome by
itself. The access boundary is written in the migration and in this runbook; it
is not read from the catalog. A skipped comment is not a failed deploy, and
nobody should grant the migration role ownership to make the warning go away.

### Worker and migration order

`20261211000000_deletion_purge_receipt_integrity.sql` adds the sweep receipt and
the service-only count lane. Two forward files carry the same constraint:
`20261211100000_deletion_purge_receipt_integrity_forward.sql` reapplies the
count-lane and receipt fixes to a hosted project that took the earlier text, and
`20261211110000_deletion_request_completion_confidence.sql` carries the staff
completion function with the same confidence handling.

Deploy `staff-delete-account` first, then push the
migration; that is the only supported order. Wait for the worker deploy to report
success before starting the migration push. The workflow refuses to combine the two in one dispatch, and both
dispatches share one concurrency group. GitHub can replace a run that is still
queued when a newer one starts in the same group, so start the second only after
the first reports success.

A worker deployed first answers `503` on `PGRST202` until that migration lands.
Once the begin/finish RPCs from `20261210030000` are live, and for a case that
still has its rows, the refusal comes after admission rather than before it:
`begin` fences the account, drops its roles and capabilities, writes the audit
row and sets `purge_account_id`, and only then asks for the service RPC that is
missing. No Storage object is swept and no profile or auth row is deleted, so the
receipt cannot be wrong, but the case is admitted and paused. Finish it after the
migration is live by retrying the purge; there is no holder-lane fallback,
because a staff session cannot produce a verified count and recording one is the
defect this migration removes. Where `20261210030000` is not live yet, or the
case is already gone (`already_deleted`), a `503` comes before admission
and nothing is touched.

The reverse order is not supported while an older worker is still deployed. That
worker sweeps before it writes anything, so a purge it starts in the gap and
never finishes leaves a zero count and no in-flight marker; after this migration
that row reads as a clean zero and the next sweep settles it as exact. Nothing in
the old code can be changed to close that window, so the deploy order closes it:
replace the worker first, and no purge started after the migration can come from
the old code. Run both dispatches from the same commit, so the reviewed worker
and the schema it depends on are the same revision.

`20261211100000_deletion_purge_receipt_integrity_forward.sql` also marks, once,
every case whose purge had started. Those numbers came through the holder lane
that the forward file stops trusting, and the column default would otherwise
present them as verified. A started purge is marked even when it counts zero: the
previous worker swept before it wrote, so a sweep killed mid-flight left a zero
that looks clean. Every pre-migration case whose purge had started therefore
reads as uncertain, and nothing lowers the marker afterwards. The statement runs
only when the file is applied, so a case that never started a purge is untouched.
`20261211000000` did not run that statement on a project that took its first
text; the forward file is where it happens.

## Daily check

Run as a person holding `data_delete`, through a connection that carries their
`auth.uid()`. Both RPCs re-check the capability, so a bare SQL console or a
service-role connection with no `auth.uid()` is refused even though it can read
the table. The supported ways are an authenticated staff session or the
dashboard SQL editor after setting the claim for this transaction:

```sql
select set_config('request.jwt.claim.sub', '<staff auth user id>', true);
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
   completed before this step. Verification also binds the account the address
   resolves to at that moment. If the address later belongs to a different
   account, the purge refuses with `the verified account no longer matches this
   address; verify the request again`. A stale verification is cleared with
   `select public.norfold_staff_revoke_deletion_verification('<id>');` and step
   2 is run again with fresh evidence. Revocation is refused once a purge is
   admitted. When the address matches no account, the case is left unbound and
   cannot be purged; if an account appears later, revoke and verify again.
3. **Delete.** If the requester can still sign in (a password reset is enough),
   ask them to use Settings → Account → Delete account. If they cannot
   authenticate but ownership was verified, call the `staff-delete-account`
   Edge Function as the case holder. It begins the purge, sweeps the same
   storage namespaces, deletes the profile and the Auth identity, and can be
   retried safely if it stops partway. An account that signed in once but never
   completed a profile has an Auth identity and no profile row; the verified
   request names that identity, so it is purged the same way and needs only the
   identity to be gone. A staff member never purges their own account: admission
   would strip the very capability needed to finish or hand off the case, so the
   call is refused with `a staff member cannot purge their own account; hand the
   case to another holder`. Release the case first, so another holder can claim
   and finish the same purge. If no ownership can be confirmed, reject
   the request instead: a request is never a reason to delete an account on an
   unverified claim. Rejection is only possible before a purge starts. Once
   `norfold_staff_begin_deletion_purge` has admitted the account, the fence and
   the detached privileges cannot be undone, so rejection is refused with
   `account deletion has started; finish or hand off the purge instead of
   rejecting it`. If the holder cannot continue, hand the case over with
   `select public.norfold_staff_release_deletion_request('<id>');`. The case
   stays `IN_PROGRESS`, keeps the account it is purging, and the next holder
   claims it and finishes the same purge.
4. **Close.** When the purge ran through `staff-delete-account`, the function
   records completion itself: `norfold_staff_finish_deletion_purge` refuses to
   close the case until both the profile row and the Auth identity are absent,
   then writes the receipts, minimises the row and audits a fixed code. The
   storage count is the worker's cumulative total. The worker opens a receipt
   before a sweep deletes anything (`purge_sweep_inflight`), settles it with the
   total, and writes that total through the service-only lane
   `norfold_worker_record_purge_progress`. A number a staff session records
   through `norfold_staff_record_purge_progress` is discarded: that lane records
   the stage flags and raises `purge_storage_uncertain`, so it can never create a
   count that reads as verified. The
   marker is sticky and permanent: a lost progress write, a failed sweep, an
   invocation that died mid-sweep, or a later total lower than the stored one
   raises it, and nothing clears it. Read the confidence with
   `select public.norfold_staff_purge_receipt('<id>');`, or take it from the
   finish response and the completion audit row, which now carry
   `storage_uncertain` alongside the number. That read is holder-scoped like the
   purge itself: a staff member who does not hold the case is refused rather
   than shown its account id and removals. A lower total can never shrink the
   count. The profile and Auth flags on the receipt are derived from row absence,
   not from the caller. If a sweep failed after removing objects and that count
   could not be recorded, the response sets `storageCountRecovered` to false; the
   durable receipt, not that report, is the number the case keeps. A lost
   response to the finish is replayed as the same success, with the same
   confidence, from the stored receipts, by both the finish and the begin RPC; it
   does not write a second audit row and is not reported as
   `deletion request is closed`. If the
   requester instead deleted through Settings, close the case by hand once both
   rows are gone:
   `select public.norfold_staff_complete_deletion_request('<id>');`
   The case becomes `COMPLETED` and the address and the requester's typed
   reason are removed immediately. If either row still exists the RPC refuses
   with `account still exists; purge it before completing the request`, so a
   case cannot be closed around a surviving account. This path closes the sweep
   too: it records the stored count with its confidence, clears
   `purge_sweep_inflight` and writes the same `storage_uncertain` value to the
   row and the audit row, so a case with an abandoned sweep cannot reach
   `COMPLETED` looking exact. A case closed by this
   self-service path has no purge account, so a staff finish still refuses it
   with `deletion request is closed` rather than inventing a receipt. A request
   that cannot be verified is closed with
   `norfold_staff_reject_deletion_request('<id>')`.

Any free text passed to completion or rejection is validated for the call
contract and then discarded. The durable `admin_audit_log` row carries a fixed
code (`deletion_request_completed` / `deletion_request_rejected`), never an
address, a reason or an internal note. Every transition writes one
`admin_audit_log` row with the actor, the previous and new state, and no
requester content.

## Retention and expiry

| Record | When it is removed |
|---|---|
| Address and typed reason on a terminal request | Immediately on completion or rejection (minimised in the same transaction) |
| Any closure free text | Not stored: discarded after validation, so nothing outlives the case |
| An open request that is never verified | Expired after 90 days, then minimised |
| A terminal request row | Deleted 365 days after it was resolved |
| Admin audit rows (fixed closure code, states and actor, no address or reason text) | Kept; they are the accountability record |

Two daily pg_cron jobs run this at 03:41 and 03:47 UTC:

| Job | Statement |
|---|---|
| `norfold-expire-deletion-requests` | `select public.norfold_staff_expire_deletion_requests(90)` |
| `norfold-prune-deletion-requests` | `select public.norfold_staff_prune_deletion_requests(365)` |

`20261210040000_deletion_request_retention_atomic.sql` registers both with
`cron.schedule`, which upserts by job name, then reads each registration back
and requires the job id to match. It never unschedules first, so a failure
leaves the running jobs in place and the migration raises instead of committing
a half-registration. If pg_cron is not visible, it raises a warning and leaves
both jobs manual.

A job id is not proof that the promise holds, so registration and execution are
checked against the scheduler's own rows. Run this right after `supabase db
push` and paste the output into the deploy notes:

```bash
node scripts/cron-retention-health.mjs --registration
```

It fails unless both jobs exist with the exact schedule and statement above, in
this database, under the scheduler's role, with `active = true`.

For rollout acceptance, run the same script with `--rollout` and the instant
`supabase db push` **finished** — after the migration committed and the
`--registration` check above passed. Do not use the time the push started: a run
that began while the push was still in flight proves nothing about the new
registration. Record the output next to the push, and copy that finish
timestamp rather than the time you run the check, or nothing can pass until the
next tick:

```bash
# The push finished at this UTC instant (example); paste the real one.
node scripts/cron-retention-health.mjs --rollout --since 2026-12-10T04:00:00Z
```

It repeats the registration check and then requires a succeeded run whose
recorded command matches the registration and whose `start_time` is at or after
`--since`. A missing `start_time` is refused, never replaced by the end time.
This is the step that proves the new registration fired: the 26-hour window
below would accept yesterday's run when today's 03:41/03:47 UTC tick has not
happened yet.

After that first window, the ongoing health signal is:

```bash
node scripts/cron-retention-health.mjs --execution
```

It repeats the registration check, then fails unless each job's latest
completed run in `cron.job_run_details` succeeded within 26 hours. A run still
in progress is ignored, so the check judges the previous result instead of
failing mid-run. Every mode is read-only and uses the ambient
`PGHOST`/`PGUSER`/`PGPASSWORD` connection.

Both are `service_role`-only and idempotent. Expiry closes the case as
`REJECTED` with the audit reason `expired without verification`; it does not
delete the account.

## Appeals

A rejection or expiry does not delete data. The person can file a new request
through `/delete-account` once ownership can be verified, or reply to the
closure message. Closing a request is not a sanction and carries no penalty.

## What is still owed

The local full-chain probes prove the state machine, the capability gates, the
address-free audit, both retention passes, the six-namespace storage fence, the
caller-scoped pending reservation, the staff begin/finish receipts and
absence-gated completion. A hosted end-to-end run with a controlled account,
every storage bucket, the confirmation step and the expiry pass is still owed;
it belongs in staging, never as a destructive test on production. Track it with
the staging and observability work, and do not claim the hosted run from the
probe output.

## What the staff purge receipt does and does not prove

The receipt is a durable record of what the worker itself did, and of how much
confidence to place in it.

- **The count is written only by the lane that swept.** A staff session cannot
  write `purge_storage_removed` at all; a number it sends is discarded and only
  raises `purge_storage_uncertain`. The value that survives is the worker's own
  cumulative total, so it is an attestation of what the worker observed, not an
  independent measurement of the buckets. No decision reads it.
- **A lost count write is durable uncertainty, not a forgotten 502.** If the
  sweep removes objects and the progress write fails, the case is marked
  uncertain and stays that way; a later retry that lists an empty prefix may
  record a lower number, but it can never clear the marker or present the total
  as exact. The same applies to an invocation that died mid-sweep: the open
  in-flight marker makes the receipt a lower bound even before anyone raises the
  sticky flag.
- **The case row is locked, not the sweep.** Begin and finish take the row lock,
  so they cannot interleave. Two sweep invocations can still overlap, because a
  replayed begin admits the same case again for its retry. The exposure is a
  miscount, and a miscount always shows as uncertainty rather than as a smaller
  exact number.
- **An older worker cannot gain the receipt, which is why it is replaced
  first.** It sweeps before it writes, so a purge it leaves unfinished shows
  nothing; the deploy order puts the new worker in place before the migration
  lands, and a purge admitted in that gap is finished by retrying it after the
  migration. History is priced the same way: applying the migration marks every
  case whose purge had started, counted or not, because those numbers came
  through the lane it stops trusting and a sweep killed mid-flight leaves a zero
  that looks clean. Every pre-migration case whose purge had started reads as
  uncertain, and the marker is never cleared.
