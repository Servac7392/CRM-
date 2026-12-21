begin;

alter table crm_private.event_chat_messages
    add column recipient_id uuid,
    add column recipient_name text,
    add column task_id uuid,
    add foreign key (event_id,recipient_id) references public.event_members(event_id,user_id),
    add foreign key (event_id,task_id) references public.tasks(event_id,id),
    add check ((recipient_id is null) = (recipient_name is null));
create index event_chat_context_task_idx on crm_private.event_chat_messages(event_id,task_id) where task_id is not null;

create function crm_private.read_event_chat_with_context(p_event uuid,p_before bigint)
returns table(id bigint,author_id uuid,author_name text,body text,created_at timestamptz,
              recipient_id uuid,recipient_name text,task_id uuid,task_title text)
language sql stable security definer set search_path = ''
as $$
    select r.id,r.author_id,r.author_name,r.body,r.created_at,m.recipient_id,m.recipient_name,t.id,t.title
      from crm_private.read_event_chat(p_event,p_before) r
      join crm_private.event_chat_messages m on m.event_id=p_event and m.id=r.id
      left join public.tasks t on t.event_id=m.event_id and t.id=m.task_id and (
          crm_private.can_access_department(t.event_id,t.department_id)
          or crm_private.is_task_reviewer(t.event_id,t.id)
      )
      order by r.id desc
$$;

create function crm_private.send_event_chat_with_context(p_event uuid,p_body text,p_recipient uuid,p_task uuid)
returns bigint language plpgsql security definer set search_path = ''
as $$
declare
    actor uuid := auth.uid();
    recipient text;
    msg_id bigint;
begin
    if actor is null or not crm_private.is_member(p_event) then
        raise exception using errcode='42501',message='Чат мероприятия недоступен';
    end if;
    if p_recipient is not null then
        select p.display_name into recipient from public.event_members m
        join public.profiles p on p.id=m.user_id
        where m.event_id=p_event and m.user_id=p_recipient and m.active and m.user_id<>actor;
        if not found then
            raise exception using errcode='22023',message='Выберите другого активного участника этого мероприятия';
        end if;
    end if;
    if p_task is not null and not exists(
        select 1 from public.tasks t where t.event_id=p_event and t.id=p_task and (
            crm_private.can_access_department(t.event_id,t.department_id) or crm_private.is_task_reviewer(t.event_id,t.id)
        )
    ) then
        raise exception using errcode='42501',message='Эта задача недоступна для ссылки';
    end if;
    msg_id := crm_private.send_event_chat(p_event,p_body);
    update crm_private.event_chat_messages
       set recipient_id=p_recipient,recipient_name=recipient,task_id=p_task
       where event_id=p_event and id=msg_id and author_id=actor;
    return msg_id;
end;
$$;

create function public.crm_read_event_chat_with_context(p_event uuid,p_before bigint default null)
returns table(id bigint,author_id uuid,author_name text,body text,created_at timestamptz,
              recipient_id uuid,recipient_name text,task_id uuid,task_title text)
language sql stable security invoker set search_path = ''
as $$ select * from crm_private.read_event_chat_with_context(p_event,p_before) $$;
create function public.crm_send_event_chat_with_context(p_event uuid,p_body text,p_recipient uuid default null,p_task uuid default null)
returns bigint language sql security invoker set search_path = ''
return crm_private.send_event_chat_with_context(p_event,p_body,p_recipient,p_task);

revoke execute on function crm_private.read_event_chat_with_context(uuid,bigint),
    crm_private.send_event_chat_with_context(uuid,text,uuid,uuid),
    public.crm_read_event_chat_with_context(uuid,bigint),public.crm_send_event_chat_with_context(uuid,text,uuid,uuid)
    from public,anon,authenticated;
grant execute on function crm_private.read_event_chat_with_context(uuid,bigint),
    crm_private.send_event_chat_with_context(uuid,text,uuid,uuid),
    public.crm_read_event_chat_with_context(uuid,bigint),public.crm_send_event_chat_with_context(uuid,text,uuid,uuid)
    to authenticated;

notify pgrst,'reload schema';
commit;
