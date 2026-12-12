-- RLS initplan parity (NF-FRESH-015 / wem.4). Runs on the full chain in a
-- disposable local PostgreSQL and rolls back, so no fixture survives. This is
-- engine proof for the policy shape and the participant boundary, not a
-- hosted acceptance run.
--
-- The six policies that lint 0003 named re-evaluated auth.uid() for every
-- candidate row. The shipped definitions wrap the call in a scalar subquery so
-- the planner evaluates it once per statement. This proves all six carry that
-- shape (and no bare call is left) and that the visible rows did not change.
begin;

create function pg_temp.wem4_assert(ok boolean, label text) returns void
language plpgsql as $$
begin
  if ok is distinct from true then
    raise exception 'RLS INITPLAN FAILED: %', label;
  end if;
end $$;

create function pg_temp.wem4_act_as(p_uid text) returns void
language plpgsql as $$
begin
  perform set_config('request.jwt.claim.sub', coalesce(p_uid, ''), true);
  perform set_config('request.jwt.claim.role', 'authenticated', true);
  perform set_config(
    'request.jwt.claims',
    jsonb_build_object('sub', p_uid, 'role', 'authenticated')::text,
    true);
end $$;

-- 1. Catalog: six policies, every auth.uid() wrapped, no bare call left.
select 'P1 all six policies present' as probe
where (
    select count(*)
      from pg_policies
     where schemaname = 'public'
       and (tablename, policyname) in (
         ('match_confirmations', 'match_confirmations_owner'),
         ('chat_conversations', 'chat_conversations_participant_select'),
         ('chat_messages', 'chat_messages_participant_select'),
         ('chat_devices', 'chat_devices_owner'),
         ('appeal_notifications', 'appeal_notifications_owner'),
         ('match_handovers', 'match_handovers_owner')
       )
  ) = 6;

select 'P2 every call is a statement-level initplan' as probe
where not exists (
    select 1
      from pg_policies
     where schemaname = 'public'
       and (tablename, policyname) in (
         ('match_confirmations', 'match_confirmations_owner'),
         ('chat_conversations', 'chat_conversations_participant_select'),
         ('chat_messages', 'chat_messages_participant_select'),
         ('chat_devices', 'chat_devices_owner'),
         ('appeal_notifications', 'appeal_notifications_owner'),
         ('match_handovers', 'match_handovers_owner')
       )
       and (
         coalesce(qual, '') not like '%SELECT auth.uid() AS uid%'
         or replace(coalesce(qual, ''), 'SELECT auth.uid() AS uid', '') like '%auth.uid()%'
         or replace(coalesce(with_check, ''), 'SELECT auth.uid() AS uid', '') like '%auth.uid()%'
       )
  );

-- 2. Behaviour: the participant boundary still allows the pair and denies an
--    outsider. Proves the rewritten predicate evaluates under a client role.
insert into public.users(id, username, email, phone, email_verified, created_at, updated_at) values
  ('00000000-0000-4000-9a15-000000000001', 'wem4_a', 'wem4_a@example.invalid', '+8801991500001', 1, now(), now()),
  ('00000000-0000-4000-9a15-000000000002', 'wem4_b', 'wem4_b@example.invalid', '+8801991500002', 1, now(), now()),
  ('00000000-0000-4000-9a15-000000000003', 'wem4_c', 'wem4_c@example.invalid', '+8801991500003', 1, now(), now());

insert into public.chat_conversations(id, user_a, user_b, initiated_by, updated_at) values
  ('wem4-pair',
   '00000000-0000-4000-9a15-000000000001',
   '00000000-0000-4000-9a15-000000000002',
   '00000000-0000-4000-9a15-000000000001',
   now());

create temp table wem4_seen(label text primary key, n integer);
grant select, insert on wem4_seen to authenticated;

-- The app reaches these tables through SECURITY DEFINER RPCs, so the
-- authenticated role holds no direct table grant. Grant it inside this
-- transaction only: the fixture proves the rewritten policy, not the ACL, and
-- the rollback leaves no grant behind.
grant select on public.chat_conversations to authenticated;

set local role authenticated;
select pg_temp.wem4_act_as('00000000-0000-4000-9a15-000000000001');
insert into wem4_seen
  select 'participant', count(*) from public.chat_conversations where id = 'wem4-pair';
select pg_temp.wem4_act_as('00000000-0000-4000-9a15-000000000003');
insert into wem4_seen
  select 'outsider', count(*) from public.chat_conversations where id = 'wem4-pair';
reset role;

select 'P3 participant sees the pair and an outsider does not' as probe
where (select n from wem4_seen where label = 'participant') = 1
  and (select n from wem4_seen where label = 'outsider') = 0;
