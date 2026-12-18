-- Run after supabase-learning-activity.sql. Keeps owner authorization and read-only access.
create or replace function public.pf_owner_learning_summary() returns jsonb
language sql stable security invoker set search_path = ''
as $$
  select case when pf_learning_private.is_owner() then (
    select jsonb_build_object(
      'oral_start_7', coalesce(sum(total) filter (where action = 'oral_start' and day >= today-6),0),
      'oral_finish_7', coalesce(sum(total) filter (where action = 'oral_finish' and day >= today-6),0),
      'quiz_start_7', coalesce(sum(total) filter (where action = 'quiz_start' and day >= today-6),0),
      'quiz_finish_7', coalesce(sum(total) filter (where action = 'quiz_finish' and day >= today-6),0),
      'oral_start_30', coalesce(sum(total) filter (where action = 'oral_start' and day >= today-29),0),
      'oral_start_all', coalesce(sum(total) filter (where action = 'oral_start'),0),
      'oral_finish_30', coalesce(sum(total) filter (where action = 'oral_finish' and day >= today-29),0),
      'oral_finish_all', coalesce(sum(total) filter (where action = 'oral_finish'),0),
      'quiz_start_30', coalesce(sum(total) filter (where action = 'quiz_start' and day >= today-29),0),
      'quiz_start_all', coalesce(sum(total) filter (where action = 'quiz_start'),0),
      'quiz_finish_30', coalesce(sum(total) filter (where action = 'quiz_finish' and day >= today-29),0),
      'quiz_finish_all', coalesce(sum(total) filter (where action = 'quiz_finish'),0)
    )
    from public.pf_learning_daily, (select (now() at time zone 'Europe/Berlin')::date as today) as current_day
    where day <= today
  ) end;
$$;
revoke all on function public.pf_owner_learning_summary() from public, anon, authenticated;
grant execute on function public.pf_owner_learning_summary() to authenticated;
