-- Only totals by calendar day and exercise action. No user or session IDs.
create schema if not exists pf_learning_private;
revoke all on schema pf_learning_private from public, anon, authenticated;
grant usage on schema pf_learning_private to authenticated;

create table pf_learning_private.owner_account (
  singleton boolean primary key default true check (singleton),
  user_id uuid not null references auth.users(id) on delete cascade
);
alter table pf_learning_private.owner_account enable row level security;
revoke all on pf_learning_private.owner_account from public, anon, authenticated;

create function pf_learning_private.is_owner() returns boolean
language sql stable security definer set search_path = ''
as $$
  select exists (select 1 from pf_learning_private.owner_account where user_id = (select auth.uid()));
$$;
revoke all on function pf_learning_private.is_owner() from public, anon, authenticated;
grant execute on function pf_learning_private.is_owner() to authenticated;

create table public.pf_learning_daily (
  day date not null,
  action text not null check (action in ('oral_start','oral_finish','quiz_start','quiz_finish')),
  total bigint not null check (total > 0),
  primary key (day, action)
);
alter table public.pf_learning_daily enable row level security;
revoke all on public.pf_learning_daily from public, anon, authenticated;
grant select on public.pf_learning_daily to authenticated;
create policy pf_learning_owner_read on public.pf_learning_daily for select to authenticated
  using ((select pf_learning_private.is_owner()));

create function pf_learning_private.increment(p_action text) returns void
language sql security definer set search_path = ''
as $$
  insert into public.pf_learning_daily (day, action, total)
  select (now() at time zone 'Europe/Berlin')::date, p_action, 1
  where p_action in ('oral_start','oral_finish','quiz_start','quiz_finish')
  on conflict (day, action) do update set total = pf_learning_daily.total + 1;
$$;
revoke all on function pf_learning_private.increment(text) from public, anon, authenticated;
grant usage on schema pf_learning_private to anon;
grant execute on function pf_learning_private.increment(text) to anon, authenticated;

create function public.pf_record_learning_action(p_action text) returns void
language sql security invoker set search_path = ''
as $$ select pf_learning_private.increment(p_action); $$;
revoke all on function public.pf_record_learning_action(text) from public, anon, authenticated;
grant execute on function public.pf_record_learning_action(text) to anon, authenticated;

create function public.pf_owner_learning_summary() returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select case when pf_learning_private.is_owner() then (
    select jsonb_build_object(
      'oral_start_7', coalesce(sum(total) filter (where action = 'oral_start' and day >= today-6),0),
      'oral_finish_7', coalesce(sum(total) filter (where action = 'oral_finish' and day >= today-6),0),
      'quiz_start_7', coalesce(sum(total) filter (where action = 'quiz_start' and day >= today-6),0),
      'quiz_finish_7', coalesce(sum(total) filter (where action = 'quiz_finish' and day >= today-6),0),
      'oral_start_30', coalesce(sum(total) filter (where action = 'oral_start'),0),
      'oral_finish_30', coalesce(sum(total) filter (where action = 'oral_finish'),0),
      'quiz_start_30', coalesce(sum(total) filter (where action = 'quiz_start'),0),
      'quiz_finish_30', coalesce(sum(total) filter (where action = 'quiz_finish'),0)
    )
    from public.pf_learning_daily, (select (now() at time zone 'Europe/Berlin')::date as today) as current_day
    where day between today-29 and today
  ) end;
$$;
revoke all on function public.pf_owner_learning_summary() from public, anon, authenticated;
grant execute on function public.pf_owner_learning_summary() to authenticated;
-- Provision the single verified owner through a privileged connection, never through the frontend.
