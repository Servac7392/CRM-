-- Run as one transaction on a test DB after migrations.
begin;
create function pg_temp.ok(test boolean,label text) returns void language plpgsql as $$
begin if test is distinct from true then raise exception 'FAIL %',label; end if; end;
$$;
create function pg_temp.denied(q text,expected text) returns boolean language plpgsql as $$
begin execute q; return false; exception when others then if sqlstate<>expected then raise; end if; return true; end;
$$;
create function pg_temp.actor(n integer) returns text language sql as $$
select set_config('request.jwt.claim.sub','00000000-0000-4000-8100-'||lpad(n::text,12,'0'),true)
$$;
create function pg_temp.ev(n integer) returns uuid language sql immutable as $$
select ('00000000-0000-4000-8200-'||lpad(n::text,12,'0'))::uuid
$$;
insert into auth.users(id,email)
select ('00000000-0000-4000-8100-'||lpad(n::text,12,'0'))::uuid,n||'@crm-chat.example.invalid' from generate_series(1,4)n;
insert into public.profiles(id,display_name)
select id,case when email like '1@%' then 'Координатор' else 'Участник' end from auth.users where email like '%@crm-chat.example.invalid';
insert into public.events(id,name,starts_at,status,created_by) values
(pg_temp.ev(1),'Чат A',now(),'active','00000000-0000-4000-8100-000000000001'),
(pg_temp.ev(2),'Чат B',now(),'active','00000000-0000-4000-8100-000000000004');
insert into public.event_members(event_id,user_id,role,active) values
(pg_temp.ev(1),'00000000-0000-4000-8100-000000000001','coordinator',true),
(pg_temp.ev(1),'00000000-0000-4000-8100-000000000002','member',true),
(pg_temp.ev(1),'00000000-0000-4000-8100-000000000003','member',false),
(pg_temp.ev(2),'00000000-0000-4000-8100-000000000004','coordinator',true);

set local role anon;
select pg_temp.ok(pg_temp.denied('select * from public.crm_my_unread_event_chats()','42501'),'anon cannot read inbox');
set local role authenticated;
select pg_temp.actor(1);
select pg_temp.ok(pg_temp.denied('select * from crm_private.event_chat_messages','42501'),'table not directly exposed');
select pg_temp.ok(pg_temp.denied('select public.crm_send_event_chat(pg_temp.ev(1), chr(10)||'' '')','22023'),'blank body rejected');
select set_config('test.chat_a1',public.crm_send_event_chat(pg_temp.ev(1),'  Где встречаемся?  ')::text,true);
select set_config('test.chat_a2',public.crm_send_event_chat(pg_temp.ev(1),'Уточните время')::text,true);
select pg_temp.ok((select count(*) from public.crm_my_unread_event_chats())=0,'self never unread');

select pg_temp.actor(2);
select pg_temp.ok((select unread_count from public.crm_my_unread_event_chats())=2,'recipient sees count on entry');
select pg_temp.ok((select count(*) from public.crm_read_event_chat(pg_temp.ev(1)))=2,'member reads chat');
select pg_temp.ok((select unread_count from public.crm_my_unread_event_chats())=2,'fetch does not mark');
select pg_temp.ok((select body from public.crm_read_event_chat(pg_temp.ev(1),current_setting('test.chat_a2')::bigint))='Где встречаемся?','older page and trimmed body');
select public.crm_mark_event_chat_read(pg_temp.ev(1),current_setting('test.chat_a1')::bigint);
select pg_temp.ok((select unread_count from public.crm_my_unread_event_chats())=1,'older read leaves new message unread');
select public.crm_mark_event_chat_read(pg_temp.ev(1),current_setting('test.chat_a2')::bigint);
select public.crm_mark_event_chat_read(pg_temp.ev(1),current_setting('test.chat_a1')::bigint);
select pg_temp.ok((select count(*) from public.crm_my_unread_event_chats())=0,'old tab cannot reverse read marker');
select set_config('test.chat_answer',public.crm_send_event_chat(pg_temp.ev(1),'В 10:00')::text,true);
select pg_temp.ok((select count(*) from public.crm_my_unread_event_chats())=0,'reply excluded from own count');
select pg_temp.actor(1);
select pg_temp.ok((select unread_count from public.crm_my_unread_event_chats())=1,'reply visible to other member');

select pg_temp.actor(3);
select pg_temp.ok(pg_temp.denied('select * from public.crm_read_event_chat(pg_temp.ev(1))','42501'),'inactive membership blocked');
select pg_temp.ok((select count(*) from public.crm_my_unread_event_chats())=0,'inactive inbox empty');
select pg_temp.actor(4);
select pg_temp.ok(pg_temp.denied('select public.crm_send_event_chat(pg_temp.ev(1), ''чужое событие'')','42501'),'other event cannot send or read');
select pg_temp.ok(pg_temp.denied('select * from public.crm_read_event_chat(pg_temp.ev(1))','42501'),'other event cannot read');
select pg_temp.ok(pg_temp.denied('select public.crm_mark_event_chat_read(pg_temp.ev(2),current_setting(''test.chat_a1'')::bigint)','22023'),'cannot use another event message to mark');
select pg_temp.ok((select count(*) from public.crm_my_unread_event_chats())=0,'other event does not receive count');
reset role;
select pg_temp.actor(1);
update public.events set status='archived' where id=pg_temp.ev(1);
set local role authenticated;
select pg_temp.ok(pg_temp.denied('select public.crm_send_event_chat(pg_temp.ev(1), ''после архива'')','22023'),'archive is read-only');
select pg_temp.ok((select count(*) from public.crm_read_event_chat(pg_temp.ev(1)))=3,'archive keeps history');
select pg_temp.ok((select count(*) from public.crm_my_unread_event_chats())=0,'archive not shown as unread');
reset role;
select pg_temp.actor(1);
update public.events set status='active' where id=pg_temp.ev(1);
insert into public.departments(id,event_id,name) values
 ('00000000-0000-4000-8300-000000000001',pg_temp.ev(1),'Закрытое направление'),
 ('00000000-0000-4000-8300-000000000002',pg_temp.ev(2),'Другое направление');
select set_config('request.jwt.claim.sub','',true);
insert into public.tasks(id,event_id,department_id,owner_id,title,status) values
 ('00000000-0000-4000-8400-000000000001',pg_temp.ev(1),'00000000-0000-4000-8300-000000000001',
  '00000000-0000-4000-8100-000000000001','Закрытая смета','new'),
 ('00000000-0000-4000-8400-000000000002',pg_temp.ev(2),'00000000-0000-4000-8300-000000000002',
  '00000000-0000-4000-8100-000000000004','Другая задача','new');
select pg_temp.actor(1);
set local role authenticated;
select pg_temp.ok(pg_temp.denied($q$select public.crm_send_event_chat_with_context(pg_temp.ev(1),'test',
 '00000000-0000-4000-8100-000000000004',null)$q$,'22023'),'recipient must be in this event');
select pg_temp.ok(pg_temp.denied($q$select public.crm_send_event_chat_with_context(pg_temp.ev(1),'test',
 '00000000-0000-4000-8100-000000000003',null)$q$,'22023'),'recipient must be active');
select pg_temp.ok(pg_temp.denied($q$select public.crm_send_event_chat_with_context(pg_temp.ev(1),'test',
 null,'00000000-0000-4000-8400-000000000002')$q$,'42501'),'cannot attach another event task');
select set_config('test.chat_context',public.crm_send_event_chat_with_context(pg_temp.ev(1),'Уточните, пожалуйста',
 '00000000-0000-4000-8100-000000000002','00000000-0000-4000-8400-000000000001')::text,true);
select pg_temp.ok((select task_title from public.crm_read_event_chat_with_context(pg_temp.ev(1))
 where id=current_setting('test.chat_context')::bigint)='Закрытая смета','sender with access sees the link');
select pg_temp.actor(2);
select pg_temp.ok((select recipient_id=auth.uid() and recipient_name='Участник' and task_id is null and task_title is null
 from public.crm_read_event_chat_with_context(pg_temp.ev(1))
 where id=current_setting('test.chat_context')::bigint),'recipient identified but restricted task metadata hidden');
select pg_temp.ok((select unread_count from public.crm_my_unread_event_chats())=1,'addressed message counted normally');
select pg_temp.ok(pg_temp.denied($q$select public.crm_send_event_chat_with_context(pg_temp.ev(1),'test',
 null,'00000000-0000-4000-8400-000000000001')$q$,'42501'),'cannot attach inaccessible task by ID');
select pg_temp.actor(1);
insert into public.task_assignees(event_id,task_id,user_id) values
 (pg_temp.ev(1),'00000000-0000-4000-8400-000000000001','00000000-0000-4000-8100-000000000002');
select pg_temp.actor(2);
select pg_temp.ok((select task_title from public.crm_read_event_chat_with_context(pg_temp.ev(1))
 where id=current_setting('test.chat_context')::bigint)='Закрытая смета','existing permission exposes link without changing chat');
select pg_temp.ok((select count(*) from public.crm_read_event_chat(pg_temp.ev(1)))=4,'old client still sees messages');
rollback;
