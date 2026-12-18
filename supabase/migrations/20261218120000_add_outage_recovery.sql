-- Outage recovery: find the DMs people missed while an Instagram account was
-- disconnected, so they can be resent through the normal worker once the
-- account is healthy again. This file only reads runs and records decisions;
-- nothing here sends a message or changes an existing run.

-- One decision per original failed run. A row hides the run from the preview,
-- except 'dismissed' on a manual_* row, which keeps it listed as acknowledged.
create table public.automation_outage_recovery_decisions (
  workspace_id uuid not null references public.workspaces(id) on delete cascade,
  run_id uuid not null references public.automation_runs(id) on delete cascade,
  decision text not null check (decision in ('queued','excluded','dismissed','handled_manually')),
  decided_by uuid,
  decided_at timestamptz not null default now(),
  primary key (workspace_id, run_id)
);
create index automation_outage_recovery_decisions_run_idx on public.automation_outage_recovery_decisions(run_id);

alter table public.automation_outage_recovery_decisions enable row level security;
revoke all on public.automation_outage_recovery_decisions from public, anon, authenticated;
grant select on public.automation_outage_recovery_decisions to authenticated;
grant all on public.automation_outage_recovery_decisions to service_role;
create policy workspace_read on public.automation_outage_recovery_decisions for select to authenticated
  using (workspace_id in (select workspace_id from public.workspace_members where user_id = (select auth.uid())));

-- ============================== Functions ==============================
-- Every function in this file is service-only: add new ones above the grant
-- block at the end of the file, and add their names to its list.

-- The only place the "Instagram was disconnected" error patterns live.
create function public.is_instagram_connection_failure(p_error_message text, p_output jsonb)
returns boolean language sql immutable security invoker set search_path='' as $$
  select coalesce(p_error_message ilike '%reconnect instagram%'
                  or p_error_message ilike '%access token%'
                  or p_error_message ilike '%instagram access expired%', false)
      or coalesce(p_output #>> '{meta_error,code}' = '190', false);
$$;

-- True when the commenter already got this automation's DM some other way:
-- another run that sent a DM (any status: a run can send, then fail), or the
-- campaign resource delivery.
create function public.outage_recovery_person_served(p_workspace_id uuid, p_automation_id uuid, p_commenter_id text, p_exclude_run_id uuid)
returns boolean language sql stable security invoker set search_path='' as $$
  select exists (
      select 1 from public.automation_runs r
      where r.workspace_id = p_workspace_id and r.automation_id = p_automation_id
        and r.dms_sent_count > 0
        and r.trigger_context->>'commenter_id' = p_commenter_id
        and r.id is distinct from p_exclude_run_id)
    or exists (
      select 1 from public.instagram_campaign_deliveries d
      join public.automations a on a.id = d.campaign_id and a.workspace_id = d.workspace_id
      where d.workspace_id = p_workspace_id and d.campaign_id = p_automation_id
        and d.social_account_id = a.social_account_id
        and d.kind = 'resource' and d.subject_id = p_commenter_id and d.status = 'sent');
$$;

-- Generalises the one-off replay used after the 2026-12-14 token outage.
-- Read-only: lists each recoverable failed run with what to do about it.
create function public.preview_outage_recovery(p_workspace_id uuid)
returns table (
  run_id uuid, automation_id uuid, automation_name text, trigger_type text,
  username text, subject_id text, comment_id text, failed_at timestamptz,
  decision text, acknowledged boolean
)
language sql stable security invoker set search_path='' as $$
with candidates as (
  -- Failed runs from the last 7 days that failed because Instagram was
  -- disconnected, on an account that has been reconnected since.
  select r.id, r.workspace_id, r.automation_id, r.trigger_type, r.created_at,
         a.name as automation_name, a.is_active, a.social_account_id,
         case when r.trigger_type = 'trigger_new_comment' then r.trigger_context->>'commenter_username'
              else coalesce(r.trigger_context->>'sender_username', r.trigger_context->>'sender_id') end as username,
         case when r.trigger_type = 'trigger_new_comment' then r.trigger_context->>'commenter_id'
              else r.trigger_context->>'sender_id' end as subject_id,
         case when r.trigger_type = 'trigger_new_comment' then r.trigger_context->>'comment_id' end as comment_id
  from public.automation_runs r
  join public.automations a on a.id = r.automation_id and a.workspace_id = r.workspace_id
  join public.social_accounts s on s.id = a.social_account_id and s.workspace_id = r.workspace_id
  where r.workspace_id = p_workspace_id
    and r.status = 'failed'
    and r.created_at > now() - interval '7 days'
    -- Metadata is read without casts that could raise, and anything unreadable
    -- means the account is not healthy, so it gives no rows: reconnect_required
    -- must be absent, null or false, and token_issued_at must look like a timestamp.
    and s.metadata->>'token_health' = 'valid'
    and coalesce(s.metadata->>'reconnect_required', 'false') = 'false'
    and r.created_at < case when s.metadata->>'token_issued_at' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}[T ][0-9]{2}:[0-9]{2}'
                            then (s.metadata->>'token_issued_at')::timestamptz end
    -- Replay runs are never candidates. Originals that were already replayed
    -- stay in until after the ranking below, then drop out.
    and not (r.trigger_context ? 'replay_of')
    and (
      (r.trigger_type = 'trigger_new_comment' and exists (
        select 1 from public.automation_node_runs n
        where n.workspace_id = r.workspace_id and n.run_id = r.id
          and n.node_type = 'action_private_reply' and n.status = 'failed'
          and public.is_instagram_connection_failure(n.error_message, n.output)))
      or (r.trigger_type = 'trigger_new_message' and exists (
        select 1 from public.automation_node_runs n
        where n.workspace_id = r.workspace_id and n.run_id = r.id
          and n.status = 'failed'
          and public.is_instagram_connection_failure(n.error_message, n.output)))
    )
),
checks as (
  select c.*,
    exists (select 1 from public.automation_node_runs n
            where n.workspace_id = c.workspace_id and n.run_id = c.id and n.status = 'completed'
              and n.node_type in ('action_reply_comment', 'action_private_reply', 'action_send_dm')) as partially_sent,
    -- Unknown future action types count as side effects.
    exists (select 1 from public.automation_node_runs n
            where n.workspace_id = c.workspace_id and n.run_id = c.id and n.status = 'completed'
              and n.node_type like 'action_%'
              and n.node_type not in ('action_ai_response', 'action_condition', 'action_delay',
                                      'action_reply_comment', 'action_private_reply', 'action_send_dm')) as other_action_completed,
    (select d.status from public.instagram_private_reply_deliveries d
      where d.workspace_id = c.workspace_id and d.social_account_id = c.social_account_id
        and d.comment_id = c.comment_id) as delivery_status,
    -- Uncorrelated so it is hashed once; "is not null" keeps the result true or false.
    c.id::text in (select x.trigger_context->>'replay_of' from public.automation_runs x
                   where x.workspace_id = p_workspace_id and x.trigger_context->>'replay_of' is not null) as already_replayed,
    (select o.decision from public.automation_outage_recovery_decisions o
      where o.workspace_id = c.workspace_id and o.run_id = c.id) as stored_decision
  from candidates c
),
base as (
  -- First match wins.
  select k.*,
    case
      when k.trigger_type = 'trigger_new_message'               then 'manual_follower_gate'
      when k.is_active is not true                              then 'automation_paused'
      when k.partially_sent                                     then 'manual_partial'
      when k.other_action_completed                             then 'manual_other_action'
      when k.delivery_status is distinct from 'failed'          then 'comment_unavailable'
      when public.outage_recovery_person_served(k.workspace_id, k.automation_id, k.subject_id, k.id)
                                                                then 'already_delivered'
      when k.created_at < now() - interval '6 days 22 hours'    then 'too_late'
      else 'replay'
    end as base_decision
  from checks k
),
decided as (
  -- A replay row is resent only if nothing newer from the same person on the
  -- same automation takes part in this ranking. Taking part: replay rows,
  -- manual_* rows (decided or not), and rows that were already replayed or
  -- decided. The last keep their place even after their own replay moves them
  -- off 'replay' (the replay claims the delivery, then completes). So an older
  -- comment never moves up, and a person whose newest comment is manual is
  -- listed once, to message by hand.
  select b.*,
    case
      when b.base_decision = 'replay'
       and row_number() over (partition by b.automation_id, b.subject_id,
                                (b.base_decision = 'replay' or starts_with(b.base_decision, 'manual_')
                                 or b.already_replayed or b.stored_decision is not null)
                              order by b.created_at desc, b.id desc) > 1
        then 'older_comment'
      else b.base_decision
    end as decision
  from base b
)
-- Only after ranking: drop replayed originals and decided rows, except a
-- dismissed manual_* row, which stays listed as acknowledged.
select d.id, d.automation_id, d.automation_name, d.trigger_type, d.username, d.subject_id, d.comment_id,
       d.created_at, d.decision, coalesce(d.stored_decision = 'dismissed', false)
from decided d
where not d.already_replayed
  and (d.stored_decision is null
       or (d.stored_decision = 'dismissed' and starts_with(d.decision, 'manual_')))
order by d.created_at desc, d.id;
$$;

-- ============================== Grants ==============================
do $$ declare f regprocedure; begin
 for f in select oid::regprocedure from pg_proc where pronamespace='public'::regnamespace and proname in (
 'is_instagram_connection_failure','outage_recovery_person_served','preview_outage_recovery') loop
   execute format('revoke all on function %s from public, anon, authenticated',f);
   execute format('grant execute on function %s to service_role',f);
 end loop;
end $$;
