-- 0168_roadmap_today.sql
-- Applied live on 01/12/2026 as 0163_roadmap_today; renumbered 0168 in the repo.
-- What one consultant has done TODAY, for the connector's roadmap tool (octagon-mcp 3.108.0).
--
-- The roadmap used to live only in the Code-tab panel (the octagon mod), which kept its own
-- "done today" by taking a reading of the weekly KPIs at the start of the day. In Chat there is no
-- panel to remember that, so the server answers it directly:
--   kpis        today's counts with exactly kpis_report's definitions (last entry into the stage,
--               credited to whoever made the move; BD and client calls by tagged category)
--   ran         the connector tools this person used today (mcp_call_log), so the plan can drop a
--               "run /eod" step once it has been run
--   done        today's actions from the audit trail (activity_events, 0167), calls left out
-- "Today" is the London day.

create or replace function public.roadmap_today(p_rid integer)
returns jsonb language sql stable security definer set search_path = public as $$
with d as (select (now() at time zone 'Europe/London')::date as day),
ev as (
  select count(*) filter (where e.stage_metric = 'cv_sent')           as cv,
         count(*) filter (where e.stage_metric = 'interview_request') as ir,
         count(*) filter (where e.stage_metric = 'first_interview')   as fi
    from candidate_stage_latest e
    join jobs j on e.job_slug = j.slug and j.deleted_at is null
   where e.consultant_id = p_rid and e.event_date >= (select day from d)
),
cl as (
  select count(*) filter (where custom_call_type = 'Contact - Prospect (BD)')                 as bd,
         count(*) filter (where custom_call_type in ('Contact - Client', 'Contact - Client Info')) as cc,
         count(*)                                                                           as calls
    from call_activity where consultant_recruitcrm_id = p_rid and call_date >= (select day from d)
)
select jsonb_build_object(
  'day', (select day from d),
  'kpis', jsonb_build_object(
     'cv_sent', (select cv from ev), 'interview_request', (select ir from ev), 'first_interview', (select fi from ev),
     'bd_calls', (select bd from cl), 'client_calls', (select cc from cl), 'calls', (select calls from cl)),
  'ran', coalesce((select jsonb_agg(distinct tool) from mcp_call_log
                    where consultant_recruitcrm_id = p_rid and ok
                      and created_at >= (select day from d)::timestamp at time zone 'Europe/London'), '[]'::jsonb),
  'done', coalesce((select jsonb_agg(x order by x->>'at' desc) from (
     select jsonb_build_object('at', at, 'time_uk', to_char(at at time zone 'Europe/London', 'HH24:MI'),
                               'kind', kind, 'summary', summary, 'record', record, 'context', context, 'via', via) x
       from activity_events
      where actor_id = p_rid and kind <> 'call'
        and at >= (select day from d)::timestamp at time zone 'Europe/London'
      order by at desc limit 30) s), '[]'::jsonb)
)
$$;
revoke all on function public.roadmap_today(integer) from public, anon, authenticated;
