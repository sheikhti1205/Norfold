-- ============================================================================
-- Norfold brand rename — Part B: the six bucket ids.
--
-- THIS IS PART B OF TWO. Part A (20261201000000_norfold_brand_rename.sql)
-- renamed every object name and every expression that does not name a storage
-- bucket. Part A is already applied in production and recorded in
-- `supabase_migrations.schema_migrations` as
-- `20261201000000 / norfold_brand_rename`. This file finishes the job: it moves
-- the six bucket ids and rewrites the expressions that still hold one of their
-- literals.
--
-- APPLY ORDER. (1) Part A, applied and committed. (2) The pre-launch database
-- wipe: empty `storage.objects` and delete the stored bytes. (3) this file, on
-- its own push. (4) verify. The wipe is an operator step outside this file; the
-- guard in B0 refuses to proceed until it has happened, and changes nothing when
-- it refuses.
--
-- WHY THE BUCKET IDS MOVE LAST AND SEPARATELY. Supabase Storage resolves an object
-- by a physical key built from the bucket id (bucketId/objectName, with a tenant
-- prefix depending on version). `storage.objects.bucket_id` is metadata about that
-- key, not the key: renaming a bucket while object rows exist leaves every row
-- pointing at a key that holds no bytes — the rows stay consistent, the uploads
-- become unreadable, and nothing fails loudly. The guard in B0 therefore refuses to
-- run while a bucket move is pending AND `storage.objects` holds any row.
--
-- IDEMPOTENT, INCLUDING A SECOND APPLICATION. Every phase is driven by a predicate
-- on the old spelling, so a second run does nothing, and a database whose buckets
-- already carry the new ids passes without a change. The replacement helper is
-- created in B1 and dropped in B6, so a second application recreates and drops it
-- again; no other statement in the file leaves a trace.
--
-- CI. Two chain jobs apply the whole migration chain to a fresh, empty database.
-- There the chain itself creates `norfold-*` buckets, bodies and policies, so B0
-- passes on an empty `storage.objects`, B2-B5 find nothing to rename, the closing
-- assertion passes and the file commits cleanly. The parity suite pins each
-- `do ... execute` block in this file by SHA-256, so editing a block requires
-- re-pinning it there. The hosted-privilege replay runs the newest files as a
-- NOSUPERUSER owner and passes for the same reason: every catalogue-driven arm is
-- empty on the already-renamed chain. On a pre-rename database that replay would
-- refuse in B2/B3 for the harness reason Part A documents — a NOSUPERUSER role
-- does not own the functions and policies it would replace.
--
-- WHAT IT MOVES: the 6 bucket ids, the policy expressions that compare `bucket_id`
-- to a literal, the `report_media_cleanup_queue` default and CHECK constraint, the
-- queue rows those name, and any surviving `storage.objects.bucket_id` rows.
--
-- WHAT postgres CAN AND CANNOT DO (measured on production, 2026-12-01): drop policy
-- and create policy are allowed on storage.objects, and update is allowed on
-- storage.objects and storage.buckets; ALTER POLICY ... RENAME and constraint DDL
-- on storage.objects are refused (42501), and UPDATE on cron.job is refused (SELECT
-- only, and not used here). `storage.objects_bucketId_fkey` is confupdtype='a'
-- (ON UPDATE NO ACTION): the check is deferred for the length of the move and the
-- constraint is never dropped.
--
-- THE TRANSACTION. A normal migration: one explicit transaction, committed at the
-- end. The guard raises before any change, so a refusal rolls everything back.
-- ============================================================================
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
      detail  = format('PART B IS BLOCKED. Bucket ids are the physical prefix of every stored object key, so moving them now would orphan all %s object row(s) and every persisted URL that embeds the old bucket path. The earlier migration already renamed the functions, view, types, triggers, policies and scheduler rows, and it is idempotent.', v_objects),
      hint    = 'Empty storage.objects and delete the stored bytes, then apply this migration again. Nothing has been changed by this attempt.';
  end if;

  raise notice 'part B: guard passed (% object row(s); % bucket move pending)', v_objects, case when v_work then 'a' else 'no' end;
end $mig$;

-- ============================================================================
-- B1. The Part B replacement map: Part A's literal map, then the six bucket ids,
--     longest spelling first.
--
--     Part A's `norfold_brand_rename_ident` map never reached function bodies on
--     the live database — it was applied to identifiers only, and it is dropped
--     before this file runs. A fresh chain is clean only because the rename wave
--     rewrote the migration text itself, so those bodies are created already
--     spelling the new brand; production was built from the old text and still
--     holds the three literals below. Part B is the only pass that reaches them,
--     so it applies both maps.
-- ============================================================================
create function public.norfold_brand_rename_bucket_text(p_text text)
returns text
language plpgsql
immutable
as $fn$
declare
  v text := p_text;
begin
  -- Part A's literals, none of which is a bucket id: two advisory-lock namespaces
  -- and the outbound dispatch header. `supabase/functions/push-dispatch/index.ts`
  -- already authenticates on `x-norfold-dispatch-secret`, so while a body still
  -- sends the old header every write-time dispatch from production is rejected.
  v := replace(v, 'findback-chat-state:',        'norfold-chat-state:');
  v := replace(v, 'findback-telegram-links',     'norfold-telegram-links');
  v := replace(v, 'x-findback-dispatch-secret',  'x-norfold-dispatch-secret');
  -- The six bucket ids. `findback-chat-files:` (Part A's lock-key spelling) is
  -- covered by the line below as a prefix, so it needs no line of its own.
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
-- pg_policies is a VIEW: its column is policyname, aliased to polname so the
-- loop below (r.polname, order by polname) is unchanged.
create temporary table norfold_rename_bucket_policies on commit drop as
select p.schemaname,
       p.tablename,
       p.policyname as polname,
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
    -- pg_get_functiondef decompiles functions only; on an aggregate it raises
    -- `"array_agg" is an aggregate function`. This arm's namespace test is a
    -- join qual, so on a fresh chain (no norfold_reset namespace) the plan
    -- cannot drive from that namespace and evaluates the predicate across the
    -- whole pg_proc scan, reaching pg_catalog aggregates. The kind test is
    -- therefore inside a CASE, so no plan choice can reach the decompiler with
    -- a non-function. Same shape as Part A's assertion.
    select 'norfold_reset function body', n.nspname || '.' || p.proname
      from pg_proc p
      join pg_namespace n on n.oid = p.pronamespace
     where n.nspname = 'norfold_reset'
       and case when p.prokind = 'f'
                then pg_get_functiondef(p.oid) ~ 'findback[-_]'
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
      message = 'Norfold brand rename part B incomplete: objects still carry the old name; this transaction is rolled back',
      detail  = v_findings;
  end if;

  raise notice 'part B: assertion passed — no function, view, trigger, policy, bucket id or name, object row, column default, CHECK, schema, relation or cron.job row still spells findback_ or findback-';
end $mig$;

-- PostgREST caches the schema (function names included) until it is told to
-- reload. Sent immediately before commit so it is delivered with the commit.
notify pgrst, 'reload schema';

commit;
