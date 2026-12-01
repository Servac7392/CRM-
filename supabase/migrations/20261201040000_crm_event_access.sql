begin;

create function crm_private.can_access_department(target_event uuid, target_department uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
    select crm_private.is_coordinator(target_event) or (
        crm_private.is_member(target_event) and (
            exists (
                select 1 from public.tasks t
                where t.event_id = target_event and t.department_id = target_department
                  and t.owner_id = (select auth.uid())
            ) or exists (
                select 1 from public.task_assignees a
                join public.tasks t on t.event_id = a.event_id and t.id = a.task_id
                where a.event_id = target_event and t.department_id = target_department
                  and a.user_id = (select auth.uid()) and a.active
            ) or exists (
                select 1 from public.sponsors s
                where s.event_id = target_event and s.department_id = target_department
                  and s.owner_id = (select auth.uid())
            )
        )
    );
$$;

revoke execute on function crm_private.can_access_department(uuid, uuid) from public, anon, authenticated;
grant execute on function crm_private.can_access_department(uuid, uuid) to authenticated;

create or replace function crm_private.can_manage_department(target_event uuid, target_department uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
    select crm_private.is_coordinator(target_event) or (
        crm_private.can_access_department(target_event, target_department) and exists (
            select 1 from public.department_members
            where event_id = target_event and department_id = target_department
              and user_id = (select auth.uid()) and active
        )
    );
$$;

alter policy departments_read on public.departments using (crm_private.can_access_department(event_id, id));
alter policy department_members_read on public.department_members using (crm_private.can_access_department(event_id, department_id));
alter policy tasks_read on public.tasks using (crm_private.can_access_department(event_id, department_id));

create or replace function crm_private.can_work_on_task(target_event uuid, target_task uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
    select crm_private.can_manage_task(target_event, target_task) or (
        crm_private.is_member(target_event) and (
            exists (select 1 from public.tasks
                where event_id = target_event and id = target_task and owner_id = (select auth.uid()))
            or exists (select 1 from public.task_assignees
                where event_id = target_event and task_id = target_task and user_id = (select auth.uid()) and active)
        )
    );
$$;

alter policy task_assignees_read on public.task_assignees using (
    exists (select 1 from public.tasks t where t.event_id = task_assignees.event_id and t.id = task_assignees.task_id)
);
alter policy task_checklist_read on public.task_checklist using (
    exists (select 1 from public.tasks t where t.event_id = task_checklist.event_id and t.id = task_checklist.task_id)
);
alter policy task_comments_read on public.task_comments using (
    exists (select 1 from public.tasks t where t.event_id = task_comments.event_id and t.id = task_comments.task_id)
);
alter policy sponsors_read on public.sponsors using (crm_private.can_access_department(event_id, department_id));
alter policy direction_cards_read on public.direction_cards using (crm_private.can_access_department(event_id, department_id));
alter policy ticket_tables_read on public.ticket_tables using (crm_private.can_access_department(event_id, department_id));
alter policy ticket_reservations_read on public.ticket_reservations using (crm_private.can_access_department(event_id, department_id));
alter policy ticket_sales_read on public.ticket_sales using (
    crm_private.can_access_department(event_id, department_id)
    and (voided_at is null or crm_private.is_coordinator(event_id))
);
alter policy activity_log_read on public.activity_log using (
    crm_private.is_coordinator(event_id) or (
        entity_type in ('tasks', 'task_assignees', 'task_checklist', 'task_comments') and exists (
            select 1 from public.tasks t
            where t.event_id = activity_log.event_id
              and t.id::text = case when activity_log.entity_type = 'tasks' then activity_log.entity_id::text
                  else coalesce(activity_log.changes #>> '{after,task_id}', activity_log.changes #>> '{before,task_id}') end
        )
    )
);

create function crm_private.set_event_member_role(target_event uuid, target_user uuid, new_role text)
returns text language plpgsql security definer set search_path = ''
as $$
begin
    if new_role is null or new_role not in ('coordinator', 'member') then
        raise exception using errcode = '22023', message = 'Недопустимая роль';
    end if;
    if not crm_private.is_coordinator(target_event) or target_user = auth.uid() then
        raise exception using errcode = '42501', message = 'Недостаточно прав для изменения роли';
    end if;

    -- Serialize role changes for this event, then check the actor again.
    perform 1 from public.events where id = target_event for update;
    if not crm_private.is_coordinator(target_event) then
        raise exception using errcode = '42501', message = 'Недостаточно прав для изменения роли';
    end if;

    update public.event_members set role = new_role
    where event_id = target_event and user_id = target_user and active;
    if not found then
        raise exception using errcode = '22023', message = 'Участник недоступен';
    end if;
    return new_role;
end;
$$;

create function public.crm_set_event_member_role(target_event uuid, target_user uuid, new_role text)
returns text language sql security invoker set search_path = ''
return crm_private.set_event_member_role(target_event, target_user, new_role);

revoke execute on function crm_private.set_event_member_role(uuid, uuid, text),
    public.crm_set_event_member_role(uuid, uuid, text) from public, anon, authenticated;
grant execute on function crm_private.set_event_member_role(uuid, uuid, text),
    public.crm_set_event_member_role(uuid, uuid, text) to authenticated;

notify pgrst, 'reload schema';
commit;
