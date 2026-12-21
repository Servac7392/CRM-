begin;

create table crm_private.event_chat_messages (
    id bigint generated always as identity primary key,
    event_id uuid not null references public.events(id),
    author_id uuid not null,
    author_name text not null,
    body text not null check (char_length(btrim(body)) between 1 and 2000),
    created_at timestamptz not null default clock_timestamp(),
    foreign key(event_id,author_id) references public.event_members(event_id,user_id),
    unique(event_id,id)
);
create table crm_private.event_chat_reads (
    event_id uuid not null,
    user_id uuid not null,
    last_read_id bigint not null,
    primary key(event_id,user_id),
    foreign key(event_id,user_id) references public.event_members(event_id,user_id),
    foreign key(event_id,last_read_id) references crm_private.event_chat_messages(event_id,id)
);
alter table crm_private.event_chat_messages enable row level security;
alter table crm_private.event_chat_reads enable row level security;
revoke all on crm_private.event_chat_messages,crm_private.event_chat_reads from public,anon,authenticated;

create function crm_private.read_event_chat(p_event uuid,p_before bigint)
returns table(id bigint,author_id uuid,author_name text,body text,created_at timestamptz)
language plpgsql stable security definer set search_path = ''
as $$
begin
    if auth.uid() is null or not crm_private.is_member(p_event) then
        raise exception using errcode='42501',message='Чат мероприятия недоступен';
    end if;
    return query select m.id,m.author_id,m.author_name,m.body,m.created_at
        from crm_private.event_chat_messages m
        where m.event_id=p_event and (p_before is null or m.id<p_before)
        order by m.id desc limit 50;
end;
$$;

create function crm_private.send_event_chat(p_event uuid,p_body text)
returns bigint language plpgsql security definer set search_path = ''
as $$
declare
    actor uuid := auth.uid();
    msg text := nullif(regexp_replace(p_body,'^[[:space:]]+|[[:space:]]+$','','g'),'');
    event_status text;
    msg_id bigint;
begin
    if actor is null or not crm_private.is_member(p_event) then
        raise exception using errcode='42501',message='Чат мероприятия недоступен';
    end if;
    if msg is null or char_length(msg)>2000 then
        raise exception using errcode='22023',message='Напишите сообщение до 2000 символов';
    end if;
    -- Сначала блокировка, затем назначение ID: порядок сообщений совпадает с фиксацией транзакций.
    select e.status into event_status from public.events e where e.id=p_event for update;
    if not found or not crm_private.is_member(p_event) then
        raise exception using errcode='42501',message='Чат мероприятия недоступен';
    end if;
    if event_status='archived' then
        raise exception using errcode='22023',message='В архивном мероприятии чат доступен только для чтения';
    end if;
    insert into crm_private.event_chat_messages(event_id,author_id,author_name,body)
        select p_event,actor,p.display_name,msg from public.profiles p where p.id=actor
        returning id into msg_id;
    return msg_id;
end;
$$;

create function crm_private.mark_event_chat_read(p_event uuid,p_through bigint)
returns void language plpgsql security definer set search_path = ''
as $$
declare actor uuid := auth.uid();
begin
    if actor is null or not crm_private.is_member(p_event) then
        raise exception using errcode='42501',message='Чат мероприятия недоступен';
    end if;
    if not exists(select 1 from crm_private.event_chat_messages m where m.event_id=p_event and m.id=p_through) then
        raise exception using errcode='22023',message='Сообщение не найдено в этом мероприятии';
    end if;
    insert into crm_private.event_chat_reads as r(event_id,user_id,last_read_id)
        values(p_event,actor,p_through)
        on conflict(event_id,user_id) do update set last_read_id=greatest(r.last_read_id,excluded.last_read_id)
        where r.last_read_id<excluded.last_read_id;
end;
$$;

create function crm_private.my_unread_event_chats()
returns table(event_id uuid,event_name text,unread_count bigint)
language sql stable security definer set search_path = ''
as $$
    select e.id,e.name,count(*)
      from public.event_members em
      join public.events e on e.id=em.event_id and e.status<>'archived'
      left join crm_private.event_chat_reads r on r.event_id=em.event_id and r.user_id=em.user_id
      join crm_private.event_chat_messages m on m.event_id=em.event_id
         and m.id>coalesce(r.last_read_id,0) and m.author_id<>em.user_id
      where em.user_id=(select auth.uid()) and em.active
      group by e.id,e.name
      order by count(*) desc,e.name,e.id
$$;

create function public.crm_read_event_chat(p_event uuid,p_before bigint default null)
returns table(id bigint,author_id uuid,author_name text,body text,created_at timestamptz)
language sql stable security invoker set search_path = ''
as $$ select * from crm_private.read_event_chat(p_event,p_before) $$;
create function public.crm_send_event_chat(p_event uuid,p_body text)
returns bigint language sql security invoker set search_path = ''
return crm_private.send_event_chat(p_event,p_body);
create function public.crm_mark_event_chat_read(p_event uuid,p_through bigint)
returns void language sql security invoker set search_path = ''
return crm_private.mark_event_chat_read(p_event,p_through);
create function public.crm_my_unread_event_chats()
returns table(event_id uuid,event_name text,unread_count bigint)
language sql stable security invoker set search_path = ''
as $$ select * from crm_private.my_unread_event_chats() $$;

revoke execute on function crm_private.read_event_chat(uuid,bigint),crm_private.send_event_chat(uuid,text),
    crm_private.mark_event_chat_read(uuid,bigint),crm_private.my_unread_event_chats(),
    public.crm_read_event_chat(uuid,bigint),public.crm_send_event_chat(uuid,text),
    public.crm_mark_event_chat_read(uuid,bigint),public.crm_my_unread_event_chats() from public,anon,authenticated;
grant execute on function crm_private.read_event_chat(uuid,bigint),crm_private.send_event_chat(uuid,text),
    crm_private.mark_event_chat_read(uuid,bigint),crm_private.my_unread_event_chats(),
    public.crm_read_event_chat(uuid,bigint),public.crm_send_event_chat(uuid,text),
    public.crm_mark_event_chat_read(uuid,bigint),public.crm_my_unread_event_chats() to authenticated;

notify pgrst,'reload schema';
commit;
