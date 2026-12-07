-- Chat-file sweep cursor contract (NF-FRESH-001). Runs on the full chain in a
-- disposable local PostgreSQL and rolls back, so no fixture survives. This is
-- engine proof for the SQL function only: NOT hosted acceptance evidence, and
-- not the Edge worker. The regression it locks down is that saving a cursor
-- with ANY non-NULL folder used to raise, because the validator called chr(0)
-- and PostgreSQL disallows a NUL in text. Every save failed, the worker
-- swallowed it, and the sweep restarted at the bucket root on each run.
begin;

create function pg_temp.fb_cursor_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'CHAT FILE SWEEP CURSOR FAILED: %', label;
  end if;
end $$;

-- 1. Catalog: one singleton, definer, pinned path, volatile (it writes).
select 'P1 singleton definer with pinned search path' as probe
where (select count(*) from pg_proc p join pg_namespace n on n.oid = p.pronamespace
        where n.nspname = 'public' and p.proname = 'norfold_chat_file_sweep_state') = 1
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure('public.norfold_chat_file_sweep_state(text,jsonb,text,integer)')
       and p.prosecdef
       and p.provolatile = 'v'
       and p.proconfig @> array['search_path=public, pg_temp']
  );

-- 2. ACL: the service worker only. No client role and no PUBLIC grant.
select 'P2 service-role-only ACL' as probe
where has_function_privilege('service_role',
        'public.norfold_chat_file_sweep_state(text,jsonb,text,integer)', 'EXECUTE')
  and not has_function_privilege('anon',
        'public.norfold_chat_file_sweep_state(text,jsonb,text,integer)', 'EXECUTE')
  and not has_function_privilege('authenticated',
        'public.norfold_chat_file_sweep_state(text,jsonb,text,integer)', 'EXECUTE')
  and not exists (
    select 1
      from pg_proc p,
           lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid = to_regprocedure('public.norfold_chat_file_sweep_state(text,jsonb,text,integer)')
       and a.grantee = 0
       and a.privilege_type = 'EXECUTE'
  );

-- 3. The executable body no longer calls chr(), and the shape guards remain.
select 'P3 validator has no character test and keeps the path guards' as probe
where position('chr(' in pg_get_functiondef(
        to_regprocedure('public.norfold_chat_file_sweep_state(text,jsonb,text,integer)'))) = 0
  and pg_get_functiondef(
        to_regprocedure('public.norfold_chat_file_sweep_state(text,jsonb,text,integer)')) ~ 'left\(p_folder, 1\) =';

-- 4. Save/read/clear round-trips every folder state the worker persists.
do $$
declare
  v_read jsonb;
begin
  -- Non-NULL nested folder plus a queue. This is the exact call that raised.
  perform pg_temp.fb_cursor_assert(
    public.norfold_chat_file_sweep_state(
      'save', '["files/uid-a","files/uid-b/conv"]'::jsonb, 'files/uid-a', 300) = '{"ok": true}'::jsonb,
    'a save carrying a non-null folder succeeds');
  v_read := public.norfold_chat_file_sweep_state('read');
  perform pg_temp.fb_cursor_assert(
    v_read->'queue' = '["files/uid-a","files/uid-b/conv"]'::jsonb
      and v_read->>'folder' = 'files/uid-a'
      and v_read->>'offset' = '300',
    'read returns the saved queue, folder and offset');

  -- Empty string is the bucket root and must stay distinct from NULL.
  perform public.norfold_chat_file_sweep_state('save', '[]'::jsonb, ''::text, 0);
  v_read := public.norfold_chat_file_sweep_state('read');
  perform pg_temp.fb_cursor_assert(
    jsonb_typeof(v_read->'folder') = 'string' and v_read->>'folder' = '',
    'the empty folder (bucket root) round-trips as a string');

  -- NULL means "no folder in progress"; it must round-trip as JSON null.
  perform public.norfold_chat_file_sweep_state('save', '["files/uid-b"]'::jsonb, null::text, 0);
  v_read := public.norfold_chat_file_sweep_state('read');
  perform pg_temp.fb_cursor_assert(
    jsonb_typeof(v_read->'folder') = 'null'
      and v_read->'queue' = '["files/uid-b"]'::jsonb,
    'a null folder round-trips as null and keeps the queue');

  -- The maximum accepted folder and offset are accepted.
  perform public.norfold_chat_file_sweep_state('save', '[]'::jsonb, repeat('a', 1024), 100000000);
  v_read := public.norfold_chat_file_sweep_state('read');
  perform pg_temp.fb_cursor_assert(
    length(v_read->>'folder') = 1024 and v_read->>'offset' = '100000000',
    'the folder length and offset upper bounds are inclusive');

  -- Saving replaces the one row instead of accumulating cursors.
  perform pg_temp.fb_cursor_assert(
    (select count(*) from public.chat_file_sweep_state) = 1,
    'the cursor stays a single row');

  -- Clear removes it, is idempotent, and a later read reports "fresh cycle".
  perform public.norfold_chat_file_sweep_state('clear');
  perform pg_temp.fb_cursor_assert(
    public.norfold_chat_file_sweep_state('read') is null,
    'clear leaves no cursor');
  perform public.norfold_chat_file_sweep_state('clear');
  perform pg_temp.fb_cursor_assert(
    public.norfold_chat_file_sweep_state('read') is null,
    'clearing twice is harmless');
end $$;

-- 5. Inputs that describe an addressable-but-wrong Storage path are refused.
do $$
begin
  begin
    perform public.norfold_chat_file_sweep_state('save', '[]'::jsonb, '/absolute'::text, 0);
    raise exception 'a leading-slash folder was accepted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.norfold_chat_file_sweep_state('save', '[]'::jsonb, repeat('a', 1025), 0);
    raise exception 'an over-long folder was accepted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.norfold_chat_file_sweep_state('save', '[1]'::jsonb, 'files'::text, 0);
    raise exception 'a non-string queue element was accepted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.norfold_chat_file_sweep_state('save', '["/absolute"]'::jsonb, 'files'::text, 0);
    raise exception 'a leading-slash queue folder was accepted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.norfold_chat_file_sweep_state('save', '[]'::jsonb, 'files'::text, -1);
    raise exception 'a negative offset was accepted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.norfold_chat_file_sweep_state('save', '[]'::jsonb, 'files'::text, 100000001);
    raise exception 'an over-large offset was accepted';
  exception when sqlstate '22023' then null;
  end;
  begin
    perform public.norfold_chat_file_sweep_state('nonsense');
    raise exception 'an unknown action was accepted';
  exception when sqlstate '22023' then null;
  end;
  -- A refused save must not disturb the cursor it did not write.
  perform pg_temp.fb_cursor_assert(
    public.norfold_chat_file_sweep_state('read') is null,
    'refused saves leave no cursor behind');
end $$;

select 1 as ok;
rollback;
