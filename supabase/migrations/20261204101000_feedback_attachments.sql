-- Norfold — feedback attachments.
--
-- WHY THIS FILE EXISTS. The feedback channel could only carry the message and
-- four bounded technical scalars. A screenshot or a document is the one thing a
-- reader routinely needs to send with a bug report, and there was nowhere for
-- those bytes to go: no bucket, no metadata, no staff read path.
--
-- WHAT THIS FILE ADDS, in one place:
--   * a DEDICATED PRIVATE bucket `norfold-feedback-attachments`, pinned to the
--     narrow set the feedback channel accepts (JPEG, PNG, WebP, PDF, plain
--     text) and to the same 8 MiB transport cap the app already uses for a
--     prepared upload (`UPLOAD_MAX_BYTES`, mediaPolicy.ts). Five files per
--     submission;
--   * a metadata table `feedback_attachments`, ungranted and RLS-enabled, so
--     no ordinary client can insert, read or delete a row directly;
--   * governed staging: the client uploads to its own `<uid>/<uuid>.<ext>`
--     folder, then calls `norfold_stage_feedback_attachment`, which DERIVES
--     the object key, reads the ACTUAL object metadata (size and MIME) and
--     refuses a fabricated key, a foreign folder or a size/type that does not
--     match the stored object;
--   * a new submit RPC `norfold_submit_feedback_with_attachments` that calls
--     the existing `norfold_submit_feedback` in the SAME transaction, so the
--     closed category, the 1–2000 message bound, the server-assembled
--     technical context and the UTC-day throttle all stay exactly as shipped.
--     The original seven-argument RPC and its grants are not touched, so an
--     older client keeps working;
--   * idempotent retry: a lost response after a successful submit can be
--     retried with the same attachment ids and returns the already-linked
--     feedback id instead of creating a second submission;
--   * staff-only reads through the EXISTING `feedback_read` capability. The
--     bytes are fetched with an authenticated Storage download and saved with
--     attachment semantics; there is no public URL and no inline HTML render.
--     An ordinary reader loses access to the bytes as soon as the attachment
--     is linked to a submission, and can only read/delete a still-staged
--     object (the picker preview and the remove action);
--   * durable, mutually exclusive byte removal: a BEFORE DELETE trigger on the
--     metadata row queues the exact object key, and a claim
--     (`norfold_claim_feedback_cleanup`) atomically stamps `retiring_at` and
--     inserts the queue row under the row lock. A submit that follows refuses a
--     claimed draft; the queue row is the tombstone that blocks re-upload or
--     restaging of the exact key until the worker has removed the bytes and
--     called `norfold_feedback_cleanup_done`. The claim also adopts orphaned
--     uploads: an object that landed before its staging RPC (no metadata row)
--     is found by exact key shape and the same 24-hour grace. Everything is
--     service-role-only. The account-deletion sweep registers the bucket under
--     the caller's own `<uid>/` prefix in the same change.
--
-- DELIBERATELY NOT CHANGED: `public.feedback`, its five-column grant and its
-- `feedback_select_own` policy; `norfold_submit_feedback` and its seven-
-- argument identity; the report-media cleanup queue; any existing cron secret
-- or maintenance workflow. The scheduled invocation is a new, additive worker
-- (`supabase/functions/cleanup-feedback-attachments` + its own workflow); the
-- existing deploy registration files are listed for lead coordination rather
-- than edited here.
--
-- Verification pointer:
--   supabase/tests/verify_20261204101000_feedback_attachments.sql
--   supabase/functions/cleanup-feedback-attachments/index.test.ts
--   supabase/functions/delete-account/index.test.ts (bucket coverage)
--   supabase/tests/delete_account_bucket_coverage.test.mjs

begin;

-- Every function body in this file is plpgsql or a plain SQL body. Turning
-- body validation off keeps the NOSUPERUSER migration-replay gate honest: the
-- guard replays these bytes as a role that does not own storage.objects, and a
-- validated body would fail there for a privilege reason that production
-- (postgres owns storage) never sees.
set local check_function_bodies = off;

-- ---------------------------------------------------------------------------
-- 1. The dedicated private bucket (created in the guarded Storage block, §4).
-- ---------------------------------------------------------------------------
-- `public = false`: no public object URL exists. `file_size_limit` is the
-- app's existing prepared-upload ceiling (8 MiB), and the MIME list is the
-- exact set the service and the form accept, so a file the client promises to
-- send can never be refused by a narrower bucket afterwards.
--
-- The DDL lives with the object policies in §4, after the predicate functions
-- it references, and runs only when the bucket/policy is absent. That makes the
-- whole block a no-op on the NOSUPERUSER replay of an already-migrated database
-- (where the replay role has SELECT on storage but no write/DDL privilege), so
-- the hosted-privilege gate still proves the rest of this file.

-- ---------------------------------------------------------------------------
-- 2. Attachment metadata (never a client grant).
-- ---------------------------------------------------------------------------
-- `feedback_id` is NULL while the file is staged and becomes the submission
-- id when it is consumed. The object key is DERIVED from (user_id, id, mime),
-- and the CHECK enforces that shape at the table boundary too, so a privileged
-- writer cannot point a row at somebody else's object.
create table if not exists public.feedback_attachments (
  id          text primary key,
  feedback_id text references public.feedback(id) on delete cascade,
  user_id     text not null references public.users(id) on delete cascade,
  object_key  text not null unique,
  mime_type   text not null,
  byte_size   integer not null,
  file_name   text not null,
  created_at  timestamptz not null default clock_timestamp(),
  -- Set when the cleanup worker has claimed this draft for byte removal. A
  -- non-null value is a durable tombstone: submit refuses the row, staging
  -- refuses to resurrect it, and the Storage INSERT policy refuses to overwrite
  -- its exact key until the worker has removed the bytes and acknowledged.
  retiring_at       timestamptz,
  cleanup_attempts  integer not null default 0,
  constraint feedback_attachments_mime_check
    check (mime_type in ('image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain')),
  constraint feedback_attachments_size_check
    check (byte_size between 1 and 8388608),
  constraint feedback_attachments_name_check
    check (char_length(btrim(file_name)) between 1 and 120
           and position('/' in file_name) = 0
           and position(chr(92) in file_name) = 0),
  constraint feedback_attachments_key_check
    check (
      object_key = user_id || '/' || id || '.' ||
        case mime_type
          when 'image/jpeg' then 'jpg'
          when 'image/png' then 'png'
          when 'image/webp' then 'webp'
          when 'application/pdf' then 'pdf'
          when 'text/plain' then 'txt'
        end
    ),
  constraint feedback_attachments_retiring_check
    check (retiring_at is null or feedback_id is null)
);

create index if not exists ix_feedback_attachments_feedback
  on public.feedback_attachments (feedback_id);
create index if not exists ix_feedback_attachments_user_created
  on public.feedback_attachments (user_id, created_at);
-- The abandoned-draft claim scans exactly this predicate.
create index if not exists ix_feedback_attachments_claimable
  on public.feedback_attachments (created_at, id)
  where feedback_id is null and retiring_at is null;

alter table public.feedback_attachments enable row level security;

-- No policy is needed because no client role holds any privilege at all:
-- reads go through staff-only definer RPCs, staging through the definer RPCs
-- below, and ordinary Storage access through the narrow object policies.
revoke all on table public.feedback_attachments from public, anon, authenticated;

comment on table public.feedback_attachments is
  $comment$Norfold feedback attachments: the private metadata for one staged or submitted file. No client table grant. A staged row has a NULL feedback_id; the new submit RPC links it in the same transaction as the feedback row. Deleted with the feedback row or the account, which queues the exact Storage key.$comment$;

-- ---------------------------------------------------------------------------
-- 3. Durable byte-removal queue (service-role only).
-- ---------------------------------------------------------------------------
create table if not exists public.feedback_attachment_cleanup_queue (
  id            bigint generated always as identity primary key,
  attachment_id text not null,
  object_key    text not null unique,
  reason        text not null default 'METADATA_DELETE'
                check (reason in ('METADATA_DELETE', 'ABANDONED', 'ORPHAN')),
  queued_at     timestamptz not null default clock_timestamp(),
  not_before    timestamptz not null default clock_timestamp(),
  -- A worker leases a row before touching Storage; a stale lease (crash) is
  -- reclaimable by the next claim, so no key is lost or removed twice.
  leased_at     timestamptz,
  attempts      integer not null default 0
);

alter table public.feedback_attachment_cleanup_queue enable row level security;
revoke all on table public.feedback_attachment_cleanup_queue from public, anon, authenticated;

create index if not exists ix_feedback_attachment_queue_due
  on public.feedback_attachment_cleanup_queue (not_before, object_key);

comment on table public.feedback_attachment_cleanup_queue is
  $comment$Norfold feedback attachment cleanup queue: the exact Storage key of a metadata row that was deleted. A trusted worker removes the bytes through the Storage API and then calls norfold_feedback_cleanup_done. Rows are service-role-only.$comment$;

create or replace function public.norfold_feedback_attachment_queue_deleted()
returns trigger
language plpgsql
security definer
set search_path = public, pg_temp
as $$
begin
  insert into public.feedback_attachment_cleanup_queue (attachment_id, object_key, reason)
  values (old.id, old.object_key, 'METADATA_DELETE')
  on conflict (object_key) do nothing;
  return old;
end;
$$;

revoke all on function public.norfold_feedback_attachment_queue_deleted()
  from public, anon, authenticated, service_role;

drop trigger if exists trg_feedback_attachment_queue_deleted on public.feedback_attachments;
create trigger trg_feedback_attachment_queue_deleted
  before delete on public.feedback_attachments
  for each row execute function public.norfold_feedback_attachment_queue_deleted();

-- The queue row is the durable tombstone. While it exists, the exact key may
-- not be uploaded again: this is what stops a client from overwriting (or
-- "restaging") an object whose bytes are already due for removal, and it holds
-- even after the metadata row itself has been cascaded away.
create or replace function public.norfold_feedback_key_retiring(p_object_key text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.feedback_attachment_cleanup_queue q
     where q.object_key = p_object_key
  );
$$;

revoke all on function public.norfold_feedback_key_retiring(text) from public, anon;
grant execute on function public.norfold_feedback_key_retiring(text) to authenticated;

comment on function public.norfold_feedback_key_retiring(text) is
  $comment$Feedback tombstone predicate: true while the exact Storage key is queued for byte removal. The Storage INSERT policy uses it to refuse an overwrite, and staging refuses to resurrect the key; it turns false only after the worker removes the bytes and calls norfold_feedback_cleanup_done.$comment$;

-- ---------------------------------------------------------------------------
-- 4. Narrow Storage object policies.
-- ---------------------------------------------------------------------------
-- The owner may read a still-staged object (picker preview, upload retry) and
-- remove it while it is a draft. Once linked to a submission, or once cleanup
-- has claimed it for removal, the predicate is false, so the ordinary reader
-- loses both abilities.
create or replace function public.norfold_feedback_object_staged(p_object_key text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
      from public.feedback_attachments a
     where a.object_key = p_object_key
       and a.feedback_id is null
       and a.retiring_at is null
       and a.user_id = auth.uid()::text
  );
$$;

revoke all on function public.norfold_feedback_object_staged(text) from public, anon;
grant execute on function public.norfold_feedback_object_staged(text) to authenticated;

comment on function public.norfold_feedback_object_staged(text) is
  $comment$Feedback Storage predicate: true only for the caller's own still-staged object. Used by the SELECT/DELETE object policies; it returns false once the attachment is linked to a submission.$comment$;

-- Staff read: the EXISTING feedback_read capability is the only authority. The
-- object must be a linked attachment of a live feedback row; a draft belonging
-- to somebody else is never readable. No inline render is implied — the app
-- fetches the object with an authenticated download and saves it.
create or replace function public.norfold_feedback_object_attached(p_object_key text)
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select public.norfold_can('feedback_read')
     and exists (
       select 1
         from public.feedback_attachments a
        where a.object_key = p_object_key
          and a.feedback_id is not null
     );
$$;

revoke all on function public.norfold_feedback_object_attached(text) from public, anon;
grant execute on function public.norfold_feedback_object_attached(text) to authenticated;

comment on function public.norfold_feedback_object_attached(text) is
  $comment$Feedback Storage predicate: true only for a linked feedback attachment and only while the caller holds feedback_read. Reuses the existing capability; a draft is never readable through it.$comment$;

-- Bucket and policies, created once. Every statement is conditional on the
-- object being ABSENT, so re-running on an already-migrated database (the
-- NOSUPERUSER replay, where the role may only SELECT storage) touches nothing.
do $fb_storage$
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    raise notice 'feedback attachments: no storage relation; bucket and policies skipped';
    return;
  end if;

  if not exists (select 1 from storage.buckets where id = 'norfold-feedback-attachments') then
    insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
    values (
      'norfold-feedback-attachments',
      'norfold-feedback-attachments',
      false,
      8388608,
      array['image/jpeg', 'image/png', 'image/webp', 'application/pdf', 'text/plain']
    );
  end if;

  -- INSERT: only an authenticated caller, only this bucket, only its own first
  -- path segment, and only the exact `<uuid>/<uuid>.<ext>` shape this channel
  -- writes. The bucket row enforces MIME and size server-side.
  if not exists (
    select 1 from pg_catalog.pg_policies
     where schemaname = 'storage' and tablename = 'objects'
       and policyname = 'norfold_feedback_attach_insert_own'
  ) then
    execute $fb_pol$create policy norfold_feedback_attach_insert_own
      on storage.objects for insert to authenticated
      with check (
        bucket_id = 'norfold-feedback-attachments'
        and (storage.foldername(name))[1] = (select auth.uid())::text
        and not public.norfold_feedback_key_retiring(name)
        and name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf|txt)$'
      )$fb_pol$;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_policies
     where schemaname = 'storage' and tablename = 'objects'
       and policyname = 'norfold_feedback_attach_select_staged_own'
  ) then
    execute $fb_pol$create policy norfold_feedback_attach_select_staged_own
      on storage.objects for select to authenticated
      using (
        bucket_id = 'norfold-feedback-attachments'
        and public.norfold_feedback_object_staged(name)
      )$fb_pol$;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_policies
     where schemaname = 'storage' and tablename = 'objects'
       and policyname = 'norfold_feedback_attach_delete_staged_own'
  ) then
    execute $fb_pol$create policy norfold_feedback_attach_delete_staged_own
      on storage.objects for delete to authenticated
      using (
        bucket_id = 'norfold-feedback-attachments'
        and public.norfold_feedback_object_staged(name)
      )$fb_pol$;
  end if;

  if not exists (
    select 1 from pg_catalog.pg_policies
     where schemaname = 'storage' and tablename = 'objects'
       and policyname = 'norfold_feedback_attach_select_staff'
  ) then
    execute $fb_pol$create policy norfold_feedback_attach_select_staff
      on storage.objects for select to authenticated
      using (
        bucket_id = 'norfold-feedback-attachments'
        and public.norfold_feedback_object_attached(name)
      )$fb_pol$;
  end if;
end
$fb_storage$;

-- No UPDATE policy: an attachment object is write-once.

-- ---------------------------------------------------------------------------
-- 5. Governed staging: the client proves bytes, never metadata.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_stage_feedback_attachment(
  p_attachment_id text,
  p_mime_type text,
  p_byte_size bigint,
  p_file_name text
)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_id text := btrim(coalesce(p_attachment_id, ''));
  v_mime text := lower(btrim(coalesce(p_mime_type, '')));
  v_name text := btrim(coalesce(p_file_name, ''));
  v_ext text;
  v_key text;
  v_object_size bigint;
  v_object_mime text;
  v_pending integer;
  v_row_feedback text;
  v_row_retiring timestamptz;
  v_row_key text;
  v_row_mime text;
  v_row_size integer;
  v_row_user text;
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if v_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Invalid attachment' using errcode = '22023';
  end if;

  v_ext := case v_mime
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
    when 'image/webp' then 'webp'
    when 'application/pdf' then 'pdf'
    when 'text/plain' then 'txt'
  end;
  if v_ext is null then
    raise exception 'Unsupported attachment type' using errcode = '22023';
  end if;
  if p_byte_size is null or p_byte_size < 1 or p_byte_size > 8388608 then
    raise exception 'Attachment is too large' using errcode = '22023';
  end if;
  if char_length(v_name) not between 1 and 120
     or position('/' in v_name) > 0
     or position(chr(92) in v_name) > 0 then
    raise exception 'Invalid file name' using errcode = '22023';
  end if;

  -- Serialize staging, discard and submit for one account so the five-draft
  -- ceiling cannot be raced and a delete cannot interleave a link. The cleanup
  -- claim holds the row lock instead, which the row lock below observes.
  perform pg_advisory_xact_lock(hashtextextended('feedback-attachments:' || v_uid, 0));

  -- The key is derived, never trusted. A client cannot point the row at
  -- another object, another account's folder or a different file.
  v_key := v_uid || '/' || v_id || '.' || v_ext;

  -- A key already queued for removal is a tombstone: never restage it, even
  -- when the metadata row itself is gone. cleanup_done clears the tombstone
  -- only after the bytes have actually been removed.
  if public.norfold_feedback_key_retiring(v_key) then
    raise exception 'That attachment is being removed' using errcode = '42501';
  end if;

  select (o.metadata ->> 'size')::bigint,
         lower(o.metadata ->> 'mimetype')
    into v_object_size, v_object_mime
    from storage.objects o
   where o.bucket_id = 'norfold-feedback-attachments'
     and o.name = v_key;

  if not found then
    raise exception 'Uploaded attachment was not found' using errcode = '22023';
  end if;
  if v_object_size is distinct from p_byte_size then
    raise exception 'Uploaded attachment size does not match' using errcode = '22023';
  end if;
  if v_object_mime is not null and v_object_mime <> v_mime then
    raise exception 'Uploaded attachment type does not match' using errcode = '22023';
  end if;

  -- Lock the row (if any) so a concurrent cleanup claim cannot turn it
  -- retiring between this check and the idempotent return. An existing row is
  -- only acceptable as a retry of the SAME staged file. A retiring, linked,
  -- foreign or different-key row is refused.
  select a.feedback_id, a.retiring_at, a.object_key, a.mime_type, a.byte_size, a.user_id
    into v_row_feedback, v_row_retiring, v_row_key, v_row_mime, v_row_size, v_row_user
    from public.feedback_attachments a
   where a.id = v_id
     for update;

  if found then
    if v_row_user <> v_uid
       or v_row_feedback is not null
       or v_row_retiring is not null
       or v_row_key <> v_key
       or v_row_mime <> v_mime
       or v_row_size <> p_byte_size::integer then
      raise exception 'That attachment is not available' using errcode = '42501';
    end if;
    return v_id;
  end if;

  select count(*)
    into v_pending
    from public.feedback_attachments a
   where a.user_id = v_uid
     and a.feedback_id is null
     and a.retiring_at is null;
  if v_pending >= 5 then
    raise exception 'You can attach up to 5 files' using errcode = '22023';
  end if;

  insert into public.feedback_attachments (
    id, feedback_id, user_id, object_key, mime_type, byte_size, file_name, created_at
  ) values (
    v_id, null, v_uid, v_key, v_mime, p_byte_size::integer, v_name, clock_timestamp()
  );

  return v_id;
end;
$$;

revoke all on function public.norfold_stage_feedback_attachment(text, text, bigint, text)
  from public, anon;
grant execute on function public.norfold_stage_feedback_attachment(text, text, bigint, text)
  to authenticated;

comment on function public.norfold_stage_feedback_attachment(text, text, bigint, text) is
  $comment$Feedback staging (definer): derives the object key from the caller, the attachment id and the declared MIME, verifies the ACTUAL storage object size and MIME, and records the staged metadata. Refuses a tombstoned key, a fabricated key, a foreign folder, a mismatched object, a claimed-for-removal draft or a sixth outstanding draft; the same staged file may be retried idempotently.$comment$;

-- Discard a draft. The client removes the bytes first through the Storage API
-- (the DELETE policy allows a still-staged object); this row delete is the
-- metadata half and also queues the exact key, so a failed byte removal is
-- retried by the worker instead of orphaning silently.
create or replace function public.norfold_discard_feedback_attachment(p_attachment_id text)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_id text := btrim(coalesce(p_attachment_id, ''));
  v_key text;
  v_feedback_id text;
  v_retiring_at timestamptz;
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if v_id = '' then
    raise exception 'Choose an attachment' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('feedback-attachments:' || v_uid, 0));

  select a.object_key, a.feedback_id, a.retiring_at
    into v_key, v_feedback_id, v_retiring_at
    from public.feedback_attachments a
   where a.id = v_id
     and a.user_id = v_uid
     for update;

  if not found then
    raise exception 'Attachment not found' using errcode = '42501';
  end if;
  if v_feedback_id is not null then
    raise exception 'A submitted attachment cannot be removed' using errcode = '42501';
  end if;

  -- The cleanup worker already claimed this draft: leave the row and its queue
  -- entry to that transition. Returning the key is the client's signal that the
  -- bytes are accounted for, and a concurrent submit is already refused.
  if v_retiring_at is not null then
    return v_key;
  end if;

  delete from public.feedback_attachments
   where id = v_id
     and user_id = v_uid
     and feedback_id is null
     and retiring_at is null;

  return v_key;
end;
$$;

revoke all on function public.norfold_discard_feedback_attachment(text) from public, anon;
grant execute on function public.norfold_discard_feedback_attachment(text) to authenticated;

comment on function public.norfold_discard_feedback_attachment(text) is
  $comment$Feedback draft discard (definer): deletes only the caller's own still-staged metadata row and returns its exact object key. A linked attachment is refused with 42501; a row already claimed by cleanup is left to that worker. The row-delete trigger queues the key, so a failed client byte removal stays a retryable queue entry, not an orphan.$comment$;

-- ---------------------------------------------------------------------------
-- 6. The attachment-aware submit RPC — reuses the shipped submit.
-- ---------------------------------------------------------------------------
-- The original seven-argument `norfold_submit_feedback` is NOT replaced or
-- recreated. This function calls it inside the same transaction, so every
-- shipped validation, the UTC-day throttle and the server-assembled technical
-- context remain the single implementation. Zero attachments is the legacy
-- path with a new name.
create or replace function public.norfold_submit_feedback_with_attachments(
  p_category text,
  p_message text,
  p_include_technical_info boolean,
  p_app_version text default null,
  p_platform text default null,
  p_screen text default null,
  p_device_class text default null,
  p_attachments text[] default null
)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_ids text[] := coalesce(p_attachments, array[]::text[]);
  v_count integer;
  v_id text;
  v_attachment record;
  v_linked text;
  v_staged integer := 0;
  v_key text;
  v_mime text;
  v_bytes integer;
  v_object_size bigint;
  v_object_mime text;
  v_feedback_id text;
  v_linked_count integer;
  v_row_retiring timestamptz;
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;

  v_count := coalesce(array_length(v_ids, 1), 0);
  if v_count > 5 then
    raise exception 'You can attach up to 5 files' using errcode = '22023';
  end if;
  if array_position(v_ids, null) is not null then
    raise exception 'Invalid attachment' using errcode = '22023';
  end if;
  if v_count <> (select count(distinct x) from unnest(v_ids) as x) then
    raise exception 'Duplicate attachment' using errcode = '22023';
  end if;

  perform pg_advisory_xact_lock(hashtextextended('feedback-attachments:' || v_uid, 0));

  -- Inspect every named attachment under a row lock, in id order (the cleanup
  -- claim also locks in id order, so the two transitions cannot deadlock).
  -- All-or-nothing: a mix of already-linked and still-staged ids is a client
  -- bug, not a partial send, and a row the cleanup worker has claimed for byte
  -- removal is never linked.
  for v_id in select x from unnest(v_ids) as x order by x loop
    select a.feedback_id, a.object_key, a.mime_type, a.byte_size, a.retiring_at
      into v_attachment
      from public.feedback_attachments a
     where a.id = v_id
       and a.user_id = v_uid
       for update;
    if not found then
      raise exception 'Attachment not found' using errcode = '42501';
    end if;
    if v_attachment.retiring_at is not null then
      raise exception 'That attachment is being removed' using errcode = '42501';
    end if;
    if v_attachment.feedback_id is not null then
      if v_linked is null then
        v_linked := v_attachment.feedback_id;
      elsif v_linked <> v_attachment.feedback_id then
        raise exception 'Attachments belong to different submissions' using errcode = '42501';
      end if;
    else
      v_staged := v_staged + 1;
    end if;
  end loop;

  -- A complete retry after a lost response: every id is already linked to the
  -- same submission, which is the caller's. Return it instead of inserting a
  -- second feedback row (and instead of spending the daily throttle twice).
  if v_linked is not null then
    if v_staged > 0 then
      raise exception 'Some attachments were already sent' using errcode = '42501';
    end if;
    if not exists (
      select 1 from public.feedback f
       where f.id = v_linked and f.user_id = v_uid
    ) then
      raise exception 'Attachment not found' using errcode = '42501';
    end if;
    return v_linked;
  end if;

  -- Re-verify the ACTUAL object metadata at submission time, not only at
  -- staging time: the bytes could have been replaced between the two calls.
  -- The rows stay locked from the loop above, so a cleanup claim cannot slip in
  -- between this check and the link.
  for v_id in select x from unnest(v_ids) as x order by x loop
    select a.object_key, a.mime_type, a.byte_size, a.retiring_at
      into v_key, v_mime, v_bytes, v_row_retiring
      from public.feedback_attachments a
     where a.id = v_id
       and a.user_id = v_uid;

    if v_row_retiring is not null then
      raise exception 'That attachment is being removed' using errcode = '42501';
    end if;

    select (o.metadata ->> 'size')::bigint, lower(o.metadata ->> 'mimetype')
      into v_object_size, v_object_mime
      from storage.objects o
     where o.bucket_id = 'norfold-feedback-attachments'
       and o.name = v_key;
    if not found then
      raise exception 'Uploaded attachment was not found' using errcode = '22023';
    end if;
    if v_object_size is distinct from v_bytes::bigint then
      raise exception 'Uploaded attachment size does not match' using errcode = '22023';
    end if;
    if v_object_mime is not null and v_object_mime <> v_mime then
      raise exception 'Uploaded attachment type does not match' using errcode = '22023';
    end if;
  end loop;

  -- The shipped writer owns category, message, scalars, throttle and context.
  v_feedback_id := public.norfold_submit_feedback(
    p_category,
    p_message,
    p_include_technical_info,
    p_app_version,
    p_platform,
    p_screen,
    p_device_class
  );

  update public.feedback_attachments a
     set feedback_id = v_feedback_id
   where a.id = any(v_ids)
     and a.user_id = v_uid
     and a.feedback_id is null
     and a.retiring_at is null;
  get diagnostics v_linked_count = row_count;

  -- One transaction: if any link failed (including because cleanup claimed the
  -- row first), the whole submit rolls back rather than leaving a half-attached
  -- or byte-less submission.
  if v_linked_count <> v_count then
    raise exception 'Attachments could not be linked' using errcode = '42501';
  end if;

  return v_feedback_id;
end;
$$;

revoke all on function public.norfold_submit_feedback_with_attachments(
  text, text, boolean, text, text, text, text, text[]
) from public, anon;
grant execute on function public.norfold_submit_feedback_with_attachments(
  text, text, boolean, text, text, text, text, text[]
) to authenticated;

comment on function public.norfold_submit_feedback_with_attachments(
  text, text, boolean, text, text, text, text, text[]
) is
  $comment$Feedback writer with attachments (definer): validates and links 0–5 staged attachment ids and calls the SHIPPED norfold_submit_feedback in one transaction, so the category vocabulary, message bound, UTC-day throttle and server-assembled technical context are unchanged. Re-verifies the actual Storage object size/MIME. An all-linked retry returns the existing feedback id; a mixed or foreign set is refused with 42501.$comment$;

-- ---------------------------------------------------------------------------
-- 7. Staff-only attachment list (existing feedback_read capability).
-- ---------------------------------------------------------------------------
create or replace function public.norfold_staff_feedback_attachments(p_feedback_id text)
returns jsonb
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_id text := btrim(coalesce(p_feedback_id, ''));
  v_result jsonb;
begin
  if not public.norfold_can('feedback_read') then
    raise exception 'You may not review feedback' using errcode = '42501';
  end if;
  if v_id = '' then
    raise exception 'Choose feedback to review' using errcode = '22023';
  end if;
  if not exists (select 1 from public.feedback f where f.id = v_id) then
    raise exception 'Feedback unavailable' using errcode = 'P0002';
  end if;

  select coalesce(
    jsonb_agg(
      jsonb_build_object(
        'id', a.id,
        'file_name', a.file_name,
        'mime_type', a.mime_type,
        'byte_size', a.byte_size,
        'storage_path', a.object_key,
        'created_at', to_char(a.created_at at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      )
      order by a.created_at asc, a.id asc
    ),
    '[]'::jsonb
  )
  into v_result
  from public.feedback_attachments a
  where a.feedback_id = v_id;

  return v_result;
end;
$$;

revoke all on function public.norfold_staff_feedback_attachments(text) from public, anon;
grant execute on function public.norfold_staff_feedback_attachments(text) to authenticated;

comment on function public.norfold_staff_feedback_attachments(text) is
  $comment$Feedback attachments (definer, feedback_read only): the bounded metadata of every file linked to one feedback row, including the exact Storage key the authenticated download needs. An ordinary account gets 42501; a draft is never listed.$comment$;

-- ---------------------------------------------------------------------------
-- 8. Service-role cleanup for deleted metadata and abandoned drafts.
-- ---------------------------------------------------------------------------
-- The worker removes the bytes through the Storage API and then calls
-- `norfold_feedback_cleanup_done`. A stale draft is a candidate after 24
-- hours; a linked attachment is NEVER a candidate, so removing a submission's
-- bytes happens only through the metadata-delete queue (feedback/account
-- deletion), not through this orphan sweep.
-- A claim is a durable transition, not a read: it locks the exact row, stamps
-- `retiring_at`, and inserts the queue row (the tombstone) in one transaction.
-- A submit that follows sees `retiring_at` and refuses; a submit that already
-- linked the row makes it ineligible here. The queue row survives even after
-- the metadata row is cascaded away, so the key cannot be re-uploaded while the
-- bytes are pending removal.
create or replace function public.norfold_claim_feedback_cleanup(p_limit integer default 100)
returns table (attachment_id text, object_key text, reason text)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_cap integer := greatest(0, least(coalesce(p_limit, 100), 100));
  v_remaining integer := 0;
  v_ids text[];
  v_keys text[];
  v_reasons text[];
  v_count integer;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Feedback cleanup requires READ COMMITTED' using errcode = '25001';
  end if;
  if v_cap = 0 then
    return;
  end if;

  -- A) Abandoned drafts (never linked, older than the 24h grace). The update
  -- holds each row lock and stamps the tombstone in the same statement, so a
  -- concurrent submit either linked the row first (then it is excluded here) or
  -- observes `retiring_at` and refuses.
  with picked as (
    select a.id
      from public.feedback_attachments a
     where a.feedback_id is null
       and a.retiring_at is null
       and a.created_at <= clock_timestamp() - interval '24 hours'
     order by a.id
     limit v_cap
     for update skip locked
  ), marked as (
    update public.feedback_attachments a
       set retiring_at = clock_timestamp(),
           cleanup_attempts = a.cleanup_attempts + 1
      from picked p
     where a.id = p.id
    returning a.id, a.object_key
  )
  select coalesce(array_agg(m.id order by m.id), array[]::text[]),
         coalesce(array_agg(m.object_key order by m.id), array[]::text[])
    into v_ids, v_keys
    from marked m;

  v_count := coalesce(array_length(v_ids, 1), 0);
  if v_count > 0 then
    insert into public.feedback_attachment_cleanup_queue
      (attachment_id, object_key, reason, not_before, leased_at, attempts)
    select u.id, u.key, 'ABANDONED', clock_timestamp(), clock_timestamp(), 1
      from unnest(v_ids, v_keys) as u(id, key)
    on conflict (object_key) do update
      set leased_at = clock_timestamp(),
          attempts = feedback_attachment_cleanup_queue.attempts + 1;
    return query
      select u.id, u.key, 'ABANDONED'::text
        from unnest(v_ids, v_keys) as u(id, key);
  end if;

  v_remaining := v_cap - v_count;
  if v_remaining <= 0 then
    return;
  end if;

  -- B) Keys already queued (a metadata-delete cascade, an earlier abandoned
  -- claim, or an orphan from C). Lease a bounded batch; a stale lease is
  -- reclaimable after 15 minutes so a crash never strands a key.
  with due as (
    select q.id
      from public.feedback_attachment_cleanup_queue q
     where q.not_before <= clock_timestamp()
       and (q.leased_at is null
            or q.leased_at <= clock_timestamp() - interval '15 minutes')
     order by q.object_key
     limit v_remaining
     for update skip locked
  ), leased as (
    update public.feedback_attachment_cleanup_queue q
       set leased_at = clock_timestamp(),
           attempts = q.attempts + 1
      from due
     where q.id = due.id
    returning q.attachment_id, q.object_key, q.reason
  )
  select coalesce(array_agg(l.attachment_id order by l.object_key), array[]::text[]),
         coalesce(array_agg(l.object_key order by l.object_key), array[]::text[]),
         coalesce(array_agg(l.reason order by l.object_key), array[]::text[])
    into v_ids, v_keys, v_reasons
    from leased l;

  v_count := coalesce(array_length(v_ids, 1), 0);
  if v_count > 0 then
    return query
      select u.id, u.key, u.reason
        from unnest(v_ids, v_keys, v_reasons) as u(id, key, reason);
  end if;

  v_remaining := v_remaining - v_count;
  if v_remaining <= 0 then
    return;
  end if;

  -- C) Orphaned uploads: the bytes landed but the staging RPC never recorded a
  -- row (upload succeeded, then the client or session died before the RPC).
  -- Only the exact key shape this channel writes, older than the same 24h
  -- grace, and not already known. The queue insert is the idempotent claim.
  with due as (
    select o.name as object_key
      from storage.objects o
     where o.bucket_id = 'norfold-feedback-attachments'
       and o.created_at <= clock_timestamp() - interval '24 hours'
       and o.name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf|txt)$'
       and not exists (
         select 1 from public.feedback_attachments a where a.object_key = o.name
       )
       and not exists (
         select 1 from public.feedback_attachment_cleanup_queue q where q.object_key = o.name
       )
     order by o.name
     limit v_remaining
  ), queued as (
    insert into public.feedback_attachment_cleanup_queue
      (attachment_id, object_key, reason, not_before, leased_at, attempts)
    select regexp_replace(split_part(d.object_key, '/', 2), '\.[a-z]+$', ''),
           d.object_key, 'ORPHAN', clock_timestamp(), clock_timestamp(), 1
      from due d
    on conflict (object_key) do nothing
    returning attachment_id, object_key, reason
  )
  select coalesce(array_agg(q.attachment_id order by q.object_key), array[]::text[]),
         coalesce(array_agg(q.object_key order by q.object_key), array[]::text[]),
         coalesce(array_agg(q.reason order by q.object_key), array[]::text[])
    into v_ids, v_keys, v_reasons
    from queued q;

  if coalesce(array_length(v_ids, 1), 0) > 0 then
    return query
      select u.id, u.key, u.reason
        from unnest(v_ids, v_keys, v_reasons) as u(id, key, reason);
  end if;
end;
$$;

revoke all on function public.norfold_claim_feedback_cleanup(integer)
  from public, anon, authenticated;
grant execute on function public.norfold_claim_feedback_cleanup(integer) to service_role;

comment on function public.norfold_claim_feedback_cleanup(integer) is
  $comment$Feedback cleanup claim (service-role only): atomically tombstones abandoned drafts (retiring_at plus a queue row under the row lock), leases already-queued keys, and adopts orphaned uploads that never got a metadata row. A linked attachment is never claimed. READ COMMITTED only; the worker removes bytes through the Storage API, then calls norfold_feedback_cleanup_done.$comment$;

create or replace function public.norfold_feedback_cleanup_done(
  p_attachment_id text,
  p_object_key text
)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Feedback cleanup requires READ COMMITTED' using errcode = '25001';
  end if;

  -- Only a draft the claim stamped for removal can lose its metadata here. A
  -- linked attachment's row disappears solely through feedback/account
  -- deletion, which is what put its exact key on the queue in the first place.
  delete from public.feedback_attachments a
   where a.id = p_attachment_id
     and a.object_key = p_object_key
     and a.feedback_id is null
     and a.retiring_at is not null;

  delete from public.feedback_attachment_cleanup_queue q
   where q.attachment_id = p_attachment_id
     and q.object_key = p_object_key;
end;
$$;

revoke all on function public.norfold_feedback_cleanup_done(text, text)
  from public, anon, authenticated;
grant execute on function public.norfold_feedback_cleanup_done(text, text) to service_role;

comment on function public.norfold_feedback_cleanup_done(text, text) is
  $comment$Feedback cleanup acknowledgement (service-role only): removes the exact queued tombstone and, only for a draft the claim stamped retiring, its metadata row. It never deletes a linked attachment row, an unclaimed draft or another object key.$comment$;

commit;
