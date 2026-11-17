-- Admin console access. The marginly_admin role has no grants on tenant tables (0001): every
-- cross-tenant read or write goes through one of these SECURITY DEFINER functions, which check
-- the acting admin and write the audit log. RLS stays enabled; nothing disables it globally.

create or replace function admin_check(p_admin uuid) returns void
language plpgsql stable security definer set search_path = public as $$
begin
  if not exists (select 1 from admin_users where id = p_admin and not disabled and totp_enabled) then
    raise exception 'not an active admin' using errcode = '42501';
  end if;
end $$;

create or replace function admin_audit(p_admin uuid, p_ws uuid, p_action text, p_target text, p_detail jsonb) returns void
language sql security definer set search_path = public as $$
  insert into audit_log (workspace_id, actor_type, actor_id, action, target, detail)
  values (p_ws, 'admin', p_admin::text, p_action, p_target, coalesce(p_detail, '{}'::jsonb));
$$;

-- ---------------------------------------------------------------- search + detail

create or replace function admin_workspaces(p_admin uuid, p_query text, p_limit int)
returns table (id uuid, name text, status text, plan_tier text, created_at timestamptz, trial_ends_at timestamptz,
               owner_email text, events_7d bigint, last_event_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
declare q text := nullif(trim(coalesce(p_query, '')), '');
begin
  perform admin_check(p_admin);
  return query
  select w.id, w.name, w.status, w.plan_tier, w.created_at, w.trial_ends_at,
         (select u.email from workspace_members m join users u on u.id = m.user_id
           where m.workspace_id = w.id and m.role = 'owner' order by m.created_at limit 1),
         coalesce((select sum(r.requests) from rollup_daily r
                    where r.workspace_id = w.id and r.dimension = 'total' and r.bucket >= now() - interval '7 days'), 0)::bigint,
         (select max(p.last_event_at) from projects p where p.workspace_id = w.id)
    from workspaces w
   where q is null
      or w.name ilike '%' || q || '%'
      or w.id::text = q
      or exists (select 1 from workspace_members m join users u on u.id = m.user_id
                  where m.workspace_id = w.id and u.email ilike '%' || q || '%')
   order by w.created_at desc
   limit least(greatest(coalesce(p_limit, 50), 1), 500);
end $$;

-- Viewing a workspace's detail is itself audited.
create or replace function admin_workspace_detail(p_admin uuid, p_ws uuid) returns jsonb
language plpgsql security definer set search_path = public as $$
declare out jsonb;
begin
  perform admin_check(p_admin);
  select jsonb_build_object(
    'workspace', to_jsonb(w) - 'wrapped_dek',
    'members', coalesce((select jsonb_agg(jsonb_build_object('email', u.email, 'role', m.role, 'since', m.created_at) order by m.created_at)
                           from workspace_members m join users u on u.id = m.user_id where m.workspace_id = w.id), '[]'),
    'projects', coalesce((select jsonb_agg(jsonb_build_object('id', p.id, 'name', p.name, 'env', p.env, 'first_event_at', p.first_event_at,
                                                               'last_event_at', p.last_event_at) order by p.created_at)
                            from projects p where p.workspace_id = w.id), '[]'),
    'keys', coalesce((select jsonb_agg(jsonb_build_object('prefix', k.prefix, 'name', k.name, 'created_at', k.created_at,
                                                           'last_used_at', k.last_used_at, 'revoked_at', k.revoked_at,
                                                           'disabled_by_admin', k.disabled_by_admin) order by k.created_at)
                        from project_keys k where k.workspace_id = w.id), '[]'),
    'days', coalesce((select jsonb_agg(jsonb_build_object('day', d.day, 'requests', d.requests, 'errors', d.errors, 'cost_micro', d.cost) order by d.day)
                        from (select r.bucket::date as day, sum(r.requests)::bigint as requests, sum(r.errors)::bigint as errors,
                                     sum(r.cost_micro)::bigint as cost
                                from rollup_daily r
                               where r.workspace_id = w.id and r.dimension = 'total' and r.bucket >= current_date - 13
                               group by 1) d), '[]'),
    'budgets', (select count(*) from budgets b where b.workspace_id = w.id),
    'budget_alerts_30d', (select count(*) from alerts a where a.workspace_id = w.id
                            and a.kind in ('budget_threshold', 'budget_exceeded') and a.created_at > now() - interval '30 days')
  ) into out
  from workspaces w where w.id = p_ws;
  if out is not null then perform admin_audit(p_admin, p_ws, 'admin.workspace.view', p_ws::text, null); end if;
  return out;
end $$;

-- ---------------------------------------------------------------- actions
-- Functions that change key usability return the affected key hashes so the caller can drop
-- them from the collector/gateway auth cache.

create or replace function admin_set_status(p_admin uuid, p_ws uuid, p_status text, p_reason text) returns setof text
language plpgsql security definer set search_path = public as $$
begin
  perform admin_check(p_admin);
  if p_status not in ('active', 'suspended') then raise exception 'bad status'; end if;
  update workspaces set status = p_status where id = p_ws;
  if not found then return; end if;
  perform admin_audit(p_admin, p_ws, 'admin.workspace.' || case when p_status = 'active' then 'unsuspend' else 'suspend' end,
                      p_ws::text, jsonb_build_object('reason', p_reason));
  return query select key_hash from project_keys where workspace_id = p_ws;
end $$;

create or replace function admin_set_keys_disabled(p_admin uuid, p_ws uuid, p_disabled boolean, p_reason text) returns setof text
language plpgsql security definer set search_path = public as $$
begin
  perform admin_check(p_admin);
  perform admin_audit(p_admin, p_ws, case when p_disabled then 'admin.keys.disable' else 'admin.keys.enable' end,
                      p_ws::text, jsonb_build_object('reason', p_reason));
  return query update project_keys set disabled_by_admin = p_disabled where workspace_id = p_ws returning key_hash;
end $$;

create or replace function admin_set_limits(p_admin uuid, p_ws uuid, p_quota_month bigint, p_rate_per_sec int) returns setof text
language plpgsql security definer set search_path = public as $$
begin
  perform admin_check(p_admin);
  if p_quota_month < 0 or p_rate_per_sec < 1 then raise exception 'bad limits'; end if;
  update workspaces set ingest_quota_month = p_quota_month, ingest_rate_per_sec = p_rate_per_sec where id = p_ws;
  perform admin_audit(p_admin, p_ws, 'admin.workspace.limits', p_ws::text,
                      jsonb_build_object('quota_month', p_quota_month, 'rate_per_sec', p_rate_per_sec));
  return query select key_hash from project_keys where workspace_id = p_ws;
end $$;

create or replace function admin_extend_trial(p_admin uuid, p_ws uuid, p_days int) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare t timestamptz;
begin
  perform admin_check(p_admin);
  if p_days < 1 or p_days > 365 then raise exception 'bad days'; end if;
  update workspaces set trial_ends_at = greatest(coalesce(trial_ends_at, now()), now()) + make_interval(days => p_days)
   where id = p_ws returning trial_ends_at into t;
  perform admin_audit(p_admin, p_ws, 'admin.workspace.extend_trial', p_ws::text, jsonb_build_object('days', p_days, 'until', t));
  return t;
end $$;

create or replace function admin_create_view_as(p_admin uuid, p_ws uuid, p_token_hash text, p_minutes int) returns timestamptz
language plpgsql security definer set search_path = public as $$
declare t timestamptz := now() + make_interval(mins => least(greatest(p_minutes, 1), 60));
begin
  perform admin_check(p_admin);
  insert into view_as_tokens (token_hash, admin_id, workspace_id, expires_at) values (p_token_hash, p_admin, p_ws, t);
  perform admin_audit(p_admin, p_ws, 'admin.view_as.start', p_ws::text, jsonb_build_object('expires_at', t));
  return t;
end $$;

-- ---------------------------------------------------------------- platform views (aggregates only)

create or replace function admin_platform(p_admin uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform admin_check(p_admin);
  return jsonb_build_object(
    'db_bytes', pg_database_size(current_database()),
    'workspaces', (select count(*) from workspaces),
    'suspended', (select count(*) from workspaces where status = 'suspended'),
    'events_today', (select coalesce(sum(requests), 0) from rollup_daily where dimension = 'total' and bucket = current_date),
    'errors_today', (select coalesce(sum(errors), 0) from rollup_daily where dimension = 'total' and bucket = current_date)
  );
end $$;

create or replace function admin_growth(p_admin uuid, p_days int) returns jsonb
language plpgsql stable security definer set search_path = public as $$
declare since date := current_date - least(greatest(p_days, 1), 365) + 1;
begin
  perform admin_check(p_admin);
  return jsonb_build_object(
    'signups', coalesce((select jsonb_agg(jsonb_build_object('day', d, 'n', n) order by d)
                           from (select created_at::date as d, count(*) as n from workspaces where created_at >= since group by 1) s), '[]'),
    'events', coalesce((select jsonb_agg(jsonb_build_object('day', d, 'n', n) order by d)
                          from (select bucket::date as d, sum(requests) as n from rollup_daily
                                 where dimension = 'total' and bucket >= since group by 1) e), '[]'),
    'funnel', jsonb_build_object(
      'signed_up', (select count(*) from workspaces where created_at >= since),
      'first_event', (select count(*) from workspaces w where w.created_at >= since
                        and exists (select 1 from projects p where p.workspace_id = w.id and p.first_event_at is not null)),
      'first_budget', (select count(*) from workspaces w where w.created_at >= since
                         and exists (select 1 from budgets b where b.workspace_id = w.id))),
    'weekly_active', (select count(distinct workspace_id) from rollup_daily
                       where dimension = 'total' and bucket >= current_date - 6 and requests > 0)
  );
end $$;

-- Ingest spikes (today vs the trailing 7-day daily average) and signup clusters by email domain.
create or replace function admin_abuse(p_admin uuid) returns jsonb
language plpgsql stable security definer set search_path = public as $$
begin
  perform admin_check(p_admin);
  return jsonb_build_object(
    'spikes', coalesce((select jsonb_agg(x order by x.today desc) from (
        select w.id, w.name, t.today, coalesce(b.avg_day, 0)::bigint as avg_day
          from (select workspace_id, sum(requests)::bigint as today from rollup_daily
                 where dimension = 'total' and bucket = current_date group by 1) t
          join workspaces w on w.id = t.workspace_id
          left join (select workspace_id, sum(requests) / 7.0 as avg_day from rollup_daily
                      where dimension = 'total' and bucket >= current_date - 7 and bucket < current_date group by 1) b
            on b.workspace_id = t.workspace_id
         where t.today >= 1000 and t.today > 5 * coalesce(b.avg_day, 0)
         limit 50) x), '[]'),
    'domains', coalesce((select jsonb_agg(x order by x.n desc) from (
        select signup_email_domain as domain, count(*) as n, max(created_at) as last_signup
          from workspaces where created_at > now() - interval '30 days' and signup_email_domain is not null
         group by 1 order by 2 desc limit 200) x), '[]')
  );
end $$;

do $$
declare f text;
begin
  foreach f in array array[
    'admin_check(uuid)', 'admin_audit(uuid, uuid, text, text, jsonb)', 'admin_workspaces(uuid, text, int)',
    'admin_workspace_detail(uuid, uuid)', 'admin_set_status(uuid, uuid, text, text)',
    'admin_set_keys_disabled(uuid, uuid, boolean, text)', 'admin_set_limits(uuid, uuid, bigint, int)',
    'admin_extend_trial(uuid, uuid, int)', 'admin_create_view_as(uuid, uuid, text, int)', 'admin_platform(uuid)',
    'admin_growth(uuid, int)', 'admin_abuse(uuid)'
  ] loop
    execute format('revoke execute on function %s from public', f);
    execute format('grant execute on function %s to marginly_admin', f);
  end loop;
end $$;
