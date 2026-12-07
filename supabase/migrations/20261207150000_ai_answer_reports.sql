-- Audit 2026-12-07 (NF-FRESH-004): the optional BYOK chat can produce an
-- offensive answer, and the app had no way to report one. Play's generative-AI
-- policy asks for an in-product report path for model output, with the user in
-- control of what is sent.
--
-- What a report carries, and what it deliberately does not:
--   * the provider and model ids the app already knows, never the account's API
--     key (there is no column for a key, a prompt or a conversation);
--   * a SHA-256 digest of the reported answer, so a repeat report is the same
--     receipt without storing the text;
--   * the answer text only when the person explicitly includes it, bounded to
--     the answer's own prefix so unrelated text cannot ride along;
--   * an optional note from the person, bounded like every other report note.
--
-- Reading is split: the reporter sees their own receipts, a moderator holding
-- reports_review sees the queue through RPCs. The table itself grants nothing,
-- so every path is a SECURITY DEFINER function with a pinned search_path.
begin;

create table if not exists public.ai_answer_reports (
  id                text primary key default gen_random_uuid()::text,
  -- D7 precedent: the receipt survives the reporter; only the identity unlinks.
  reporter_user_id  text null references public.users(id) on delete set null,
  -- Provenance is optional: a restored chat turn no longer knows its provider.
  provider_id       text null check (provider_id is null or char_length(provider_id) between 1 and 64),
  model_id          text null check (model_id is null or char_length(model_id) between 1 and 128),
  -- Identity without content. Lowercase hex, always 64 characters.
  answer_digest     text not null check (answer_digest ~ '^[0-9a-f]{64}$'),
  -- Present only when the person chose to include it. Never the conversation.
  answer_excerpt    text null check (answer_excerpt is null or char_length(answer_excerpt) between 1 and 1000),
  reason            text not null check (reason in (
                      'SCAM_OR_MISLEADING',
                      'SPAM_OR_DUPLICATE',
                      'HARASSMENT',
                      'INAPPROPRIATE_CONTENT',
                      'PRIVATE_INFORMATION',
                      'SUSPECTED_STOLEN_OR_ILLEGAL',
                      'OTHER'
                    )),
  detail            text null check (detail is null or char_length(detail) <= 2000),
  status            text not null default 'OPEN'
                      check (status in ('OPEN', 'REVIEWED', 'DISMISSED')),
  reviewer_note     text null check (reviewer_note is null or char_length(reviewer_note) <= 2000),
  reviewed_by       text null references public.users(id) on delete set null,
  reviewed_at       text null,
  created_at        text not null,
  updated_at        text not null
);

-- One receipt per account per answer. The digest is stable across retries even
-- after the chat itself is deleted.
create unique index if not exists ai_answer_reports_dedupe_key
  on public.ai_answer_reports (reporter_user_id, answer_digest);

-- The moderation queue reads open reports oldest first.
create index if not exists ai_answer_reports_queue_idx
  on public.ai_answer_reports (status, created_at);

alter table public.ai_answer_reports enable row level security;
revoke all on table public.ai_answer_reports from public, anon, authenticated;

comment on table public.ai_answer_reports is
  'Play generative-AI safeguard (NF-FRESH-004): per-answer reports from the optional BYOK chat. Holds a digest and only an explicitly included answer excerpt - never an API key, a prompt or a conversation. Client access is RPC-only.';

-- ---------------------------------------------------------------------------
-- The reporter's writer.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_report_ai_answer(
  p_provider_id text,
  p_model_id text,
  p_answer text,
  p_excerpt text,
  p_reason text,
  p_detail text
) returns text
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_now text := to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_detail text := nullif(btrim(coalesce(p_detail, '')), '');
  -- Deliberately not trimmed: the excerpt must stay an exact prefix of the
  -- answer, and some answers begin with a newline or a space.
  v_excerpt text := nullif(p_excerpt, '');
  v_digest text;
  v_existing text;
  v_id text;
  v_count integer;
  v_limit constant integer := 20;
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_answer is null or btrim(p_answer) = '' or char_length(p_answer) > 20000 then
    raise exception 'Report target unavailable' using errcode = 'P0002';
  end if;
  if p_reason is null or p_reason <> all(public.norfold_report_reasons()) then
    raise exception 'Unknown report reason' using errcode = '22023';
  end if;
  if char_length(v_detail) > 2000 then
    raise exception 'Report detail is too long' using errcode = '22023';
  end if;
  if p_provider_id is not null and char_length(p_provider_id) not between 1 and 64 then
    raise exception 'Unknown provider' using errcode = '22023';
  end if;
  if p_model_id is not null and char_length(p_model_id) not between 1 and 128 then
    raise exception 'Unknown model' using errcode = '22023';
  end if;
  -- An included excerpt must be the reported answer's own prefix. This is the
  -- server's check that the person sent the answer they are reporting and not
  -- some other text; it never repairs the value.
  if v_excerpt is not null and char_length(v_excerpt) > 1000 then
    raise exception 'Report excerpt is too long' using errcode = '22023';
  end if;
  if v_excerpt is not null and left(p_answer, char_length(v_excerpt)) <> v_excerpt then
    raise exception 'Report target unavailable' using errcode = 'P0002';
  end if;

  v_digest := encode(sha256(convert_to(p_answer, 'UTF8')), 'hex');

  -- One writer per account at a time, so a double tap cannot race the dedupe
  -- key and a retry always reads the same receipt.
  perform pg_advisory_xact_lock(hashtextextended('norfold_ai_report:' || v_uid, 0));

  select r.id into v_existing
    from public.ai_answer_reports r
   where r.reporter_user_id = v_uid
     and r.answer_digest = v_digest;
  if v_existing is not null then
    return v_existing;
  end if;

  -- The limit belongs to this queue only: a run of answer reports can never
  -- stop someone reporting a person or a post, and the reverse is also true.
  select count(*) into v_count
    from public.ai_answer_reports r
   where r.reporter_user_id = v_uid
     and r.created_at >= to_char(
       (clock_timestamp() at time zone 'utc') - interval '24 hours',
       'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  if v_count >= v_limit then
    raise exception 'REPORT_LIMIT_REACHED' using errcode = 'P0001';
  end if;

  insert into public.ai_answer_reports(
    id, reporter_user_id, provider_id, model_id, answer_digest, answer_excerpt,
    reason, detail, status, created_at, updated_at)
  values (
    gen_random_uuid()::text, v_uid, p_provider_id, p_model_id, v_digest, v_excerpt,
    p_reason, v_detail, 'OPEN', v_now, v_now)
  returning id into v_id;

  return v_id;
end;
$$;

revoke all on function public.norfold_report_ai_answer(text, text, text, text, text, text)
  from public, anon;
grant execute on function public.norfold_report_ai_answer(text, text, text, text, text, text)
  to authenticated;

comment on function public.norfold_report_ai_answer(text, text, text, text, text, text) is
  'Report one AI answer (NF-FRESH-004). Returns a stable receipt id. Stores a digest always, and the answer text only as an explicitly included prefix; never a key, prompt or conversation.';

-- ---------------------------------------------------------------------------
-- The reporter's receipts. Only status - never the moderated note.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_my_ai_reports()
returns table (
  id text,
  reason text,
  status text,
  created_at text
)
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select r.id, r.reason, r.status, r.created_at
    from public.ai_answer_reports r
   where r.reporter_user_id = auth.uid()::text
   order by r.created_at desc, r.id asc
   limit 100;
$$;

revoke all on function public.norfold_my_ai_reports() from public, anon;
grant execute on function public.norfold_my_ai_reports() to authenticated;

-- ---------------------------------------------------------------------------
-- The moderation queue. reports_review is the same capability the content
-- queue uses; a reviewer does not need a second grant to see answer reports.
-- ---------------------------------------------------------------------------
create or replace function public.norfold_staff_ai_reports(p_limit integer default 50)
returns table (
  id text,
  provider_id text,
  model_id text,
  reason text,
  detail text,
  answer_excerpt text,
  status text,
  created_at text
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
begin
  if not public.norfold_can('reports_review') then
    raise exception 'You may not read answer reports' using errcode = '42501';
  end if;
  return query
    select r.id, r.provider_id, r.model_id, r.reason, r.detail,
           r.answer_excerpt, r.status, r.created_at
      from public.ai_answer_reports r
     where r.status = 'OPEN'
     order by r.created_at asc, r.id asc
     limit least(greatest(coalesce(p_limit, 50), 1), 200);
end;
$$;

revoke all on function public.norfold_staff_ai_reports(integer) from public, anon;
grant execute on function public.norfold_staff_ai_reports(integer) to authenticated;

create or replace function public.norfold_staff_review_ai_report(
  p_id text,
  p_status text,
  p_note text
) returns boolean
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_note text := nullif(btrim(coalesce(p_note, '')), '');
  v_now text := to_char(clock_timestamp() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
  v_updated integer;
begin
  if not public.norfold_can('reports_review') then
    raise exception 'You may not review answer reports' using errcode = '42501';
  end if;
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_status is null or p_status not in ('REVIEWED', 'DISMISSED') then
    raise exception 'Unknown review status' using errcode = '22023';
  end if;
  if char_length(v_note) > 2000 then
    raise exception 'Review note is too long' using errcode = '22023';
  end if;
  update public.ai_answer_reports r
     set status = p_status, reviewer_note = v_note, reviewed_by = v_uid,
         reviewed_at = v_now, updated_at = v_now
   where r.id = p_id and r.status = 'OPEN';
  get diagnostics v_updated = row_count;
  return v_updated = 1;
end;
$$;

revoke all on function public.norfold_staff_review_ai_report(text, text, text) from public, anon;
grant execute on function public.norfold_staff_review_ai_report(text, text, text) to authenticated;

comment on function public.norfold_staff_review_ai_report(text, text, text) is
  'Close one answer report as REVIEWED or DISMISSED. reports_review only; a report already closed is not rewritten.';

commit;
