-- Marginly schema.
-- Roles marginly_app / marginly_system / marginly_admin are created by the migration runner
-- (their passwords come from the environment, never from this file).
--
-- Tenant isolation: every tenant table carries workspace_id and has RLS enabled. The app role
-- is not the table owner and has no BYPASSRLS, so it only ever sees rows for the workspace set
-- with SET LOCAL app.workspace_id in the current transaction.

create or replace function app_ws() returns uuid language sql stable as
$$ select nullif(current_setting('app.workspace_id', true), '')::uuid $$;

create or replace function app_user() returns uuid language sql stable as
$$ select nullif(current_setting('app.user_id', true), '')::uuid $$;

-- ---------------------------------------------------------------- identity (global, not tenant data)
create table users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique check (email = lower(email)),
  name text not null default '',
  password_hash text,
  created_at timestamptz not null default now()
);

create table oauth_accounts (
  provider text not null,
  provider_user_id text not null,
  user_id uuid not null references users(id) on delete cascade,
  primary key (provider, provider_user_id)
);

create table sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  user_id uuid not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index on sessions (user_id);

-- ---------------------------------------------------------------- tenants
create table workspaces (
  id uuid primary key default gen_random_uuid(),
  name text not null,
  status text not null default 'active' check (status in ('active', 'suspended')),
  plan_tier text not null default 'free' check (plan_tier in ('free', 'paid')),
  trial_ends_at timestamptz,
  ingest_quota_month bigint not null default 1000000,
  ingest_rate_per_sec integer not null default 2000,
  retention_days integer not null default 30,
  wrapped_dek text,
  signup_email_domain text,
  created_at timestamptz not null default now()
);

create table workspace_members (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  user_id uuid not null references users(id) on delete cascade,
  role text not null default 'owner' check (role in ('owner', 'admin', 'member', 'viewer')),
  created_at timestamptz not null default now(),
  primary key (workspace_id, user_id)
);
create index on workspace_members (user_id);

create table projects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  name text not null,
  env text not null default 'prod' check (env in ('prod', 'staging')),
  settings jsonb not null default '{}',
  first_event_at timestamptz,
  last_event_at timestamptz,
  created_at timestamptz not null default now()
);
create index on projects (workspace_id);

create table project_keys (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  name text not null default 'default',
  key_hash text not null unique,
  prefix text not null,
  created_at timestamptz not null default now(),
  last_used_at timestamptz,
  revoked_at timestamptz,
  disabled_by_admin boolean not null default false
);
create index on project_keys (project_id);

create table provider_connections (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  provider text not null check (provider in ('openai', 'anthropic', 'gemini')),
  encrypted_key text not null,
  key_hint text not null,
  created_at timestamptz not null default now(),
  unique (project_id, provider)
);

-- ---------------------------------------------------------------- raw events (append-only, partitioned by day)
create table usage_events (
  workspace_id uuid not null,
  project_id uuid not null,
  event_id uuid not null,
  ts timestamptz not null,
  provider text not null,
  model text not null,
  tokens_in integer not null default 0,
  tokens_out integer not null default 0,
  tokens_cached integer not null default 0,
  cost_micro bigint,
  priced boolean not null default false,
  latency_ms integer,
  status text not null default 'ok',
  user_id text,
  org_id text,
  feature text,
  tags jsonb not null default '{}',
  received_at timestamptz not null default now()
) partition by range (ts);

-- Retried events keep their client ts, so a duplicate lands in the same partition and conflicts here.
create unique index usage_events_dedupe on usage_events (project_id, event_id, ts);
create index usage_events_project_ts on usage_events (project_id, ts);
create index usage_events_project_user_ts on usage_events (project_id, user_id, ts);
create index usage_events_ts_brin on usage_events using brin (ts);
create index usage_events_unpriced on usage_events (provider, model, ts) where not priced;

create or replace function ensure_usage_partitions(p_from date, p_to date) returns integer
language plpgsql security definer set search_path = public as $$
declare d date; n integer := 0; part text;
begin
  for d in select generate_series(p_from, p_to, interval '1 day')::date loop
    part := 'usage_events_' || to_char(d, 'YYYYMMDD');
    if to_regclass(part) is null then
      execute format('create table %I partition of usage_events for values from (%L) to (%L)',
                     part, d::text || ' 00:00:00+00', (d + 1)::text || ' 00:00:00+00');
      n := n + 1;
    end if;
  end loop;
  return n;
end $$;

create or replace function drop_usage_partitions_before(p_before date) returns integer
language plpgsql security definer set search_path = public as $$
declare r record; n integer := 0;
begin
  for r in
    select c.relname from pg_inherits i
      join pg_class c on c.oid = i.inhrelid
      join pg_class p on p.oid = i.inhparent
     where p.relname = 'usage_events' and c.relname ~ '^usage_events_\d{8}$'
       and to_date(right(c.relname, 8), 'YYYYMMDD') < p_before
  loop
    execute format('drop table %I', r.relname);
    n := n + 1;
  end loop;
  return n;
end $$;

-- ---------------------------------------------------------------- derived: entities + rollups
create table entities (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  kind text not null check (kind in ('user', 'org')),
  external_id text not null,
  first_seen timestamptz not null,
  last_seen timestamptz not null,
  primary key (project_id, kind, external_id)
);

create table rollup_hourly (
  workspace_id uuid not null,
  project_id uuid not null,
  dimension text not null,
  dimension_value text not null,
  bucket timestamptz not null,
  cost_micro bigint not null default 0,
  tokens_in bigint not null default 0,
  tokens_out bigint not null default 0,
  tokens_cached bigint not null default 0,
  requests bigint not null default 0,
  errors bigint not null default 0,
  unpriced_requests bigint not null default 0,
  primary key (project_id, dimension, dimension_value, bucket)
);
create index on rollup_hourly (project_id, dimension, bucket);

create table rollup_daily (like rollup_hourly including defaults);
alter table rollup_daily add primary key (project_id, dimension, dimension_value, bucket);
create index on rollup_daily (project_id, dimension, bucket);

-- ---------------------------------------------------------------- revenue
create table plans (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  entity_kind text not null default 'user' check (entity_kind in ('user', 'org')),
  price_micro bigint not null default 0 check (price_micro >= 0),
  created_at timestamptz not null default now(),
  unique (project_id, name)
);

create table entity_plans (
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  kind text not null check (kind in ('user', 'org')),
  external_id text not null,
  plan_id uuid not null references plans(id) on delete cascade,
  primary key (project_id, kind, external_id)
);
create index on entity_plans (plan_id);

-- Explicit revenue for an entity in a month. When absent, the entity's plan price is used.
create table revenue (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  kind text not null check (kind in ('user', 'org')),
  external_id text not null,
  plan_id uuid references plans(id) on delete set null,
  amount_micro bigint not null check (amount_micro >= 0),
  period date not null check (extract(day from period) = 1),
  source text not null default 'manual' check (source in ('manual', 'csv', 'stripe')),
  created_at timestamptz not null default now(),
  unique (project_id, kind, external_id, period)
);

-- ---------------------------------------------------------------- guardrails
create table budgets (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  name text not null,
  scope text not null check (scope in ('user', 'org', 'plan', 'feature', 'project')),
  scope_value text,
  "window" text not null check ("window" in ('day', 'month')),
  threshold_micro bigint not null check (threshold_micro > 0),
  action text not null check (action in ('soft', 'hard')),
  fail_mode text not null default 'open' check (fail_mode in ('open', 'closed')),
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);
create index on budgets (project_id);

create table budget_overrides (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid not null references projects(id) on delete cascade,
  dimension text not null check (dimension in ('user', 'org', 'feature')),
  value text not null,
  kind text not null check (kind in ('allowlist', 'vip', 'raise', 'block')),
  budget_id uuid references budgets(id) on delete cascade,
  raise_micro bigint,
  expires_at timestamptz,
  reason text,
  created_by text not null default 'user',
  created_at timestamptz not null default now()
);
create index on budget_overrides (project_id);

create table alert_channels (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  kind text not null check (kind in ('email', 'slack', 'webhook')),
  target text not null,
  secret text,
  enabled boolean not null default true,
  created_at timestamptz not null default now()
);

create table alerts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references workspaces(id) on delete cascade,
  project_id uuid references projects(id) on delete cascade,
  kind text not null,
  severity text not null default 'warning' check (severity in ('info', 'warning', 'critical')),
  title text not null,
  body jsonb not null default '{}',
  dedupe_key text not null,
  cooldown_key text,
  created_at timestamptz not null default now(),
  unique (workspace_id, dedupe_key)
);
create index on alerts (project_id, created_at desc);

create table alert_outbox (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  alert_id uuid not null unique references alerts(id) on delete cascade,
  status text not null default 'pending' check (status in ('pending', 'sent', 'suppressed', 'dead')),
  attempts integer not null default 0,
  next_attempt_at timestamptz not null default now(),
  delivered jsonb not null default '{}',
  last_error text,
  created_at timestamptz not null default now(),
  sent_at timestamptz
);
create index on alert_outbox (next_attempt_at) where status = 'pending';

-- ---------------------------------------------------------------- global reference + platform tables
create table price_table (
  id uuid primary key default gen_random_uuid(),
  provider text not null,
  model text not null,
  input_micro_per_mtok bigint not null check (input_micro_per_mtok >= 0),
  output_micro_per_mtok bigint not null check (output_micro_per_mtok >= 0),
  cached_micro_per_mtok bigint not null check (cached_micro_per_mtok >= 0),
  effective_from timestamptz not null default '2020-01-01T00:00:00Z',
  verified boolean not null default false,
  note text,
  created_at timestamptz not null default now(),
  unique (provider, model, effective_from)
);

create table audit_log (
  id bigint generated always as identity primary key,
  workspace_id uuid,
  actor_type text not null check (actor_type in ('user', 'admin', 'system')),
  actor_id text,
  action text not null,
  target text,
  detail jsonb not null default '{}',
  created_at timestamptz not null default now()
);
create index on audit_log (workspace_id, created_at desc);
create index on audit_log (created_at desc);

create or replace function audit_log_immutable() returns trigger language plpgsql as
$$ begin raise exception 'audit_log is append-only'; end $$;
create trigger audit_log_no_update before update or delete on audit_log
  for each row execute function audit_log_immutable();
create trigger audit_log_no_truncate before truncate on audit_log
  for each statement execute function audit_log_immutable();

create table admin_users (
  id uuid primary key default gen_random_uuid(),
  email text not null unique,
  password_hash text not null,
  totp_secret text,
  totp_enabled boolean not null default false,
  disabled boolean not null default false,
  created_at timestamptz not null default now()
);

create table admin_sessions (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  admin_id uuid not null references admin_users(id) on delete cascade,
  totp_verified boolean not null default false,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table view_as_tokens (
  id uuid primary key default gen_random_uuid(),
  token_hash text not null unique,
  admin_id uuid not null references admin_users(id) on delete cascade,
  workspace_id uuid not null references workspaces(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);

create table feature_flags (
  key text primary key,
  enabled boolean not null default false,
  description text not null default '',
  updated_at timestamptz not null default now()
);

create table announcements (
  id uuid primary key default gen_random_uuid(),
  message text not null,
  level text not null default 'info' check (level in ('info', 'warning')),
  active boolean not null default true,
  created_at timestamptz not null default now()
);

-- ---------------------------------------------------------------- row-level security
do $$
declare t text;
begin
  foreach t in array array[
    'workspace_members', 'projects', 'project_keys', 'provider_connections', 'usage_events', 'entities',
    'rollup_hourly', 'rollup_daily', 'plans', 'entity_plans', 'revenue', 'budgets', 'budget_overrides',
    'alert_channels', 'alerts', 'alert_outbox', 'audit_log'
  ] loop
    execute format('alter table %I enable row level security', t);
    execute format('create policy tenant_isolation on %I to marginly_app using (workspace_id = app_ws()) with check (workspace_id = app_ws())', t);
  end loop;
end $$;

alter table workspaces enable row level security;
-- Members may see workspaces they belong to (needed before a workspace context exists: the switcher).
create policy tenant_isolation on workspaces to marginly_app
  using (id = app_ws() or id in (select workspace_id from workspace_members where user_id = app_user()))
  with check (id = app_ws());
create policy own_memberships on workspace_members for select to marginly_app using (user_id = app_user());

-- The admin role reads the audit log directly; everything else tenant-scoped goes through
-- audited SECURITY DEFINER functions (0002_admin.sql).
create policy admin_audit on audit_log to marginly_admin using (true) with check (true);

-- ---------------------------------------------------------------- grants
grant usage on schema public to marginly_app, marginly_system, marginly_admin;

grant select, insert, update, delete on
  workspaces, workspace_members, projects, project_keys, provider_connections, entities,
  rollup_hourly, rollup_daily, plans, entity_plans, revenue, budgets, budget_overrides,
  alert_channels, alerts, alert_outbox, users, oauth_accounts, sessions
  to marginly_app;
-- Raw events are append-only for the app: no update, no delete.
grant select, insert on usage_events to marginly_app;
grant select, insert on audit_log to marginly_app;
grant select on price_table, feature_flags, announcements to marginly_app;

-- System role (worker maintenance jobs): BYPASSRLS, full DML. Only this role may re-price or expire raw events.
grant select, insert, update, delete on all tables in schema public to marginly_system;
revoke update, delete on audit_log from marginly_system;
grant execute on function ensure_usage_partitions(date, date), drop_usage_partitions_before(date) to marginly_system;
revoke execute on function ensure_usage_partitions(date, date), drop_usage_partitions_before(date) from public;

grant select, insert, update, delete on admin_users, admin_sessions, view_as_tokens, feature_flags, announcements, price_table to marginly_admin;
grant select, insert on audit_log to marginly_admin;

-- ---------------------------------------------------------------- pre-tenant lookups (SECURITY DEFINER)
-- The collector/gateway authenticate a project key before any workspace context exists.
create or replace function auth_project_key(p_hash text)
returns table (key_id uuid, project_id uuid, workspace_id uuid, env text, usable boolean,
               ingest_quota_month bigint, ingest_rate_per_sec integer)
language sql stable security definer set search_path = public as $$
  select k.id, k.project_id, k.workspace_id, p.env,
         (k.revoked_at is null and not k.disabled_by_admin and w.status = 'active'),
         w.ingest_quota_month, w.ingest_rate_per_sec
    from project_keys k
    join projects p on p.id = k.project_id
    join workspaces w on w.id = k.workspace_id
   where k.key_hash = p_hash
$$;
revoke execute on function auth_project_key(text) from public;
grant execute on function auth_project_key(text) to marginly_app, marginly_system;

-- View-as-customer tokens are minted by the admin role and redeemed by the app role.
create or replace function redeem_view_as_token(p_hash text, p_path text)
returns table (workspace_id uuid, admin_id uuid, expires_at timestamptz)
language plpgsql security definer set search_path = public as $$
declare r view_as_tokens%rowtype;
begin
  select * into r from view_as_tokens v where v.token_hash = p_hash and v.expires_at > now();
  if not found then return; end if;
  insert into audit_log (workspace_id, actor_type, actor_id, action, target, detail)
    values (r.workspace_id, 'admin', r.admin_id::text, 'view_as.request', p_path, jsonb_build_object('token_id', r.id));
  return query select r.workspace_id, r.admin_id, r.expires_at;
end $$;
revoke execute on function redeem_view_as_token(text, text) from public;
grant execute on function redeem_view_as_token(text, text) to marginly_app;
