-- Feedback attachment contracts: staging verification, atomic linkage, the
-- legacy submit staying intact, ordinary-vs-staff authority, the claim/submit
-- exclusion, tombstoned keys, orphan recovery, FK denial and retry. Local
-- synthetic SQL only, NOT hosted Storage/JWT acceptance: the disposable chain
-- harness stubs storage.objects. Begins and rolls back, so no fixture survives.
begin;

create function pg_temp.fb_attach_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'FEEDBACK ATTACHMENTS FAILED: %', label;
  end if;
end $$;

-- The probe switches to `authenticated` to exercise the RPCs, and that role
-- holds NO privilege on the metadata table by design. These definer helpers let
-- the probe assert on the table without granting the ordinary role anything.
create function pg_temp.fb_staged_count(p_uid text) returns integer
language sql
security definer
set search_path = public, pg_temp
as $$
  select count(*)::integer
    from public.feedback_attachments
   where user_id = p_uid
     and feedback_id is null;
$$;

create function pg_temp.fb_linked_count(p_feedback_id text) returns integer
language sql
security definer
set search_path = public, pg_temp
as $$
  select count(*)::integer
    from public.feedback_attachments
   where feedback_id = p_feedback_id;
$$;

create function pg_temp.fb_retiring_at(p_id text) returns timestamptz
language sql
security definer
set search_path = public, pg_temp
as $$
  select retiring_at from public.feedback_attachments where id = p_id;
$$;

create function pg_temp.fb_queue_count(p_key text) returns integer
language sql
security definer
set search_path = public, pg_temp
as $$
  select count(*)::integer
    from public.feedback_attachment_cleanup_queue
   where object_key = p_key;
$$;

create function pg_temp.fb_object_key(p_id text) returns text
language sql
security definer
set search_path = public, pg_temp
as $$
  select object_key from public.feedback_attachments where id = p_id;
$$;

-- `authenticated` executes these helpers while the probe is switched to that
-- role. Explicit EXECUTE mirrors the repo's other client-role probes and keeps
-- the assertions working even where a default function ACL is narrower.
grant execute on function
  pg_temp.fb_attach_assert(boolean, text),
  pg_temp.fb_staged_count(text),
  pg_temp.fb_linked_count(text),
  pg_temp.fb_retiring_at(text),
  pg_temp.fb_queue_count(text),
  pg_temp.fb_object_key(text)
  to authenticated;

-- Two synthetic accounts: the ordinary sender and a feedback reviewer.
insert into public.users(id, username, email, phone, email_verified, created_at, updated_at)
values
 ('00000000-0000-4000-9800-000000000001','fbattach_one','fbattach_one@example.invalid','+8801980000001',1,'2026-12-04T00:00:00Z','2026-12-04T00:00:00Z'),
 ('00000000-0000-4000-9800-000000000002','fbattach_two','fbattach_two@example.invalid','+8801980000002',1,'2026-12-04T00:00:00Z','2026-12-04T00:00:00Z');
insert into public.user_roles(user_id, role, granted_at)
values ('00000000-0000-4000-9800-000000000002','MODERATOR','2026-12-04T00:00:00Z');
insert into public.user_role_capabilities(user_id, capability, granted_at)
values ('00000000-0000-4000-9800-000000000002','feedback_read','2026-12-04T00:00:00Z');

-- The bucket exists from the migration; the objects model what the client
-- uploaded to its own `<uid>/<uuid>.<ext>` paths.
insert into storage.objects (bucket_id, name, owner, owner_id, metadata, created_at) values
 ('norfold-feedback-attachments',
  '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg',
  '00000000-0000-4000-9800-000000000001','00000000-0000-4000-9800-000000000001',
  '{"size": 1234, "mimetype": "image/jpeg"}', now()),
 ('norfold-feedback-attachments',
  '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000002.pdf',
  '00000000-0000-4000-9800-000000000001','00000000-0000-4000-9800-000000000001',
  '{"size": 4321, "mimetype": "application/pdf"}', now()),
 ('norfold-feedback-attachments',
  '00000000-0000-4000-9800-000000000001/cccccccc-0000-4000-8000-000000000003.jpg',
  '00000000-0000-4000-9800-000000000001','00000000-0000-4000-9800-000000000001',
  '{"size": 10, "mimetype": "image/jpeg"}', now()),
 ('norfold-feedback-attachments',
  '00000000-0000-4000-9800-000000000001/dddddddd-0000-4000-8000-000000000004.jpg',
  '00000000-0000-4000-9800-000000000001','00000000-0000-4000-9800-000000000001',
  '{"size": 55, "mimetype": "image/jpeg"}', now()),
 ('norfold-feedback-attachments',
  '00000000-0000-4000-9800-000000000001/ffffffff-0000-4000-8000-000000000006.jpg',
  '00000000-0000-4000-9800-000000000001','00000000-0000-4000-9800-000000000001',
  '{"size": 66, "mimetype": "image/jpeg"}', now());

-- Authority: no ordinary role may read the metadata, sweep the queue, or call
-- either worker RPC; the bucket is private.
do $$
begin
  perform pg_temp.fb_attach_assert(
    not has_function_privilege('authenticated','public.norfold_claim_feedback_cleanup(integer)','EXECUTE'),
    'authenticated cannot claim cleanup');
  perform pg_temp.fb_attach_assert(
    not has_function_privilege('anon','public.norfold_claim_feedback_cleanup(integer)','EXECUTE'),
    'anon cannot claim cleanup');
  perform pg_temp.fb_attach_assert(
    not has_function_privilege('authenticated','public.norfold_feedback_cleanup_done(text,text)','EXECUTE'),
    'authenticated cannot acknowledge cleanup');
  perform pg_temp.fb_attach_assert(
    not has_table_privilege('authenticated','public.feedback_attachments','SELECT'),
    'authenticated holds no metadata read');
  perform pg_temp.fb_attach_assert(
    not has_table_privilege('authenticated','public.feedback_attachment_cleanup_queue','SELECT'),
    'authenticated holds no queue read');
  perform pg_temp.fb_attach_assert(
    not exists (select 1 from storage.buckets where id = 'norfold-feedback-attachments' and public),
    'the feedback bucket is private');
end $$;

-- FK denial: a metadata row cannot point at a feedback id that does not exist.
do $$
begin
  begin
    insert into public.feedback_attachments
      (id, feedback_id, user_id, object_key, mime_type, byte_size, file_name)
    values
      ('eeeeeeee-0000-4000-8000-000000000005','00000000-0000-4000-9800-0000000000ff',
       '00000000-0000-4000-9800-000000000001',
       '00000000-0000-4000-9800-000000000001/eeeeeeee-0000-4000-8000-000000000005.jpg',
       'image/jpeg', 10, 'orphan.jpg');
    raise exception 'a foreign feedback_id was accepted';
  exception when foreign_key_violation then null;
  end;
end $$;

-- An abandoned draft: staged (NULL feedback_id) more than 24 hours ago.
insert into public.feedback_attachments
  (id, feedback_id, user_id, object_key, mime_type, byte_size, file_name, created_at)
values
  ('dddddddd-0000-4000-8000-000000000004', null,
   '00000000-0000-4000-9800-000000000001',
   '00000000-0000-4000-9800-000000000001/dddddddd-0000-4000-8000-000000000004.jpg',
   'image/jpeg', 55, 'abandoned.jpg', now() - interval '2 days');

-- ---------------------------------------------------------------------------
-- The ordinary sender.
-- ---------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-9800-000000000001',true);

-- Staging verifies the ACTUAL object size and MIME, and derives the key.
do $$
begin
  perform public.norfold_stage_feedback_attachment(
    'aaaaaaaa-0000-4000-8000-000000000001','image/jpeg',1234,'screenshot.jpg');
  perform public.norfold_stage_feedback_attachment(
    'aaaaaaaa-0000-4000-8000-000000000002','application/pdf',4321,'notes.pdf');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_staged_count('00000000-0000-4000-9800-000000000001') = 3,
    'three staged ids (two new plus the abandoned draft)');
  -- The stored key is the derived one, not a client-supplied path.
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_object_key('aaaaaaaa-0000-4000-8000-000000000001')
      = '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg',
    'the staged key is derived from uid/id/mime');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_object_key('aaaaaaaa-0000-4000-8000-000000000002')
      = '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000002.pdf',
    'the PDF extension matches the declared MIME');
end $$;

-- A missing object is refused, not recorded.
do $$
begin
  begin
    perform public.norfold_stage_feedback_attachment(
      '99999999-0000-4000-8000-000000000099','image/jpeg',1234,'missing.jpg');
    raise exception 'a missing object was staged';
  exception when sqlstate '22023' then null;
  end;
end $$;

-- A declared size that disagrees with the stored object is refused.
do $$
begin
  begin
    perform public.norfold_stage_feedback_attachment(
      'cccccccc-0000-4000-8000-000000000003','image/jpeg',20,'wrong-size.jpg');
    raise exception 'a size mismatch was staged';
  exception when sqlstate '22023' then null;
  end;
end $$;

-- A type outside the narrow channel vocabulary is refused before any lookup.
do $$
begin
  begin
    perform public.norfold_stage_feedback_attachment(
      'aaaaaaaa-0000-4000-8000-000000000001','image/gif',1234,'anim.gif');
    raise exception 'an unsupported type was staged';
  exception when sqlstate '22023' then null;
  end;
end $$;

-- The legacy seven-argument submit still works and creates no attachments.
do $$
declare
  v_id text;
begin
  v_id := public.norfold_submit_feedback('SUGGESTION','Legacy feedback without files', false);
  perform pg_temp.fb_attach_assert(v_id is not null, 'legacy submit returns an id');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_linked_count(v_id) = 0,
    'legacy submit links no attachments');
end $$;

-- The attachment-aware submit links the freshly staged ids to one row.
do $$
declare
  v_id text;
begin
  v_id := public.norfold_submit_feedback_with_attachments(
    'BUG','Synthetic feedback with two files', false, null, null, 'feedback', 'phone',
    array['aaaaaaaa-0000-4000-8000-000000000001','aaaaaaaa-0000-4000-8000-000000000002']);
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_linked_count(v_id) = 2,
    'both attachments linked in one transaction');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_staged_count('00000000-0000-4000-9800-000000000001') = 1,
    'the abandoned draft stayed unlinked');
  perform set_config('fb_probe.feedback_id', v_id, true);
end $$;

-- A retry after a lost response returns the SAME row; it does not submit twice.
do $$
declare
  v_first text := current_setting('fb_probe.feedback_id');
  v_second text;
begin
  v_second := public.norfold_submit_feedback_with_attachments(
    'BUG','Synthetic feedback with two files', false, null, null, 'feedback', 'phone',
    array['aaaaaaaa-0000-4000-8000-000000000001','aaaaaaaa-0000-4000-8000-000000000002']);
  perform pg_temp.fb_attach_assert(v_second = v_first, 'a linked retry is idempotent');
end $$;

-- The ordinary sender cannot use the staff reader.
do $$
begin
  begin
    perform public.norfold_staff_feedback_attachments(current_setting('fb_probe.feedback_id'));
    raise exception 'an ordinary account listed feedback attachments';
  exception when sqlstate '42501' then null;
  end;
end $$;

-- Discard a fresh draft: the metadata row goes, the exact key is queued for the
-- worker, and the staged count drops. This also exercises the discard body,
-- which no other path reaches.
do $$
declare
  v_key text;
begin
  perform public.norfold_stage_feedback_attachment(
    'ffffffff-0000-4000-8000-000000000006','image/jpeg',66,'discard.jpg');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_staged_count('00000000-0000-4000-9800-000000000001') = 2,
    'the discard draft is staged');
  v_key := public.norfold_discard_feedback_attachment('ffffffff-0000-4000-8000-000000000006');
  perform pg_temp.fb_attach_assert(
    v_key = '00000000-0000-4000-9800-000000000001/ffffffff-0000-4000-8000-000000000006.jpg',
    'discard returns the exact key');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_staged_count('00000000-0000-4000-9800-000000000001') = 1,
    'discard removes the metadata row');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_queue_count(v_key) = 1,
    'discard queues the exact key for byte removal');
end $$;

-- ---------------------------------------------------------------------------
-- Claim/submit exclusion and the tombstone (database owner).
-- ---------------------------------------------------------------------------
reset role;

-- The discarded draft's tombstone is acknowledged exactly like a worker would,
-- and the worker's Storage removal is modelled by dropping the object row. The
-- probe performs the same byte removal after every acknowledgement below.
do $$
begin
  perform public.norfold_feedback_cleanup_done(
    'ffffffff-0000-4000-8000-000000000006',
    '00000000-0000-4000-9800-000000000001/ffffffff-0000-4000-8000-000000000006.jpg');
  delete from storage.objects
   where bucket_id = 'norfold-feedback-attachments'
     and name = '00000000-0000-4000-9800-000000000001/ffffffff-0000-4000-8000-000000000006.jpg';
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_queue_count('00000000-0000-4000-9800-000000000001/ffffffff-0000-4000-8000-000000000006.jpg') = 0,
    'discarded draft tombstone cleared after ack');
end $$;

-- A stale draft that no request has linked yet. Inserting it here, after the
-- ordinary sender staged its files, keeps the staged counts above simple.
insert into storage.objects (bucket_id, name, owner, owner_id, metadata, created_at) values
 ('norfold-feedback-attachments',
  '00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg',
  '00000000-0000-4000-9800-000000000001','00000000-0000-4000-9800-000000000001',
  '{"size": 777, "mimetype": "image/jpeg"}', now());
insert into public.feedback_attachments
  (id, feedback_id, user_id, object_key, mime_type, byte_size, file_name, created_at)
values
  ('bbbbbbbb-0000-4000-8000-000000000005', null,
   '00000000-0000-4000-9800-000000000001',
   '00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg',
   'image/jpeg', 777, 'stale.jpg', now() - interval '2 days');

do $$
declare
  v_claimed integer;
begin
  select count(*) into v_claimed
    from public.norfold_claim_feedback_cleanup(100) c
   where c.attachment_id in (
     'bbbbbbbb-0000-4000-8000-000000000005',
     'dddddddd-0000-4000-8000-000000000004');
  perform pg_temp.fb_attach_assert(v_claimed = 2, 'the claim returns both stale drafts');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_retiring_at('bbbbbbbb-0000-4000-8000-000000000005') is not null,
    'the claim stamps retiring_at in the same transition');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_queue_count('00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg') = 1,
    'the claim inserts the exact-key tombstone');
end $$;

set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-9800-000000000001',true);

-- A claimed draft can never be linked, even though its row and bytes still
-- exist. The submit is all-or-nothing, so the whole call is refused.
do $$
begin
  begin
    perform public.norfold_submit_feedback_with_attachments(
      'BUG','Race the cleanup claim', false, null, null, 'feedback', 'phone',
      array['bbbbbbbb-0000-4000-8000-000000000005']);
    raise exception 'a retiring attachment was submitted';
  exception when sqlstate '42501' then null;
  end;
end $$;

-- The tombstone also refuses a restage/overwrite of the exact key.
do $$
begin
  begin
    perform public.norfold_stage_feedback_attachment(
      'bbbbbbbb-0000-4000-8000-000000000005','image/jpeg',777,'stale.jpg');
    raise exception 'a tombstoned key was restaged';
  exception when sqlstate '42501' then null;
  end;
  perform pg_temp.fb_attach_assert(
    public.norfold_feedback_key_retiring(
      '00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg'),
    'the tombstone predicate is visible to the ordinary role');
end $$;

-- And the Storage INSERT policy refuses the same key even when a client skips
-- the staging RPC. The hosted platform grants `authenticated` USAGE on storage
-- and INSERT on objects; mirror both so a missing grant cannot be mistaken for
-- the policy working, then prove RLS itself refuses the tombstoned key.
reset role;
grant usage on schema storage to authenticated;
grant insert on storage.objects to authenticated;
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-9800-000000000001',true);
do $$
begin
  -- Prove the mirrored platform grant actually reached the role, so the refusal
  -- below is RLS and not a missing table privilege.
  perform pg_temp.fb_attach_assert(
    has_table_privilege('authenticated','storage.objects','INSERT'),
    'the storage INSERT grant reached authenticated');
  begin
    insert into storage.objects (bucket_id, name, owner, owner_id, metadata)
    values (
      'norfold-feedback-attachments',
      '00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg',
      '00000000-0000-4000-9800-000000000001',
      '00000000-0000-4000-9800-000000000001',
      '{"size": 777, "mimetype": "image/jpeg"}');
    raise exception 'a tombstoned key was re-uploaded through Storage';
  exception when sqlstate '42501' then null;
  end;
end $$;

reset role;

-- Acknowledging both claims removes the metadata and the tombstone, and the
-- worker's byte removal drops both objects.
do $$
begin
  perform public.norfold_feedback_cleanup_done(
    'bbbbbbbb-0000-4000-8000-000000000005',
    '00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg');
  perform public.norfold_feedback_cleanup_done(
    'dddddddd-0000-4000-8000-000000000004',
    '00000000-0000-4000-9800-000000000001/dddddddd-0000-4000-8000-000000000004.jpg');
  delete from storage.objects
   where bucket_id = 'norfold-feedback-attachments'
     and name in (
       '00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg',
       '00000000-0000-4000-9800-000000000001/dddddddd-0000-4000-8000-000000000004.jpg');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_retiring_at('bbbbbbbb-0000-4000-8000-000000000005') is null,
    'acknowledged draft metadata removed');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_queue_count('00000000-0000-4000-9800-000000000001/bbbbbbbb-0000-4000-8000-000000000005.jpg') = 0,
    'acknowledged draft leaves no tombstone');
end $$;

-- ---------------------------------------------------------------------------
-- The reviewer.
-- ---------------------------------------------------------------------------
set local role authenticated;
select set_config('request.jwt.claim.sub','00000000-0000-4000-9800-000000000002',true);

do $$
declare
  v jsonb;
begin
  v := public.norfold_staff_feedback_attachments(current_setting('fb_probe.feedback_id'));
  perform pg_temp.fb_attach_assert(jsonb_array_length(v) = 2, 'staff sees both attachments');
  perform pg_temp.fb_attach_assert(
    (select count(*) from jsonb_array_elements(v) e
      where e ->> 'storage_path' in (
        '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg',
        '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000002.pdf')) = 2,
    'staff sees both exact storage keys');
  perform pg_temp.fb_attach_assert(
    (v -> 0 ->> 'mime_type') in ('image/jpeg','application/pdf'),
    'staff sees the recorded MIME');
end $$;

reset role;

-- ---------------------------------------------------------------------------
-- Metadata-delete queue and orphan recovery (database owner).
-- ---------------------------------------------------------------------------
-- Deleting the submission cascades the metadata and queues the exact keys for a
-- trusted byte removal.
do $$
declare
  v_keys integer;
begin
  delete from public.feedback where id = current_setting('fb_probe.feedback_id');
  select count(*) into v_keys
    from public.feedback_attachment_cleanup_queue
   where object_key in (
     '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg',
     '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000002.pdf');
  perform pg_temp.fb_attach_assert(v_keys = 2, 'deleting the submission queues both object keys');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_linked_count(current_setting('fb_probe.feedback_id')) = 0,
    'deleting the submission removes its metadata');
end $$;

-- The claim leases the metadata-delete keys; done clears them.
do $$
declare
  v_rows integer;
  v_bad integer;
begin
  select count(*), count(*) filter (where reason <> 'METADATA_DELETE')
    into v_rows, v_bad
    from public.norfold_claim_feedback_cleanup(100) c
   where c.object_key in (
     '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg',
     '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000002.pdf');
  perform pg_temp.fb_attach_assert(v_rows = 2 and v_bad = 0,
    'the claim leases both metadata-delete keys');

  perform public.norfold_feedback_cleanup_done(
    'aaaaaaaa-0000-4000-8000-000000000001',
    '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg');
  perform public.norfold_feedback_cleanup_done(
    'aaaaaaaa-0000-4000-8000-000000000002',
    '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000002.pdf');
  delete from storage.objects
   where bucket_id = 'norfold-feedback-attachments'
     and name in (
       '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg',
       '00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000002.pdf');
  perform pg_temp.fb_attach_assert(
    pg_temp.fb_queue_count('00000000-0000-4000-9800-000000000001/aaaaaaaa-0000-4000-8000-000000000001.jpg') = 0,
    'metadata-delete tombstone cleared after ack');
end $$;

-- An upload that landed before the staging RPC has no metadata row. After the
-- grace window the claim adopts it as an ORPHAN from its exact key.
insert into storage.objects (bucket_id, name, owner, owner_id, metadata, created_at) values
 ('norfold-feedback-attachments',
  '00000000-0000-4000-9800-000000000001/11111111-0000-4000-8000-000000000011.jpg',
  '00000000-0000-4000-9800-000000000001','00000000-0000-4000-9800-000000000001',
  '{"size": 99, "mimetype": "image/jpeg"}', now() - interval '2 days');

do $$
declare
  v_rows integer;
  v_key text := '00000000-0000-4000-9800-000000000001/11111111-0000-4000-8000-000000000011.jpg';
begin
  select count(*) into v_rows
    from public.norfold_claim_feedback_cleanup(100) c
   where c.object_key = v_key
     and c.attachment_id = '11111111-0000-4000-8000-000000000011'
     and c.reason = 'ORPHAN';
  perform pg_temp.fb_attach_assert(v_rows = 1, 'an orphaned upload is adopted by exact key');
  perform public.norfold_feedback_cleanup_done('11111111-0000-4000-8000-000000000011', v_key);
  -- Model the worker's byte removal; without it the object is now an old
  -- key with no metadata and would be adopted again on the next claim.
  delete from storage.objects
   where bucket_id = 'norfold-feedback-attachments'
     and name = v_key;
  perform pg_temp.fb_attach_assert(pg_temp.fb_queue_count(v_key) = 0,
    'acknowledged orphan leaves no tombstone');
end $$;

-- Nothing remains claimable.
do $$
declare
  v_rows integer;
begin
  select count(*) into v_rows from public.norfold_claim_feedback_cleanup(100);
  perform pg_temp.fb_attach_assert(v_rows = 0, 'the queue drains to empty');
end $$;

select 1 as ok;
rollback;
