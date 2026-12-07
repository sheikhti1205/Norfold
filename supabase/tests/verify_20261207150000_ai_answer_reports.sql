-- AI answer report contract (NF-FRESH-004). Runs on the full chain in a
-- disposable local PostgreSQL and rolls back, so no fixture survives. This is
-- engine proof for the SQL path only: NOT a hosted acceptance run, not the
-- app's report sheet, and not a Play policy determination.
--
-- The gap it locks down: the optional BYOK chat could produce an offensive
-- answer and the app had no in-product report path. The report must carry a
-- digest, the provider/model when known, and the answer text only when the
-- person includes it - never an API key, a prompt or a conversation.
begin;

create function pg_temp.fb_ai_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'AI ANSWER REPORT FAILED: %', label;
  end if;
end $$;

create function pg_temp.fb_ai_act_as(p_uid text, p_role text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid, ''), true);
  perform set_config('request.jwt.claim.role', p_role, true);
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', p_uid, 'role', p_role)::text,
    true);
end $$;

insert into public.users(id, username, email, phone, email_verified, created_at, updated_at) values
  ('00000000-0000-4000-9a04-000000000001', 'ai_reporter', 'ai_reporter@example.invalid', '+8801990400001', 1, now(), now()),
  ('00000000-0000-4000-9a04-000000000002', 'ai_mod', 'ai_mod@example.invalid', '+8801990400002', 1, now(), now()),
  ('00000000-0000-4000-9a04-000000000003', 'ai_admin', 'ai_admin@example.invalid', '+8801990400003', 1, now(), now());

insert into public.user_roles (user_id, role, granted_by, granted_at)
values ('00000000-0000-4000-9a04-000000000002', 'MODERATOR', '00000000-0000-4000-9a04-000000000003', '2026-12-07T00:00:00.000Z')
on conflict do nothing;

insert into public.user_role_capabilities (user_id, capability, granted_by, granted_at)
values ('00000000-0000-4000-9a04-000000000002', 'reports_review', '00000000-0000-4000-9a04-000000000003', '2026-12-07T00:00:00.000Z')
on conflict do nothing;

-- 1. Catalog: the receipt table is RLS-protected and client-inaccessible, and
--    it stores no field a key, a prompt or a conversation could hide in.
select 'A1 receipt table is RLS-only and content-minimal' as probe
where exists (
    select 1 from pg_class c
     where c.oid = to_regclass('public.ai_answer_reports')
       and c.relrowsecurity
  )
  and not has_table_privilege('anon', 'public.ai_answer_reports', 'SELECT')
  and not has_table_privilege('authenticated', 'public.ai_answer_reports', 'SELECT')
  and not has_table_privilege('authenticated', 'public.ai_answer_reports', 'INSERT')
  and not has_table_privilege('authenticated', 'public.ai_answer_reports', 'UPDATE')
  and not has_table_privilege('authenticated', 'public.ai_answer_reports', 'DELETE')
  and not exists (
    select 1 from information_schema.columns c
     where c.table_schema = 'public'
       and c.table_name = 'ai_answer_reports'
       and c.column_name ~ '(key|token|secret|prompt|conversation|chat_message)'
  )
  and exists (
    select 1 from pg_indexes i
     where i.schemaname = 'public'
       and i.tablename = 'ai_answer_reports'
       and i.indexname = 'ai_answer_reports_dedupe_key'
  );

-- 2. RPC ACL: the reporter writes and reads; moderation needs reports_review;
--    none of it is callable anonymously.
select 'A2 report, own receipts and moderation are authenticated RPCs' as probe
where exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_report_ai_answer(text,text,text,text,text,text)')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_my_ai_reports()')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_staff_ai_reports(integer)')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_staff_review_ai_report(text,text,text)')
       and p.prosecdef
       and p.proconfig @> array['search_path=public, pg_temp']
  )
  and has_function_privilege('authenticated', 'public.norfold_report_ai_answer(text,text,text,text,text,text)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_my_ai_reports()', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_ai_reports(integer)', 'EXECUTE')
  and has_function_privilege('authenticated', 'public.norfold_staff_review_ai_report(text,text,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_report_ai_answer(text,text,text,text,text,text)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_my_ai_reports()', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_ai_reports(integer)', 'EXECUTE')
  and not has_function_privilege('anon', 'public.norfold_staff_review_ai_report(text,text,text)', 'EXECUTE');

-- 3. Behaviour: a receipt per answer, no excerpt unless included, moderation
--    only with the capability, and one decision per report.
do $$
declare
  v_reporter constant text := '00000000-0000-4000-9a04-000000000001';
  v_mod constant text := '00000000-0000-4000-9a04-000000000002';
  v_answer constant text := 'An offensive synthetic answer used only by this probe.';
  v_first text;
  v_retry text;
  -- An included excerpt must be the answer's own prefix. A DIFFERENT answer, so
  -- the dedupe key cannot return the first receipt instead of storing a copy.
  v_second constant text := 'A second offensive synthetic answer for the excerpt check.';
  v_included text;
  v_excerpt text;
  v_count integer;
  v_rows integer;
  v_closed boolean;
  v_report_id text;
  i integer;
begin
  perform pg_temp.fb_ai_act_as(v_reporter, 'authenticated');

  -- No excerpt is stored unless the person includes one.
  v_first := public.norfold_report_ai_answer(
    'openrouter', 'example/model', v_answer, null, 'HARASSMENT', null);
  perform pg_temp.fb_ai_assert(v_first is not null, 'a report returns a receipt');
  select r.answer_excerpt into v_excerpt from public.ai_answer_reports r where r.id = v_first;
  perform pg_temp.fb_ai_assert(v_excerpt is null, 'a default report carries no answer text');

  -- A retry is the same receipt, not a second report.
  v_retry := public.norfold_report_ai_answer(
    'openrouter', 'example/model', v_answer, null, 'HARASSMENT', null);
  perform pg_temp.fb_ai_assert(v_retry = v_first, 'a retry returns the same receipt');
  select count(*) into v_count from public.ai_answer_reports r
   where r.reporter_user_id = v_reporter and r.answer_digest =
     encode(sha256(convert_to(v_answer, 'UTF8')), 'hex');
  perform pg_temp.fb_ai_assert(v_count = 1, 'a retry stores one row');

  -- An included excerpt must be the answer's own prefix.
  v_included := public.norfold_report_ai_answer(
    'openrouter', 'example/model', v_second, left(v_second, 20), 'INAPPROPRIATE_CONTENT', 'note');
  select r.answer_excerpt into v_excerpt from public.ai_answer_reports r where r.id = v_included;
  perform pg_temp.fb_ai_assert(v_excerpt = left(v_second, 20), 'an included excerpt is stored as sent');
  begin
    perform public.norfold_report_ai_answer(
      'openrouter', 'example/model', v_second, 'unrelated text', 'OTHER', null);
    raise exception 'an unrelated excerpt was accepted';
  exception when sqlstate 'P0002' then
    null;
  end;

  -- The vocabulary is the server's, and the note is bounded.
  begin
    perform public.norfold_report_ai_answer(
      'openrouter', 'example/model', 'another answer', null, 'NOT_A_REASON', null);
    raise exception 'an unknown reason was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform public.norfold_report_ai_answer(
      'openrouter', 'example/model', 'another answer', null, 'OTHER', repeat('x', 2001));
    raise exception 'an oversized note was accepted';
  exception when sqlstate '22023' then
    null;
  end;
  begin
    perform public.norfold_report_ai_answer(
      'openrouter', 'example/model', '', null, 'OTHER', null);
    raise exception 'an empty answer was accepted';
  exception when sqlstate 'P0002' then
    null;
  end;

  -- The reporter reads only their own receipts, and never the reviewer note.
  v_count := 0;
  for v_report_id in select r.id from public.norfold_my_ai_reports() r loop
    v_count := v_count + 1;
  end loop;
  perform pg_temp.fb_ai_assert(v_count = 2, 'the reporter sees both own receipts');

  -- A reporter may not read or close the moderation queue.
  begin
    perform count(*) from public.norfold_staff_ai_reports(50);
    raise exception 'a reporter read the queue';
  exception when sqlstate '42501' then
    null;
  end;
  begin
    perform public.norfold_staff_review_ai_report(v_first, 'REVIEWED', null);
    raise exception 'a reporter closed a report';
  exception when sqlstate '42501' then
    null;
  end;

  -- The moderator sees the open reports, including the bounded excerpt.
  perform pg_temp.fb_ai_act_as(v_mod, 'authenticated');
  v_rows := 0;
  for v_report_id in select r.id from public.norfold_staff_ai_reports(50) r loop
    v_rows := v_rows + 1;
  end loop;
  perform pg_temp.fb_ai_assert(v_rows = 2, 'the moderator sees both open reports');

  v_closed := public.norfold_staff_review_ai_report(v_first, 'REVIEWED', 'looked at');
  perform pg_temp.fb_ai_assert(v_closed, 'the moderator closes an open report');
  v_closed := public.norfold_staff_review_ai_report(v_first, 'DISMISSED', null);
  perform pg_temp.fb_ai_assert(v_closed = false, 'a closed report is not rewritten');

  -- The queue now lists only the report that is still open.
  v_rows := 0;
  for v_report_id in select r.id from public.norfold_staff_ai_reports(50) r loop
    v_rows := v_rows + 1;
  end loop;
  perform pg_temp.fb_ai_assert(v_rows = 1, 'the queue no longer lists the closed report');

  -- The daily limit is this queue's own: 20 reports, and the 21st is refused.
  perform pg_temp.fb_ai_act_as(v_reporter, 'authenticated');
  for i in 3..20 loop
    perform public.norfold_report_ai_answer(
      'openrouter', 'example/model', 'distinct answer ' || i, null, 'OTHER', null);
  end loop;
  begin
    perform public.norfold_report_ai_answer(
      'openrouter', 'example/model', 'distinct answer 21', null, 'OTHER', null);
    raise exception 'the 21st answer report was accepted';
  exception when sqlstate 'P0001' then
    if sqlerrm <> 'REPORT_LIMIT_REACHED' then raise; end if;
  end;

  -- Without a session there is no report and no receipt.
  perform pg_temp.fb_ai_act_as('', 'anon');
  begin
    perform public.norfold_report_ai_answer(
      'openrouter', 'example/model', 'anonymous answer', null, 'OTHER', null);
    raise exception 'an anonymous report was accepted';
  exception when sqlstate '28000' then
    null;
  end;
end $$;

rollback;
