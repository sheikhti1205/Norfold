-- Public account-deletion request intake (Google Play policy 13327111).
--
-- A person who can no longer sign in must still be able to ask for their
-- account and data to be deleted. This table is the durable record of that
-- request. It is deliberately only a request: nothing is deleted here.
--
-- The existing `delete-account` Edge Function remains the only deletion path.
-- It is authenticated, resolves the uid from the caller's JWT, and deletes
-- only that uid. This table adds a separate, public intake surface.
--
-- Privacy shape:
--   * `email_key` is the normalised lookup key (lower-case, trimmed). The typed
--     address is kept in `email` so an operator can read the request as sent.
--   * RLS is enabled with NO policy, and every anon/authenticated privilege is
--     revoked. Only `service_role`, used inside the Edge Function, may write.
--     A browser can therefore neither read a request nor use the table as an
--     account-existence oracle.
--   * One open request row per address (partial unique index). A repeat
--     submission updates that same row instead of filing another, so the table
--     cannot be filled with a hundred copies of one address.
--   * `due_at` records the 30-day service target the public page states. It is
--     not an automated deletion schedule; a person actions the request.

begin;

create table if not exists public.account_deletion_requests (
  id uuid primary key default gen_random_uuid(),
  email text not null,
  email_key text generated always as (lower(btrim(email))) stored,
  reason text,
  status text not null default 'PENDING'
    check (status in ('PENDING', 'IN_PROGRESS', 'COMPLETED', 'REJECTED')),
  request_count integer not null default 1 check (request_count > 0),
  requested_at timestamptz not null default now(),
  last_requested_at timestamptz not null default now(),
  due_at timestamptz not null default (now() + interval '30 days'),
  updated_at timestamptz not null default now(),
  resolved_at timestamptz,
  resolution_note text,
  constraint account_deletion_requests_email_length
    check (char_length(email) between 3 and 254),
  constraint account_deletion_requests_reason_length
    check (reason is null or char_length(reason) <= 500),
  constraint account_deletion_requests_resolution_note_length
    check (resolution_note is null or char_length(resolution_note) <= 1000),
  constraint account_deletion_requests_resolution_shape
    check ((status in ('COMPLETED', 'REJECTED')) = (resolved_at is not null))
);

-- One OPEN request per normalised address. A completed or rejected request no
-- longer blocks a new one, because the first request evidently did not settle
-- the account.
create unique index if not exists ux_account_deletion_requests_open_email
  on public.account_deletion_requests (email_key)
  where status in ('PENDING', 'IN_PROGRESS');

-- Operator lookup by address includes closed rows, so the partial index above
-- is not enough.
create index if not exists ix_account_deletion_requests_email
  on public.account_deletion_requests (email_key);

create index if not exists ix_account_deletion_requests_status_due
  on public.account_deletion_requests (status, due_at);

alter table public.account_deletion_requests enable row level security;

-- No policy is created on purpose: there is no client read or write. The Edge
-- Function uses the service role, which bypasses RLS, and that is the only
-- writer.
revoke all on table public.account_deletion_requests from public, anon, authenticated;
grant select, insert, update, delete on table public.account_deletion_requests to service_role;

-- The single write seam. It normalises again so a direct service call cannot
-- store an unnormalised or oversized address. It returns nothing: callers get
-- no signal about whether an account exists, because it never looks at
-- `public.users` or `auth.users`.
create or replace function public.norfold_file_account_deletion_request(
  p_email text,
  p_reason text default null
)
returns void
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_email text := lower(btrim(coalesce(p_email, '')));
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
begin
  if char_length(v_email) < 3 or char_length(v_email) > 254
     or v_email !~ '^[^[:space:]@]+@[^[:space:]@]+\.[^[:space:]@]+$' then
    raise exception 'invalid deletion request' using errcode = '22023';
  end if;
  if v_reason is not null and char_length(v_reason) > 500 then
    raise exception 'invalid deletion request' using errcode = '22023';
  end if;

  insert into public.account_deletion_requests (email, reason)
  values (v_email, v_reason)
  on conflict (email_key) where status in ('PENDING', 'IN_PROGRESS')
  do update set
    reason = coalesce(public.account_deletion_requests.reason, excluded.reason),
    request_count = public.account_deletion_requests.request_count + 1,
    last_requested_at = now(),
    updated_at = now()
  where public.account_deletion_requests.last_requested_at <= now() - interval '60 seconds'
     or (public.account_deletion_requests.reason is null and excluded.reason is not null);
end;
$$;

revoke all on function public.norfold_file_account_deletion_request(text, text)
  from public, anon, authenticated;
grant execute on function public.norfold_file_account_deletion_request(text, text)
  to service_role;

comment on table public.account_deletion_requests is
  'Public web account-deletion requests. Written only by the account-deletion-request Edge Function through service_role; no client grant and no RLS policy, so it cannot be read or used to test whether an address has an account. A request is not a deletion.';
comment on column public.account_deletion_requests.email is
  'Address as supplied, trimmed. The generated email_key is the normalised lookup key.';
comment on column public.account_deletion_requests.due_at is
  'The 30-day service target shown on the public page. A person actions the request; no worker deletes automatically.';
comment on column public.account_deletion_requests.status is
  'PENDING or IN_PROGRESS are open; COMPLETED and REJECTED are terminal and require resolved_at.';
comment on column public.account_deletion_requests.resolution_note is
  'Internal handling note. Never returned to the requester.';
comment on function public.norfold_file_account_deletion_request(text, text) is
  'Files one public account-deletion request. Normalises the address, refuses malformed input, coalesces repeat submissions into one open row, and never reads account existence.';

commit;
