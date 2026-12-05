-- Norfold — feedback cleanup claim: land the disambiguation in production.
--
-- 20261204101000 created `norfold_claim_feedback_cleanup` with
-- `returns table (attachment_id text, object_key text, reason text)`. In
-- PL/pgSQL an OUT column is also a variable, so an unqualified reference to
-- one of those names inside the body is ambiguous at RUNTIME:
--
--   ERROR: 42702: column reference "attachment_id" is ambiguous
--   DETAIL: It could refer to either a PL/pgSQL variable or a table column.
--
-- 20261204110000 was applied to production, then edited in place twice to
-- name the queue constraint and to alias the orphan branch's RETURNING list.
-- `supabase db push` records the version, so those edits never re-ran: the
-- deployed body still had `returning attachment_id, object_key, reason`, and
-- every sweep failed with 42702 — the edge function turned that into a 502
-- and the scheduled cleanup workflow stayed red.
--
-- This version carries that corrected body under a new version number so the
-- fix actually reaches the database. The claim, its grants and its return
-- shape are unchanged; the only difference from the recorded 20261204110000
-- is the `as ins` alias on the orphan-branch insert and its qualified
-- RETURNING list.

create or replace function public.norfold_claim_feedback_cleanup(p_limit integer default 100)
returns table (attachment_id text, object_key text, reason text)
language plpgsql
volatile
security definer
set search_path = public, pg_temp
as $$
declare
  v_cap integer := greatest(0, least(coalesce(p_limit, 100), 100));
  v_remaining integer := 0;
  v_ids text[];
  v_keys text[];
  v_reasons text[];
  v_count integer;
begin
  if current_setting('transaction_isolation') <> 'read committed' then
    raise exception 'Feedback cleanup requires READ COMMITTED' using errcode = '25001';
  end if;
  if v_cap = 0 then
    return;
  end if;

  -- A) Abandoned drafts (never linked, older than the 24h grace). The update
  -- holds each row lock and stamps the tombstone in the same statement, so a
  -- concurrent submit either linked the row first (then it is excluded here) or
  -- observes `retiring_at` and refuses.
  with picked as (
    select a.id
      from public.feedback_attachments a
     where a.feedback_id is null
       and a.retiring_at is null
       and a.created_at <= clock_timestamp() - interval '24 hours'
     order by a.id
     limit v_cap
     for update skip locked
  ), marked as (
    update public.feedback_attachments a
       set retiring_at = clock_timestamp(),
           cleanup_attempts = a.cleanup_attempts + 1
      from picked p
     where a.id = p.id
    returning a.id, a.object_key
  )
  select coalesce(array_agg(m.id order by m.id), array[]::text[]),
         coalesce(array_agg(m.object_key order by m.id), array[]::text[])
    into v_ids, v_keys
    from marked m;

  v_count := coalesce(array_length(v_ids, 1), 0);
  if v_count > 0 then
    insert into public.feedback_attachment_cleanup_queue
      (attachment_id, object_key, reason, not_before, leased_at, attempts)
    select u.id, u.key, 'ABANDONED', clock_timestamp(), clock_timestamp(), 1
      from unnest(v_ids, v_keys) as u(id, key)
    on conflict on constraint feedback_attachment_cleanup_queue_object_key_key do update
      set leased_at = clock_timestamp(),
          attempts = feedback_attachment_cleanup_queue.attempts + 1;
    return query
      select u.id, u.key, 'ABANDONED'::text
        from unnest(v_ids, v_keys) as u(id, key);
  end if;

  v_remaining := v_cap - v_count;
  if v_remaining <= 0 then
    return;
  end if;

  -- B) Keys already queued (a metadata-delete cascade, an earlier abandoned
  -- claim, or an orphan from C). Lease a bounded batch; a stale lease is
  -- reclaimable after 15 minutes so a crash never strands a key.
  with due as (
    select q.id
      from public.feedback_attachment_cleanup_queue q
     where q.not_before <= clock_timestamp()
       and (q.leased_at is null
            or q.leased_at <= clock_timestamp() - interval '15 minutes')
     order by q.object_key
     limit v_remaining
     for update skip locked
  ), leased as (
    update public.feedback_attachment_cleanup_queue q
       set leased_at = clock_timestamp(),
           attempts = q.attempts + 1
      from due
     where q.id = due.id
    returning q.attachment_id, q.object_key, q.reason
  )
  select coalesce(array_agg(l.attachment_id order by l.object_key), array[]::text[]),
         coalesce(array_agg(l.object_key order by l.object_key), array[]::text[]),
         coalesce(array_agg(l.reason order by l.object_key), array[]::text[])
    into v_ids, v_keys, v_reasons
    from leased l;

  v_count := coalesce(array_length(v_ids, 1), 0);
  if v_count > 0 then
    return query
      select u.id, u.key, u.reason
        from unnest(v_ids, v_keys, v_reasons) as u(id, key, reason);
  end if;

  v_remaining := v_remaining - v_count;
  if v_remaining <= 0 then
    return;
  end if;

  -- C) Orphaned uploads: the bytes landed but the staging RPC never recorded a
  -- row (upload succeeded, then the client or session died before the RPC).
  -- Only the exact key shape this channel writes, older than the same 24h
  -- grace, and not already known. The queue insert is the idempotent claim.
  with due as (
    select o.name as object_key
      from storage.objects o
     where o.bucket_id = 'norfold-feedback-attachments'
       and o.created_at <= clock_timestamp() - interval '24 hours'
       and o.name ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf|txt)$'
       and not exists (
         select 1 from public.feedback_attachments a where a.object_key = o.name
       )
       and not exists (
         select 1 from public.feedback_attachment_cleanup_queue q where q.object_key = o.name
       )
     order by o.name
     limit v_remaining
  ), queued as (
    insert into public.feedback_attachment_cleanup_queue as ins
      (attachment_id, object_key, reason, not_before, leased_at, attempts)
    select regexp_replace(split_part(d.object_key, '/', 2), '\.[a-z]+$', ''),
           d.object_key, 'ORPHAN', clock_timestamp(), clock_timestamp(), 1
      from due d
    on conflict on constraint feedback_attachment_cleanup_queue_object_key_key do nothing
    -- Qualify the returning list: the function's OUT columns carry the same
    -- names, so bare `attachment_id, object_key, reason` is ambiguous at run
    -- time even though the migration itself applies cleanly.
    returning ins.attachment_id, ins.object_key, ins.reason
  )
  select coalesce(array_agg(q.attachment_id order by q.object_key), array[]::text[]),
         coalesce(array_agg(q.object_key order by q.object_key), array[]::text[]),
         coalesce(array_agg(q.reason order by q.object_key), array[]::text[])
    into v_ids, v_keys, v_reasons
    from queued q;

  if coalesce(array_length(v_ids, 1), 0) > 0 then
    return query
      select u.id, u.key, u.reason
        from unnest(v_ids, v_keys, v_reasons) as u(id, key, reason);
  end if;
end;
$$;

revoke all on function public.norfold_claim_feedback_cleanup(integer)
  from public, anon, authenticated;
grant execute on function public.norfold_claim_feedback_cleanup(integer) to service_role;

comment on function public.norfold_claim_feedback_cleanup(integer) is
  $comment$Feedback cleanup claim (service-role only): atomically tombstones abandoned drafts (retiring_at plus a queue row under the row lock), leases already-queued keys, and adopts orphaned uploads that never got a metadata row. A linked attachment is never claimed. READ COMMITTED only; the worker removes bytes through the Storage API, then calls norfold_feedback_cleanup_done. The conflict target is named by constraint so the OUT column object_key cannot shadow it.$comment$;
