-- ============================================================================
-- Norfold brand rename.
--
-- TWO PARTS, TWO TRANSACTIONS, ONE FILE. Read this before applying it.
--
--   PART A renames every object whose *name* carries the old brand, plus every
--   expression that does not name a storage bucket. It can and should run
--   first. It is idempotent.
--
--   PART B moves the six bucket ids. Supabase Storage resolves an object by a
--   physical key that embeds the bucket id (bucketId/objectName, with a tenant
--   prefix depending on version), so `storage.objects.bucket_id` is metadata,
--   not the storage location. Renaming a bucket id while object rows exist
--   would leave every row pointing at a key that holds no bytes: the rows stay
--   consistent, the uploads become unreadable, and nothing fails loudly. Part B
--   therefore refuses to run while bucket work is pending AND
--   `storage.objects` holds any row, and it is meant to run after the
--   pre-launch wipe has emptied storage.
--
--   APPLY ORDER: Part A, then the storage wipe, then Part B (run this same file
--   again — Part A is a no-op the second time). The migration is recorded only
--   by the run that completes Part B, so a Part B refusal leaves Part A
--   applied, the buckets untouched and the file still pending. This is not a
--   single-pass migration and the file says so at the seam, not only here.
--
-- THE HARD BOUNDARY BETWEEN THE PARTS. At no point may the database reference a
-- bucket id that does not exist, so Part A rewrites **no bucket literal at
-- all**: not in a function body, not in a policy expression, not in a column
-- default, not in a CHECK. A bucket id is either still `findback-*` (valid
-- until Part B moves it) or already `norfold-*` (valid once Part B has moved
-- it); a half-rewritten schema would be wrong in both directions. Part A's
-- replacement map contains the identifier prefix, the three advisory-lock keys
-- and the dispatch header, and nothing else; `findback-chat-files` appears only
-- in its lock-key spelling with the trailing colon, which is not a bucket id.
-- Part B owns every `findback-*` bucket literal. The preflight refuses a
-- brand-bearing default or CHECK outside `public`, because Part A will not
-- rewrite it and Part B only reaches `public` tables.
--
-- WHAT PART A RENAMES (measured against production on 2026-12-01):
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
--   * Every policy whose *name* carries the brand (14 on storage.objects, 1 on
--     realtime.messages). Expressions are copied from the catalogue; a bucket
--     literal inside one is left exactly as it is, because the bucket still has
--     that id until Part B.
--   * 2 pg_cron rows: `findback-prune-report-views` (jobid 1, `23 3 * * *`,
--     `select public.findback_prune_report_views(90)`) and
--     `findback_push_dispatch` (jobid 4, `* * * * *`,
--     `select public.findback_push_dispatch_now()`).
--
-- WHAT PART B MOVES (after the wipe): the 6 bucket ids, the policy expressions
-- that compare `bucket_id` to a literal, the `report_media_cleanup_queue`
-- default and CHECK constraint, the queue rows those name, and any surviving
-- `storage.objects.bucket_id` rows (there are none — the guard enforces it).
--
-- WHAT `postgres` CAN AND CANNOT DO — this file is shaped by measurement. The
-- only reachable role is `postgres`: rolsuper=false, rolbypassrls=true, member
-- of pg_database_owner, NOT a member of supabase_admin, supabase_storage_admin
-- or supabase_realtime_admin. Three SET ROLE attempts returned 42501, so
-- postgres is the ceiling.
--
--   allowed on storage/realtime objects:  create/drop policy, drop trigger,
--                                         update storage.objects,
--                                         update storage.buckets
--   refused:  ALTER POLICY ... RENAME, ALTER TRIGGER ... RENAME (42501 must be
--             owner of table objects), ALTER TABLE ... DROP/ADD CONSTRAINT on
--             storage.objects, UPDATE cron.job (SELECT only)
--
-- So policies and triggers on those tables are re-created, never renamed, the
-- bucket foreign key is never dropped, and cron rows move through
-- cron.unschedule + cron.schedule. There is no retry and no ownership fallback.
--
-- THE BUCKET FOREIGN KEY, stated correctly: `storage.objects_bucketId_fkey` is
-- `confupdtype='a'` (ON UPDATE NO ACTION) on production — an earlier note
-- claimed CASCADE and was wrong — and the CI harness declares a plain
-- `references`, also NO ACTION. Part B defers the check (`set constraints all
-- deferred`), moves children then parent, and restores immediate before
-- asserting. No cascade is assumed and no constraint DDL is issued.
--
-- IDEMPOTENT. Every phase is driven by a predicate on the old spelling, so a
-- second run of either part does nothing. A database that never had the brand
-- (a fresh replay of the rewritten chain, which creates norfold_* directly)
-- passes both parts without any change.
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

  -- Column defaults and CHECK the brand: Part A rewrites neither (a bucket
  -- literal must stay valid until Part B moves the bucket) and Part B only
  -- rewrites `public` tables, so an expression outside `public` would survive
  -- both parts and be caught only by the closing assertion. Refused up front.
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

  select count(*) into v_n
    from pg_policies p
   where p.schemaname in ('public', 'storage', 'realtime')
     and strpos(p.polname, 'findback') > 0
     and exists (select 1
                   from pg_policies q
                  where q.schemaname = p.schemaname
                    and q.tablename = p.tablename
                    and q.policyname = replace(p.polname, 'findback', 'norfold'));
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
  -- id `findback-chat-files`, which is Part B's alone.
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
--     purpose: the bucket still has that id until Part B. CREATE OR REPLACE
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
--     still has that id until Part B; Part B's own body pass rewrites it.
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
-- A7. Re-create the brand-NAMED policies under their new names.
--
--     Why re-creation and not a rename: `ALTER POLICY ... RENAME` was measured
--     on storage.objects and refused with `42501 must be owner of table
--     objects`, while `drop policy` and `create policy` were both measured as
--     allowed. A policy has no ACL or owner of its own, so nothing grantable is
--     lost; the table's grants and RLS flag are untouched.
--
--     The expressions are copied from pg_policies, which deparses function
--     references by OID (so they already read `norfold_*` when the policy names
--     a function) and re-emitted after the identifier map — which by
--     construction cannot rewrite a bucket id. A policy whose expression
--     compares `bucket_id` to `'findback-images'` therefore keeps that literal
--     and stays correct while the bucket still has that id; Part B rewrites it.
--
--     `roles` comes back as a name[]; `public` is emitted as the PUBLIC keyword
--     and every other role is quoted.
-- ============================================================================
create temporary table norfold_rename_policies on commit drop as
select p.schemaname,
       p.tablename,
       p.polname,
       replace(p.polname, 'findback', 'norfold') as newname,
       p.permissive,
       p.cmd,
       p.roles,
       public.norfold_brand_rename_ident(p.qual) as new_qual,
       public.norfold_brand_rename_ident(p.with_check) as new_check
  from pg_policies p
 where p.schemaname in ('public', 'storage', 'realtime')
   and strpos(p.polname, 'findback') > 0;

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
  raise notice 'part A: % policy(ies) re-created under the norfold name', v_n;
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
-- A9. The helper has done its last job in Part A; Part B creates its own map.
--     Dropped before the assertion so the assertion cannot see the old spellings
--     in its body.
-- ============================================================================
drop function public.norfold_brand_rename_ident(text);

-- ============================================================================
-- A10. Part A's closing assertion: no old IDENTIFIER is left anywhere this part
--      is responsible for. It deliberately does not look at `findback-`
--      (bucket-id) spellings: those are Part B's, and they are correct until the
--      buckets move. Part B ends with the full assertion, which covers both.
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
    select 'norfold_reset function body', n.nspname || '.' || p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'norfold_reset'
       and pg_get_functiondef(p.oid) ~ '\mfindback_'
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

commit;

-- ============================================================================
-- PART A COMMITS HERE. PART B BELOW IS A SECOND TRANSACTION AND CANNOT COMPLETE
-- UNTIL STORAGE IS EMPTY.
--
-- Apply order: run this file (Part A lands, Part B refuses below and rolls back
-- only itself), empty storage.objects and delete the stored bytes, then run the
-- same file again (Part A is a no-op, Part B completes). The migration is
-- recorded only by the run that completes Part B.
--
-- Why: Supabase Storage addresses an object by a physical key built as
-- bucketId/objectName (with a tenant prefix depending on version). Renaming a
-- bucket id while rows exist rewrites metadata that no longer matches the key
-- holding the bytes. The rows would stay consistent, the uploads would become
-- unreadable, and nothing would fail. Persisted URLs that embed the old bucket
-- path would 404 for the same reason. So the bucket ids move only across an
-- empty store, never as a copy.
-- ----------------------------------------------------------------------------
begin;

set local check_function_bodies = off;

-- ============================================================================
-- B0. The hard guard. It runs before any DML in this transaction and changes
--     nothing when it refuses. It fires only when a bucket id still has to move
--     AND rows exist, so re-running Part B on an already-renamed database (with
--     live objects again) is a clean no-op rather than a false refusal.
-- ============================================================================
do $mig$
declare
  v_objects bigint;
  v_work boolean;
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    raise notice 'part B: no storage relation; bucket move skipped';
    return;
  end if;

  v_work := exists (select 1 from storage.buckets b where b.id like 'findback-%')
            or exists (select 1 from storage.objects o where o.bucket_id like 'findback-%');

  select count(*) into v_objects from storage.objects;

  if v_work and v_objects > 0 then
    raise exception using
      message = format('Norfold brand rename part B refused: storage.objects holds %s row(s); storage must be empty before bucket ids can move', v_objects),
      detail  = format('PART B IS BLOCKED, PART A IS NOT. Bucket ids are the physical prefix of every stored object key, so moving them now would orphan all %s object row(s) and every persisted URL that embeds the old bucket path. Part A (functions, view, types, triggers, policies, scheduler, findback_reset) has already committed in its own transaction and is idempotent.', v_objects),
      hint    = 'Empty storage.objects and delete the stored bytes, then run this migration again: Part A no-ops and Part B completes. Nothing has been changed by this Part B attempt.';
  end if;

  raise notice 'part B: guard passed (% object row(s); % bucket move pending)', v_objects, case when v_work then 'a' else 'no' end;
end $mig$;

-- ============================================================================
-- B1. The Part B replacement map: the six bucket ids, longest spelling first.
--     Nothing else. The identifier prefix was Part A's job and no longer exists
--     in any definition by the time this runs.
-- ============================================================================
create function public.norfold_brand_rename_bucket_text(p_text text)
returns text
language plpgsql
immutable
as $fn$
declare
  v text := p_text;
begin
  v := replace(v, 'findback-chat-moderation-evidence', 'norfold-chat-moderation-evidence');
  v := replace(v, 'findback-chat-files',              'norfold-chat-files');
  v := replace(v, 'findback-chat-media',              'norfold-chat-media');
  v := replace(v, 'findback-comment-media',           'norfold-comment-media');
  v := replace(v, 'findback-images',                  'norfold-images');
  v := replace(v, 'findback-report-media',            'norfold-report-media');
  return v;
end
$fn$;

revoke all on function public.norfold_brand_rename_bucket_text(text)
  from public, anon, authenticated, service_role;

-- ============================================================================
-- B2. Re-issue every function body that still names a bucket id: the public
--     functions and the three `norfold_reset` definers, whose `live_storage`
--     compares `bucket_id` against those literals. Driven by the text so a
--     re-run converges; CREATE OR REPLACE keeps OID, owner, ACL and proconfig.
-- ============================================================================
create temporary table norfold_rename_bucket_bodies on commit drop as
select p.oid as fnoid
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where (n.nspname = 'public' or n.nspname = 'norfold_reset')
   and p.prokind = 'f'
   and p.proname <> 'norfold_brand_rename_bucket_text'
   and pg_get_functiondef(p.oid) ~ 'findback-';

do $mig$
declare
  r record;
  v_def text;
  v_new text;
  v_n int := 0;
begin
  for r in select fnoid from norfold_rename_bucket_bodies order by fnoid loop
    v_def := pg_get_functiondef(r.fnoid);
    v_new := public.norfold_brand_rename_bucket_text(v_def);
    if v_new <> v_def then
      execute v_new;
      v_n := v_n + 1;
    end if;
  end loop;
  raise notice 'part B: % function bod(ies) had bucket ids rewritten', v_n;
end $mig$;

-- ============================================================================
-- B3. Re-create every policy whose expression still compares `bucket_id`
--     against an old bucket id. The name is already `norfold_*` (Part A); the
--     re-creation exists because an expression cannot be edited in place, and
--     `ALTER POLICY ... USING` is not available to this role on storage.objects
--     (measured 42501: not the owner). Dropping and creating a policy is.
--
--     Same catalogue-driven shape as Part A, so cmd, permissive, roles and both
--     clauses are preserved exactly.
-- ============================================================================
create temporary table norfold_rename_bucket_policies on commit drop as
select p.schemaname,
       p.tablename,
       p.polname,
       p.permissive,
       p.cmd,
       p.roles,
       public.norfold_brand_rename_bucket_text(p.qual) as new_qual,
       public.norfold_brand_rename_bucket_text(p.with_check) as new_check
  from pg_policies p
 where p.schemaname in ('public', 'storage', 'realtime')
   and (p.qual ~ 'findback-' or p.with_check ~ 'findback-');

do $mig$
declare
  r record;
  v_roles text;
  v_clauses text;
  v_n int := 0;
begin
  for r in select * from norfold_rename_bucket_policies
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
                   r.polname, r.schemaname, r.tablename,
                   case when r.permissive = 'PERMISSIVE' then 'permissive' else 'restrictive' end,
                   lower(r.cmd),
                   v_roles,
                   v_clauses);
    v_n := v_n + 1;
  end loop;
  raise notice 'part B: % policy(ies) re-created with norfold bucket ids', v_n;
end $mig$;

-- ============================================================================
-- B4. The bucket-id expressions and the queue rows they constrain.
--
--     The rows come first. A CHECK that lists bucket ids re-validates every
--     existing row when it is re-added, so a queue row still holding an old id
--     would abort the transaction; and such a row is work its consumer can never
--     finish, because it compares `bucket_id` to the new id and skips everything
--     else. The columns are taken from the collected defaults and CHECKs
--     themselves — not guessed — and restricted to text columns, so the rewrite
--     cannot touch anything else.
--
--     A CHECK expression has no in-place ALTER form, so it is removed and
--     re-added from the definition pg_get_constraintdef returned, which
--     preserves its validated state. All of this runs on `public` tables owned
--     by this role; an apply where such an expression exists elsewhere cannot
--     reach here with work to do (see the notes: measured inventory has none).
-- ============================================================================
create temporary table norfold_rename_bucket_refs on commit drop as
select n.nspname, c.relname, a.attname
  from pg_attrdef d
  join pg_class c on c.oid = d.adrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
 where n.nspname = 'public'
   and a.atttypid = 'text'::regtype
   and pg_get_expr(d.adbin, d.adrelid) ~ 'findback-'
union
select n.nspname, c.relname, a.attname
  from pg_constraint con
  join pg_class c on c.oid = con.conrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = con.conrelid and a.attnum = any (con.conkey)
 where con.contype = 'c'
   and n.nspname = 'public'
   and a.atttypid = 'text'::regtype
   and pg_get_constraintdef(con.oid) ~ 'findback-';

do $mig$
declare
  r record;
  v_rows bigint := 0;
  v_n bigint := 0;
begin
  for r in select distinct nspname, relname, attname
             from norfold_rename_bucket_refs
            order by nspname, relname, attname
  loop
    execute format('update %I.%I set %I = public.norfold_brand_rename_bucket_text(%I) where %I ~ %L',
                   r.nspname, r.relname, r.attname, r.attname, r.attname, 'findback-');
    get diagnostics v_rows = row_count;
    v_n := v_n + v_rows;
  end loop;
  raise notice 'part B: % queue row(s) moved to the norfold bucket ids', v_n;
end $mig$;

create temporary table norfold_rename_bucket_defaults on commit drop as
select d.oid as defoid, n.nspname, c.relname, a.attname,
       pg_get_expr(d.adbin, d.adrelid) as expr
  from pg_attrdef d
  join pg_class c on c.oid = d.adrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
 where n.nspname = 'public'
   and pg_get_expr(d.adbin, d.adrelid) ~ 'findback-';

do $mig$
declare
  r record;
begin
  for r in select * from norfold_rename_bucket_defaults order by defoid loop
    execute format('alter table %I.%I alter column %I set default %s',
                   r.nspname, r.relname, r.attname,
                   public.norfold_brand_rename_bucket_text(r.expr));
  end loop;
  raise notice 'part B: % column default(s) rewritten',
    (select count(*) from norfold_rename_bucket_defaults);
end $mig$;

create temporary table norfold_rename_bucket_constraints on commit drop as
select con.oid as conoid, n.nspname, c.relname, con.conname,
       pg_get_constraintdef(con.oid) as def
  from pg_constraint con
  join pg_class c on c.oid = con.conrelid
  join pg_namespace n on n.oid = c.relnamespace
 where con.contype = 'c'
   and n.nspname = 'public'
   and pg_get_constraintdef(con.oid) ~ 'findback-';

do $mig$
declare
  r record;
begin
  for r in select * from norfold_rename_bucket_constraints order by conoid loop
    execute format('alter table %I.%I drop constraint %I', r.nspname, r.relname, r.conname);
    execute format('alter table %I.%I add constraint %I %s',
                   r.nspname, r.relname, r.conname,
                   public.norfold_brand_rename_bucket_text(r.def));
  end loop;
  raise notice 'part B: % CHECK constraint(s) rewritten',
    (select count(*) from norfold_rename_bucket_constraints);
end $mig$;

-- ============================================================================
-- B5. Move the buckets: children first, then the parent, with the foreign key
--     left exactly as it is.
--
--     `storage.objects_bucketId_fkey` is confupdtype='a' (ON UPDATE NO ACTION)
--     on production, and the CI harness declares a plain `references`, also
--     NO ACTION. Dropping and re-adding it needs ownership of storage.objects,
--     which this role does not have (measured: refused). So the order has to
--     satisfy the constraint instead:
--       * parent first would leave children pointing at rows that no longer
--         exist — refused under NO ACTION;
--       * children first needs the parent row by the time the check runs, so the
--         check is deferred for the length of the move. `SET CONSTRAINTS ALL
--         DEFERRED` makes a deferrable NO ACTION constraint check at that point
--         and is a documented no-op for a non-deferrable one.
--     Both sides are moved explicitly and the constraints are put back to
--     immediate, so a violation is reported here rather than at commit. The
--     cascade is never relied on and no ON UPDATE action is assumed.
--
--     The guard in B0 means storage.objects holds no row here, so the child
--     statement matches nothing; it is kept because it makes the ordering
--     explicit and keeps this phase correct if the guard is ever relaxed.
--
--     UPDATE, never delete-and-recreate: rows are keyed by bucket_id, so
--     re-creating a bucket would orphan them. `storage.buckets` has both `id`
--     and `name`, and every bucket-creating migration inserts them equal
--     (20260914062145, 20261011030000, 20261028000000, 20261102120000,
--     20261112170000), so both are updated in one statement.
-- ============================================================================
do $mig$
declare
  v_has_name boolean;
  v_children bigint := 0;
  v_parents bigint := 0;
  v_stale bigint;
begin
  if to_regclass('storage.buckets') is null or to_regclass('storage.objects') is null then
    raise notice 'part B: no storage relation; bucket move skipped';
    return;
  end if;
  if not exists (select 1 from storage.buckets b where b.id like 'findback-%') then
    raise notice 'part B: no old-brand bucket remains; bucket move skipped';
    return;
  end if;

  select exists (
           select 1 from pg_attribute a
            where a.attrelid = 'storage.buckets'::regclass
              and a.attname = 'name'
              and not a.attisdropped)
    into v_has_name;

  execute 'set constraints all deferred';

  execute $bkt$
    update storage.objects
       set bucket_id = 'norfold-' || substr(bucket_id, 10)
     where bucket_id like 'findback-%'
  $bkt$;
  get diagnostics v_children = row_count;

  if v_has_name then
    execute $bkt$
      update storage.buckets
         set id   = 'norfold-' || substr(id, 10),
             name = case when name like 'findback-%'
                         then 'norfold-' || substr(name, 10)
                         else name end
       where id like 'findback-%'
    $bkt$;
  else
    execute $bkt$
      update storage.buckets
         set id = 'norfold-' || substr(id, 10)
       where id like 'findback-%'
    $bkt$;
  end if;
  get diagnostics v_parents = row_count;

  execute 'set constraints all immediate';

  raise notice 'part B: % object row(s) and % bucket(s) moved; no foreign key was touched',
    v_children, v_parents;

  select count(*) into v_stale from storage.objects where bucket_id like 'findback-%';
  if v_stale > 0 then
    raise exception 'brand rename: % storage.objects row(s) still point at an old-brand bucket', v_stale;
  end if;
  select count(*) into v_stale from storage.buckets where id like 'findback-%';
  if v_stale > 0 then
    raise exception 'brand rename: % bucket(s) still carry the old id', v_stale;
  end if;
  if v_has_name then
    select count(*) into v_stale
      from storage.buckets b
     where to_jsonb(b) ->> 'name' like 'findback-%';
    if v_stale > 0 then
      raise exception 'brand rename: % bucket name(s) still carry the old name', v_stale;
    end if;
  end if;
end $mig$;

-- ============================================================================
-- B6. The Part B helper has done its last job. Dropped before the assertion so
--     the assertion cannot see the old literals in its body.
-- ============================================================================
drop function public.norfold_brand_rename_bucket_text(text);

-- ============================================================================
-- B7. Closing assertion: the complete post-condition of both parts. It matches
--     `findback_` / `findback-` in definitions and expressions, and a bare
--     `findback` only in name columns where a hyphenated spelling is expected
--     (schemas, cron job names). Prose in a COMMENT is not a name and is not
--     asserted — that is a recorded judgment call, not an oversight.
--
--     Any finding rolls this transaction back. Part A has already committed, so
--     a failure here leaves the object rename applied and the buckets untouched,
--     which is the safe half-way state this file is designed around.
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
                    or j.command ~ 'findback[-_]'$q$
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
       and pg_get_functiondef(p.oid) ~ 'findback[-_]'
    union all
    select 'public view', c.oid::regclass::text
      from pg_class c
     where c.relnamespace = 'public'::regnamespace
       and c.relkind in ('v', 'm')
       and (strpos(c.relname, 'findback') > 0
            or pg_get_viewdef(c.oid) ~ 'findback[-_]')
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
       and pg_get_triggerdef(t.oid) ~ 'findback[-_]'
       and (n.nspname = 'public'
            or (n.nspname = 'storage' and c.relname = 'objects'))
    union all
    select 'policy', n.nspname || '.' || c.relname || '.' || pol.polname
      from pg_policy pol
      join pg_class c on c.oid = pol.polrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('public', 'storage', 'realtime')
       and (strpos(pol.polname, 'findback') > 0
            or pg_get_expr(pol.polqual, pol.polrelid) ~ 'findback[-_]'
            or pg_get_expr(pol.polwithcheck, pol.polrelid) ~ 'findback[-_]')
    union all
    select 'bucket id', b.id
      from storage.buckets b
     where b.id like 'findback-%'
    union all
    select 'bucket name', b.id
      from storage.buckets b
     where to_jsonb(b) ->> 'name' like 'findback-%'
    union all
    select 'storage object row', o.id::text || ' -> ' || o.bucket_id
      from storage.objects o
     where o.bucket_id like 'findback-%'
    union all
    select 'column default', n.nspname || '.' || c.relname || '.' || a.attname
      from pg_attrdef d
      join pg_class c on c.oid = d.adrelid
      join pg_namespace n on n.oid = c.relnamespace
      join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
     where n.nspname in ('public', 'storage')
       and pg_get_expr(d.adbin, d.adrelid) ~ 'findback[-_]'
    union all
    select 'check constraint', n.nspname || '.' || c.relname || '.' || con.conname
      from pg_constraint con
      join pg_class c on c.oid = con.conrelid
      join pg_namespace n on n.oid = c.relnamespace
     where con.contype = 'c'
       and n.nspname in ('public', 'storage')
       and pg_get_constraintdef(con.oid) ~ 'findback[-_]'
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
    select 'norfold_reset function body', n.nspname || '.' || p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'norfold_reset'
       and pg_get_functiondef(p.oid) ~ 'findback[-_]'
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
      message = 'Norfold brand rename part B incomplete: objects still carry the old name; this transaction is rolled back',
      detail  = v_findings;
  end if;

  raise notice 'part B: assertion passed — no function, view, trigger, policy, bucket id or name, object row, column default, CHECK, schema, relation or cron.job row still spells findback_ or findback-';
end $mig$;

-- PostgREST caches the schema (function names included) until it is told to
-- reload. Sent immediately before commit so it is delivered with the commit.
notify pgrst, 'reload schema';

commit;
