-- Norfold — the reader's own Liked / Disliked collection (§8).
--
-- WHY A NEW READER. P11 (20261102120000) revoked direct SELECT on
-- `public.reactions`, so a client can no longer discover which reports it
-- reacted to. `norfold_feed_reaction_state_client` only decorates a list of
-- post ids the caller already holds; it cannot enumerate a collection. The
-- Liked / Disliked page therefore needs a reader whose FROM is the caller's
-- own reaction membership, not a page of public reports filtered afterwards.
--
-- WHAT THIS FILE ADDS. One function:
--   public.norfold_query_my_reactions_client(
--     p_kind, p_type, p_category, p_status, p_q,
--     p_date_from, p_date_to, p_cursor_created_at, p_cursor_id,
--     p_order, p_limit)
--
--   * Caller only. The function takes no user id: membership is always
--     `reactions.user_id = auth.uid()`. An unauthenticated call is refused.
--   * Membership BEFORE the query and pagination. The join is
--     `reactions r on r.post_id = p.id and r.user_id = auth.uid()`, so a
--     report the caller never reacted to cannot enter the set, and
--     `count(*) over()` / the keyset cursor are evaluated over that membership
--     set only. A match on page 2 is therefore a real match, not an artefact of
--     filtering an arbitrary page of the public feed.
--   * The Liked / Disliked vocabulary. `p_kind` is `LIKED` (canonical LIKE plus
--     the historical LOVE alias), `DISLIKE`'s own collection (`DISLIKED`), or
--     null for both. The historical HELP/SUPPORT/WOW kinds are deliberately
--     excluded: they are not a Like or a Dislike. Any other value is rejected.
--   * Existing visibility. This is a SECURITY DEFINER reader, so item_posts RLS
--     does not run for it. Visibility is applied explicitly with the canonical
--     `norfold_can_read_post(id)` atom (author OR PUBLISHED), exactly as the
--     feed and match readers do. A hidden, removed or pending report the caller
--     may not read never appears, even when the caller reacted to it before it
--     was taken down.
--   * One query, no N+1. Aggregates and attachments are correlated subqueries
--     on the row, the same shape as `norfold_query_posts_client`; the reader
--     never first fetches ids and then asks per report.
--   * The existing projection. The returned columns and their order are the
--     feed's, including `reaction_counts` (LIKE folded to LOVE),
--     `reaction_total`, `my_reaction`, `blocked_author` and the trailing
--     `view_count`, so the app's existing `mapClientPost` consumes it with no
--     second row dialect. `my_reaction` is the caller's own row on that report.
--   * Pagination and ordering mirror the feed: post `created_at`/`id` keyset,
--     newest or oldest, page size capped at 20.
--
-- Grants: SECURITY DEFINER needs no table grant for the caller; the function is
-- revoked from PUBLIC and anon and granted only to authenticated. No policy or
-- column grant on `reactions` is restored.
--
-- Behavioural guard: supabase/tests/verify_20261204100000_my_reactions_reader.sql

begin;

create or replace function public.norfold_query_my_reactions_client(
  p_kind text default null,
  p_type text default null,
  p_category text default null,
  p_status text default null,
  p_q text default null,
  p_date_from text default null,
  p_date_to text default null,
  p_cursor_created_at text default null,
  p_cursor_id text default null,
  p_order text default 'desc',
  p_limit integer default 10
)
returns table (
  id text,
  user_id text,
  type text,
  title text,
  description text,
  category text,
  status text,
  event_date text,
  latitude double precision,
  longitude double precision,
  location_label text,
  youtube_url text,
  created_at text,
  updated_at text,
  author_username text,
  author_email_verified integer,
  author_phone_verified integer,
  author_avatar_url text,
  author_created_at text,
  like_count bigint,
  dislike_count bigint,
  rating_avg numeric,
  rating_count bigint,
  comment_count bigint,
  attachments jsonb,
  total_count bigint,
  reaction_counts jsonb,
  reaction_total bigint,
  my_reaction text,
  blocked_author boolean,
  view_count bigint
)
language plpgsql
stable
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
begin
  if v_uid is null or v_uid = '' then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_kind is not null and p_kind not in ('LIKED', 'DISLIKED') then
    raise exception 'Invalid reaction collection' using errcode = '22023';
  end if;

  return query
  with filtered as (
    select
      p.*,
      coalesce(view_post.view_count, 0) as view_count,
      u.username as author_username,
      u.email_verified as author_email_verified,
      u.phone_verified as author_phone_verified,
      u.avatar_url as author_avatar_url,
      u.created_at as author_created_at,
      (select count(r.id) from public.reactions r where r.post_id = p.id and r.type = 'LIKE') as like_count,
      (select count(r.id) from public.reactions r where r.post_id = p.id and r.type = 'DISLIKE') as dislike_count,
      (select avg(ra.score) from public.ratings ra where ra.post_id = p.id) as rating_avg,
      (select count(ra.id) from public.ratings ra where ra.post_id = p.id) as rating_count,
      (select count(c.id) from public.comments c where c.post_id = p.id) as comment_count,
      coalesce((
        select jsonb_agg(
          jsonb_build_object(
            'id', a.id,
            'post_id', a.post_id,
            'file_url', a.file_url,
            'mime_type', a.mime_type,
            'file_name', a.file_name,
            'file_size', a.file_size,
            'created_at', a.created_at,
            'display_order', a.display_order,
            'width', a.width,
            'height', a.height
          ) order by a.display_order asc, a.created_at asc, a.id asc
        )
        from attachments a
        where a.post_id = p.id
      ), '[]'::jsonb) as attachments,
      count(*) over() as total_count,
      coalesce((
        select jsonb_object_agg(t.kind, t.n)
        from (
          select case when r.type = 'LIKE' then 'LOVE' else r.type end as kind,
                 count(*) as n
          from public.reactions r
          where r.post_id = p.id
          group by 1
        ) t
      ), '{}'::jsonb) as reaction_counts,
      (select count(r.id) from public.reactions r where r.post_id = p.id) as reaction_total,
      -- The membership join already pins this row to the caller's own
      -- reaction, so the projected kind is the same row, not a second lookup.
      r.type as my_reaction
    from public.reactions r
    join public.norfold_visible_posts p on p.id = r.post_id
    join public.item_posts view_post on view_post.id = p.id
    join public.users u on u.id = p.user_id
    where
      r.user_id = v_uid
      -- The collection boundary: LIKE and its historical LOVE alias are the
      -- Liked side; DISLIKE is the Disliked side; every other kind is outside
      -- this page. null means "both sides", never "any kind".
      and (
        p_kind is null
          and r.type in ('LIKE', 'LOVE', 'DISLIKE')
        or p_kind = 'LIKED' and r.type in ('LIKE', 'LOVE')
        or p_kind = 'DISLIKED' and r.type = 'DISLIKE'
      )
      -- Definer read: the view is a security_invoker projection, and the
      -- policy that would apply it does not run as the function owner.
      and public.norfold_can_read_post(p.id)
      and (p_type is null or p.type = p_type)
      and (p_category is null or p.category = p_category)
      and (p_status is null or p.status = p_status)
      and (
        p_q is null
        or lower(p.title) like '%' || lower(p_q) || '%'
        or lower(p.description) like '%' || lower(p_q) || '%'
      )
      and (p_date_from is null or p.event_date >= p_date_from)
      and (p_date_to is null or p.event_date <= p_date_to)
  )
  select
    filtered.id,
    filtered.user_id,
    filtered.type,
    filtered.title,
    filtered.description,
    filtered.category,
    filtered.status,
    filtered.event_date,
    filtered.latitude,
    filtered.longitude,
    filtered.location_label,
    filtered.youtube_url,
    filtered.created_at,
    filtered.updated_at,
    filtered.author_username,
    filtered.author_email_verified,
    filtered.author_phone_verified,
    filtered.author_avatar_url,
    filtered.author_created_at,
    filtered.like_count,
    filtered.dislike_count,
    filtered.rating_avg,
    filtered.rating_count,
    filtered.comment_count,
    filtered.attachments,
    filtered.total_count,
    filtered.reaction_counts,
    filtered.reaction_total,
    filtered.my_reaction,
    filtered.blocked_author,
    filtered.view_count
  from filtered
  where
    p_cursor_created_at is null
    or (
      p_order = 'asc'
      and (
        filtered.created_at > p_cursor_created_at
        or (filtered.created_at = p_cursor_created_at and filtered.id > coalesce(p_cursor_id, ''))
      )
    )
    or (
      p_order <> 'asc'
      and (
        filtered.created_at < p_cursor_created_at
        or (filtered.created_at = p_cursor_created_at and filtered.id < coalesce(p_cursor_id, ''))
      )
    )
  order by
    (case when p_order = 'asc' then filtered.created_at end) asc,
    (case when p_order = 'asc' then filtered.id end) asc,
    (case when p_order <> 'asc' then filtered.created_at end) desc,
    (case when p_order <> 'asc' then filtered.id end) desc
  limit least(greatest(p_limit, 0), 20);
end;
$$;

revoke all on function public.norfold_query_my_reactions_client(text, text, text, text, text, text, text, text, text, text, integer) from public, anon;
grant execute on function public.norfold_query_my_reactions_client(text, text, text, text, text, text, text, text, text, text, integer) to authenticated;

comment on function public.norfold_query_my_reactions_client(text, text, text, text, text, text, text, text, text, text, integer)
  is $cmt$Norfold Liked / Disliked collection reader (authenticated): only the caller's own reaction membership (auth.uid(), no user-id argument), joined to norfold_visible_posts with the explicit norfold_can_read_post atom. p_kind LIKED = LIKE + historical LOVE, DISLIKED = DISLIKE, null = both; HELP/SUPPORT/WOW are excluded. Membership is applied before the query, total_count and keyset pagination. Returns the feed's exact projection (reaction_counts, reaction_total, my_reaction, blocked_author, view_count) so existing rows map unchanged. Page size clamped to 20.$cmt$;

commit;
