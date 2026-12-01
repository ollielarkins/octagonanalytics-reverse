-- 0169_roadmap_touched_and_freshness.sql
-- /roadmap review fixes (octagon-mcp 3.109.0), from Keelan's roadmap on 01/12/2026.
--
-- roadmap_today() gains two keys:
--   touched  lower-cased names of the candidates, contacts and companies this person called,
--            noted, moved or edited today (activity_events, calls included). A contact's company
--            counts too, so a call to a lapsed client's contact ticks off "Call <company>".
--            The roadmap drops any step about one of these, and reports "N of M done".
--   feeds    sync_health()'s entities, so the roadmap can say how far behind calls, notes,
--            stage moves and the diary are ("As of 11:56 · calls up to 14 min behind").
-- Everything else is unchanged from 0168.

create or replace function public.roadmap_today(p_rid integer)
returns jsonb language sql stable security definer set search_path = public as $$
with d as (select (now() at time zone 'Europe/London')::date as day),
t as (select (select day from d)::timestamp at time zone 'Europe/London' as since),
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
),
mine as (
  select e.record, e.record_slug from activity_events e
   where e.actor_id = p_rid and e.at >= (select since from t)
)
select jsonb_build_object(
  'day', (select day from d),
  'kpis', jsonb_build_object(
     'cv_sent', (select cv from ev), 'interview_request', (select ir from ev), 'first_interview', (select fi from ev),
     'bd_calls', (select bd from cl), 'client_calls', (select cc from cl), 'calls', (select calls from cl)),
  'ran', coalesce((select jsonb_agg(distinct tool) from mcp_call_log
                    where consultant_recruitcrm_id = p_rid and ok and created_at >= (select since from t)), '[]'::jsonb),
  'done', coalesce((select jsonb_agg(x order by x->>'at' desc) from (
     select jsonb_build_object('at', at, 'time_uk', to_char(at at time zone 'Europe/London', 'HH24:MI'),
                               'kind', kind, 'summary', summary, 'record', record, 'context', context, 'via', via) x
       from activity_events
      where actor_id = p_rid and kind <> 'call' and at >= (select since from t)
      order by at desc limit 30) s), '[]'::jsonb),
  'touched', coalesce((select jsonb_agg(distinct n) from (
     select lower(regexp_replace(trim(record), '\s+', ' ', 'g')) n from mine where record is not null
     union
     select lower(regexp_replace(trim(c.company_name), '\s+', ' ', 'g'))
       from mine m join contacts ct on ct.slug = m.record_slug join clients c on c.company_slug = ct.company_slug
     union
     select lower(regexp_replace(trim(c.company_name), '\s+', ' ', 'g'))
       from mine m join clients c on c.company_slug = m.record_slug
  ) z where n <> ''), '[]'::jsonb),
  'feeds', coalesce(public.sync_health() -> 'entities', '[]'::jsonb)
)
$$;
revoke all on function public.roadmap_today(integer) from public, anon, authenticated;
