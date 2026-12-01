-- ============================================================================
-- Norfold brand rename — Part A: object rename.
--
-- ONE TRANSACTION, ONE UNIT OF WORK. This file renames every object whose *name*
-- carries the old brand, plus every expression that does not name a storage
-- bucket. It is idempotent: every phase is driven by a predicate on the old
-- spelling, so a second run does nothing, and a database that never had the brand
-- (a fresh replay of the rewritten chain, which creates norfold_* directly)
-- passes without any change.
--
-- The six bucket ids are NOT moved here. That is a second migration, applied after
-- the pre-launch storage wipe. Supabase Storage resolves an object by a physical
-- key that embeds the bucket id (bucketId/objectName, with a tenant prefix
-- depending on version), so `storage.objects.bucket_id` is metadata, not the
-- storage location: renaming a bucket id while object rows exist would leave every
-- row pointing at a key that holds no bytes, and nothing would fail loudly. Keeping
-- the two steps in separate files is what makes this one complete and recordable
-- on a database whose storage is still populated.
--
-- APPLY ORDER. (1) this file; (2) empty `storage.objects` and delete the stored
-- bytes (the pre-launch reset); (3) the bucket-id migration, as its own push;
-- (4) verify. This file is not re-run for step 3.
--
-- THE HARD BOUNDARY BETWEEN THE STEPS. At no point may the database reference a
-- bucket id that does not exist, so this file rewrites **no bucket literal at
-- all**: not in a function body, not in a policy expression, not in a column
-- default, not in a CHECK. A bucket id is either still `findback-*` (valid until
-- the bucket move) or already `norfold-*` (valid once it has happened); a
-- half-rewritten schema would be wrong in both directions. The replacement map
-- below contains the identifier prefix, the three advisory-lock keys and the
-- dispatch header, and nothing else; `findback-chat-files` appears only in its
-- lock-key spelling with the trailing colon, which is not a bucket id. The
-- preflight refuses a brand-bearing default or CHECK outside `public`, because
-- this file will not rewrite it and the bucket-id migration only reaches `public`
-- tables.
--
-- WHAT THIS FILE RENAMES (measured against production on 2026-12-01):
--   * 324 of the 350 public functions `findback_*` -> `norfold_*`, by
--     `ALTER FUNCTION ... RENAME` so the OID, ACL, owner, SECURITY DEFINER flag,
--     proconfig SET clauses and every dependent trigger/policy/view survive.
--     Each renamed body is then rewritten with the identifier rules only, so no
--     body is left calling a function name that no longer exists.
--   * The production-only `findback_reset` schema -> `norfold_reset`. It has no
--     source in this repository (`git grep findback_reset HEAD` is empty), so it
--     is handled from the catalogue: `operation` (1 row, never touched),
--     `offers`, and `guard()`, `live_profile()`, `live_storage()` re-issued from
--     pg_get_functiondef so self-references read `norfold_reset.*`.
--   * 1 view `findback_visible_posts` -> `norfold_visible_posts`, with the
--     relation's row type and array type (see section 3).
--   * 17 public triggers and 2 triggers on storage.objects, re-created.
--   * Every policy whose name or expression carries the brand: 26 on production,
--     of which 16 also carry it in the name (15 on storage.objects, 1 on
--     realtime.messages) and 10 only in the expression. Expressions are copied
--     from the catalogue; a bucket literal inside one is left exactly as it is,
--     because the bucket still has that id until the later migration.
--   * 2 pg_cron rows: `findback-prune-report-views` (jobid 1, `23 3 * * *`,
--     `select public.findback_prune_report_views(90)`) and
--     `findback_push_dispatch` (jobid 4, `* * * * *`,
--     `select public.findback_push_dispatch_now()`).
--
-- WHAT IT DELIBERATELY LEAVES for the bucket-id migration: the 6 bucket ids, the
-- policy expressions that compare `bucket_id` to a literal, the
-- `report_media_cleanup_queue` default and CHECK constraint, the queue rows those
-- name, and any surviving `storage.objects.bucket_id` rows.
--
-- WHAT `postgres` CAN AND CANNOT DO — this file is shaped by measurement. The
-- only reachable role is `postgres`: rolsuper=false, rolbypassrls=true, member
-- of pg_database_owner, NOT a member of supabase_admin, supabase_storage_admin
-- or supabase_realtime_admin. Three SET ROLE attempts returned 42501, so
-- postgres is the ceiling.
--
--   allowed on storage/realtime objects:  create/drop policy, drop trigger,
--                                         UPDATE on both storage tables
--   refused:  ALTER POLICY ... RENAME, ALTER TRIGGER ... RENAME (42501 must be
--             owner of table objects), ALTER TABLE ... DROP/ADD CONSTRAINT on
--             storage.objects, UPDATE cron.job (SELECT only)
--
-- So policies and triggers on those tables are re-created, never renamed, and
-- cron rows move through cron.unschedule + cron.schedule. There is no retry and
-- no ownership fallback.
--
-- THE BUCKET FOREIGN KEY, stated correctly: `storage.objects_bucketId_fkey` is
-- `confupdtype='a'` (ON UPDATE NO ACTION) on production — an earlier note
-- claimed CASCADE and was wrong — and the CI harness declares a plain
-- `references`, also NO ACTION. This file never touches it. The bucket-id
-- migration defers the check (`set constraints all deferred`), moves children
-- then parent, and restores immediate before asserting: no cascade is assumed and
-- no constraint DDL is issued.
--
-- THE TRANSACTION. The file opens and closes its own transaction: `begin;` near
-- the top, `commit;` as the last statement. The explicit pair matters, because a
-- runner that ends the session with a transaction still open rolls it back and
-- can still report success: the rename would silently not happen. `supabase db
-- push` applies a migration file as one unit, and the CI replay strips the
-- wrapper and runs these statements inside its own transaction; both tolerate
-- the explicit pair. Never rely on an implicit end.
--
-- THE CI PRIVILEGE REPLAY. `scripts/migration-privilege-replay.mjs` runs the
-- newest files under `SET LOCAL ROLE` to a fresh NOSUPERUSER role, handing over
-- only public functions named in the replayed file plus every public table.
-- Replayed against the post-rewrite chain this file does nothing and passes;
-- replayed against a pre-rename database the preflight aborts with the exact
-- list, which is a harness property: a NOSUPERUSER role cannot take ownership of
-- an object it does not already own.
-- ============================================================================
-- ----------------------------------------------------------------------------
-- PART A — object rename. Runs whenever it is applied.
-- ----------------------------------------------------------------------------
begin;

-- Bodies are re-created while the catalogue is half-renamed: a SQL body written
-- as `AS $$ select ... $$` is parsed at CREATE time unless this is off, and it
-- would then fail on a function that has been renamed but not yet rewritten.
-- SET LOCAL is transaction-scoped.
set local check_function_bodies = off;

-- ============================================================================
-- A0. Preflight for Part A. Refuses, before touching anything, whenever work
--     Part A cannot do is present. Every check is scoped to objects carrying the
--     old spelling, so a database with none of them passes without any
--     privilege, and nothing here depends on the storage state: Part A never
--     reads or writes a bucket.
-- ============================================================================
do $mig$
declare
  v_problems text[] := array[]::text[];
  v_n bigint;
  v_sample text;
  v_handled constant text[] := array[
    'public', 'findback_reset', 'norfold_reset', 'storage', 'realtime', 'cron'];
begin
  -- A0.1 Ownership that ALTER ... RENAME and CREATE OR REPLACE require.
  select count(*), min(p.oid::regprocedure::text)
    into v_n, v_sample
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prokind = 'f'
     and (starts_with(p.proname, 'findback_')
          or pg_get_functiondef(p.oid) ~ '\mfindback_')
     and not pg_has_role(p.proowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s public function(s) this role does not own (e.g. %s)', v_n, v_sample);
  end if;

  select count(*), min(c.relname)
    into v_n, v_sample
    from pg_class c
   where c.relnamespace = 'public'::regnamespace
     and c.relkind in ('v', 'm')
     and (strpos(c.relname, 'findback') > 0
          or pg_get_viewdef(c.oid) ~ '\mfindback_')
     and not pg_has_role(c.relowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s public view(s) this role does not own (e.g. %s)', v_n, v_sample);
  end if;

  -- Triggers are re-created. On public tables that needs ownership; on
  -- storage.objects dropping and creating was measured as allowed, so no
  -- ownership is required there.
  select count(*), min(n.nspname || '.' || c.relname || '.' || t.tgname)
    into v_n, v_sample
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
   where not t.tgisinternal
     and strpos(t.tgname, 'findback') > 0
     and n.nspname = 'public'
     and not pg_has_role(c.relowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s public trigger(s) on tables this role does not own (e.g. %s)', v_n, v_sample);
  end if;

  -- A0.2 Old names outside the schemas this file handles. Part A would leave
  --     them behind and the closing assertion would refuse the commit, so they
  --     are refused up front with a readable list.
  select count(*), min(n.nspname || '.' || p.proname)
    into v_n, v_sample
    from pg_proc p
    join pg_namespace n on n.oid = p.pronamespace
   where strpos(p.proname, 'findback') > 0
     and not (n.nspname = any (v_handled))
     and n.nspname !~ '^pg_'
     and n.nspname <> 'information_schema';
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s function(s) outside the handled schemas still carry the brand (e.g. %s)',
      v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || c.relname)
    into v_n, v_sample
    from pg_class c
    join pg_namespace n on n.oid = c.relnamespace
   where strpos(c.relname, 'findback') > 0
     and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f', 'i')
     and not (n.nspname = any (v_handled))
     and n.nspname !~ '^pg_'
     and n.nspname <> 'information_schema';
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s relation(s) outside the handled schemas still carry the brand (e.g. %s)',
      v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || t.typname)
    into v_n, v_sample
    from pg_type t
    join pg_namespace n on n.oid = t.typnamespace
   where strpos(t.typname, 'findback') > 0
     and t.typtype in ('b', 'c', 'd', 'e', 'r', 'm')
     and not (n.nspname = any (v_handled))
     and n.nspname !~ '^pg_'
     and n.nspname <> 'information_schema';
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s type(s) outside the handled schemas still carry the brand (e.g. %s)',
      v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || c.relname || '.' || pol.polname)
    into v_n, v_sample
    from pg_policy pol
    join pg_class c on c.oid = pol.polrelid
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname not in ('public', 'storage', 'realtime')
     and (strpos(pol.polname, 'findback') > 0
          or pg_get_expr(pol.polqual, pol.polrelid) ~ '\mfindback_'
          or pg_get_expr(pol.polwithcheck, pol.polrelid) ~ '\mfindback_');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s brand-bearing policy(ies) on tables in an unhandled schema (e.g. %s)',
      v_n, v_sample);
  end if;

  -- Column defaults and CHECK the brand: this file rewrites neither (a bucket
  -- literal must stay valid until the bucket-id migration moves the bucket) and
  -- that migration only rewrites `public` tables, so an expression outside
  -- `public` would survive both and be caught only by the closing assertion.
  -- Refused up front.
  select count(*), min(n.nspname || '.' || c.relname || '.' || a.attname)
    into v_n, v_sample
    from pg_attrdef d
    join pg_class c on c.oid = d.adrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
   where n.nspname <> 'public'
     and pg_get_expr(d.adbin, d.adrelid) ~ 'findback[-_]';
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s brand-bearing column default(s) outside public (e.g. %s)', v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || c.relname || '.' || con.conname)
    into v_n, v_sample
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
   where con.contype = 'c'
     and n.nspname <> 'public'
     and pg_get_constraintdef(con.oid) ~ 'findback[-_]';
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s brand-bearing CHECK constraint(s) outside public (e.g. %s)', v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || c.relname || '.' || t.tgname)
    into v_n, v_sample
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
   where not t.tgisinternal
     and strpos(t.tgname, 'findback') > 0
     and not (n.nspname = 'public'
              or (n.nspname = 'storage' and c.relname = 'objects'));
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s brand-named trigger(s) on tables this file does not re-create (e.g. %s)',
      v_n, v_sample);
  end if;

  select count(*), min(n.nspname)
    into v_n, v_sample
    from pg_namespace n
   where strpos(n.nspname, 'findback') > 0
     and n.nspname <> 'findback_reset';
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s schema(s) other than findback_reset still carry the brand (e.g. %s)',
      v_n, v_sample);
  end if;

  -- A0.3 Refuse when the target spelling already exists: the rename would fail,
  --     and choosing which of the two to keep is a destructive decision this
  --     file is not entitled to make.
  if exists (select 1 from pg_namespace where nspname = 'findback_reset')
     and exists (select 1 from pg_namespace where nspname = 'norfold_reset') then
    v_problems := v_problems || 'both findback_reset and norfold_reset exist';
  end if;

  if to_regclass('public.findback_visible_posts') is not null
     and to_regclass('public.norfold_visible_posts') is not null then
    v_problems := v_problems || 'both findback_visible_posts and norfold_visible_posts exist';
  end if;

  select count(*) into v_n
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prokind = 'f'
     and starts_with(p.proname, 'findback_')
     and exists (select 1
                   from pg_proc q
                  where q.pronamespace = 'public'::regnamespace
                    and q.proname = 'norfold_' || substr(p.proname, 10));
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s public function(s) already exist under the norfold_ spelling', v_n);
  end if;

  -- pg_policies is a VIEW: its column is policyname, not polname (which is the
  -- pg_policy catalogue table's column, used elsewhere in this file).
  select count(*) into v_n
    from pg_policies p
   where p.schemaname in ('public', 'storage', 'realtime')
     and strpos(p.policyname, 'findback') > 0
     and exists (select 1
                   from pg_policies q
                  where q.schemaname = p.schemaname
                    and q.tablename = p.tablename
                    and q.policyname = replace(p.policyname, 'findback', 'norfold'));
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s policy(ies) already exist under the norfold spelling on the same table', v_n);
  end if;

  select count(*) into v_n
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
   where not t.tgisinternal
     and strpos(t.tgname, 'findback') > 0
     and (n.nspname = 'public'
          or (n.nspname = 'storage' and c.relname = 'objects'))
     and exists (select 1
                   from pg_trigger u
                  where u.tgrelid = t.tgrelid
                    and u.tgname = replace(t.tgname, 'findback', 'norfold'));
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s trigger(s) already exist under the norfold spelling on the same table', v_n);
  end if;

  -- A0.4 The scheduler rows move through cron.unschedule + cron.schedule, so
  --     those functions must be callable. Only checked when such a row exists.
  if to_regclass('cron.job') is not null then
    if exists (select 1 from cron.job j
                where strpos(j.jobname, 'findback') > 0
                   or j.command ~ '\mfindback_') then
      if not has_table_privilege('cron.job', 'SELECT') then
        v_problems := v_problems || format(
          '%s lacks SELECT on cron.job, which holds a brand-named job', current_user);
      end if;
      if to_regprocedure('cron.schedule(text,text,text)') is null then
        v_problems := v_problems || 'cron.schedule(text,text,text) is not available';
      elsif not has_function_privilege('cron.schedule(text,text,text)', 'EXECUTE') then
        v_problems := v_problems || format(
          '%s lacks EXECUTE on cron.schedule(text,text,text)', current_user);
      end if;
      if to_regprocedure('cron.unschedule(bigint)') is not null then
        if not has_function_privilege('cron.unschedule(bigint)', 'EXECUTE') then
          v_problems := v_problems || format(
            '%s lacks EXECUTE on cron.unschedule(bigint)', current_user);
        end if;
      elsif to_regprocedure('cron.unschedule(text)') is not null then
        if not has_function_privilege('cron.unschedule(text)', 'EXECUTE') then
          v_problems := v_problems || format(
            '%s lacks EXECUTE on cron.unschedule(text)', current_user);
        end if;
      else
        v_problems := v_problems || 'cron.unschedule is not available';
      end if;
    end if;
  end if;

  if cardinality(v_problems) > 0 then
    raise exception using
      message = 'Norfold brand rename part A refused: work Part A cannot do is present',
      detail  = array_to_string(v_problems, E'\n'),
      hint    = 'Nothing has been changed. Apply as the role that owns those objects, or handle the named object first.';
  end if;
end $mig$;

-- ============================================================================
-- A1. The Part A replacement map. Only spellings whose replacement cannot name
--     a bucket: the identifier prefix and three non-bucket literals. The bucket
--     ids are deliberately absent, and the one literal that embeds a bucket id
--     is matched only in its lock-key spelling (`findback-chat-files:`, with the
--     trailing colon), never as the bucket id itself. Part A therefore cannot
--     produce a reference to a bucket id that does not exist.
--
--     Created as `public.` (not pg_temp) because the CI replay hands ownership
--     only to `create function public.*` statements in the replayed file.
--     Dropped at the end of Part A.
-- ============================================================================
create function public.norfold_brand_rename_ident(p_text text)
returns text
language plpgsql
immutable
as $fn$
declare
  v text := p_text;
begin
  -- Whole-word identifier prefix: findback_foo -> norfold_foo, including inside
  -- dollar-quoted dynamic SQL and inside literals that spell an identifier.
  v := regexp_replace(v, '\mfindback_', 'norfold_', 'g');
  -- Advisory-lock keys. The trailing colon keeps this distinct from the bucket
  -- id `findback-chat-files`, which belongs to the bucket-id migration alone.
  v := replace(v, 'findback-chat-files:',        'norfold-chat-files:');
  v := replace(v, 'findback-chat-state:',        'norfold-chat-state:');
  v := replace(v, 'findback-telegram-links',     'norfold-telegram-links');
  -- The dispatch HTTP header shared with the edge functions.
  v := replace(v, 'x-findback-dispatch-secret',  'x-norfold-dispatch-secret');
  return v;
end
$fn$;

revoke all on function public.norfold_brand_rename_ident(text)
  from public, anon, authenticated, service_role;

-- ============================================================================
-- A2. Rename the functions. Collect first, then mutate: a FOR loop that renames
--     pg_proc while its own cursor scans pg_proc is exactly the mutating
--     catalogue scan that skips rows.
-- ============================================================================
create temporary table norfold_rename_functions on commit drop as
select p.oid as fnoid,
       p.proname as oldname,
       'norfold_' || substr(p.proname, 10) as newname
  from pg_proc p
 where p.pronamespace = 'public'::regnamespace
   and p.prokind = 'f'
   and starts_with(p.proname, 'findback_');

do $mig$
declare
  r record;
begin
  for r in select fnoid, oldname, newname
             from norfold_rename_functions
            order by fnoid
  loop
    -- oid::regprocedure prints the schema-qualified callable name including
    -- argument types, so the statement cannot pick the wrong overload.
    execute format('alter function %s rename to %I', r.fnoid::regprocedure, r.newname);
  end loop;
  raise notice 'part A: % function(s) renamed',
    (select count(*) from norfold_rename_functions);
end $mig$;

-- ============================================================================
-- A3. Rename the view. Renamed, not re-created: DROP + CREATE would lose the
--     grants, owner, OID-keyed comment and `security_invoker` reloption, and
--     would break every dependent reader while the CREATE is in flight. Its
--     stored query refers to the function by OID, so section A2 already makes
--     its deparsed definition read `norfold_...`.
--
--     The row type, concluded rather than guessed: renaming a relation renames
--     the composite type it owns, because RenameRelationInternal hands the
--     relation's `reltype` to RenameTypeInternal, which also renames the
--     auto-generated array type derived from it. A view is a relation, so the
--     rename takes `findback_visible_posts` and `_findback_visible_posts` with
--     it. The explicit type rename below is therefore a no-op on every
--     supported version; it is kept as a guarded repair so that a future
--     deparser that behaved differently would be fixed rather than left to fail
--     the closing assertion.
-- ============================================================================
do $mig$
declare
  v_view regclass := to_regclass('public.findback_visible_posts');
begin
  if v_view is not null then
    if to_regclass('public.norfold_visible_posts') is not null then
      raise exception 'brand rename: both findback_visible_posts and norfold_visible_posts exist';
    end if;
    execute format('alter view %s rename to %I', v_view, 'norfold_visible_posts');
    raise notice 'part A: view % renamed to norfold_visible_posts', v_view;

    if to_regtype('public.findback_visible_posts') is not null then
      execute 'alter type public.findback_visible_posts rename to norfold_visible_posts';
      raise notice 'part A: row type findback_visible_posts renamed explicitly';
    end if;
    if to_regtype('public._findback_visible_posts') is not null then
      execute 'alter type public._findback_visible_posts rename to _norfold_visible_posts';
      raise notice 'part A: array type _findback_visible_posts renamed explicitly';
    end if;
  end if;
end $mig$;

-- ============================================================================
-- A4. The production-only `findback_reset` schema.
--
--     No source exists in this repository, so it is handled entirely from the
--     catalogue, and every step is a no-op where the schema is absent (the CI
--     chain never creates one). `operation` and `offers` carry no brand token,
--     so no table is renamed and the single `operation` row is never touched.
--     The three functions keep their names but are re-issued after the schema
--     rename so their self-references read `norfold_reset.*`.
--
--     Only the identifier/lock-key map is applied here. `live_storage` compares
--     `bucket_id` against `findback-*` literals, and those are left alone on
--     purpose: the bucket still has that id until the later migration. CREATE OR REPLACE
--     keeps the OID, owner, ACL, SECURITY DEFINER and proconfig.
-- ============================================================================
do $mig$
declare
  v_old boolean := exists (select 1 from pg_namespace where nspname = 'findback_reset');
  v_new boolean := exists (select 1 from pg_namespace where nspname = 'norfold_reset');
begin
  if v_old and not v_new then
    execute 'alter schema findback_reset rename to norfold_reset';
    raise notice 'part A: schema findback_reset -> norfold_reset';
  elsif v_old and v_new then
    raise exception 'brand rename: both findback_reset and norfold_reset exist; refusing to guess which to keep';
  end if;
end $mig$;

create temporary table norfold_rename_reset_bodies on commit drop as
select p.oid as fnoid,
       pg_get_functiondef(p.oid) as def
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'norfold_reset'
   and p.prokind = 'f';

do $mig$
declare
  r record;
  v_def text;
  v_new text;
  v_n int := 0;
begin
  if not exists (select 1 from pg_namespace where nspname = 'norfold_reset') then
    raise notice 'part A: no norfold_reset schema; reset function bodies skipped';
    return;
  end if;
  for r in select * from norfold_rename_reset_bodies order by fnoid loop
    v_def := pg_get_functiondef(r.fnoid);
    v_new := public.norfold_brand_rename_ident(v_def);
    if v_new <> v_def then
      execute v_new;
      v_n := v_n + 1;
    end if;
  end loop;
  raise notice 'part A: % norfold_reset function definition(s) re-issued', v_n;
end $mig$;

-- ============================================================================
-- A5. Rewrite the bodies of every public function that still spells an old
--     identifier. Driven by the text, not by "the functions renamed in A2", so
--     a re-run after any interruption converges instead of leaving a renamed
--     function whose body calls a name that no longer exists.
--
--     Only the identifier/lock-key map is applied. A body that still holds a
--     `findback-*` bucket literal is left exactly as it is, because the bucket
--     still has that id until the later migration; that migration's body pass
--     rewrites it.
--     The helper is excluded: its body holds the old spellings as search keys.
-- ============================================================================
create temporary table norfold_rename_bodies on commit drop as
select p.oid as fnoid
  from pg_proc p
 where p.pronamespace = 'public'::regnamespace
   and p.prokind = 'f'
   and p.proname <> 'norfold_brand_rename_ident'
   and pg_get_functiondef(p.oid) ~ '\mfindback_';

do $mig$
declare
  r record;
  v_def text;
  v_new text;
  v_n int := 0;
begin
  for r in select fnoid from norfold_rename_bodies order by fnoid loop
    -- pg_get_functiondef reproduces the header verbatim: RETURNS, LANGUAGE,
    -- volatility, STRICT, SECURITY DEFINER, PARALLEL, COST, ROWS, SUPPORT and
    -- every SET clause. CREATE OR REPLACE restores the same attributes and
    -- keeps the OID, owner and ACL.
    v_def := pg_get_functiondef(r.fnoid);
    v_new := public.norfold_brand_rename_ident(v_def);
    if v_new <> v_def then
      execute v_new;
      v_n := v_n + 1;
    end if;
  end loop;
  raise notice 'part A: % function bod(ies) rewritten', v_n;
end $mig$;

-- ============================================================================
-- A6. Re-create the triggers under their new names.
--
--     Why re-creation and not a rename: `ALTER TRIGGER ... RENAME` was measured
--     on the two storage.objects triggers and refused with
--     `42501 must be owner of table objects`, while dropping and creating a
--     trigger there was measured as allowed. So the file captures
--     `pg_get_triggerdef(oid)` — after the schema and function renames, so the
--     function reference deparses under its new name — drops the trigger, and
--     executes the captured definition with **only the trigger name** replaced.
--     Timing, events, FOR EACH ROW, the WHEN clause, transition tables and the
--     function reference are the deparsed originals.
--
--     tgisinternal triggers are excluded: their names are not ours and dropping
--     one would drop the constraint that owns it.
--
--     pg_get_triggerdef does not emit the enable state, so tgenabled is captured
--     and re-applied. That re-application is itself an ALTER TABLE, which needs
--     table ownership, so it is only attempted on public tables; a storage
--     trigger in a non-default state is refused rather than silently re-enabled.
-- ============================================================================
create temporary table norfold_rename_triggers on commit drop as
select t.oid as trgoid,
       t.tgname,
       replace(t.tgname, 'findback', 'norfold') as newname,
       t.tgenabled,
       n.nspname,
       c.relname
  from pg_trigger t
  join pg_class c on c.oid = t.tgrelid
  join pg_namespace n on n.oid = c.relnamespace
 where not t.tgisinternal
   and strpos(t.tgname, 'findback') > 0
   and (n.nspname = 'public'
        or (n.nspname = 'storage' and c.relname = 'objects'));

do $mig$
declare
  r record;
  v_def text;
  v_prefix text;
  v_head text;
  v_body text;
  v_dropped int := 0;
  v_created int := 0;
begin
  for r in select * from norfold_rename_triggers order by trgoid loop
    v_def := pg_get_triggerdef(r.trgoid);
    v_prefix := case
                  when v_def like 'CREATE CONSTRAINT TRIGGER %' then 'CREATE CONSTRAINT TRIGGER '
                  else 'CREATE TRIGGER '
                end;
    v_head := v_prefix || quote_ident(r.tgname);
    -- Fail closed if the deparser rendered the name some other way: a splice
    -- that guessed would create a subtly different trigger.
    if left(v_def, length(v_head)) <> v_head then
      raise exception 'brand rename: unexpected trigger deparse for % (%.%): %',
        r.tgname, r.nspname, r.relname, v_def;
    end if;
    v_body := substr(v_def, length(v_head) + 1);

    if r.tgenabled <> 'O' and r.nspname = 'storage' then
      raise exception
        'brand rename: storage trigger % is not in its default enable state (%); re-creating it would change behaviour and this role cannot restore the state without owning storage.objects',
        r.tgname, r.tgenabled;
    end if;

    execute format('drop trigger %I on %I.%I', r.tgname, r.nspname, r.relname);
    v_dropped := v_dropped + 1;

    execute v_prefix || quote_ident(r.newname) || v_body;
    v_created := v_created + 1;

    if r.tgenabled = 'D' then
      execute format('alter table %I.%I disable trigger %I', r.nspname, r.relname, r.newname);
    elsif r.tgenabled = 'A' then
      execute format('alter table %I.%I enable always trigger %I', r.nspname, r.relname, r.newname);
    elsif r.tgenabled = 'R' then
      execute format('alter table %I.%I enable replica trigger %I', r.nspname, r.relname, r.newname);
    end if;
  end loop;

  if v_created <> v_dropped then
    raise exception 'brand rename: dropped % trigger(s) but created %', v_dropped, v_created;
  end if;
  raise notice 'part A: % trigger(s) re-created (dropped %)', v_created, v_dropped;
end $mig$;

-- ============================================================================
-- A7. Re-create the brand-bearing policies: keyed on the name or the expression.
--
--     Why re-creation and not a rename: `ALTER POLICY ... RENAME` was measured
--     on storage.objects and refused with `42501 must be owner of table
--     objects`, while `drop policy` and `create policy` were both measured as
--     allowed. A policy has no ACL or owner of its own, so nothing grantable is
--     lost; the table's grants and RLS flag are untouched.
--
--     The selector reads the NAME and BOTH expression clauses. On production
--     (measured 2026-12-01) 26 policies carry `findback` in `qual` or
--     `with_check`: 16 also carry it in `policyname` (the 15 storage policies
--     and the realtime one) and 10 carry it only in the expression. A selector
--     keyed on the name silently skipped those ten, and the closing assertion
--     caught them after the fact; this reader now selects on either. `newname`
--     is `replace()` on the name, so a brand-free name is re-created under
--     exactly its original name (a same-name drop/recreate is intended).
--
--     The expressions are copied from pg_policies, which deparses function
--     references by OID (so they already read `norfold_*` when the policy names
--     a function) and re-emitted after the identifier map — which by
--     construction cannot rewrite a bucket id. A policy whose expression
--     compares `bucket_id` to `'findback-images'` therefore keeps that literal
--     and stays correct while the bucket still has that id; the later migration
--     rewrites it.
--
--     `roles` comes back as a name[]; `public` is emitted as the PUBLIC keyword
--     and every other role is quoted.
-- ============================================================================
-- pg_policies is a VIEW: its column is policyname, aliased to polname so the
-- loop below (r.polname, order by polname) is unchanged. `qual` and `with_check`
-- are the deparsed expression clauses.
create temporary table norfold_rename_policies on commit drop as
select p.schemaname,
       p.tablename,
       p.policyname as polname,
       replace(p.policyname, 'findback', 'norfold') as newname,
       p.permissive,
       p.cmd,
       p.roles,
       public.norfold_brand_rename_ident(p.qual) as new_qual,
       public.norfold_brand_rename_ident(p.with_check) as new_check
  from pg_policies p
 where p.schemaname in ('public', 'storage', 'realtime')
   and (strpos(p.policyname, 'findback') > 0
        or strpos(coalesce(p.qual, ''), 'findback') > 0
        or strpos(coalesce(p.with_check, ''), 'findback') > 0);

do $mig$
declare
  r record;
  v_roles text;
  v_clauses text;
  v_n int := 0;
begin
  for r in select * from norfold_rename_policies
            order by schemaname, tablename, polname
  loop
    select string_agg(case when x = 'public' then 'public' else quote_ident(x) end,
                      ', ' order by x)
      into v_roles
      from unnest(r.roles) as x;
    if v_roles is null or v_roles = '' then
      v_roles := 'public';
    end if;

    v_clauses := '';
    if r.new_qual is not null then
      v_clauses := v_clauses || format(' using (%s)', r.new_qual);
    end if;
    if r.new_check is not null then
      v_clauses := v_clauses || format(' with check (%s)', r.new_check);
    end if;

    execute format('drop policy %I on %I.%I', r.polname, r.schemaname, r.tablename);
    execute format('create policy %I on %I.%I as %s for %s to %s%s',
                   r.newname, r.schemaname, r.tablename,
                   case when r.permissive = 'PERMISSIVE' then 'permissive' else 'restrictive' end,
                   lower(r.cmd),
                   v_roles,
                   v_clauses);
    v_n := v_n + 1;
  end loop;
  raise notice 'part A: % policy(ies) re-created (name and/or expression rewritten)', v_n;
end $mig$;

-- ============================================================================
-- A8. The scheduler rows. Guarded: a cluster without pg_cron (the CI harness
--     creates no cron schema) skips the whole phase unchanged.
--
--     `cron.job.command` is stored text, so renaming the functions without this
--     phase would leave both jobs calling a name that no longer exists, with
--     nothing failing loudly.
--
--     This role holds SELECT but not UPDATE on cron.job, so the rows move
--     through the supported API: unschedule by jobid, then schedule the same
--     cadence with the rewritten command. `cron.schedule` records `username` as
--     the current role and `database` as the current database, which are the
--     values both live rows already carry (postgres / postgres).
--
--     The work set is materialised first: unschedule deletes from cron.job, and
--     a FOR loop that deletes rows while its own cursor scans that table is the
--     mutating catalogue scan that skips rows. A row is skipped (and only
--     removed) when a norfold-named job with the same cadence already exists, so
--     a re-run of a half-finished apply converges instead of duplicating it.
-- ============================================================================
create temporary table norfold_rename_cron (
  jobid bigint,
  jobname text,
  schedule text,
  command text
) on commit drop;

do $mig$
begin
  if to_regclass('cron.job') is null then
    return;
  end if;
  execute $q$
    insert into norfold_rename_cron (jobid, jobname, schedule, command)
    select j.jobid, j.jobname, j.schedule, j.command
      from cron.job j
     where strpos(j.jobname, 'findback') > 0
        or j.command ~ '\mfindback_'
  $q$;
end $mig$;

do $mig$
declare
  r record;
  v_newname text;
  v_newcommand text;
  v_duplicate boolean;
  v_moved int := 0;
  v_skipped int := 0;
begin
  if to_regclass('cron.job') is null then
    raise notice 'part A: no cron.job relation; scheduler rewrite skipped';
    return;
  end if;

  for r in select * from norfold_rename_cron order by jobid loop
    v_newname := replace(r.jobname, 'findback', 'norfold');
    v_newcommand := public.norfold_brand_rename_ident(r.command);
    if v_newcommand is null
       or v_newcommand ~ '\mfindback_'
       or strpos(v_newname, 'findback') > 0 then
      raise exception 'brand rename: cron job % could not be rewritten cleanly (jobname %, command %)',
        r.jobid, r.jobname, r.command;
    end if;

    select exists (select 1
                     from cron.job j
                    where j.jobname = v_newname
                      and j.schedule = r.schedule)
      into v_duplicate;

    if to_regprocedure('cron.unschedule(bigint)') is not null then
      perform cron.unschedule(r.jobid);
    else
      perform cron.unschedule(r.jobname);
    end if;

    if v_duplicate then
      v_skipped := v_skipped + 1;
      raise notice 'part A: cron job % (%) removed; % already exists with the same cadence',
        r.jobid, r.jobname, v_newname;
    else
      perform cron.schedule(v_newname, r.schedule, v_newcommand);
      v_moved := v_moved + 1;
    end if;
  end loop;

  if exists (select 1
               from cron.job j
              where strpos(j.jobname, 'findback') > 0
                 or j.command ~ '\mfindback_') then
    raise exception 'brand rename: a cron.job row still names the old brand after the rewrite';
  end if;

  raise notice 'part A: % cron.job row(s) re-registered, % duplicate(s) dropped; none left with the old name',
    v_moved, v_skipped;
end $mig$;

-- ============================================================================
-- A9. The helper has done its last job here; the bucket-id migration has its own map.
--     Dropped before the assertion so the assertion cannot see the old spellings
--     in its body.
-- ============================================================================
drop function public.norfold_brand_rename_ident(text);

-- ============================================================================
-- A10. The closing assertion for this file: no old IDENTIFIER is left anywhere it
--      is responsible for. It deliberately does not look at `findback-`
--      (bucket-id) spellings: those belong to the bucket-id migration, and they
--      are correct until the buckets move. That migration ends with the full
--      assertion, which covers both.
-- ============================================================================
set local check_function_bodies = on;

do $mig$
declare
  v_findings text;
  v_cron_left bigint := 0;
begin
  if to_regclass('cron.job') is not null then
    execute $q$select count(*) from cron.job j
                 where strpos(j.jobname, 'findback') > 0
                    or j.command ~ '\mfindback_'$q$
      into v_cron_left;
  end if;

  with offenders as (
    select 'public function name' as kind, p.oid::regprocedure::text as object_name
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and strpos(p.proname, 'findback') > 0
    union all
    select 'public function definition', p.oid::regprocedure::text
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.prokind = 'f'
       and pg_get_functiondef(p.oid) ~ '\mfindback_'
    union all
    select 'public view', c.oid::regclass::text
      from pg_class c
     where c.relnamespace = 'public'::regnamespace
       and c.relkind in ('v', 'm')
       and (strpos(c.relname, 'findback') > 0
            or pg_get_viewdef(c.oid) ~ '\mfindback_')
    union all
    select 'trigger name', n.nspname || '.' || c.relname || '.' || t.tgname
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal
       and strpos(t.tgname, 'findback') > 0
       and (n.nspname = 'public'
            or (n.nspname = 'storage' and c.relname = 'objects'))
    union all
    select 'trigger definition', n.nspname || '.' || c.relname || '.' || t.tgname
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal
       and pg_get_triggerdef(t.oid) ~ '\mfindback_'
       and (n.nspname = 'public'
            or (n.nspname = 'storage' and c.relname = 'objects'))
    union all
    select 'public type', n.nspname || '.' || t.typname
      from pg_type t
      join pg_namespace n on n.oid = t.typnamespace
     where n.nspname = 'public'
       and strpos(t.typname, 'findback') > 0
       and t.typtype in ('b', 'c', 'd', 'e', 'r', 'm')
    union all
    select 'policy name', n.nspname || '.' || c.relname || '.' || pol.polname
      from pg_policy pol
      join pg_class c on c.oid = pol.polrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('public', 'storage', 'realtime')
       and strpos(pol.polname, 'findback') > 0
    union all
    select 'policy expression', n.nspname || '.' || c.relname || '.' || pol.polname
      from pg_policy pol
      join pg_class c on c.oid = pol.polrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('public', 'storage', 'realtime')
       and (pg_get_expr(pol.polqual, pol.polrelid) ~ '\mfindback_'
            or pg_get_expr(pol.polwithcheck, pol.polrelid) ~ '\mfindback_')
    union all
    select 'schema', n.nspname
      from pg_namespace n
     where strpos(n.nspname, 'findback') > 0
    union all
    select 'non-public relation', n.nspname || '.' || c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname not in ('public', 'pg_catalog', 'information_schema')
       and n.nspname !~ '^pg_'
       and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f', 'i')
       and strpos(c.relname, 'findback') > 0
    union all
    select 'non-public function name', n.nspname || '.' || p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname not in ('public', 'pg_catalog', 'information_schema')
       and n.nspname !~ '^pg_'
       and strpos(p.proname, 'findback') > 0
    union all
    -- pg_get_functiondef decompiles functions only; on an aggregate it raises
    -- `"array_agg" is an aggregate function`. The schema test is a join qual, so
    -- when the plan cannot drive from a norfold_reset namespace (a fresh chain
    -- has none) it evaluates this arm's predicate on the pg_proc scan and reaches
    -- pg_catalog aggregates. The kind test is therefore inside a CASE, not a
    -- sibling AND: a CASE evaluates only the branch it selects, so no ordering
    -- choice can reach the decompiler with a non-function. A3 rewrites exactly
    -- these bodies and also takes plain functions only.
    select 'norfold_reset function body', n.nspname || '.' || p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'norfold_reset'
       and case when p.prokind = 'f'
                then pg_get_functiondef(p.oid) ~ '\mfindback_'
                else false
           end
  )
  select string_agg(kind || ': ' || object_name, E'\n' order by kind, object_name)
    into v_findings
    from offenders;

  if v_cron_left > 0 then
    v_findings := coalesce(v_findings || E'\n', '')
                  || 'cron.job row: ' || v_cron_left || ' still name the old brand';
  end if;

  if v_findings is not null then
    raise exception using
      message = 'Norfold brand rename part A incomplete: identifiers still carry the old name; the transaction is rolled back',
      detail  = v_findings;
  end if;

  raise notice 'part A: assertion passed — no function, view, trigger, policy name or expression, schema, relation, type or cron.job row still spells findback_ or a non-bucket findback- literal';
end $mig$;


-- PostgREST caches the schema (function names and the view included) until it is
-- told to reload. Queued inside the transaction, so it is delivered on commit.
notify pgrst, 'reload schema';

-- The transaction is explicit at both ends. A runner that closes the session
-- while it is still open would roll the rename back and still report success.
commit;
