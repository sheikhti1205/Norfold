-- Report document attachments: bounded PDF and plain-text files.
--
-- Additive and forward-only: no applied migration is edited; the replaced
-- functions keep their existing signatures.
--
-- What this migration does:
--   1. the private report-media bucket accepts the two document types;
--   2. `norfold_stage_upload` keeps its exact signature (old photo-only clients
--      keep working) and gains a document branch: pdf/txt extensions, no
--      dimensions, the same 8 MiB ceiling, a stored-metadata type check and a
--      required stored size;
--   3. an owner-scoped attachment delete RPC, so the editor can remove a
--      document. Deleting an attachment already enqueues its exact object key
--      through `attachments_report_media_cleanup` (20261102120000), so bytes
--      are swept by the existing worker.
begin;

-- ---------------------------------------------------------------------------
-- 1. Bucket: the two document types join the existing photo allowlist.
-- ---------------------------------------------------------------------------
-- Hosted postgres may update storage.buckets. The NOSUPERUSER replay role
-- deliberately has SELECT only, so the same bytes must be a no-op there; the
-- bucket already carries this allowlist from the first application.
do $rd_bucket$
begin
  if pg_catalog.to_regclass('storage.buckets') is not null then
    if pg_catalog.has_table_privilege('storage.buckets', 'UPDATE') then
      update storage.buckets
         set allowed_mime_types = array[
               'image/jpeg','image/png','image/webp','image/gif',
               'application/pdf','text/plain'
             ]
       where id = 'norfold-report-media';
    end if;
  end if;
end $rd_bucket$;

-- ---------------------------------------------------------------------------
-- 2. Governed staging, extended in place.
-- ---------------------------------------------------------------------------
-- The signature is unchanged on purpose: a deployed old client sends photos and
-- must observe exactly the old behaviour. A document is identified by its
-- declared MIME, gets a derived extension, and must not carry pixel dimensions.
create or replace function public.norfold_stage_upload(
  p_id text,
  p_object_key text,
  p_file_name text,
  p_mime_type text,
  p_file_size bigint,
  p_width integer default null,
  p_height integer default null
)
returns text
language plpgsql
security definer
set search_path = public, pg_temp, storage
as $$
declare
  v_uid text := auth.uid()::text;
  v_ext text;
  v_key text;
  v_object_size bigint;
  v_object_mime text;
  v_is_document boolean := p_mime_type in ('application/pdf', 'text/plain');
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_id is null
     or p_id !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$' then
    raise exception 'Invalid upload id' using errcode = '22023';
  end if;
  v_ext := case p_mime_type
    when 'image/jpeg' then 'jpg'
    when 'image/png' then 'png'
    when 'image/webp' then 'webp'
    when 'image/gif' then 'gif'
    when 'application/pdf' then 'pdf'
    when 'text/plain' then 'txt'
  end;
  if v_ext is null then
    -- Keep the exact old photo-only message for an image (and a null type, which
    -- the old client could only send for a photo); a non-image is a document
    -- attempt and gets the file wording.
    raise exception '%',
      case when p_mime_type is null or p_mime_type like 'image/%' then 'Unsupported photo type'
           else 'Unsupported file type' end
      using errcode = '22023';
  end if;
  if p_file_name is null or char_length(btrim(p_file_name)) not between 1 and 120 then
    raise exception 'Invalid file name' using errcode = '22023';
  end if;
  if p_file_size is null or p_file_size < 1 or p_file_size > 8388608 then
    raise exception '% is too large',
      case when v_is_document then 'Document' else 'Photo' end
      using errcode = '22023';
  end if;
  if v_is_document then
    -- A document has no intrinsic pixel size. Refusing a hint here keeps the
    -- attachment row honest and stops a document entering image layout paths.
    if p_width is not null or p_height is not null then
      raise exception 'Documents do not have dimensions' using errcode = '22023';
    end if;
  else
    if (p_width is null) <> (p_height is null)
       or (p_width is not null and (p_width < 1 or p_width > 8192))
       or (p_height is not null and (p_height < 1 or p_height > 8192)) then
      raise exception 'Invalid photo dimensions' using errcode = '22023';
    end if;
  end if;

  -- The key is derived, not trusted: caller folder + the staging id + the
  -- extension implied by the declared type. A client cannot point a staging
  -- row at another object, another account's folder, or a different file.
  v_key := v_uid || '/' || p_id || '.' || v_ext;
  if p_object_key is distinct from v_key then
    raise exception 'Staged object does not match this upload' using errcode = '22023';
  end if;

  select (o.metadata ->> 'size')::bigint, o.metadata ->> 'mimetype'
    into v_object_size, v_object_mime
    from storage.objects o
   where o.bucket_id = 'norfold-report-media'
     and o.name = v_key;
  if not found then
    raise exception '%',
      case when v_is_document then
        'Uploaded file was not found in storage'
        else 'Uploaded photo was not found in storage' end
      using errcode = '22023';
  end if;
  if v_is_document then
    -- A document shares the photo bucket, so the declared type and the stored
    -- size must both be positively confirmed from Storage metadata. The photo
    -- branch below keeps its original nullable-size tolerance unchanged.
    if v_object_size is null then
      raise exception 'Uploaded file size could not be verified' using errcode = '22023';
    end if;
    if v_object_mime is distinct from p_mime_type then
      raise exception 'Uploaded file type does not match' using errcode = '22023';
    end if;
  end if;
  if v_object_size is not null and v_object_size <> p_file_size then
    raise exception '%',
      case when v_is_document then
        'Uploaded file size does not match'
        else 'Uploaded photo size does not match' end
      using errcode = '22023';
  end if;

  insert into public.uploads (
    id, user_id, file_name, mime_type, file_size, file_url, object_key,
    created_at, width, height
  ) values (
    p_id, v_uid, btrim(p_file_name), p_mime_type, p_file_size::integer, v_key, v_key,
    to_char(now() at time zone 'utc', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'),
    p_width, p_height
  );
  return p_id;
end;
$$;

revoke all on function public.norfold_stage_upload(text,text,text,text,bigint,integer,integer)
  from public, anon;
grant execute on function public.norfold_stage_upload(text,text,text,text,bigint,integer,integer)
  to authenticated;

-- ---------------------------------------------------------------------------
-- 3. Owner-scoped attachment removal.
-- ---------------------------------------------------------------------------
-- The update RPC writes report metadata only, so removal needs its own narrow
-- path. The post id + owner is locked first, the attachment must belong to that
-- post, and the existing AFTER DELETE trigger records the exact storage key for
-- the cleanup worker. A non-document attachment is removable by the same call;
-- the UI only exposes documents today.
create or replace function public.norfold_remove_post_attachment_client(
  p_post_id text,
  p_attachment_id text
)
returns boolean
language plpgsql
security definer
set search_path = public, pg_temp
as $$
declare
  v_uid text := auth.uid()::text;
  v_count integer := 0;
begin
  if v_uid is null then
    raise exception 'Not authenticated' using errcode = '28000';
  end if;
  if p_post_id is null or p_attachment_id is null then
    raise exception 'Invalid attachment' using errcode = '22023';
  end if;
  perform 1
    from public.item_posts
   where id = p_post_id and user_id = v_uid
   for update;
  if not found then
    raise exception 'Report not found or not yours' using errcode = '42501';
  end if;
  delete from public.attachments
   where id = p_attachment_id and post_id = p_post_id;
  get diagnostics v_count = row_count;
  if v_count <> 1 then
    raise exception 'Attachment not found' using errcode = '22023';
  end if;
  return true;
end;
$$;

revoke all on function public.norfold_remove_post_attachment_client(text,text)
  from public, anon;
grant execute on function public.norfold_remove_post_attachment_client(text,text)
  to authenticated;

commit;
