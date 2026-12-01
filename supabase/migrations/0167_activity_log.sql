-- 0167_activity_log.sql
-- Applied live on 01/12/2026 as 0162_activity_log plus 0162b_activity_feed_kind_filter (written before main
-- took 0162-0166 for other work); renumbered 0167 in the repo. This file is the final state of both.
-- Octagon's own audit trail: who did what in RecruitCRM, whether by hand or through Claude.
--
-- Why: RecruitCRM's Audit Log does not record changes made through its API, so nothing a consultant
-- does through Claude shows there (Dale asked 14/10, 25/11 and 01/12/2026). Dale uses that log to
-- check people are doing what they should. This builds the same view inside Octagon, with Claude's
-- changes included and a year of history instead of RecruitCRM's 30 days.
--
-- Sources, merged into one slim table (activity_events):
--   audit_log       every write made through Claude, with the acting person            via = 'claude'
--   webhook_events  RecruitCRM's change webhooks (stage moves, candidate/job/deal/company
--                   creates and edits, status changes, deletes), each naming updated_by  via = 'recruitcrm'
--   notes, call_activity, meetings   already synced, each with its creator/caller/owner  via = 'recruitcrm'
-- A webhook or note that matches a Claude write on the same record within 5-15 minutes is skipped,
-- so nothing is counted twice. webhook_events itself keeps its 3-day retention (0151): the slim rows
-- here keep only who, what, when, the record's name and which fields changed - never field values,
-- note text or call notes.
--
-- Not covered (RecruitCRM sends no webhook for them): views, file downloads, exports, logins, IPs.
-- Manual stage moves before 28/11/2026 are gone (webhook payloads older than that were purged).
--
-- Access: a new per-token flag, can_view_audit, held only by Dale's and Ollie's tokens. Not
-- is_admin (the shared "General admin" token has that) and not can_view_usage (Bhavesh has that).
-- OAuth sessions inherit it from the token they were authorised with, like the other flags.

-- ── Access flag ──────────────────────────────────────────────────────────────────────────────────
alter table public.mcp_tokens  add column if not exists can_view_audit boolean not null default false;
alter table public.oauth_codes add column if not exists can_view_audit boolean not null default false;

-- Dale: every active token on his RecruitCRM user (77604), personal and OAuth.
update public.mcp_tokens set can_view_audit = true where consultant_recruitcrm_id = 77604 and active;
-- Ollie: his named admin token, and the OAuth session it authorised (the admin session in use on
-- 01/12/2026). Set by hand on apply, by token id, so the shared admin identity (0) is not opened up:
--   update public.mcp_tokens set can_view_audit = true where id = '<Ollie oauth-session id>';
update public.mcp_tokens set can_view_audit = true where label like 'Ollie (admin)%' and active;

-- ── Table ────────────────────────────────────────────────────────────────────────────────────────
create table if not exists public.activity_events (
  id          bigserial primary key,
  at          timestamptz not null,
  actor_id    integer,                 -- RecruitCRM user id; 0 = Octagon admin; null = not known
  kind        text not null,           -- stage_move, assign, unassign, candidate_added, candidate_edited, job_added,
                                       -- job_edited, job_status, deal_added, deal_edited, deal_stage, company_added,
                                       -- company_edited, contact_added, note, call, meeting, email, pitch, deleted, other
  summary     text not null,           -- "Moved to 2nd Interview", "Edited: Notice Period, Salary Requirements"
  record      text,                    -- candidate / job / company / deal name
  context     text,                    -- the job (and client) a candidate event belongs to
  record_slug text,
  via         text not null check (via in ('claude', 'recruitcrm')),
  source      text not null,           -- audit | webhook | note | call | meeting
  source_id   text not null,
  unique (source, source_id)
);
create index if not exists activity_events_at_idx    on public.activity_events (at desc);
create index if not exists activity_events_actor_idx on public.activity_events (actor_id, at desc);
alter table public.activity_events enable row level security;   -- no policy: service_role only
revoke all on table public.activity_events from anon, authenticated;

comment on table public.activity_events is
  'Octagon audit trail (0167): who did what in RecruitCRM, by hand or through Claude. Built by capture_activity() from audit_log, webhook_events, notes, call_activity and meetings. Read through activity_feed(); only tokens with can_view_audit may see it.';

-- ── Name lookups ─────────────────────────────────────────────────────────────────────────────────
create or replace function public._act_candidate(p_slug text) returns text language sql stable as
$$ select nullif(trim(name), '') from public.candidates where slug = p_slug limit 1 $$;
create or replace function public._act_job(p_slug text) returns text language sql stable as
$$ select j.title || coalesce(' · ' || c.company_name, '')
     from public.jobs j left join public.clients c on c.company_slug = j.company_slug
    where j.slug = p_slug limit 1 $$;
create or replace function public._act_record(p_slug text, p_type text) returns text language sql stable as $$
  select coalesce(
    case lower(coalesce(p_type, ''))
      when 'candidate' then public._act_candidate(p_slug)
      when 'job'       then public._act_job(p_slug)
      when 'company'   then (select company_name from public.clients  where company_slug = p_slug limit 1)
      when 'contact'   then (select name         from public.contacts where slug = p_slug limit 1)
      when 'deal'      then (select deal_name    from public.deals    where slug = p_slug limit 1)
    end,
    public._act_candidate(p_slug),
    (select name from public.contacts where slug = p_slug limit 1),
    public._act_job(p_slug),
    (select company_name from public.clients where company_slug = p_slug limit 1))
$$;

-- Labels of the fields a webhook says changed, minus the bookkeeping ones.
create or replace function public._act_fields(p_fc jsonb) returns text language sql immutable as $$
  select string_agg(l, ', ')
    from jsonb_array_elements_text(coalesce(p_fc -> 'label', '[]'::jsonb)) l
   where lower(l) not in ('updated on', 'updatedby', 'updated by', 'profile updated on')
$$;

-- ── Capture ──────────────────────────────────────────────────────────────────────────────────────
create or replace function public.capture_activity(p_since timestamptz default now() - interval '2 days')
returns jsonb language plpgsql security definer set search_path = public as $$
declare n_audit int; n_hook int; n_note int; n_call int; n_meet int;
begin
  -- 1. Claude writes. Reads, inbox and token admin are not CRM activity.
  insert into activity_events (at, actor_id, kind, summary, record, context, record_slug, via, source, source_id)
  select a.created_at,
         nullif(a.actor, '')::int,
         case a.action
           when 'assign_candidate'    then 'assign'
           when 'assignment_unassign' then 'unassign'
           when 'update_hiring_stage' then 'stage_move'
           when 'create_candidate'    then 'candidate_added'
           when 'update_candidate'    then 'candidate_edited'
           when 'create_job'          then 'job_added'
           when 'update_job'          then 'job_edited'
           when 'job_dpe'             then 'job_edited'
           when 'create_deal'         then 'deal_added'
           when 'update_deal'         then 'deal_edited'
           when 'won_deal'            then 'deal_stage'
           when 'create_contact'      then 'contact_added'
           when 'add_note'            then 'note'
           when 'create_meeting'      then 'meeting'
           when 'send_email'          then 'email'
           when 'pitch_candidate'     then 'pitch'
           when 'delete_record'       then 'deleted'
           else 'other' end,
         case a.action
           when 'assign_candidate'    then 'Assigned to job'
           when 'assignment_unassign' then 'Removed from job'
           when 'update_hiring_stage' then 'Moved to ' || coalesce(a.after ->> 'name', 'a new stage')
           when 'create_candidate'    then 'Added candidate'
           when 'update_candidate'    then 'Edited candidate'
           when 'create_job'          then 'Added job'
           when 'update_job'          then 'Edited job'
           when 'job_dpe'             then 'Recorded DPE'
           when 'create_deal'         then 'Added deal'
           when 'update_deal'         then 'Edited deal'
           when 'won_deal'            then 'Marked deal Won'
           when 'create_contact'      then 'Added contact'
           when 'add_note'            then 'Added note'
           when 'create_meeting'      then 'Logged meeting'
           when 'send_email'          then 'Sent email'
           when 'pitch_candidate'     then 'Pitched candidate'
           when 'delete_record'       then 'Deleted ' || coalesce(a.entity, 'record')
           else initcap(replace(a.action, '_', ' ')) end,
         coalesce(public._act_record(a.entity_id, a.entity), a.after ->> 'name', a.after ->> 'title',
                  a.before ->> 'name', a.after ->> 'label'),
         public._act_job(coalesce(a.after ->> 'job_slug', a.before ->> 'job_slug')),
         a.entity_id, 'claude', 'audit', a.id::text
    from audit_log a
   where a.created_at >= p_since
     and a.action not like 'read\_%' and a.action not like 'inbox\_%'
     and a.action not in ('queue_done', 'revoke_token', 'mint_token', 'set_call_type', 'token_auto_revoke')
     and coalesce(a.entity, '') not in ('mcp_token', 'mailbox', 'inbox_mailbox', 'queue_item')
     and a.actor ~ '^\d+$'
  on conflict (source, source_id) do nothing;
  get diagnostics n_audit = row_count;

  -- 2. RecruitCRM webhooks, classified on their top-level keys (as recruitcrm-webhook routes them).
  insert into activity_events (at, actor_id, kind, summary, record, context, record_slug, via, source, source_id)
  select w.received_at, x.actor, x.kind, x.summary, x.record, x.context, x.slug, 'recruitcrm', 'webhook', w.id::text
    from webhook_events w
    cross join lateral (
      select
        case when jsonb_typeof(w.raw -> 'updated_by') = 'object' then (w.raw -> 'updated_by' ->> 'id')::int
             when (w.raw ->> 'updated_by') ~ '^\d+$'           then (w.raw ->> 'updated_by')::int end as actor,
        k.kind, k.summary, k.record, k.context, k.slug
      from (select
        case
          when w.event_hint like '%.deleted' then 'deleted'
          when w.raw ? 'stage_date' and w.raw ? 'status' then
            case when w.raw -> 'status' ->> 'label' = 'Assigned' then 'assign' else 'stage_move' end
          when w.raw ? 'deal_stage' then
            case when not (w.raw ? 'fields_changed') then 'deal_added'
                 when w.event_hint = 'deal.stage.updated' or public._act_fields(w.raw -> 'fields_changed') = 'Stage' then 'deal_stage'
                 else 'deal_edited' end
          when w.raw ? 'job_status' then
            case when not (w.raw ? 'fields_changed') then 'job_added'
                 when w.event_hint = 'job.status.updated' then 'job_status'
                 else 'job_edited' end
          when w.raw ? 'company_name' then
            case when not (w.raw ? 'fields_changed') then 'company_added' else 'company_edited' end
          when w.raw ? 'candidate_summary' then
            case when not (w.raw ? 'fields_changed') then 'candidate_added' else 'candidate_edited' end
          when w.raw ? 'first_name' then
            case when not (w.raw ? 'fields_changed') then 'contact_added' else 'contact_edited' end
          else null end as kind,
        case
          when w.event_hint like '%.deleted' then 'Deleted ' || split_part(w.event_hint, '.', 1)
          when w.raw ? 'stage_date' and w.raw ? 'status' then
            case when w.raw -> 'status' ->> 'label' = 'Assigned' then 'Assigned to job'
                 else 'Moved to ' || coalesce(w.raw -> 'status' ->> 'label', 'a new stage') end
          when w.raw ? 'deal_stage' and not (w.raw ? 'fields_changed') then 'Added deal'
          when w.raw ? 'deal_stage' and (w.event_hint = 'deal.stage.updated' or public._act_fields(w.raw -> 'fields_changed') = 'Stage')
            then 'Deal stage: ' || coalesce(w.raw -> 'deal_stage' ->> 'label', '?')
          when w.raw ? 'job_status' and not (w.raw ? 'fields_changed') then 'Added job'
          when w.raw ? 'job_status' and w.event_hint = 'job.status.updated'
            then 'Job status: ' || coalesce(w.raw -> 'job_status' ->> 'label', '?')
          when not (w.raw ? 'fields_changed') then 'Added ' ||
            case when w.raw ? 'company_name' then 'company' when w.raw ? 'candidate_summary' then 'candidate' else 'contact' end
          else 'Edited: ' || coalesce(public._act_fields(w.raw -> 'fields_changed'), '') end as summary,
        case
          when w.raw ? 'stage_date' then nullif(trim(concat_ws(' ', w.raw -> 'candidate' ->> 'first_name', w.raw -> 'candidate' ->> 'last_name')), '')
          when w.raw ? 'deal_stage' then w.raw ->> 'name'
          when w.raw ? 'job_status' then public._act_job(w.raw ->> 'slug')
          when w.raw ? 'company_name' then w.raw ->> 'company_name'
          when w.raw ? 'first_name' then nullif(trim(concat_ws(' ', w.raw ->> 'first_name', w.raw ->> 'last_name')), '')
          else public._act_record(w.raw ->> 'slug', w.raw ->> 'entity') end as record,
        case when w.raw ? 'stage_date' then public._act_job(w.raw ->> 'job_slug')
             when w.raw ? 'deal_stage' then public._act_job(w.raw ->> 'job_slug') end as context,
        coalesce(w.raw ->> 'candidate_slug', w.raw ->> 'slug') as slug
      ) k
    ) x
   where w.received_at >= p_since
     and x.kind is not null
     -- an edit that only touched bookkeeping fields is not activity
     and not (x.kind like '%\_edited' and coalesce(public._act_fields(w.raw -> 'fields_changed'), '') = '')
     -- the same change made through Claude is already in from audit_log
     and not exists (select 1 from audit_log a
                      where a.entity_id = x.slug
                        and a.action not like 'read\_%'
                        and a.created_at between w.received_at - interval '5 minutes' and w.received_at + interval '5 minutes')
  on conflict (source, source_id) do nothing;
  get diagnostics n_hook = row_count;

  -- 3. Notes (type and record only, never the text). Claude's own notes are already in.
  insert into activity_events (at, actor_id, kind, summary, record, record_slug, via, source, source_id)
  select n.created_on, n.consultant_recruitcrm_id, 'note',
         'Note' || coalesce(': ' || nullif(n.note_type, ''), ''),
         public._act_record(n.related_to, n.related_to_type), n.related_to, 'recruitcrm', 'note', n.recruitcrm_id::text
    from notes n
   where n.created_on >= p_since
     and not exists (select 1 from audit_log a
                      where a.action in ('add_note', 'queue_done', 'job_dpe') and a.entity_id = n.related_to
                        and a.created_at between n.created_on - interval '15 minutes' and n.created_on + interval '15 minutes')
  on conflict (source, source_id) do nothing;
  get diagnostics n_note = row_count;

  -- 4. Calls (category, duration and who it was with; never the call notes).
  insert into activity_events (at, actor_id, kind, summary, record, record_slug, via, source, source_id)
  select c.call_started_on, c.consultant_recruitcrm_id, 'call',
         'Call' || coalesce(': ' || nullif(c.custom_call_type, ''), ': untagged') ||
         case when coalesce(c.connected, c.duration_seconds > 0)
              then ' · ' || (c.duration_seconds / 60) || 'm ' || lpad((c.duration_seconds % 60)::text, 2, '0') || 's'
              else ' · not connected' end,
         public._act_record(c.related_to, c.related_to_type), c.related_to, 'recruitcrm', 'call', c.recruitcrm_id::text
    from call_activity c
   where c.call_started_on >= p_since
  on conflict (source, source_id) do nothing;
  get diagnostics n_call = row_count;

  -- 5. Meetings, at their start time (RecruitCRM gives no created time). Claude-logged ones are in.
  insert into activity_events (at, actor_id, kind, summary, record, record_slug, via, source, source_id)
  select m.start_at, m.owner_recruitcrm_id, 'meeting',
         'Meeting' || coalesce(': ' || nullif(m.meeting_type, ''), ''),
         coalesce(nullif(m.title, ''), public._act_record(m.related_to, m.related_to_type)),
         m.related_to, 'recruitcrm', 'meeting', m.recruitcrm_id::text
    from meetings m
   where m.start_at >= p_since and m.start_at <= now() and m.deleted_at is null
     and not exists (select 1 from audit_log a where a.action = 'create_meeting' and a.entity_id = m.recruitcrm_id::text)
  on conflict (source, source_id) do nothing;
  get diagnostics n_meet = row_count;

  return jsonb_build_object('audit', n_audit, 'webhook', n_hook, 'note', n_note, 'call', n_call, 'meeting', n_meet);
end $$;
revoke all on function public.capture_activity(timestamptz) from public, anon, authenticated;

-- ── Read ─────────────────────────────────────────────────────────────────────────────────────────
-- Everyone active is listed, including people with nothing logged: spotting a quiet desk is the
-- point. p_to is exclusive. p_consultant narrows to one person (name, partial match).
create or replace function public.activity_feed(p_from timestamptz, p_to timestamptz,
                                                p_consultant text default null, p_kind text default null,
                                                p_limit int default 100)
returns jsonb language sql stable security definer set search_path = public as $$
with people as (
  select recruitcrm_id::int as id, name, active from consultants where deleted_at is null
  union all select 0, 'Admin', true
),
ev as (
  select e.*, coalesce(p.name, case when e.actor_id is null then 'Unknown' else 'User ' || e.actor_id end) as who,
         coalesce(p.active, true) as active
    from activity_events e left join people p on p.id = e.actor_id
   where e.at >= p_from and e.at < p_to
     and (p_consultant is null or p.name ilike '%' || p_consultant || '%')
),
per as (
  select p.id, p.name, p.active,
         count(e.id)                                                                    as total,
         count(e.id) filter (where e.kind = 'stage_move')                               as stage_moves,
         count(e.id) filter (where e.kind = 'stage_move' and e.summary = 'Moved to CV Sent') as cv_sent,
         count(e.id) filter (where e.kind in ('assign', 'unassign'))                    as assignments,
         count(e.id) filter (where e.kind like 'candidate\_%' or e.kind like 'contact\_%') as record_edits,
         count(e.id) filter (where e.kind like 'job\_%' or e.kind like 'deal\_%' or e.kind like 'company\_%') as jobs_deals_clients,
         count(e.id) filter (where e.kind = 'note')                                     as notes,
         count(e.id) filter (where e.kind = 'call')                                     as calls,
         count(e.id) filter (where e.kind = 'call' and e.summary not like '%not connected') as calls_connected,
         count(e.id) filter (where e.kind = 'meeting')                                  as meetings,
         count(e.id) filter (where e.via = 'claude')                                    as via_claude,
         max(e.at)                                                                      as last_at
    from people p left join ev e on e.actor_id = p.id
   where (p_consultant is null or p.name ilike '%' || p_consultant || '%')
   group by p.id, p.name, p.active
  having p.active or count(e.id) > 0
)
select jsonb_build_object(
  'window', jsonb_build_object('from', p_from, 'to_exclusive', p_to,
             'from_uk', to_char(p_from at time zone 'Europe/London', 'DD/MM/YYYY HH24:MI'),
             'to_uk',   to_char(p_to   at time zone 'Europe/London', 'DD/MM/YYYY HH24:MI')),
  'totals', (select jsonb_build_object('events', count(*), 'via_claude', count(*) filter (where via = 'claude'),
                                       'people_active', count(distinct actor_id)) from ev),
  'by_person', coalesce((select jsonb_agg(jsonb_build_object(
        'name', name, 'left', not active, 'total', total, 'stage_moves', stage_moves, 'cv_sent', cv_sent,
        'assignments', assignments, 'record_edits', record_edits, 'jobs_deals_clients', jobs_deals_clients,
        'notes', notes, 'calls', calls, 'calls_connected', calls_connected, 'meetings', meetings,
        'via_claude', via_claude,
        'last_uk', to_char(last_at at time zone 'Europe/London', 'DD/MM HH24:MI'))
        order by (id = 0), total desc, name) from per where id <> 0 or total > 0), '[]'::jsonb),
  'latest', coalesce((select jsonb_agg(x order by x->>'at' desc) from (
        select jsonb_build_object('at', at, 'time_uk', to_char(at at time zone 'Europe/London', 'DD/MM HH24:MI'),
                                  'who', who, 'kind', kind, 'summary', summary, 'record', record,
                                  'context', context, 'via', via) x
          from ev
         -- p_kind narrows the list only; the per-person counts always cover everything.
         where p_kind is null or kind = p_kind
            or (p_kind = 'changes' and kind <> 'call')
            or (p_kind = 'calls'   and kind = 'call')
            or (p_kind = 'stages'  and kind in ('stage_move', 'assign', 'unassign'))
         order by at desc limit greatest(1, least(coalesce(p_limit, 100), 500))) s), '[]'::jsonb),
  'not_covered', 'Views, file downloads, exports, logins and IP addresses (RecruitCRM sends no webhook for them). Manual stage moves and edits before 28/11/2026. Calls count only Devyce calls logged to RecruitCRM, and their times are rounded to the quarter-hour at source.'
)
$$;
revoke all on function public.activity_feed(timestamptz, timestamptz, text, text, int) from public, anon, authenticated;

-- ── Schedule ─────────────────────────────────────────────────────────────────────────────────────
-- Every 5 minutes, re-scanning the last 2 days (idempotent on source + source_id), so a sync that
-- lands a note or call late is still picked up. Webhooks are purged after 3 days (0151), so the
-- 2-day window always reaches them first. A year of history is kept.
select cron.unschedule('capture-activity') where exists (select 1 from cron.job where jobname = 'capture-activity');
select cron.schedule('capture-activity', '*/5 * * * *', $$select public.capture_activity()$$);
select cron.unschedule('purge-activity') where exists (select 1 from cron.job where jobname = 'purge-activity');
select cron.schedule('purge-activity', '50 3 * * *', $$delete from public.activity_events where at < now() - interval '400 days'$$);

insert into cron_manifest (jobname, schedule, note, required) values
  ('capture-activity', '*/5 * * * *', 'Octagon audit trail: merge audit_log, webhooks, notes, calls, meetings into activity_events (0167)', true),
  ('purge-activity',   '50 3 * * *',  'activity_events older than 400 days (0167)', true)
on conflict (jobname) do update set schedule = excluded.schedule, note = excluded.note, required = true;

-- Backfill once: Claude's writes since the first one (12/08/2026), everything else as far back as it goes.
select public.capture_activity('2026-08-01'::timestamptz);
