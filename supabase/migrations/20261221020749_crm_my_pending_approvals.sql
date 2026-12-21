begin;

create index task_pending_approval_reviewer_idx
    on crm_private.task_approval_decisions(reviewer_id,round_id)
    where decision is null;

create function crm_private.my_pending_task_approvals()
returns table(round_id uuid,event_id uuid,event_name text,task_id uuid,task_title text,due_at timestamptz)
language sql stable security definer set search_path = ''
as $$
    select r.id,r.event_id,e.name,t.id,t.title,r.due_at
    from crm_private.task_approval_decisions d
    join crm_private.task_approval_rounds r on r.event_id=d.event_id and r.id=d.round_id
    join public.tasks t on t.event_id=r.event_id and t.id=r.task_id
    join public.events e on e.id=r.event_id
    join public.event_members m on m.event_id=r.event_id and m.user_id=d.reviewer_id and m.active
    where d.reviewer_id=(select auth.uid()) and d.decision is null
      and r.outcome='pending' and r.superseded_at is null
      and e.status<>'archived' and t.status not in ('done','cancelled')
      and r.snapshot=crm_private.task_approval_snapshot(t)
    order by r.due_at,r.id
$$;

create function public.crm_my_pending_task_approvals()
returns table(round_id uuid,event_id uuid,event_name text,task_id uuid,task_title text,due_at timestamptz)
language sql stable security invoker set search_path = ''
as $$ select * from crm_private.my_pending_task_approvals() $$;

revoke execute on function crm_private.my_pending_task_approvals(),public.crm_my_pending_task_approvals()
    from public,anon,authenticated;
grant execute on function crm_private.my_pending_task_approvals(),public.crm_my_pending_task_approvals()
    to authenticated;

notify pgrst,'reload schema';
commit;
