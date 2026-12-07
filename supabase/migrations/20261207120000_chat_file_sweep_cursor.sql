-- Audit 2026-12-07 (NF-FRESH-001): every cursor write raised, so the sweep
-- restarted at the bucket root on every capped run.
--
-- 20261117124000_chat_file_sweep_state.sql validated the saved folder with
-- `position(chr(0) in p_folder)`. PostgreSQL cannot store a NUL byte in `text`,
-- and `chr(0)` itself raises `null character not permitted`, so the predicate
-- never rejected a NUL that cannot exist: it aborted the call for every
-- non-NULL folder, including the empty string that means the bucket root.
-- `saveState` threw, the worker swallowed the failure as a best-effort cursor
-- write, and each capped run re-listed the same first page — exactly the
-- restart the cursor was added to fix.
--
-- The applied migration is left as it was; the function is replaced here. The
-- length and leading-slash guards stay, because those reject a Storage path
-- shape. There is deliberately no character test: text has no NUL to find.
--
-- Still separate, deliberately not in this file: null-folder/offset queue
-- semantics and a durable cross-instance lease. This migration only restores
-- the read/save/clear contract the worker already calls.
begin;

create or replace function public.norfold_chat_file_sweep_state(
  p_action text,
  p_queue jsonb default '[]'::jsonb,
  p_folder text default null,
  p_offset integer default 0
)
returns jsonb
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_row public.chat_file_sweep_state;
begin
  if p_action = 'read' then
    select * into v_row from public.chat_file_sweep_state where id;
    if not found then
      return null;
    end if;
    return jsonb_build_object('queue', v_row.queue, 'folder', v_row.folder, 'offset', v_row.page_offset);
  end if;

  if p_action = 'clear' then
    delete from public.chat_file_sweep_state where id;
    return jsonb_build_object('ok', true);
  end if;

  if p_action <> 'save' then
    raise exception 'invalid sweep action' using errcode = '22023';
  end if;

  if p_queue is null
     or jsonb_typeof(p_queue) <> 'array'
     or jsonb_array_length(p_queue) > 1000
     or exists (
       select 1 from jsonb_array_elements(p_queue) element
       where jsonb_typeof(element) <> 'string'
          or length(element #>> '{}') > 1024
          or left(element #>> '{}', 1) = '/'
     ) then
    raise exception 'invalid sweep queue' using errcode = '22023';
  end if;
  if p_folder is not null
     and (length(p_folder) > 1024 or left(p_folder, 1) = '/') then
    raise exception 'invalid sweep folder' using errcode = '22023';
  end if;
  if p_offset is null or p_offset < 0 or p_offset > 100000000 then
    raise exception 'invalid sweep offset' using errcode = '22023';
  end if;

  insert into public.chat_file_sweep_state(id, queue, folder, page_offset, updated_at)
  values (true, p_queue, p_folder, p_offset, now())
  on conflict (id) do update
    set queue = excluded.queue,
        folder = excluded.folder,
        page_offset = excluded.page_offset,
        updated_at = now();

  return jsonb_build_object('ok', true);
end;
$$;

comment on function public.norfold_chat_file_sweep_state(text, jsonb, text, integer)
  is $cmt$Read/save/clear the one-row chat-file sweep cursor. A save accepts any bounded Storage folder path, including the empty string (bucket root) and NULL (cycle complete); no character is rejected, because text cannot hold a NUL.$cmt$;

revoke all on function public.norfold_chat_file_sweep_state(text, jsonb, text, integer)
  from public, anon, authenticated;
grant execute on function public.norfold_chat_file_sweep_state(text, jsonb, text, integer)
  to service_role;

commit;
