-- The Terms/Community Guidelines gained their "Meeting another reader" and
-- "What Norfold is not responsible for" sections in 4704bfb8, but the accepted
-- revision still named 2026-12-07, so an account that accepted the older text
-- counted as having accepted the new one.
--
-- 20261207130000 is applied and immutable, so the revision moves forward here
-- instead of being edited there. Applying this migration makes every stored
-- acceptance stale, which is the point: each account is asked once, on its next
-- sign-in, to accept the document it can now actually read.
--
-- The client label is apps/mobile/src/services/policyAcceptance.ts; the two
-- must name the same date, and a test reads this directory to enforce it.
create or replace function public.norfold_policy_version()
returns text
language sql
immutable
set search_path = public, pg_temp
as $$
  select '2026-12-11'::text;
$$;

comment on function public.norfold_policy_version()
  is 'The Terms/Community Guidelines revision an account must accept before publishing. Bump together with apps/mobile/src/services/policyAcceptance.ts.';

revoke all on function public.norfold_policy_version() from public, anon, authenticated;
