begin;

create table crm_private.task_approval_rounds (
    id uuid primary key default gen_random_uuid(),
    event_id uuid not null,
    task_id uuid not null,
    version integer not null check (version > 0),
    requested_by uuid not null,
    due_at timestamptz not null,
    created_at timestamptz not null default now(),
    outcome text not null default 'pending' check (outcome in ('pending','approved','returned')),
    superseded_at timestamptz,
    snapshot jsonb not null,
    foreign key (event_id, task_id) references public.tasks(event_id,id),
    foreign key (event_id, requested_by) references public.event_members(event_id,user_id),
    unique (event_id, task_id, version),
    unique (event_id,id)
);
create table crm_private.task_approval_decisions (
    event_id uuid not null,
    round_id uuid not null,
    reviewer_id uuid not null,
    decision text check (decision in ('approved','returned')),
    note text check (char_length(note) <= 2000),
    decided_at timestamptz,
    primary key (round_id,reviewer_id),
    foreign key (event_id,round_id) references crm_private.task_approval_rounds(event_id,id),
    foreign key (event_id,reviewer_id) references public.event_members(event_id,user_id),
    check ((decision is null) = (decided_at is null)),
    check (decision is distinct from 'returned' or coalesce(btrim(note),'') <> '')
);
alter table crm_private.task_approval_rounds enable row level security;
alter table crm_private.task_approval_decisions enable row level security;
revoke all on crm_private.task_approval_rounds, crm_private.task_approval_decisions from public, anon, authenticated;
create unique index task_approval_one_current on crm_private.task_approval_rounds(event_id,task_id) where superseded_at is null;
create index task_approval_reviewers on crm_private.task_approval_decisions(event_id,reviewer_id,round_id);

create function crm_private.is_task_reviewer(p_event uuid, p_task uuid)
returns boolean language sql stable security definer set search_path = ''
as $$
    select crm_private.is_member(p_event) and exists (
        select 1 from crm_private.task_approval_rounds r
        join crm_private.task_approval_decisions d on d.round_id = r.id
        where r.event_id = p_event and r.task_id = p_task and r.superseded_at is null
          and d.reviewer_id = (select auth.uid())
    );
$$;
-- A nomination shares only this task, not neighboring tasks or the department.
alter policy tasks_read on public.tasks using (
    crm_private.can_access_department(event_id,department_id)
    or crm_private.is_task_reviewer(event_id,id)
);

create function crm_private.task_approval_snapshot(t public.tasks)
returns jsonb language sql stable set search_path = ''
as $$
    select jsonb_build_object('title', t.title, 'description', t.description, 'result', t.result,
        'amount', t.amount, 'amount_kind', t.amount_kind,
        'attachments', coalesce((
            select jsonb_agg(jsonb_build_object('id', o.id, 'path', o.name,
                'filename', coalesce(o.user_metadata->>'filename', split_part(o.name,'/',3))) order by o.name)
            from storage.objects o where o.bucket_id = 'crm-task-files'
              and starts_with(o.name,t.event_id::text || '/' || t.id::text || '/')
        ), '[]'::jsonb));
$$;

create function crm_private.invalidate_modified_task_approval()
returns trigger language plpgsql security definer set search_path = ''
as $$
begin
    update crm_private.task_approval_rounds
    set superseded_at = clock_timestamp()
    where event_id = new.event_id and task_id = new.id and superseded_at is null;
    return new;
end;
$$;
create trigger tasks_invalidate_approval after update on public.tasks for each row
    when (row(old.title,old.description,old.result,old.amount,old.amount_kind,old.department_id)
              is distinct from row(new.title,new.description,new.result,new.amount,new.amount_kind,new.department_id)
          or (new.status = 'cancelled' and old.status is distinct from new.status))
    execute function crm_private.invalidate_modified_task_approval();

create function crm_private.read_task_approvals(p_event uuid,p_task uuid)
returns jsonb language plpgsql stable security definer set search_path = ''
as $$
declare
    t public.tasks;
    current_snapshot jsonb;
    department_reader boolean;
begin
    if auth.uid() is null or not crm_private.is_member(p_event) then
        raise exception using errcode='42501', message='Задача недоступна';
    end if;
    select * into t from public.tasks where event_id=p_event and id=p_task;
    department_reader := found and crm_private.can_access_department(p_event,t.department_id);
    if not department_reader and not crm_private.is_task_reviewer(p_event,p_task) then
        raise exception using errcode='42501', message='Задача недоступна';
    end if;
    current_snapshot := crm_private.task_approval_snapshot(t);
    return coalesce((
        select jsonb_agg(jsonb_build_object(
            'id',r.id,'version',r.version,'requested_by',r.requested_by,'due_at',r.due_at,
            'created_at',r.created_at,'outcome',r.outcome,'snapshot',r.snapshot,
            'stale',r.superseded_at is not null or r.snapshot is distinct from current_snapshot,
            'decisions',(select jsonb_agg(jsonb_build_object(
                'reviewer_id',d.reviewer_id,'decision',d.decision,'note',d.note,'decided_at',d.decided_at,
                'name',p.display_name,'active',m.active) order by p.display_name,d.reviewer_id)
                from crm_private.task_approval_decisions d
                join public.event_members m on m.event_id=d.event_id and m.user_id=d.reviewer_id
                join public.profiles p on p.id=d.reviewer_id
                where d.round_id=r.id)
        ) order by r.version desc)
        from crm_private.task_approval_rounds r where r.event_id=p_event and r.task_id=p_task
          and (department_reader or r.superseded_at is null)
    ),'[]'::jsonb);
end;
$$;

create function crm_private.submit_task_approval(p_event uuid,p_task uuid,p_reviewers uuid[],
    p_due_at timestamptz,p_task_updated_at timestamptz,p_previous uuid)
returns uuid language plpgsql security definer set search_path = ''
as $$
declare
    t public.tasks;
    actor uuid := auth.uid();
    previous crm_private.task_approval_rounds;
    round_uuid uuid;
begin
    if actor is null or not crm_private.is_member(p_event) or not crm_private.can_work_on_task(p_event,p_task) then
        raise exception using errcode='42501', message='Нет прав отправить задачу';
    end if;
    select * into t from public.tasks where event_id=p_event and id=p_task for update;
    if not found or not crm_private.can_work_on_task(p_event,p_task) then
        raise exception using errcode='42501', message='Нет прав отправить задачу';
    end if;
    if t.status in ('done','cancelled') then
        raise exception using errcode='22023', message='Задача закрыта';
    end if;
    if t.updated_at is distinct from p_task_updated_at then
        raise exception using errcode='40001', message='Задача изменилась. Обновите карточку';
    end if;
    if p_due_at is null or not isfinite(p_due_at) or p_due_at <= clock_timestamp() then
        raise exception using errcode='22023', message='Укажите будущий срок согласования';
    end if;
    if coalesce(cardinality(p_reviewers),0) not between 1 and 30
        or cardinality(p_reviewers) <> (
            select count(*) from public.event_members m where m.event_id=p_event and m.active
              and m.user_id=any(p_reviewers) and m.user_id<>actor
        ) then
        raise exception using errcode='22023', message='Выберите от 1 до 30 активных участников, кроме себя';
    end if;
    select * into previous from crm_private.task_approval_rounds
        where event_id=p_event and task_id=p_task order by version desc limit 1;
    if previous.id is distinct from p_previous then
        raise exception using errcode='40001', message='Уже есть новая версия согласования';
    end if;
    update crm_private.task_approval_rounds set superseded_at=clock_timestamp()
        where event_id=p_event and task_id=p_task and superseded_at is null;
    insert into crm_private.task_approval_rounds(event_id,task_id,version,requested_by,due_at,snapshot)
        values(p_event,p_task,coalesce(previous.version,0)+1,actor,p_due_at,crm_private.task_approval_snapshot(t))
        returning id into round_uuid;
    insert into crm_private.task_approval_decisions(event_id,round_id,reviewer_id)
        select p_event,round_uuid,id from unnest(p_reviewers) as ids(id);
    return round_uuid;
end;
$$;

create function crm_private.decide_task_approval(p_event uuid,p_task uuid,p_round uuid,p_decision text,p_note text)
returns text language plpgsql security definer set search_path = ''
as $$
declare
    t public.tasks;
    r crm_private.task_approval_rounds;
    actor uuid := auth.uid();
    body text := nullif(btrim(p_note),'');
    outcome_after text;
begin
    if actor is null or not crm_private.is_task_reviewer(p_event,p_task) then
        raise exception using errcode='42501', message='Решение доступно только назначенному согласующему';
    end if;
    if p_decision is null or p_decision not in ('approved','returned') or
        (p_decision='returned' and body is null) or char_length(body)>2000 then
        raise exception using errcode='22023', message='Для возврата нужен комментарий до 2000 символов';
    end if;
    -- Serialize decisions, revisions and task edits on the same task row.
    select * into t from public.tasks where event_id=p_event and id=p_task for update;
    select * into r from crm_private.task_approval_rounds
        where id=p_round and event_id=p_event and task_id=p_task and superseded_at is null;
    if r.id is null or r.outcome<>'pending' or t.status='cancelled'
        or r.snapshot is distinct from crm_private.task_approval_snapshot(t) then
        raise exception using errcode='40001', message='Версия больше не ждёт согласования';
    end if;
    if not crm_private.is_member(p_event) then
        raise exception using errcode='42501', message='Участник недоступен';
    end if;
    update crm_private.task_approval_decisions set decision=p_decision,note=body,decided_at=clock_timestamp()
        where event_id=p_event and round_id=p_round and reviewer_id=actor and decision is null;
    if not found then
        raise exception using errcode='42501', message='Решение уже записано или недоступно';
    end if;
    outcome_after := case when p_decision='returned' then 'returned'
        when not exists (select 1 from crm_private.task_approval_decisions
                         where round_id=p_round and decision is distinct from 'approved') then 'approved'
        else 'pending' end;
    update crm_private.task_approval_rounds set outcome=outcome_after where id=p_round;
    return outcome_after;
end;
$$;

create function public.crm_task_approvals(p_event uuid,p_task uuid)
returns jsonb language sql security invoker set search_path = ''
return crm_private.read_task_approvals(p_event,p_task);
create function public.crm_submit_task_approval(p_event uuid,p_task uuid,p_reviewers uuid[],p_due_at timestamptz,
    p_task_updated_at timestamptz,p_previous uuid)
returns uuid language sql security invoker set search_path = ''
return crm_private.submit_task_approval(p_event,p_task,p_reviewers,p_due_at,p_task_updated_at,p_previous);
create function public.crm_decide_task_approval(p_event uuid,p_task uuid,p_round uuid,p_decision text,p_note text)
returns text language sql security invoker set search_path = ''
return crm_private.decide_task_approval(p_event,p_task,p_round,p_decision,p_note);

revoke execute on function crm_private.is_task_reviewer(uuid,uuid), crm_private.task_approval_snapshot(public.tasks),
    crm_private.invalidate_modified_task_approval(), crm_private.read_task_approvals(uuid,uuid),
    crm_private.submit_task_approval(uuid,uuid,uuid[],timestamptz,timestamptz,uuid),
    crm_private.decide_task_approval(uuid,uuid,uuid,text,text), public.crm_task_approvals(uuid,uuid),
    public.crm_submit_task_approval(uuid,uuid,uuid[],timestamptz,timestamptz,uuid),
    public.crm_decide_task_approval(uuid,uuid,uuid,text,text) from public, anon, authenticated;
grant execute on function crm_private.is_task_reviewer(uuid,uuid), crm_private.read_task_approvals(uuid,uuid),
    crm_private.submit_task_approval(uuid,uuid,uuid[],timestamptz,timestamptz,uuid),
    crm_private.decide_task_approval(uuid,uuid,uuid,text,text), public.crm_task_approvals(uuid,uuid),
    public.crm_submit_task_approval(uuid,uuid,uuid[],timestamptz,timestamptz,uuid),
    public.crm_decide_task_approval(uuid,uuid,uuid,text,text) to authenticated;

notify pgrst,'reload schema';
commit;
