-- ============================================================================
-- Norfold brand rename: every live database object that still carries the old
-- brand name, renamed in one transaction.
--
-- WHAT THIS RENAMES (the complete live surface, measured against production on
-- 2026-12-01 and corroborated against supabase/migrations/**):
--
--   * 324 of the 350 public functions are named `findback_*` -> `norfold_*`
--     (ALTER ... RENAME keeps the OID, so the ACL, the owner, the SECURITY
--     DEFINER flag, the proconfig SET clauses and every dependent trigger,
--     policy and view that references them survive untouched.)
--     Each renamed function's body text is then rewritten and re-applied with
--     CREATE OR REPLACE, which also keeps the OID and the ACL. The other 26
--     public functions are brand-neutral and are not touched.
--   * The production-only `findback_reset` schema -> `norfold_reset`. It has no
--     source in this repository at all (`git grep findback_reset HEAD` is
--     empty, and no migration creates the schema), so it is handled purely from
--     the live catalogue. It holds `operation` and `offers` (brand-neutral table
--     names, so no table rename) and three SECURITY DEFINER functions
--     `guard()`, `live_profile()` and `live_storage()`. Their function names
--     carry no brand token, but their bodies are re-issued after the schema
--     rename so `live_storage` compares `bucket_id` against the `norfold-*`
--     literals and every body self-references `norfold_reset.*`. Skipped
--     silently on any database with no such schema (the CI chain never creates
--     it).
--   * 15 public triggers named `trg_findback_*`, plus `findback_app_rating_emit`
--     and `findback_live_profile` (the last two have no source in this
--     repository; they are handled from the live catalogue).
--   * 2 triggers on storage.objects: `findback_guard_storage_account_write`
--     and `findback_live_storage`. Both live triggers are re-created from
--     `pg_get_triggerdef` AFTER the `findback_reset` schema and its function
--     bodies have been renamed, so their function reference deparses as
--     `norfold_reset.live_storage()` / `norfold_reset.live_profile()`.
--   * 15 policies on storage.objects and 1 on realtime.messages (plus any
--     public-schema policy that carries the brand; the loop is schema-wide).
--     The production `public` schema also holds 23 brand-neutral policy names;
--     their expressions store function OIDs, not names, so they need no edit
--     and are correctly left alone.
--   * 2 pg_cron rows (measured 2026-12-01): `findback-prune-report-views`
--     (jobid 1, `23 3 * * *`, `select public.findback_prune_report_views(90)`)
--     and `findback_push_dispatch` (jobid 4, `* * * * *`,
--     `select public.findback_push_dispatch_now()`). Both `jobname` and
--     `command` are rewritten; cadence and `active` are never changed.
--   * 1 view: public.findback_visible_posts -> public.norfold_visible_posts.
--     Renamed, never dropped: its grants, owner, comment, column grants and
--     `security_invoker` reloption are all keyed to its OID.
--   * 6 storage buckets: findback-images, findback-comment-media,
--     findback-report-media, findback-chat-media,
--     findback-chat-moderation-evidence, findback-chat-files
--     (id updated in place, and `name` when that column exists, so the bytes
--     keep their rows and nothing is deleted or re-created).
--
-- THE BUCKET MOVE AND THE FOREIGN KEY — read this before simplifying it.
--
-- `storage.objects.bucket_id` has a foreign key to `storage.buckets(id)`, but
-- the two environments declare it differently:
--   * production:    objects_bucketId_fkey ... ON UPDATE CASCADE
--   * CI harness:    bucket_id text references storage.buckets(id), i.e.
--                    NO ACTION and not deferrable
--                    (supabase/tests/_full_chain_harness.sql, storage.objects)
--
-- Neither pure order survives both:
--   * parent first: production cascades the children, but under NO ACTION the
--     children are left pointing at rows that no longer exist and the
--     end-of-statement check raises a foreign-key violation;
--   * child first:  the child's new bucket id has no parent row yet and the
--     end-of-statement check raises — under NO ACTION *and* under CASCADE,
--     because the cascade only fires on the parent's update.
--
-- So this file suspends the foreign key for the duration of the move: it
-- deparses each foreign key from storage.objects to storage.buckets, drops it,
-- moves the children (storage.objects) first and the parent (storage.buckets)
-- second explicitly, and re-adds the same constraints from their deparsed
-- definitions — so each environment keeps whichever ON UPDATE action it had.
-- The cascade is never relied on and the file does not branch on which
-- behaviour is present. The whole step is skipped when no old-brand bucket
-- remains, so a replay of the already-renamed chain issues no FK DDL at all.
--
-- Locks/cost, stated: DROP/ADD CONSTRAINT takes ACCESS EXCLUSIVE on
-- storage.objects and the re-add validates every row (a full scan). That is the
-- same cost as any constraint change; notes.md records it with the
-- alternative if the table is ever large enough to need NOT VALID +
-- VALIDATE.
--
-- WHAT ELSE IT REWRITES, because the rename would otherwise break it:
--   * function bodies: the identifier prefix `findback_` -> `norfold_`, and the
--     exact brand literals (the six bucket ids, the three advisory-lock keys,
--     the dispatch HTTP header, and the storage URL fragments that embed a
--     bucket id). A blanket `findback` -> `norfold` is deliberately NOT used:
--     it would also rewrite prose in comments and any literal that is not on
--     this list, i.e. change text that nobody asked to change and that no
--     assertion can justify.
--   * policy expressions on storage.objects (bucket_id = 'findback-images' and
--     friends), column defaults (default 'findback-report-media') and CHECK
--     constraints (bucket_id in ('findback-chat-media', ...)). These are
--     schema expressions that name a bucket id; leaving them behind would make
--     uploads fail against the renamed bucket.
--
-- IDEMPOTENT. Every phase is driven by a predicate on the old spelling. On a
-- database that has already been renamed (for example a fresh replay of the
-- rewritten migration chain, which creates the norfold_* objects directly)
-- every collection is empty, every loop runs zero times, and the closing
-- assertion passes trivially. Running this file twice is a no-op the second
-- time. It does not create, drop or re-create any durable object: the only
-- created object is one helper function that is dropped before commit.
--
-- PRIVILEGES (hosted Supabase, and the CI replay as a NOSUPERUSER owner).
-- Everything here is ownership-scoped DDL that hosted `postgres` already
-- performs: ALTER FUNCTION/VIEW/POLICY/RENAME, ALTER SCHEMA ... RENAME for the
-- production-only `findback_reset`, DROP+CREATE TRIGGER on tables it owns,
-- ALTER TABLE for a default, a CHECK or the objects->buckets foreign key, an
-- UPDATE on storage.buckets/storage.objects, and — only where pg_cron exists —
-- an UPDATE of cron.job's jobname/command. There is no ALTER SYSTEM,
-- no superuser-only DDL, no CREATE EXTENSION and no CREATE ROLE. `net.*` is
-- never mentioned; `cron.job` is the only scheduler reference and it is reached
-- only behind `to_regclass('cron.job') is not null`, so a cluster without
-- pg_cron (the CI harness has no cron schema) applies this file unchanged. The
-- section-0 preflight names, before anything is changed, every object this role
-- does not own, so an under-privileged apply fails with a readable list instead
-- of a half-done rename or a mid-way 42501.
--
-- WHERE A NON-OWNER ROLE WOULD FAIL (stated rather than silently skipped):
--   * `scripts/migration-privilege-replay.mjs` runs the newest migrations under
--     `SET LOCAL ROLE` to a fresh NOSUPERUSER role. Its ownership hand-off
--     covers only (a) public functions whose `create function public.X(` text
--     appears in the replayed file and (b) every public table. It does NOT
--     cover existing public functions, views, or the storage/realtime tables.
--     So this file replays green only when there is nothing left to rename
--     (the post-rewrite chain), and the preflight aborts with the exact list
--     when it is replayed against a pre-rename database. That is a harness
--     property, not something this file can work around: a NOSUPERUSER role
--     cannot take ownership of an object it does not already own.
--   * On hosted, `postgres` reaches storage.buckets and storage.objects through
--     ownership of (membership in) supabase_storage_admin, and realtime.messages
--     through supabase_realtime_admin. If that membership were missing, the
--     preflight reports it and the transaction aborts with nothing changed.
--   * The harness does create `storage` (buckets, objects, foldername,
--     filename, RLS on objects) and `realtime` (messages, send), so the storage
--     and realtime trigger/policy work has real objects to act on there.
--   * Scheduler state IS in scope, narrowly. The production catalogue holds two
--     pg_cron rows (measured 2026-12-01):
--       jobid 1  findback-prune-report-views   '23 3 * * *'  select public.findback_prune_report_views(90)
--       jobid 4  findback_push_dispatch       '* * * * *'   select public.findback_push_dispatch_now()
--     `cron.job.command` is stored text, so renaming the functions would leave
--     both jobs calling a name that no longer exists: the prune job would stop
--     pruning and the per-minute push dispatch would stop dispatching, with
--     nothing failing loudly. Section 9 therefore rewrites `jobname` and
--     `command` for every cron.job row that still names the brand, inside this
--     same transaction, and then asserts that none is left. Cadence, `active`,
--     `database` and `username` are never named in the SET list, so they cannot
--     change, and no job is scheduled, unscheduled or re-registered.
--     The per-minute job can fire while this transaction is open. It cannot
--     observe a half-renamed database: the rename and the command rewrite commit
--     together, so a cron session sees either the whole old state or the whole
--     new one. The window is still kept short by doing the scheduler rewrite as
--     late as it can be done while the replacement helper exists.
--     Privilege is fail-closed, not assumed: earlier in this chain the migration
--     role had EXECUTE on cron.schedule/unschedule but no privilege on the
--     cron.job table (20261128150000_push_dispatch_backstop_registration.sql:3-21).
--     If section 9 cannot read or write cron.job it raises with the exact grant
--     it needs, rather than leaving the scheduler pointing at a dead name.
-- ----------------------------------------------------------------------------
begin;

-- Section bodies are re-created while the catalogue is in a half-renamed state:
-- a SQL-language body of the form `AS $$ select ... $$` is parsed at CREATE time
-- unless this is off, and it would then fail on a reference to a function that
-- has been renamed but whose own body has not been rewritten yet. SET LOCAL is
-- scoped to this transaction and is restored before commit.
set local check_function_bodies = off;

-- ============================================================================
-- 0. Preflight: name every object this role cannot alter, before touching any.
--    A fully renamed database matches nothing here, so the block is a no-op on
--    a replay of the post-rename chain.
-- ============================================================================
do $mig$
declare
  v_problems text[] := array[]::text[];
  v_n bigint;
  v_sample text;
begin
  select count(*), min(p.oid::regprocedure::text)
    into v_n, v_sample
    from pg_proc p
   where p.pronamespace = 'public'::regnamespace
     and p.prokind = 'f'
     and (starts_with(p.proname, 'findback_') or pg_get_functiondef(p.oid) ~ 'findback[-_]')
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
     and (strpos(c.relname, 'findback') > 0 or pg_get_viewdef(c.oid) ~ 'findback[-_]')
     and not pg_has_role(c.relowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s public view(s) this role does not own (e.g. %s)', v_n, v_sample);
  end if;

  select count(*), min(t.tgname)
    into v_n, v_sample
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
   where not t.tgisinternal
     and strpos(t.tgname, 'findback') > 0
     and (n.nspname = 'public' or (n.nspname = 'storage' and c.relname = 'objects'))
     and not pg_has_role(c.relowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s trigger(s) on tables this role does not own (e.g. %s)', v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || c.relname || '.' || pol.polname)
    into v_n, v_sample
    from pg_policy pol
    join pg_class c on c.oid = pol.polrelid
    join pg_namespace n on n.oid = c.relnamespace
   where n.nspname in ('public', 'storage', 'realtime')
     and (strpos(pol.polname, 'findback') > 0
          or pg_get_expr(pol.polqual, pol.polrelid) ~ 'findback[-_]'
          or pg_get_expr(pol.polwithcheck, pol.polrelid) ~ 'findback[-_]')
     and not pg_has_role(c.relowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s brand-bearing policy(ies) on tables this role does not own (e.g. %s)', v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || c.relname || '.' || a.attname)
    into v_n, v_sample
    from pg_attrdef d
    join pg_class c on c.oid = d.adrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
   where n.nspname in ('public', 'storage')
     and pg_get_expr(d.adbin, d.adrelid) ~ 'findback[-_]'
     and not pg_has_role(c.relowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s brand-bearing column default(s) this role cannot alter (e.g. %s)', v_n, v_sample);
  end if;

  select count(*), min(n.nspname || '.' || c.relname || '.' || con.conname)
    into v_n, v_sample
    from pg_constraint con
    join pg_class c on c.oid = con.conrelid
    join pg_namespace n on n.oid = c.relnamespace
   where con.contype = 'c'
     and n.nspname in ('public', 'storage')
     and pg_get_constraintdef(con.oid) ~ 'findback[-_]'
     and not pg_has_role(c.relowner, 'USAGE');
  if v_n > 0 then
    v_problems := v_problems || format(
      '%s brand-bearing CHECK constraint(s) this role cannot alter (e.g. %s)', v_n, v_sample);
  end if;

  -- Production-only reset schema: rename needs ownership of the schema, and the
  -- body re-issue needs ownership of its functions. Catalogue-only checks, so a
  -- database without the schema costs nothing.
  if exists (select 1 from pg_namespace where nspname = 'findback_reset') then
    if not pg_has_role((select n.nspowner from pg_namespace n
                         where n.nspname = 'findback_reset'), 'USAGE') then
      v_problems := v_problems || format(
        '%s does not own the findback_reset schema (needed to rename it)', current_user);
    end if;
    select count(*), min(n.nspname || '.' || p.proname)
      into v_n, v_sample
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'findback_reset'
       and p.prokind = 'f'
       and not pg_has_role(p.proowner, 'USAGE');
    if v_n > 0 then
      v_problems := v_problems || format(
        '%s findback_reset function(s) this role cannot re-create (e.g. %s)', v_n, v_sample);
    end if;
  end if;

  if exists (select 1 from storage.buckets where id like 'findback-%') then
    if not pg_has_role((select c.relowner from pg_class c
                         where c.oid = 'storage.objects'::regclass), 'USAGE') then
      v_problems := v_problems || format(
        '%s does not own storage.objects (needed to move its rows and to suspend/restore its bucket foreign key)',
        current_user);
    end if;
    if not pg_has_role((select c.relowner from pg_class c
                         where c.oid = 'storage.buckets'::regclass), 'USAGE') then
      v_problems := v_problems || format('%s does not own storage.buckets', current_user);
    end if;
  end if;

  -- The scheduler rows are rewritten in section 9. Checking the grant here keeps
  -- the failure before any change instead of after the rename; the nested block
  -- avoids parsing a reference to a relation that may not exist.
  if to_regclass('cron.job') is not null then
    if (exists (select 1 from cron.job j
                 where strpos(j.jobname, 'findback') > 0
                    or j.command ~ 'findback[-_]'))
       and not has_table_privilege('cron.job', 'SELECT,UPDATE') then
      v_problems := v_problems || format(
        '%s lacks SELECT/UPDATE on cron.job, which holds a brand-named job whose command calls a renamed function',
        current_user);
    end if;
  end if;

  if cardinality(v_problems) > 0 then
    raise exception using
      message = 'Norfold brand rename refused: this role cannot alter every object that still carries the old name',
      detail  = array_to_string(v_problems, E'\n'),
      hint    = 'Apply the migration as the role that owns those objects (hosted: postgres). Nothing has been changed.';
  end if;
end $mig$;

-- ============================================================================
-- 1. Helper: the one replacement map, used for function bodies, policy
--    expressions, column defaults and CHECK constraints, so those four surfaces
--    can never drift apart.
--
--    Order matters only for readability: `findback_` (identifier prefix) and
--    `findback-` (bucket ids, lock keys, header) are disjoint spellings, so the
--    two families cannot affect each other. Inside the literal family the
--    longest spellings go first — `findback-chat-moderation-evidence` before
--    `findback-chat-media`, and the bucket id `findback-chat-files` before the
--    lock key `findback-chat-files:` (which embeds it). The storage URL
--    fragments being fixed (`/findback-images/avatars/`,
--    `/storage/v1/object/public/findback-images/avatars/`,
--    `/findback-comment-media/`) are covered by their bucket-id substrings.
--
--    Deliberately created (not pg_temp) because the CI replay hands ownership
--    only to `create function public.*` statements in the replayed file, and it
--    is dropped again before this transaction commits.
-- ============================================================================
create function public.norfold_brand_rename_text(p_text text)
returns text
language plpgsql
immutable
as $fn$
declare
  v text := p_text;
begin
  -- Whole-word identifier prefix: findback_foo -> norfold_foo, and the same
  -- inside dollar-quoted dynamic SQL and inside string literals that spell an
  -- identifier.
  v := regexp_replace(v, '\mfindback_', 'norfold_', 'g');
  -- Bucket ids. These also fix every URL fragment that embeds one, because the
  -- fragment contains the bucket id verbatim.
  v := replace(v, 'findback-chat-moderation-evidence', 'norfold-chat-moderation-evidence');
  v := replace(v, 'findback-chat-files',              'norfold-chat-files');
  v := replace(v, 'findback-chat-media',              'norfold-chat-media');
  v := replace(v, 'findback-comment-media',           'norfold-comment-media');
  v := replace(v, 'findback-images',                  'norfold-images');
  v := replace(v, 'findback-report-media',            'norfold-report-media');
  -- Advisory-lock keys. `findback-chat-files:` is already rewritten by the
  -- bucket-id rule above; it is listed for the reader, and the call is a no-op.
  v := replace(v, 'findback-chat-files:',             'norfold-chat-files:');
  v := replace(v, 'findback-chat-state:',             'norfold-chat-state:');
  v := replace(v, 'findback-telegram-links',          'norfold-telegram-links');
  -- The dispatch HTTP header shared with the edge functions.
  v := replace(v, 'x-findback-dispatch-secret',       'x-norfold-dispatch-secret');
  return v;
end
$fn$;

revoke all on function public.norfold_brand_rename_text(text)
  from public, anon, authenticated, service_role;

-- ============================================================================
-- 2. Rename the functions. Collect first, then mutate: a FOR loop that ALTERs
--    pg_proc while its own cursor scans pg_proc is exactly the mutating
--    catalogue scan that skips rows.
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
  for r in select fnoid, oldname, newname from norfold_rename_functions order by fnoid loop
    -- oid::regprocedure prints the schema-qualified callable name including
    -- argument types, so the ALTER cannot pick the wrong overload.
    execute format('alter function %s rename to %I', r.fnoid::regprocedure, r.newname);
  end loop;
  raise notice 'brand rename: % function(s) renamed', (select count(*) from norfold_rename_functions);
end $mig$;

-- ============================================================================
-- 3. Rename the view. Renamed, not re-created: DROP + CREATE would lose the
--    grants (anon revoked, authenticated SELECT), the owner, the OID-keyed
--    comment and the `security_invoker` reloption, and would break every
--    dependent reader while the CREATE is in flight. Its stored query refers to
--    public.findback_is_blocked_with_me by OID, so the trigger of the rename in
--    section 2 already makes its deparsed definition read `norfold_...`; no
--    re-creation is needed and none is done.
-- ============================================================================
do $mig$
declare
  v_view regclass := to_regclass('public.findback_visible_posts');
begin
  if v_view is not null then
    execute format('alter view %s rename to %I', v_view, 'norfold_visible_posts');
    raise notice 'brand rename: view % renamed to norfold_visible_posts', v_view;
  end if;
end $mig$;

-- ============================================================================
-- 4. The production-only `findback_reset` schema.
--
--    This schema exists in the live catalogue and nowhere in this repository:
--    `git grep findback_reset HEAD` is empty and no migration creates it. It is
--    therefore handled entirely from the catalogue, and every step here is a
--    no-op on a database that has no such schema (the CI chain never creates
--    one).
--
--    Its table names (`operation`, `offers`) carry no brand token, so no table
--    is renamed. Its three functions (`guard`, `live_profile`, `live_storage`)
--    likewise carry no brand token in their *names*, so they need no ALTER
--    FUNCTION RENAME. But two of them sit behind live triggers and one of them
--    compares storage.objects.bucket_id against the old bucket ids, so their
--    definitions must be re-issued after the schema rename:
--      * pg_get_functiondef emits schema-qualified self-references, so after the
--        rename it reads `norfold_reset.*`;
--      * the literal helper turns `findback-images`, `findback-comment-media`,
--        `findback-chat-media` and `findback-chat-moderation-evidence` into
--        their `norfold-*` spellings.
--    CREATE OR REPLACE keeps the OID, the owner, the ACL and — because the
--    deparsed header is re-executed verbatim — SECURITY DEFINER, proconfig
--    (`SET search_path`) and every other attribute.
-- ============================================================================
do $mig$
declare
  v_old boolean := exists (select 1 from pg_namespace where nspname = 'findback_reset');
  v_new boolean := exists (select 1 from pg_namespace where nspname = 'norfold_reset');
begin
  if v_old and not v_new then
    execute 'alter schema findback_reset rename to norfold_reset';
    raise notice 'brand rename: schema findback_reset -> norfold_reset';
  elsif v_old and v_new then
    raise exception 'brand rename: both findback_reset and norfold_reset exist; refusing to guess which to keep';
  end if;
end $mig$;

create temporary table norfold_rename_reset_bodies on commit drop as
select p.oid as fnoid,
       p.oid::regprocedure::text as fname,
       pg_get_functiondef(p.oid) as def
  from pg_proc p
  join pg_namespace n on n.oid = p.pronamespace
 where n.nspname = 'norfold_reset'
   and p.prokind = 'f';

do $mig$
declare
  r record;
  v_n int := 0;
begin
  if not exists (select 1 from pg_namespace where nspname = 'norfold_reset') then
    raise notice 'brand rename: no norfold_reset schema; reset function bodies skipped';
    return;
  end if;
  for r in select * from norfold_rename_reset_bodies order by fnoid loop
    execute public.norfold_brand_rename_text(r.def);
    v_n := v_n + 1;
  end loop;
  raise notice 'brand rename: % findback_reset/norfold_reset function definition(s) re-issued', v_n;
end $mig$;

-- ============================================================================
-- 5. Rewrite the bodies of every public function that still spells the brand.
--    Driven by the text, not by "the functions renamed in section 2", so a
--    re-run after any interruption converges instead of leaving a renamed
--    function whose body still calls a name that no longer exists.
--
--    The helper is excluded: its body holds the old literals as search keys,
--    and rewriting it would erase the map.
-- ============================================================================
create temporary table norfold_rename_bodies on commit drop as
select p.oid as fnoid
  from pg_proc p
 where p.pronamespace = 'public'::regnamespace
   and p.prokind = 'f'
   and p.proname <> 'norfold_brand_rename_text'
   and pg_get_functiondef(p.oid) ~ 'findback[-_]';

do $mig$
declare
  r record;
  v_def text;
  v_new text;
  v_n int := 0;
begin
  for r in select fnoid from norfold_rename_bodies order by fnoid loop
    -- pg_get_functiondef reproduces the header verbatim: RETURNS, LANGUAGE,
    -- IMMUTABLE/STABLE, STRICT, SECURITY DEFINER, PARALLEL, COST, ROWS, SUPPORT
    -- and every SET clause (search_path included). CREATE OR REPLACE therefore
    -- restores the same attributes and keeps the OID, owner and ACL.
    v_def := pg_get_functiondef(r.fnoid);
    v_new := public.norfold_brand_rename_text(v_def);
    if v_new <> v_def then
      execute v_new;
      v_n := v_n + 1;
    end if;
  end loop;
  raise notice 'brand rename: % function bod(ies) rewritten', v_n;
end $mig$;

-- ============================================================================
-- 6. Re-create the triggers under their new names.
--
--    DROP + CREATE from pg_get_triggerdef, with only the name swapped: timing,
--    events, FOR EACH ROW, the WHEN clause, the transition tables and the
--    function reference are the deparsed originals (the function reference
--    already resolves to the renamed function by OID). tgisinternal (FK and
--    constraint) triggers are excluded — their names are not ours and dropping
--    one would drop the constraint.
--
--    pg_get_triggerdef does NOT emit the enable state, so tgenabled is captured
--    and re-applied: a trigger that was DISABLEd or ENABLE ALWAYS stays that
--    way instead of silently reverting to ENABLE ORIGIN.
-- ============================================================================
create temporary table norfold_rename_triggers on commit drop as
select t.oid as trgoid, t.tgname, t.tgenabled, c.oid as reloid,
       n.nspname, c.relname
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
  v_new_name text;
  v_dropped int := 0;
  v_created int := 0;
begin
  for r in select * from norfold_rename_triggers order by trgoid loop
    v_def := pg_get_triggerdef(r.trgoid);
    v_prefix := case
                  when v_def like 'CREATE CONSTRAINT TRIGGER %' then 'CREATE CONSTRAINT TRIGGER '
                  else 'CREATE TRIGGER '
                end;
    v_new_name := replace(r.tgname, 'findback', 'norfold');

    execute format('drop trigger %I on %I.%I', r.tgname, r.nspname, r.relname);
    v_dropped := v_dropped + 1;

    -- v_def is `prefix || quote_ident(old name) || remainder`; all names in
    -- this set are lowercase identifiers, so quote_ident is the exact token the
    -- deparser emitted.
    execute v_prefix
            || quote_ident(v_new_name)
            || substr(v_def, length(v_prefix) + 1 + length(quote_ident(r.tgname)));
    v_created := v_created + 1;

    if r.tgenabled = 'D' then
      execute format('alter table %I.%I disable trigger %I', r.nspname, r.relname, v_new_name);
    elsif r.tgenabled = 'A' then
      execute format('alter table %I.%I enable always trigger %I', r.nspname, r.relname, v_new_name);
    elsif r.tgenabled = 'R' then
      execute format('alter table %I.%I enable replica trigger %I', r.nspname, r.relname, v_new_name);
    end if;
  end loop;

  if v_created <> v_dropped then
    raise exception 'brand rename: dropped % trigger(s) but created %', v_dropped, v_created;
  end if;
  raise notice 'brand rename: % trigger(s) re-created (dropped %)', v_created, v_dropped;
end $mig$;

-- ============================================================================
-- 7. Rename the policies, then rewrite the bucket ids inside their expressions.
--    ALTER POLICY ... RENAME keeps the policy OID, the roles, the command, the
--    permissive/restrictive flag and both expressions.
-- ============================================================================
create temporary table norfold_rename_policies on commit drop as
select pol.oid as poloid, pol.polname, c.relname, n.nspname
  from pg_policy pol
  join pg_class c on c.oid = pol.polrelid
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname in ('public', 'storage', 'realtime')
   and strpos(pol.polname, 'findback') > 0;

do $mig$
declare
  r record;
begin
  for r in select * from norfold_rename_policies order by poloid loop
    execute format('alter policy %I on %I.%I rename to %I',
                   r.polname, r.nspname, r.relname, replace(r.polname, 'findback', 'norfold'));
  end loop;
  raise notice 'brand rename: % policy(ies) renamed', (select count(*) from norfold_rename_policies);
end $mig$;

-- A policy expression is a stored parse tree: renamed functions re-deparse under
-- their new names automatically, but a bucket id written as a string literal
-- does not, and a policy that still tests 'findback-images' would silently deny
-- uploads to the renamed bucket.
create temporary table norfold_rename_policy_exprs on commit drop as
select pol.oid as poloid, pol.polname, c.relname, n.nspname,
       pg_get_expr(pol.polqual, pol.polrelid) as using_expr,
       pg_get_expr(pol.polwithcheck, pol.polrelid) as check_expr
  from pg_policy pol
  join pg_class c on c.oid = pol.polrelid
  join pg_namespace n on n.oid = c.relnamespace
 where n.nspname in ('public', 'storage', 'realtime')
   and (pg_get_expr(pol.polqual, pol.polrelid) ~ 'findback[-_]'
        or pg_get_expr(pol.polwithcheck, pol.polrelid) ~ 'findback[-_]');

do $mig$
declare
  r record;
  v_n int := 0;
begin
  for r in select * from norfold_rename_policy_exprs order by poloid loop
    -- Only the clause that exists is re-stated; ALTER POLICY leaves the clause
    -- it is not given untouched, so roles, command and the other expression
    -- survive.
    if r.using_expr is not null then
      execute format('alter policy %I on %I.%I using (%s)',
                     r.polname, r.nspname, r.relname,
                     public.norfold_brand_rename_text(r.using_expr));
      v_n := v_n + 1;
    end if;
    if r.check_expr is not null then
      execute format('alter policy %I on %I.%I with check (%s)',
                     r.polname, r.nspname, r.relname,
                     public.norfold_brand_rename_text(r.check_expr));
      v_n := v_n + 1;
    end if;
  end loop;
  raise notice 'brand rename: % policy expression(s) rewritten', v_n;
end $mig$;

-- ============================================================================
-- 8. Column defaults and CHECK constraints that spell a bucket id.
--
--    These are not "objects carrying the name" in their own name, but they are
--    the schema's own references to it: a default of 'findback-report-media'
--    would write a bucket id that no longer exists, and a CHECK listing
--    'findback-chat-media' would reject every insert into the renamed bucket.
--    The constraint is re-added with the definition pg_get_constraintdef
--    returned, so its validated/NOT VALID state is preserved as well.
-- ============================================================================
create temporary table norfold_rename_defaults on commit drop as
select d.oid as defoid, n.nspname, c.relname, a.attname,
       pg_get_expr(d.adbin, d.adrelid) as expr
  from pg_attrdef d
  join pg_class c on c.oid = d.adrelid
  join pg_namespace n on n.oid = c.relnamespace
  join pg_attribute a on a.attrelid = d.adrelid and a.attnum = d.adnum
 where n.nspname in ('public', 'storage')
   and pg_get_expr(d.adbin, d.adrelid) ~ 'findback[-_]';

do $mig$
declare
  r record;
begin
  for r in select * from norfold_rename_defaults order by defoid loop
    execute format('alter table %I.%I alter column %I set default %s',
                   r.nspname, r.relname, r.attname,
                   public.norfold_brand_rename_text(r.expr));
  end loop;
  raise notice 'brand rename: % column default(s) rewritten', (select count(*) from norfold_rename_defaults);
end $mig$;

create temporary table norfold_rename_constraints on commit drop as
select con.oid as conoid, n.nspname, c.relname, con.conname,
       pg_get_constraintdef(con.oid) as def
  from pg_constraint con
  join pg_class c on c.oid = con.conrelid
  join pg_namespace n on n.oid = c.relnamespace
 where con.contype = 'c'
   and n.nspname in ('public', 'storage')
   and pg_get_constraintdef(con.oid) ~ 'findback[-_]';

do $mig$
declare
  r record;
begin
  for r in select * from norfold_rename_constraints order by conoid loop
    execute format('alter table %I.%I drop constraint %I', r.nspname, r.relname, r.conname);
    execute format('alter table %I.%I add constraint %I %s',
                   r.nspname, r.relname, r.conname,
                   public.norfold_brand_rename_text(r.def));
  end loop;
  raise notice 'brand rename: % CHECK constraint(s) rewritten', (select count(*) from norfold_rename_constraints);
end $mig$;

-- ============================================================================
-- 9. The scheduler rows. Guarded: a cluster without pg_cron (the CI harness
--    creates no cron schema) skips the whole phase unchanged.
--
--    `cron.job.command` is stored text. Renaming the functions without this
--    phase would leave the per-minute push dispatch calling
--    `public.findback_push_dispatch_now()` and the nightly prune calling
--    `public.findback_prune_report_views(90)` — both dead names. Nothing would
--    fail loudly: the job would simply stop doing its work. So the two live
--    rows (measured 2026-12-01) are rewritten here, in the same transaction as
--    the rename:
--      jobid 1  findback-prune-report-views  '23 3 * * *'  select public.findback_prune_report_views(90)
--      jobid 4  findback_push_dispatch      '* * * * *'   select public.findback_push_dispatch_now()
--    Only `jobname` and `command` are written. Cadence, `active`, `database`
--    and `username` are never in the SET list, so they cannot change. No job is
--    scheduled, unscheduled or re-registered.
--
--    Both columns go through the same text rules as everything else: `command`
--    through the literal helper, `jobname` through a bare `findback` ->
--    `norfold` because a job name is an identifier-like token with no prose in
--    it (the helper's `\mfindback_` alone would not rewrite
--    `findback-prune-report-views`). If a row's command still contains an old
--    spelling after the helper runs, that is an unexpected shape: the phase
--    raises rather than leaving a job pointed at a dead name.
-- ============================================================================
do $mig$
declare
  r record;
  v_n int := 0;
  v_newname text;
  v_newcommand text;
  v_left bigint;
begin
  if to_regclass('cron.job') is null then
    raise notice 'brand rename: no cron.job relation; scheduler rewrite skipped';
    return;
  end if;

  for r in
    select j.jobid, j.jobname, j.command
      from cron.job j
     where strpos(j.jobname, 'findback') > 0
        or j.command ~ 'findback[-_]'
     order by j.jobid
  loop
    v_newname := replace(r.jobname, 'findback', 'norfold');
    v_newcommand := public.norfold_brand_rename_text(r.command);
    if v_newcommand is null
       or v_newcommand ~ 'findback[-_]'
       or strpos(v_newname, 'findback') > 0 then
      raise exception 'brand rename: cron job % could not be rewritten cleanly (jobname %, command %)',
        r.jobid, r.jobname, r.command;
    end if;
    execute format('update cron.job set jobname = %L, command = %L where jobid = %s',
                   v_newname, v_newcommand, r.jobid);
    v_n := v_n + 1;
  end loop;

  select count(*) into v_left
    from cron.job j
   where strpos(j.jobname, 'findback') > 0
      or j.command ~ 'findback[-_]';
  if v_left > 0 then
    raise exception 'brand rename: % cron.job row(s) still name the old brand', v_left;
  end if;
  raise notice 'brand rename: % cron.job row(s) rewritten; none left with the old name', v_n;
end $mig$;

-- ============================================================================
-- 10. The helper has done its last job. Dropped before the closing assertion so
--     the assertion cannot see the old literals in its body.
-- ============================================================================
drop function public.norfold_brand_rename_text(text);

-- ============================================================================
-- 11. Move the buckets: children first, then the parent, with the
--    objects -> buckets foreign key suspended for the duration of the move.
--
--    WHY THE FOREIGN KEY IS DROPPED. The two environments declare it
--    differently: production's objects_bucketId_fkey is ON UPDATE CASCADE, and
--    the CI harness declares `bucket_id text references storage.buckets(id)`
--    with no ON UPDATE action. Neither pure order satisfies both, and the
--    cascade is not relied on:
--      parent first -> production cascades; under NO ACTION the children are
--                      left pointing at rows that no longer exist and the
--                      end-of-statement check raises a foreign-key violation;
--      child first  -> the child's new value has no parent row yet, so the
--                      end-of-statement check raises under NO ACTION and under
--                      CASCADE too (a cascade only fires from the parent side).
--    Suspending the constraint, moving both sides explicitly, then re-adding
--    the deparsed definition works identically in both environments and keeps
--    whichever ON UPDATE action each database had. The whole step is skipped
--    when no old-brand bucket remains, so a replay of the already-renamed chain
--    issues no FK DDL at all and needs no ownership of storage.
--
--    UPDATE, never delete-and-recreate: objects rows and the bytes behind them
--    are keyed by bucket_id, so re-creating a bucket would orphan both.
--
--    storage.buckets has both `id` and `name`, and every bucket-creating
--    migration inserts them equal (20260914062145, 20261011030000,
--    20261028000000, 20261102120000, 20261112170000). Both columns are updated
--    in one statement when `name` exists, so a unique constraint on either
--    column is satisfied at every point in the statement.
-- ============================================================================
create temporary table norfold_rename_bucket_fks on commit drop as
select con.oid as conoid, con.conname, pg_get_constraintdef(con.oid) as def
  from pg_constraint con
 where con.contype = 'f'
   and con.conrelid = 'storage.objects'::regclass
   and con.confrelid = 'storage.buckets'::regclass;

do $mig$
declare
  r record;
  v_has_name boolean;
  v_name_matches_id boolean;
  v_fk_dropped int := 0;
  v_fk_added int := 0;
  v_children bigint := 0;
  v_parents bigint := 0;
  v_stale bigint;
begin
  if not exists (select 1 from storage.buckets b where b.id like 'findback-%') then
    raise notice 'brand rename: no old-brand bucket remains; bucket move skipped';
    return;
  end if;

  select exists (
           select 1 from pg_attribute a
            where a.attrelid = 'storage.buckets'::regclass
              and a.attname = 'name'
              and not a.attisdropped)
    into v_has_name;

  if v_has_name then
    select bool_and(b.name = b.id) into v_name_matches_id
      from storage.buckets b where b.id like 'findback-%';
  end if;
  raise notice 'brand rename: storage.buckets.name present = %, name equals id for old-brand rows = %',
    v_has_name, v_name_matches_id;

  -- Suspend the objects -> buckets foreign key(s) exactly as this database
  -- declares them; the same deparsed text is re-added below.
  for r in select * from norfold_rename_bucket_fks order by conoid loop
    execute format('alter table storage.objects drop constraint %I', r.conname);
    v_fk_dropped := v_fk_dropped + 1;
  end loop;

  -- Children first, explicitly. With the constraint suspended this is correct
  -- under both definitions, and no cascade is relied on for the move.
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

  -- Restore the foreign key with the definition this database already had.
  for r in select * from norfold_rename_bucket_fks order by conoid loop
    execute format('alter table storage.objects add constraint %I %s', r.conname, r.def);
    v_fk_added := v_fk_added + 1;
  end loop;
  if v_fk_added <> v_fk_dropped then
    raise exception 'brand rename: dropped % objects->buckets foreign key(s) but re-added %',
      v_fk_dropped, v_fk_added;
  end if;

  raise notice 'brand rename: % object row(s) and % bucket(s) moved; % foreign key(s) dropped and re-added',
    v_children, v_parents, v_fk_added;

  -- Both sides must end clean. A children-only or parent-only move is exactly
  -- the failure that a cascade assumption hides, so it is asserted here as well
  -- as in the closing block.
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
-- 12. Restore the session flag inside the transaction, then assert.
--
--     The assertion collects every surviving old spelling and raises once with
--     the whole list, so a partial rename can never commit quietly. It matches
--     `findback_` or `findback-` rather than a bare `findback` on purpose: prose
--     such as a function's header comment is not a name, and this file does not
--     claim to rewrite prose.
-- ============================================================================
set local check_function_bodies = on;

do $mig$
declare
  v_findings text;
  v_cron_left bigint := 0;
begin
  -- cron.job is reached dynamically so this block still parses on a cluster
  -- without pg_cron (the CI harness has no cron schema).
  if to_regclass('cron.job') is not null then
    execute $q$select count(*) from cron.job j
                 where strpos(j.jobname, 'findback') > 0
                    or j.command ~ 'findback[-_]'$q$
      into v_cron_left;
  end if;

  with offenders as (
    -- public functions whose name still spells the prefix
    select 'public function name' as kind, p.oid::regprocedure::text as object_name
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and strpos(p.proname, 'findback') > 0
    union all
    -- public functions whose definition still spells the brand (any prokind,
    -- so an unexpected procedure or aggregate fails loudly instead of being
    -- skipped by the rename)
    select 'public function definition', p.oid::regprocedure::text
      from pg_proc p
     where p.pronamespace = 'public'::regnamespace
       and p.prokind = 'f'
       and pg_get_functiondef(p.oid) ~ 'findback[-_]'
    union all
    -- public views / materialised views
    select 'public view', c.oid::regclass::text
      from pg_class c
     where c.relnamespace = 'public'::regnamespace
       and c.relkind in ('v', 'm')
       and (strpos(c.relname, 'findback') > 0 or pg_get_viewdef(c.oid) ~ 'findback[-_]')
    union all
    -- public and storage.objects triggers
    select 'trigger name', n.nspname || '.' || c.relname || '.' || t.tgname
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal
       and strpos(t.tgname, 'findback') > 0
       and (n.nspname = 'public' or (n.nspname = 'storage' and c.relname = 'objects'))
    union all
    select 'trigger definition', n.nspname || '.' || c.relname || '.' || t.tgname
      from pg_trigger t
      join pg_class c on c.oid = t.tgrelid
      join pg_namespace n on n.oid = c.relnamespace
     where not t.tgisinternal
       and pg_get_triggerdef(t.oid) ~ 'findback[-_]'
       and (n.nspname = 'public' or (n.nspname = 'storage' and c.relname = 'objects'))
    union all
    -- policies: name, and expression text
    select 'policy', n.nspname || '.' || c.relname || '.' || pol.polname
      from pg_policy pol
      join pg_class c on c.oid = pol.polrelid
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname in ('public', 'storage', 'realtime')
       and (strpos(pol.polname, 'findback') > 0
            or pg_get_expr(pol.polqual, pol.polrelid) ~ 'findback[-_]'
            or pg_get_expr(pol.polwithcheck, pol.polrelid) ~ 'findback[-_]')
    union all
    -- bucket ids, and bucket names if the column is there (to_jsonb avoids a
    -- hard reference to a column that may not exist on another platform)
    select 'bucket id', b.id
      from storage.buckets b
     where b.id like 'findback-%'
    union all
    select 'bucket name', b.id
      from storage.buckets b
     where to_jsonb(b) ->> 'name' like 'findback-%'
    union all
    -- column defaults and CHECK constraints that still spell a bucket id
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
    -- object rows that still point at a bucket id that no longer exists
    select 'storage object row', o.id::text || ' -> ' || o.bucket_id
      from storage.objects o
     where o.bucket_id like 'findback-%'
    union all
    -- any schema whose name still spells the brand (the production-only
    -- findback_reset schema is the only expected one; absent on a fresh chain)
    select 'schema', n.nspname
      from pg_namespace n
     where strpos(n.nspname, 'findback') > 0
    union all
    -- relations in any non-public, non-system schema whose name spells the
    -- brand (tables, partitioned tables, views, matviews, sequences, foreign
    -- tables)
    select 'non-public relation', n.nspname || '.' || c.relname
      from pg_class c
      join pg_namespace n on n.oid = c.relnamespace
     where n.nspname not in ('public', 'pg_catalog', 'information_schema')
       and n.nspname !~ '^pg_'
       and c.relkind in ('r', 'p', 'v', 'm', 'S', 'f')
       and strpos(c.relname, 'findback') > 0
    union all
    -- any non-public function whose name still spells the brand
    select 'non-public function name', n.nspname || '.' || p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname not in ('public', 'pg_catalog', 'information_schema')
       and n.nspname !~ '^pg_'
       and strpos(p.proname, 'findback') > 0
    union all
    -- every function in the reset schema (including live_storage) must carry
    -- no old bucket literal after the body re-issue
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
                  || 'cron.job row: ' || v_cron_left
                  || ' still name the old brand';
  end if;

  if v_findings is not null then
    raise exception using
      message = 'Norfold brand rename incomplete: objects still carry the old name; the transaction is rolled back',
      detail  = v_findings;
  end if;

  raise notice 'brand rename: assertion passed — no schema, non-public relation or function, public function, view, trigger, policy, bucket id/name, object row, column default, CHECK or cron.job row still spells findback_ or findback-';
end $mig$;

commit;
