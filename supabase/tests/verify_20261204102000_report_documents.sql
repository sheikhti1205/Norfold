-- Report document attachments — live verification.
--
-- Covers ONLY the seams this migration adds, in one rolled-back transaction:
--   * the private report-media bucket advertises PDF + plain text;
--   * staging accepts a PDF and a text file with the same derived-key/size
--     checks as photos, refuses a dimension hint, refuses a stored metadata type
--     that disagrees with the declaration, and requires a verifiable stored size;
--   * the old photo staging path still works;
--   * the unchanged multi-attachment publish binds a mixed photo + PDF + text set
--     in the caller's order;
--   * the new owner-scoped removal RPC deletes only the caller's attachment and
--     queues exactly that object key for the cleanup worker;
--   * another account cannot remove the owner's attachment, and its attempt
--     leaves the row untouched;
--   * the existing abandoned-staging sweep covers a document staging row.
--
-- Run AFTER 20261204102000_report_documents.sql applies. Everything below is
-- transaction-local: `rollback;` leaves the database unchanged.
-- Expected: every row in `public.rd_verify_results` has ok = true.
begin;

create table public.rd_verify_results (
  step text primary key,
  ok boolean not null,
  detail text
);
alter table public.rd_verify_results disable row level security;
-- The probe session switches to `authenticated`; it needs to write its own
-- results. Transaction-local scratch table, RLS off by design above.
grant select, insert on public.rd_verify_results to authenticated, service_role;

-- ---------------------------------------------------------------------------
-- Fixtures (database owner; this is test setup).
-- ---------------------------------------------------------------------------
-- The chain's auth trigger requires a valid username AND phone in the user
-- metadata, and the harness models no other auth.users columns. Create the two
-- profiles directly, exactly as the feedback probe does; auth.uid() is driven by
-- the request.jwt.claim.sub setting below.
insert into public.users(id, username, email, phone, email_verified, created_at, updated_at)
values
  ('d1111111-1111-4111-8111-111111111111', 'rdowner', 'rdowner@example.test', '+8801980000001', 1,
   '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z'),
  ('d2222222-2222-4222-8222-222222222222', 'rdother', 'rdother@example.test', '+8801980000002', 1,
   '2026-12-04T00:00:00Z', '2026-12-04T00:00:00Z');

insert into storage.objects (bucket_id, name, metadata) values
  ('norfold-report-media',
   'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000001.pdf',
   '{"size": 1234, "mimetype": "application/pdf"}'::jsonb),
  ('norfold-report-media',
   'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000002.txt',
   '{"size": 4321, "mimetype": "text/plain"}'::jsonb),
  ('norfold-report-media',
   'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000003.jpg',
   '{"size": 999, "mimetype": "image/jpeg"}'::jsonb),
  -- Declared as PDF but stored as an image: a document must not stage.
  ('norfold-report-media',
   'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000005.pdf',
   '{"size": 5, "mimetype": "image/jpeg"}'::jsonb),
  -- Stored without a size: a document must not stage on an unverifiable size.
  ('norfold-report-media',
   'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000006.txt',
   '{"mimetype": "text/plain"}'::jsonb);

insert into public.item_posts (
  id, user_id, type, title, description, category, status, event_date,
  created_at, updated_at
) values (
  'e0000000-0000-4000-8000-000000000001', 'd1111111-1111-4111-8111-111111111111',
  'LOST', 'RD document report', 'A report used only to exercise attachment removal.',
  'Electronics', 'OPEN', '2026-09-01',
  to_char(now() - interval '2 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
  to_char(now() - interval '2 days', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
);

insert into public.attachments (
  id, post_id, file_url, mime_type, file_name, file_size, created_at, display_order, storage_path
) values
  (
    'f0000000-0000-4000-8000-000000000001', 'e0000000-0000-4000-8000-000000000001',
    'd1111111-1111-4111-8111-111111111111/f0000000-0000-4000-8000-000000000001.pdf',
    'application/pdf', 'evidence.pdf', 1234, now()::text, 1,
    'd1111111-1111-4111-8111-111111111111/f0000000-0000-4000-8000-000000000001.pdf'
  ),
  (
    'f0000000-0000-4000-8000-000000000002', 'e0000000-0000-4000-8000-000000000001',
    'd1111111-1111-4111-8111-111111111111/f0000000-0000-4000-8000-000000000002.pdf',
    'application/pdf', 'other.pdf', 99, now()::text, 2,
    'd1111111-1111-4111-8111-111111111111/f0000000-0000-4000-8000-000000000002.pdf'
  );

-- ---------------------------------------------------------------------------
-- Catalog probes.
-- ---------------------------------------------------------------------------
insert into public.rd_verify_results (step, ok, detail)
select 'D1 bucket accepts PDF and plain text',
       coalesce((
         select 'application/pdf' = any(b.allowed_mime_types)
            and 'text/plain' = any(b.allowed_mime_types)
            and 'image/jpeg' = any(b.allowed_mime_types)
           from storage.buckets b where b.id = 'norfold-report-media'
       ), false),
       'norfold-report-media allowed_mime_types';

insert into public.rd_verify_results (step, ok, detail)
select 'D2 staging derives pdf/txt extensions and refuses document dimensions',
       exists (
         select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'norfold_stage_upload'
            and p.prosecdef
            and position('application/pdf' in pg_get_functiondef(p.oid)) > 0
            and position('then ''pdf''' in pg_get_functiondef(p.oid)) > 0
            and position('then ''txt''' in pg_get_functiondef(p.oid)) > 0
            and position('Documents do not have dimensions' in pg_get_functiondef(p.oid)) > 0
       ),
       'norfold_stage_upload document branch';

insert into public.rd_verify_results (step, ok, detail)
select 'D4 document staging checks stored metadata type and requires a stored size',
       exists (
         select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public' and p.proname = 'norfold_stage_upload'
            and position('Uploaded file type does not match' in pg_get_functiondef(p.oid)) > 0
            and position('Uploaded file size could not be verified' in pg_get_functiondef(p.oid)) > 0
            and position('mimetype' in pg_get_functiondef(p.oid)) > 0
       ),
       'document metadata + size gate';

insert into public.rd_verify_results (step, ok, detail)
select 'D3 removal RPC is definer and authenticated-only',
       exists (
         select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
          where n.nspname = 'public'
            and p.proname = 'norfold_remove_post_attachment_client'
            and p.prosecdef
       )
       and has_function_privilege('authenticated',
             'public.norfold_remove_post_attachment_client(text,text)', 'EXECUTE')
       and not has_function_privilege('anon',
             'public.norfold_remove_post_attachment_client(text,text)', 'EXECUTE'),
       'owner-scoped definer RPC';

-- ---------------------------------------------------------------------------
-- Behaviour as the owning account.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', 'd1111111-1111-4111-8111-111111111111', true);
set local role authenticated;

do $$
declare v_step text;
begin
  -- P1: a PDF stages through the unchanged signature.
  begin
    perform public.norfold_stage_upload(
      'a0000000-0000-4000-8000-000000000001',
      'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000001.pdf',
      'evidence.pdf', 'application/pdf', 1234, null, null);
    insert into public.rd_verify_results values ('P1 PDF stages', true, 'staged');
  exception when others then
    insert into public.rd_verify_results values ('P1 PDF stages', false, sqlstate || ' ' || sqlerrm);
  end;

  -- P2: plain text stages through the same path.
  begin
    perform public.norfold_stage_upload(
      'a0000000-0000-4000-8000-000000000002',
      'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000002.txt',
      'notes.txt', 'text/plain', 4321, null, null);
    insert into public.rd_verify_results values ('P2 text stages', true, 'staged');
  exception when others then
    insert into public.rd_verify_results values ('P2 text stages', false, sqlstate || ' ' || sqlerrm);
  end;

  -- P3: a document may not carry image dimensions.
  begin
    perform public.norfold_stage_upload(
      'a0000000-0000-4000-8000-000000000004',
      'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000004.pdf',
      'wrong.pdf', 'application/pdf', 1, 10, 10);
    insert into public.rd_verify_results values ('P3 document dimensions refused', false, 'staged');
  exception when others then
    insert into public.rd_verify_results values ('P3 document dimensions refused', sqlstate = '22023', sqlstate || ' ' || sqlerrm);
  end;

  -- P4: the old photo path is unchanged.
  begin
    perform public.norfold_stage_upload(
      'a0000000-0000-4000-8000-000000000003',
      'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000003.jpg',
      'photo.jpg', 'image/jpeg', 999, 10, 10);
    insert into public.rd_verify_results values ('P4 photo staging unchanged', true, 'staged');
  exception when others then
    insert into public.rd_verify_results values ('P4 photo staging unchanged', false, sqlstate || ' ' || sqlerrm);
  end;

  -- P8: a document whose stored metadata type disagrees with the declaration is
  -- not staged, so a photo object cannot be attached under a document type.
  begin
    perform public.norfold_stage_upload(
      'a0000000-0000-4000-8000-000000000005',
      'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000005.pdf',
      'mismatch.pdf', 'application/pdf', 5, null, null);
    insert into public.rd_verify_results values ('P8 mismatched stored type refused', false, 'staged');
  exception when others then
    insert into public.rd_verify_results values ('P8 mismatched stored type refused', sqlstate = '22023', sqlstate || ' ' || sqlerrm);
  end;

  -- P9: a document with no verifiable stored size is not staged.
  begin
    perform public.norfold_stage_upload(
      'a0000000-0000-4000-8000-000000000006',
      'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000006.txt',
      'nosize.txt', 'text/plain', 1, null, null);
    insert into public.rd_verify_results values ('P9 missing stored size refused', false, 'staged');
  exception when others then
    insert into public.rd_verify_results values ('P9 missing stored size refused', sqlstate = '22023', sqlstate || ' ' || sqlerrm);
  end;

  -- P5a: the owner can remove their own attachment through the RPC. The row and
  -- queue probes happen after `reset role`, because neither table is readable by
  -- `authenticated` (that is the security property under test).
  begin
    perform public.norfold_remove_post_attachment_client(
      'e0000000-0000-4000-8000-000000000001',
      'f0000000-0000-4000-8000-000000000001');
    insert into public.rd_verify_results values ('P5a owner removal succeeds', true, 'removed');
  exception when others then
    insert into public.rd_verify_results values ('P5a owner removal succeeds', false, sqlstate || ' ' || sqlerrm);
  end;
end $$;

-- ---------------------------------------------------------------------------
-- P7: the unchanged multi-attachment publish carries a mixed photo + document
-- set. It consumes the staging rows staged above and binds all three ids in the
-- caller's chosen order, so documents reach the attachment row unchanged.
-- ---------------------------------------------------------------------------
do $$
declare v_post text;
begin
  begin
    v_post := public.norfold_create_post_client_multi(
      'LOST', 'Mixed document report',
      'A report with a photo, a pdf and a text file attached.',
      'Electronics', '2026-09-01',
      array[
        'a0000000-0000-4000-8000-000000000003',
        'a0000000-0000-4000-8000-000000000001',
        'a0000000-0000-4000-8000-000000000002'
      ],
      null, null, null, null);
    insert into public.rd_verify_results values ('P7 mixed publish succeeds', true, v_post);
  exception when others then
    insert into public.rd_verify_results values ('P7 mixed publish succeeds', false, sqlstate || ' ' || sqlerrm);
  end;
end $$;

-- ---------------------------------------------------------------------------
-- Behaviour as another account: the owner's attachment is untouchable.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', 'd2222222-2222-4222-8222-222222222222', true);

do $$
begin
  begin
    perform public.norfold_remove_post_attachment_client(
      'e0000000-0000-4000-8000-000000000001',
      'f0000000-0000-4000-8000-000000000002');
    insert into public.rd_verify_results values ('P6 foreign removal refused', false, 'remove succeeded');
  exception when others then
    insert into public.rd_verify_results values ('P6 foreign removal refused', sqlstate = '42501', sqlstate || ' ' || sqlerrm);
  end;
end $$;

reset role;

-- ---------------------------------------------------------------------------
-- P5b: back under the test owner role, prove the removal actually deleted the
-- row and queued the exact key. This cannot run as `authenticated`: direct
-- reads of both tables are revoked from that role by design.
-- ---------------------------------------------------------------------------
insert into public.rd_verify_results
select 'P5b owner removal deletes the row and queues the exact key',
       not exists (
         select 1 from public.attachments
          where id = 'f0000000-0000-4000-8000-000000000001'
       )
       and exists (
         select 1 from public.report_media_cleanup_queue q
          where q.bucket_id = 'norfold-report-media'
            and q.object_key = 'd1111111-1111-4111-8111-111111111111/f0000000-0000-4000-8000-000000000001.pdf'
       ),
       'row gone + key queued';

-- ---------------------------------------------------------------------------
-- P6b: the foreign removal left the owner's other attachment untouched.
-- ---------------------------------------------------------------------------
insert into public.rd_verify_results
select 'P6b foreign removal kept the attachment',
       exists (
         select 1 from public.attachments
          where id = 'f0000000-0000-4000-8000-000000000002'
       ),
       'row still present';

-- ---------------------------------------------------------------------------
-- P7b: the mixed publish stored the photo and both documents in the requested
-- order without altering their types.
-- ---------------------------------------------------------------------------
insert into public.rd_verify_results
select 'P7b mixed publish stores ordered photo+pdf+txt attachments',
       (select count(*)
          from public.attachments a
          join public.item_posts p on p.id = a.post_id
         where p.title = 'Mixed document report') = 3
       and exists (
         select 1 from public.attachments a
           join public.item_posts p on p.id = a.post_id
          where p.title = 'Mixed document report'
            and a.display_order = 1 and a.mime_type = 'image/jpeg'
       )
       and exists (
         select 1 from public.attachments a
           join public.item_posts p on p.id = a.post_id
          where p.title = 'Mixed document report'
            and a.display_order = 2 and a.mime_type = 'application/pdf'
       )
       and exists (
         select 1 from public.attachments a
           join public.item_posts p on p.id = a.post_id
          where p.title = 'Mixed document report'
            and a.display_order = 3 and a.mime_type = 'text/plain'
       ),
       'ordered mixed attachments';

-- ---------------------------------------------------------------------------
-- P10: the existing abandoned-staging sweeper is type-agnostic, so a stale
-- document staging row is purged and its exact key is queued for Storage
-- cleanup exactly like a stale photo.
-- ---------------------------------------------------------------------------
insert into public.uploads (
  id, user_id, file_name, mime_type, file_size, file_url, object_key,
  created_at, width, height
) values (
  'a0000000-0000-4000-8000-000000000007', 'd1111111-1111-4111-8111-111111111111',
  'stale.txt', 'text/plain', 3,
  'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000007.txt',
  'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000007.txt',
  to_char(now() - interval '2 hours', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'), null, null
);

do $$
declare v_purged integer;
begin
  v_purged := public.purge_abandoned_staging_uploads(10, interval '1 hour');
  insert into public.rd_verify_results
  select 'P10 stale document staging is swept',
         v_purged >= 1
         and not exists (
           select 1 from public.uploads
            where id = 'a0000000-0000-4000-8000-000000000007'
         )
         and exists (
           select 1 from public.report_media_cleanup_queue q
            where q.bucket_id = 'norfold-report-media'
              and q.object_key = 'd1111111-1111-4111-8111-111111111111/a0000000-0000-4000-8000-000000000007.txt'
         ),
         'document staging purged + queued';
end $$;

-- ---------------------------------------------------------------------------
-- Summary.
-- ---------------------------------------------------------------------------
insert into public.rd_verify_results values (
  'ALL',
  not exists (select 1 from public.rd_verify_results where step <> 'ALL' and not ok),
  (select count(*)::text || ' checks, ' ||
          count(*) filter (where not ok)::text || ' failed'
     from public.rd_verify_results where step <> 'ALL')
);

rollback;
