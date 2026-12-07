-- Admission bound for the public account-deletion intake (NF-FRESH-007).
--
-- The intake accepted unlimited POSTs. Each one is a durable support obligation
-- and a place a person's address is stored, so an unauthenticated flood could
-- exhaust the queue and delay real deletion requests. This adds a rolling-hour
-- admission bound in front of the existing write:
--
--   * 60 admitted requests per hour across the service (the aggregate bound),
--   * 5 per client source per hour, so one caller cannot spend the whole budget.
--
-- The counters are privacy-preserving: a source is stored only as an HMAC of
-- the address under a random secret salt, the window is rolling, and rows older
-- than two days are deleted on the next admission. No raw address, no email and
-- no request content is part of a counter. A caller whose address the platform
-- does not expose is counted against the aggregate budget only, rather than
-- everyone sharing one synthetic key.
--
-- Admission is a separate RPC so a refusal happens before the write and before
-- the request row is touched. It never looks at `public.users` or `auth.users`,
-- so it cannot become an account-existence oracle, and it never deletes
-- anything.
--
-- Refusal shape: the Edge Function answers 429 with a Retry-After, and the app
-- shows a plain "try again later" message. A challenge is deliberately not
-- added: this population already cannot sign in, and the counters are enough
-- for the queue sizes this service serves.

begin;

-- One row per admitted request. GLOBAL rows are the aggregate counter; SOURCE
-- rows carry the salted hash of a client address. There is no raw address.
create table if not exists public.deletion_intake_admissions (
  id bigint generated always as identity primary key,
  bucket_kind text not null check (bucket_kind in ('GLOBAL', 'SOURCE')),
  bucket_key text not null,
  admitted_at timestamptz not null default clock_timestamp()
);

create index if not exists ix_deletion_intake_admissions_window
  on public.deletion_intake_admissions (bucket_kind, bucket_key, admitted_at);

alter table public.deletion_intake_admissions enable row level security;
-- No policy on purpose: only the definer RPC below reads or writes this table.
revoke all on table public.deletion_intake_admissions from public, anon, authenticated, service_role;

-- The salt never leaves the definer function's execution context. Revoking it
-- from service_role as well keeps the Edge Function able to admit requests
-- without being able to compute or read the hash key.
create table if not exists public.deletion_intake_secrets (
  only_row boolean primary key default true check (only_row),
  salt bytea not null
);

-- The salt is 32 random bytes assembled from two v4 UUIDs, so applying this
-- migration does not need USAGE on the `extensions` schema: the NOSUPERUSER
-- replay applies the file as a role that only owns `public`.
insert into public.deletion_intake_secrets (only_row, salt)
values (true, decode(replace(gen_random_uuid()::text || gen_random_uuid()::text, '-', ''), 'hex'))
on conflict (only_row) do nothing;

alter table public.deletion_intake_secrets enable row level security;
revoke all on table public.deletion_intake_secrets from public, anon, authenticated, service_role;

-- One source for the numbers, so the admission RPC and the staff status cannot
-- drift. Readable by any client because the limits are published on the public
-- deletion page; it contains no data.
create or replace function public.norfold_deletion_intake_limits()
returns table (window_minutes integer, global_per_window integer, source_per_window integer)
language sql
immutable
security invoker
set search_path = public, pg_temp
as $$
  select 60, 60, 5;
$$;

revoke all on function public.norfold_deletion_intake_limits() from public;
grant execute on function public.norfold_deletion_intake_limits() to anon, authenticated;

comment on function public.norfold_deletion_intake_limits() is
  'Published admission limits for the public deletion intake: a rolling 60-minute window, 60 requests per hour across the service, 5 per client source per hour.';

-- The admission seam. Returns 'ADMITTED', 'SOURCE_LIMIT' or 'GLOBAL_LIMIT'.
-- Only the Edge Function (service_role) may call it.
create or replace function public.norfold_admit_deletion_request(p_source text default null)
returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_limits record;
  v_window interval;
  v_retention constant interval := interval '2 days';
  -- Only a dot-decimal IPv4 or an IPv6 literal is hashed. Anything else is not
  -- evidence of a distinct client and must not grow the key space.
  v_source text := btrim(coalesce(p_source, ''));
  v_salt bytea;
  v_key text;
  v_count integer;
begin
  select * into v_limits from public.norfold_deletion_intake_limits();
  v_window := make_interval(mins => v_limits.window_minutes);

  if char_length(v_source) > 64 or v_source !~ '^[0-9a-fA-F:.]+$' then
    v_source := '';
  end if;

  -- Every admission takes this one lock, which is what makes the counts exact:
  -- max 60 rows an hour is not contention worth spreading across locks.
  perform pg_advisory_xact_lock(hashtextextended('norfold_deletion_intake:global', 0));

  delete from public.deletion_intake_admissions
   where admitted_at < clock_timestamp() - v_retention;

  select count(*) into v_count
    from public.deletion_intake_admissions
   where bucket_kind = 'GLOBAL'
     and admitted_at > clock_timestamp() - v_window;
  if v_count >= v_limits.global_per_window then
    return 'GLOBAL_LIMIT';
  end if;

  if v_source <> '' then
    select s.salt into v_salt from public.deletion_intake_secrets s where s.only_row;
    v_key := encode(extensions.hmac(convert_to(v_source, 'UTF8'), v_salt, 'sha256'), 'hex');
    select count(*) into v_count
      from public.deletion_intake_admissions
     where bucket_kind = 'SOURCE'
       and bucket_key = v_key
       and admitted_at > clock_timestamp() - v_window;
    if v_count >= v_limits.source_per_window then
      return 'SOURCE_LIMIT';
    end if;
  end if;

  insert into public.deletion_intake_admissions (bucket_kind, bucket_key)
  values ('GLOBAL', 'ALL');
  if v_key is not null then
    insert into public.deletion_intake_admissions (bucket_kind, bucket_key)
    values ('SOURCE', v_key);
  end if;
  return 'ADMITTED';
end;
$$;

revoke all on function public.norfold_admit_deletion_request(text) from public, anon, authenticated;
grant execute on function public.norfold_admit_deletion_request(text) to service_role;

comment on function public.norfold_admit_deletion_request(text) is
  'Admission bound for the public deletion intake (definer, service_role only): a rolling-hour aggregate and per-source counter, with the source stored only as a salted HMAC. Returns ADMITTED, SOURCE_LIMIT or GLOBAL_LIMIT and never touches request or account data.';

-- Staff-facing visibility: the published limit, the current aggregate count and
-- the open queue age. Needs data_delete, the admin-only deletion capability.
create or replace function public.norfold_staff_deletion_intake_status()
returns table (
  window_minutes integer,
  admitted_last_window integer,
  global_per_window integer,
  source_per_window integer,
  open_requests integer,
  oldest_open_request_at timestamptz
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_limits record;
begin
  if not public.norfold_can('data_delete') then
    raise exception 'not authorised' using errcode = '42501';
  end if;
  select * into v_limits from public.norfold_deletion_intake_limits();
  return query
    select v_limits.window_minutes,
           (select count(*)::integer
              from public.deletion_intake_admissions a
             where a.bucket_kind = 'GLOBAL'
               and a.admitted_at > clock_timestamp() - make_interval(mins => v_limits.window_minutes)),
           v_limits.global_per_window,
           v_limits.source_per_window,
           (select count(*)::integer
              from public.account_deletion_requests r
             where r.status in ('PENDING', 'IN_PROGRESS')),
           (select min(r.requested_at)
              from public.account_deletion_requests r
             where r.status in ('PENDING', 'IN_PROGRESS'));
end;
$$;

revoke all on function public.norfold_staff_deletion_intake_status() from public, anon;
grant execute on function public.norfold_staff_deletion_intake_status() to authenticated;

comment on function public.norfold_staff_deletion_intake_status() is
  'Deletion intake status for staff holding data_delete: published limits, the current rolling-window admission count, and the open request count and age. Returns no address and no request content.';

commit;
