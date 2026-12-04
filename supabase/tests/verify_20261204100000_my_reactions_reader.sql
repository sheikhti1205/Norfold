-- Norfold — Liked / Disliked collection reader (20261204100000).
--
-- Static catalog probes plus DISPOSABLE LOCAL behavior assertions. The
-- behavior section runs as the real `authenticated` role with a JWT subject and
-- rolls every fixture back, so it proves the reader's own-membership, kind,
-- visibility, ordering, total and page-2 guarantees rather than only that the
-- SQL parses.
--
-- Run after 20261204100000_my_reactions_reader.sql applies. Expected: every row
-- in `public.my_reactions_verify_results` has ok = true.

begin;

-- ---------------------------------------------------------------------------
-- 0. Scratch result table + fixtures (owner session, rolled back).
-- ---------------------------------------------------------------------------
create table public.my_reactions_verify_results (
  step text primary key,
  ok boolean not null,
  detail text
);
alter table public.my_reactions_verify_results disable row level security;
grant select, insert on public.my_reactions_verify_results to authenticated;

insert into public.users (id, username, email, phone, password_hash, created_at, updated_at)
values
  ('aaaaaaaa-0000-4000-8000-000000000001', 'mr_reader', 'mr_reader@example.invalid', '+15550000001', '', '2020-01-01', '2020-01-01'),
  ('bbbbbbbb-0000-4000-8000-000000000002', 'mr_author', 'mr_author@example.invalid', '+15550000002', '', '2020-01-01', '2020-01-01'),
  ('cccccccc-0000-4000-8000-000000000003', 'mr_other', 'mr_other@example.invalid', '+15550000003', '', '2020-01-01', '2020-01-01');

-- Backdated created_at keeps these fixtures away from the interaction-limit
-- trigger. `moderation_visibility` is explicit so the visibility probes do not
-- depend on a default.
insert into public.item_posts (
  id, user_id, type, title, description, category, status, event_date,
  created_at, updated_at, moderation_visibility
)
values
  ('mr-like',       'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Blue wallet',              'A blue wallet',        'Electronics', 'OPEN', '2026-05-10', '2026-05-10T00:00:00Z', '2026-05-10T00:00:00Z', 'PUBLISHED'),
  ('mr-dislike',    'bbbbbbbb-0000-4000-8000-000000000002', 'FOUND', 'Blue phone',               'A blue phone',         'Electronics', 'OPEN', '2026-05-09', '2026-05-09T00:00:00Z', '2026-05-09T00:00:00Z', 'PUBLISHED'),
  ('mr-love',       'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Green scarf',              'A green scarf',        'Clothing',    'OPEN', '2026-05-08', '2026-05-08T00:00:00Z', '2026-05-08T00:00:00Z', 'PUBLISHED'),
  ('mr-helpful',    'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Helpful book',             'A helpful history',    'Books',       'OPEN', '2026-05-07', '2026-05-07T00:00:00Z', '2026-05-07T00:00:00Z', 'PUBLISHED'),
  ('mr-other',      'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Other account like',       'Someone else liked',   'Electronics', 'OPEN', '2026-05-06', '2026-05-06T00:00:00Z', '2026-05-06T00:00:00Z', 'PUBLISHED'),
  ('mr-public',     'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Blue wallet public',       'Never reacted to',     'Electronics', 'OPEN', '2026-05-05', '2026-05-05T00:00:00Z', '2026-05-05T00:00:00Z', 'PUBLISHED'),
  ('mr-hidden',     'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Hidden like',              'Taken down',           'Electronics', 'OPEN', '2026-05-04', '2026-05-04T00:00:00Z', '2026-05-04T00:00:00Z', 'HIDDEN'),
  ('mr-own-hidden', 'aaaaaaaa-0000-4000-8000-000000000001', 'LOST',  'Own hidden like',          'The author still reads', 'Electronics', 'OPEN', '2026-05-03', '2026-05-03T00:00:00Z', '2026-05-03T00:00:00Z', 'HIDDEN'),
  ('mr-old-match',  'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Walnut wallet keepsake',   'Older than page one',  'Electronics', 'OPEN', '2025-12-01', '2025-12-01T00:00:00Z', '2025-12-01T00:00:00Z', 'PUBLISHED'),
  ('mr-old-public', 'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Walnut wallet public',     'Never reacted to',     'Electronics', 'OPEN', '2025-12-02', '2025-12-02T00:00:00Z', '2025-12-02T00:00:00Z', 'PUBLISHED'),
  ('mr-old-other',  'bbbbbbbb-0000-4000-8000-000000000002', 'LOST',  'Walnut wallet other',      'Liked by another',     'Electronics', 'OPEN', '2025-12-03', '2025-12-03T00:00:00Z', '2025-12-03T00:00:00Z', 'PUBLISHED');

insert into public.item_posts (
  id, user_id, type, title, description, category, status, event_date,
  created_at, updated_at, moderation_visibility
)
select
  'mr-page-' || lpad(n::text, 2, '0'),
  'bbbbbbbb-0000-4000-8000-000000000002',
  'LOST', 'Page report ' || lpad(n::text, 2, '0'), 'Page fixture', 'Electronics', 'OPEN',
  '2026-06-01',
  '2026-06-01T00:00:' || lpad(n::text, 2, '0') || 'Z',
  '2026-06-01T00:00:' || lpad(n::text, 2, '0') || 'Z',
  'PUBLISHED'
from generate_series(1, 12) as n;

-- The reader's own Liked membership: LIKE, legacy LOVE, its own hidden report,
-- twelve page rows, and one old match. DISLIKE is the other collection.
-- HELP is outside the page. The remaining rows belong only to another account
-- or to no account at all.
insert into public.reactions (id, post_id, user_id, type, created_at)
values
  ('mr-r-like',       'mr-like',       'aaaaaaaa-0000-4000-8000-000000000001', 'LIKE',    '2026-05-10T01:00:00Z'),
  ('mr-r-dislike',    'mr-dislike',    'aaaaaaaa-0000-4000-8000-000000000001', 'DISLIKE', '2026-05-09T01:00:00Z'),
  ('mr-r-love',       'mr-love',       'aaaaaaaa-0000-4000-8000-000000000001', 'LOVE',    '2026-05-08T01:00:00Z'),
  ('mr-r-helpful',    'mr-helpful',    'aaaaaaaa-0000-4000-8000-000000000001', 'HELPFUL', '2026-05-07T01:00:00Z'),
  ('mr-r-hidden',     'mr-hidden',     'aaaaaaaa-0000-4000-8000-000000000001', 'LIKE',    '2026-05-04T01:00:00Z'),
  ('mr-r-own-hidden', 'mr-own-hidden', 'aaaaaaaa-0000-4000-8000-000000000001', 'LIKE',    '2026-05-03T01:00:00Z'),
  ('mr-r-old-match',  'mr-old-match',  'aaaaaaaa-0000-4000-8000-000000000001', 'LIKE',    '2025-12-01T01:00:00Z'),
  ('mr-r-other',      'mr-other',      'cccccccc-0000-4000-8000-000000000003', 'LIKE',    '2026-05-06T01:00:00Z'),
  ('mr-r-old-other',  'mr-old-other',  'cccccccc-0000-4000-8000-000000000003', 'LIKE',    '2025-12-03T01:00:00Z');

insert into public.reactions (id, post_id, user_id, type, created_at)
select
  'mr-r-page-' || lpad(n::text, 2, '0'),
  'mr-page-' || lpad(n::text, 2, '0'),
  'aaaaaaaa-0000-4000-8000-000000000001',
  'LIKE',
  '2026-06-01T01:00:00Z'
from generate_series(1, 12) as n;

-- ---------------------------------------------------------------------------
-- 1. Catalog: signature, definer posture, ACL, projection, revoked raw reads.
-- ---------------------------------------------------------------------------
insert into public.my_reactions_verify_results (step, ok, detail)
select 'C1 singleton definer reader with the expected argument list',
  (select count(*) = 1
     from pg_proc p join pg_namespace n on n.oid = p.pronamespace
    where n.nspname = 'public' and p.proname = 'norfold_query_my_reactions_client')
  and exists (
    select 1 from pg_proc p
     where p.oid = to_regprocedure(
       'public.norfold_query_my_reactions_client(text,text,text,text,text,text,text,text,text,text,integer)')
       and pg_get_function_identity_arguments(p.oid)
         = 'p_kind text, p_type text, p_category text, p_status text, p_q text, p_date_from text, p_date_to text, p_cursor_created_at text, p_cursor_id text, p_order text, p_limit integer'
       and p.pronargdefaults = 11
       and p.prosecdef
       and p.provolatile = 's'
       and p.proconfig @> array['search_path=public, pg_temp']
  ),
  'no user-id parameter; caller is auth.uid()';

insert into public.my_reactions_verify_results (step, ok, detail)
select 'C2 executable by authenticated only, never PUBLIC or anon',
  has_function_privilege(
    'authenticated',
    'public.norfold_query_my_reactions_client(text,text,text,text,text,text,text,text,text,text,integer)',
    'EXECUTE')
  and not has_function_privilege(
    'anon',
    'public.norfold_query_my_reactions_client(text,text,text,text,text,text,text,text,text,text,integer)',
    'EXECUTE')
  and not exists (
    select 1
      from pg_proc p, lateral aclexplode(coalesce(p.proacl, acldefault('f', p.proowner))) a
     where p.oid = to_regprocedure(
       'public.norfold_query_my_reactions_client(text,text,text,text,text,text,text,text,text,text,integer)')
       and a.grantee = 0 and a.privilege_type = 'EXECUTE'
  ),
  'authenticated EXECUTE; PUBLIC and anon refused';

insert into public.my_reactions_verify_results (step, ok, detail)
select 'C3 projection is the feed projection, column for column',
  (
    select array_agg(p.proargnames[s.i] || ':' || p.proallargtypes[s.i]::regtype::text order by s.i)
      from pg_proc p, lateral generate_subscripts(p.proallargtypes, 1) s(i)
     where p.oid = to_regprocedure(
       'public.norfold_query_my_reactions_client(text,text,text,text,text,text,text,text,text,text,integer)')
       and p.proargmodes[s.i] = 't'
  ) = (
    select array_agg(p.proargnames[s.i] || ':' || p.proallargtypes[s.i]::regtype::text order by s.i)
      from pg_proc p, lateral generate_subscripts(p.proallargtypes, 1) s(i)
     where p.oid = to_regprocedure(
       'public.norfold_query_posts_client(text,text,text,text,text,text,text,text,text,text,integer,text)')
       and p.proargmodes[s.i] = 't'
  ),
  'same OUT names, types and order as norfold_query_posts_client';

insert into public.my_reactions_verify_results (step, ok, detail)
select 'C4 P11 raw reaction SELECT stays revoked',
  not has_table_privilege('authenticated', 'public.reactions', 'SELECT')
  and not has_table_privilege('anon', 'public.reactions', 'SELECT'),
  'the reader is the only enumeration path';

-- ---------------------------------------------------------------------------
-- 2. Behaviour as the reader (A). Everything below rolls back.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-4000-8000-000000000001', true);
set local role authenticated;

do $$
declare
  v_count integer;
  v_total bigint;
  v_ids text[];
begin
  select count(*), max(f.total_count), array_agg(f.id order by f.created_at desc)
    into v_count, v_total, v_ids
    from public.norfold_query_my_reactions_client(p_kind => 'LIKED', p_limit => 5) f;

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M1 liked page 1 is newest-first, membership-first and 16 total',
    v_count = 5
      and v_total = 16
      and v_ids = array['mr-page-12', 'mr-page-11', 'mr-page-10', 'mr-page-09', 'mr-page-08'],
    'count=' || v_count || ' total=' || v_total || ' ids=' || array_to_string(v_ids, ',')
  );
end $$;

do $$
declare
  v_count integer;
  v_total bigint;
  v_ids text[];
  v_overlap integer;
begin
  select count(*), max(f.total_count), array_agg(f.id order by f.created_at desc)
    into v_count, v_total, v_ids
    from public.norfold_query_my_reactions_client(
      p_kind => 'LIKED',
      p_cursor_created_at => '2026-06-01T00:00:08Z',
      p_cursor_id => 'mr-page-08',
      p_limit => 5
    ) f;

  select count(*) into v_overlap
    from unnest(v_ids) as id
   where id in ('mr-page-12', 'mr-page-11', 'mr-page-10', 'mr-page-09', 'mr-page-08');

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M2 page 2 continues without overlap and keeps the full total',
    v_count = 5
      and v_total = 16
      and v_overlap = 0
      and v_ids = array['mr-page-07', 'mr-page-06', 'mr-page-05', 'mr-page-04', 'mr-page-03'],
    'count=' || v_count || ' total=' || v_total || ' ids=' || array_to_string(v_ids, ',')
  );
end $$;

do $$
declare
  v_count integer;
  v_total bigint;
  v_ids text[];
begin
  -- The match is older than page one. A reader that filtered a public first
  -- page would never reach it; membership-first search must.
  select count(*), max(f.total_count), array_agg(f.id)
    into v_count, v_total, v_ids
    from public.norfold_query_my_reactions_client(
      p_kind => 'LIKED', p_q => 'walnut', p_limit => 10
    ) f;

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M3 a liked match past page one is still found',
    v_count = 1 and v_total = 1 and v_ids = array['mr-old-match'],
    'count=' || v_count || ' total=' || v_total || ' ids=' || array_to_string(v_ids, ',')
  );
end $$;

do $$
declare
  v_count integer;
  v_ids text[];
begin
  select count(*), array_agg(f.id)
    into v_count, v_ids
    from public.norfold_query_my_reactions_client(p_kind => null, p_q => 'walnut', p_limit => 20) f;

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M4 another account''s or no reaction never enters the collection',
    v_count = 1 and v_ids = array['mr-old-match'],
    'count=' || v_count || ' ids=' || coalesce(array_to_string(v_ids, ','), '')
  );
end $$;

do $$
declare
  v_count integer;
  v_ids text[];
begin
  select count(*), array_agg(f.id)
    into v_count, v_ids
    from public.norfold_query_my_reactions_client(p_kind => 'DISLIKED', p_limit => 20) f;

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M5 the Disliked collection is exactly the caller''s DISLIKE',
    v_count = 1 and v_ids = array['mr-dislike'],
    'count=' || v_count || ' ids=' || coalesce(array_to_string(v_ids, ','), '')
  );
end $$;

do $$
declare
  v_total bigint;
  v_helpful integer;
  v_hidden integer;
  v_own_hidden integer;
begin
  select max(f.total_count) into v_total
    from public.norfold_query_my_reactions_client(p_kind => null, p_limit => 1) f;
  select count(*) into v_helpful
    from public.norfold_query_my_reactions_client(p_kind => null, p_q => 'Helpful', p_limit => 20);
  -- 'Taken down' is only on the hidden report. 'Hidden like' would also match
  -- the author's own hidden report, which is NOT a visibility failure.
  select count(*) into v_hidden
    from public.norfold_query_my_reactions_client(p_kind => 'LIKED', p_q => 'Taken down', p_limit => 20);
  select count(*) into v_own_hidden
    from public.norfold_query_my_reactions_client(p_kind => 'LIKED', p_q => 'Own hidden', p_limit => 20);

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M6 both sides count 17; HELP is excluded; visibility follows the feed atom',
    v_total = 17 and v_helpful = 0 and v_hidden = 0 and v_own_hidden = 1,
    'total=' || v_total || ' helpful=' || v_helpful || ' hidden=' || v_hidden || ' own_hidden=' || v_own_hidden
  );
end $$;

do $$
declare
  v_row record;
begin
  select * into v_row
    from public.norfold_query_my_reactions_client(p_kind => 'LIKED', p_q => 'Blue wallet', p_limit => 1) f;

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M7 the row carries the feed projection and the caller''s own kind',
    v_row.id = 'mr-like'
      and v_row.my_reaction = 'LIKE'
      and v_row.reaction_counts = '{"LOVE": 1}'::jsonb
      and v_row.attachments = '[]'::jsonb
      and v_row.blocked_author = false
      and v_row.view_count = 0
      and v_row.title = 'Blue wallet',
    'id=' || coalesce(v_row.id, '') || ' my_reaction=' || coalesce(v_row.my_reaction, '')
  );
end $$;

do $$
declare
  v_count integer;
  v_detail text;
begin
  begin
    perform 1 from public.norfold_query_my_reactions_client(p_kind => 'HELPFUL');
    insert into public.my_reactions_verify_results values (
      'M8 an unknown collection is refused', false, 'HELPFUL was accepted');
  exception when others then
    insert into public.my_reactions_verify_results values (
      'M8 an unknown collection is refused', sqlstate = '22023', sqlstate || ' ' || sqlerrm);
  end;
end $$;

-- ---------------------------------------------------------------------------
-- 3. The same reader role, a different account: only that account's rows.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', 'cccccccc-0000-4000-8000-000000000003', true);

do $$
declare
  v_count integer;
  v_ids text[];
begin
  select count(*), array_agg(f.id order by f.id)
    into v_count, v_ids
    from public.norfold_query_my_reactions_client(p_kind => 'LIKED', p_limit => 20) f;

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M9 another caller sees only its own membership',
    v_count = 2 and v_ids = array['mr-old-other', 'mr-other'],
    'count=' || v_count || ' ids=' || coalesce(array_to_string(v_ids, ','), '')
  );
end $$;

-- A caller with no JWT subject is refused, not answered with an empty list.
select set_config('request.jwt.claim.sub', '', true);

do $$
begin
  perform 1 from public.norfold_query_my_reactions_client();
  insert into public.my_reactions_verify_results values (
    'M10 an unauthenticated call is refused', false, 'call succeeded');
exception when others then
  insert into public.my_reactions_verify_results values (
    'M10 an unauthenticated call is refused', sqlstate = '28000', sqlstate || ' ' || sqlerrm);
end $$;

-- ---------------------------------------------------------------------------
-- 4. Older clients keep their reader and projection.
-- ---------------------------------------------------------------------------
select set_config('request.jwt.claim.sub', 'aaaaaaaa-0000-4000-8000-000000000001', true);

do $$
declare
  v_row record;
begin
  select * into v_row
    from public.norfold_query_posts_client(p_post_id => 'mr-like', p_limit => 1);

  insert into public.my_reactions_verify_results (step, ok, detail)
  values (
    'M11 the existing feed reader still serves the same report',
    v_row.id = 'mr-like'
      and v_row.title = 'Blue wallet'
      and v_row.my_reaction = 'LIKE'
      and v_row.reaction_counts = '{"LOVE": 1}'::jsonb,
    'id=' || coalesce(v_row.id, '') || ' title=' || coalesce(v_row.title, '')
  );
end $$;

reset role;

-- ---------------------------------------------------------------------------
-- 5. Result. The runner executes with ON_ERROR_STOP, so a failure count alone
-- would go green: fail the probe itself, with every failed step in the error.
-- ---------------------------------------------------------------------------
select
  (select count(*) from public.my_reactions_verify_results where ok) as passed,
  (select count(*) from public.my_reactions_verify_results where not ok) as failed,
  (select count(*) from public.my_reactions_verify_results) as total,
  (select coalesce(
     jsonb_agg(jsonb_build_object('step', step, 'ok', ok, 'detail', detail) order by step),
     '[]'::jsonb)
   from public.my_reactions_verify_results
   where not ok) as failures;

do $$
declare
  v_total integer;
  v_failures jsonb;
begin
  select count(*) into v_total from public.my_reactions_verify_results;
  if v_total <> 15 then
    raise exception 'my reactions reader verification ran % of 15 checks', v_total;
  end if;
  select coalesce(jsonb_agg(jsonb_build_object('step', step, 'detail', detail) order by step), '[]'::jsonb)
    into v_failures
    from public.my_reactions_verify_results
   where not ok;
  if v_failures <> '[]'::jsonb then
    raise exception 'my reactions reader verification failed: %', v_failures;
  end if;
end $$;

rollback;
