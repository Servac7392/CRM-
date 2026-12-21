-- Запустить единой сессией на тестовой БД после всех миграций.
begin;
create function pg_temp.ensure(ok boolean, label text) returns void language plpgsql as $$
begin
    if ok is distinct from true then raise exception 'FAIL: %', label; end if;
    raise notice 'OK: %', label;
end;
$$;
create function pg_temp.denied(sql_text text, code text) returns boolean language plpgsql as $$
begin
    execute sql_text;
    return false;
exception when others then
    if sqlstate <> code then raise; end if;
    return true;
end;
$$;
create function pg_temp.act(who integer) returns text language sql as $$
    select set_config('request.jwt.claim.sub', ('00000000-0000-4000-8000-'||lpad(who::text,12,'0')),true)
$$;

insert into auth.users (id,email)
select ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid, i||'@approval.example.invalid'
from generate_series(1,5) i;
insert into public.profiles(id,display_name)
select id,email from auth.users where email like '%@approval.example.invalid';
insert into public.events(id,name,starts_at,status,created_by) values
 ('00000000-0000-4000-8000-0000000000e1','Тест согласования',now(),'planned','00000000-0000-4000-8000-000000000001'),
 ('00000000-0000-4000-8000-0000000000e2','Чужое мероприятие',now(),'planned','00000000-0000-4000-8000-000000000005');
insert into public.event_members(event_id,user_id,role,active)
select (case when i=5 then '00000000-0000-4000-8000-0000000000e2' else '00000000-0000-4000-8000-0000000000e1' end)::uuid,
       ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid,
       case when i in (1,5) then 'coordinator' else 'member' end, i<>4
from generate_series(1,5) i;
insert into public.departments(id,event_id,name)
values('00000000-0000-4000-8000-0000000000d1','00000000-0000-4000-8000-0000000000e1','Площадка');
insert into public.tasks(id,event_id,department_id,owner_id,title,status,amount) values
 ('00000000-0000-4000-8000-0000000000a1','00000000-0000-4000-8000-0000000000e1','00000000-0000-4000-8000-0000000000d1',
 '00000000-0000-4000-8000-000000000001','Смета на площадку','decision',85000),
 ('00000000-0000-4000-8000-0000000000a2','00000000-0000-4000-8000-0000000000e1','00000000-0000-4000-8000-0000000000d1',
 '00000000-0000-4000-8000-000000000001','Другая задача','decision',10);

create function pg_temp.rounds() returns jsonb language sql as $$
    select public.crm_task_approvals('00000000-0000-4000-8000-0000000000e1','00000000-0000-4000-8000-0000000000a1')
$$;
create function pg_temp.submit(ids integer[],previous uuid default null) returns uuid language sql as $$
    select public.crm_submit_task_approval('00000000-0000-4000-8000-0000000000e1','00000000-0000-4000-8000-0000000000a1',
        array(select ('00000000-0000-4000-8000-'||lpad(i::text,12,'0'))::uuid from unnest(ids) i),
        now() + interval '1 day', (select updated_at from public.tasks where id='00000000-0000-4000-8000-0000000000a1'), previous)
$$;
create function pg_temp.decide(answer text,note text default null, rid uuid default null) returns text language sql as $$
    select public.crm_decide_task_approval('00000000-0000-4000-8000-0000000000e1','00000000-0000-4000-8000-0000000000a1',
        coalesce(rid,(pg_temp.rounds()->0->>'id')::uuid), answer,note)
$$;

set local role anon;
select pg_temp.ensure(pg_temp.denied('select pg_temp.rounds()','42501'),'аноним не видит согласование');
select pg_temp.ensure(pg_temp.denied('select * from public.crm_my_pending_task_approvals()','42501'),'аноним не видит очередь');
set local role authenticated;
select pg_temp.act(2);
select pg_temp.ensure((select count(*) from public.tasks)=0,'до назначения карточка недоступна');
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'до назначения очередь пуста');
select pg_temp.ensure(pg_temp.denied('select pg_temp.submit(array[3])','42501'),'неназначенный участник не отправляет задачу');

select pg_temp.act(1);
select pg_temp.ensure(pg_temp.denied('select pg_temp.submit(array[1])','22023'),'самосогласование запрещено');
select pg_temp.ensure(pg_temp.denied('select pg_temp.submit(array[2,2])','22023'),'повтор участника запрещён');
select pg_temp.ensure(pg_temp.denied('select pg_temp.submit(array[4])','22023'),'неактивного назначить нельзя');
select pg_temp.ensure(pg_temp.denied('select pg_temp.submit(array[5])','22023'),'участник другого события не назначается');
select set_config('test.round1',pg_temp.submit(array[2,3])::text,true);
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'автор не видит свою отправку во входящих');
select pg_temp.ensure((pg_temp.rounds()->0->'snapshot'->>'amount')::numeric=85000,'снимок первой суммы');
select pg_temp.ensure(pg_temp.denied('select pg_temp.submit(array[2,3])','40001'),'дубликат отправки не создаёт новой версии');
select pg_temp.ensure(pg_temp.denied('select pg_temp.decide(''approved'')','42501'),'инициатор не может голосовать');

select pg_temp.act(5);
select pg_temp.ensure(pg_temp.denied('select pg_temp.rounds()','42501'),'чужое событие не видит согласование');
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'чужая очередь не видна');

select pg_temp.act(2);
select pg_temp.ensure((select count(*) from public.tasks)=1,'согласующий читает только назначенную задачу');
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals() where task_title='Смета на площадку' and due_at > now())=1,'у назначенного есть ссылка и срок');
select pg_temp.ensure((select count(*) from public.departments)=0,'направление не открывается');
select pg_temp.ensure(pg_temp.denied('select * from crm_private.task_approval_decisions','42501'),'прямая таблица закрыта');
select pg_temp.ensure(pg_temp.decide('approved')='pending','одного подтверждения недостаточно');
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'после ответа задача уходит из личной очереди');
select pg_temp.ensure(pg_temp.denied('select pg_temp.decide(''approved'')','42501'),'повторный ответ не перезаписывает решение');
select pg_temp.act(3);
select pg_temp.ensure(pg_temp.denied('select pg_temp.decide(''returned'', '' '')','22023'),'возврат без комментария закрыт');
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=1,'второй согласующий всё ещё видит задачу');
select pg_temp.ensure(pg_temp.decide('returned','Добавьте уборку')='returned','возврат завершает первый раунд');
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'возврат убирает завершённую версию');
select pg_temp.ensure(pg_temp.rounds()->0->>'outcome'='returned','согласующий видит итог возврата');

select pg_temp.act(1);
update public.tasks set amount=87000 where id='00000000-0000-4000-8000-0000000000a1';
select pg_temp.ensure((pg_temp.rounds()->0->>'stale')::boolean,'изменение суммы архивирует старый раунд');
select set_config('test.round2',pg_temp.submit(array[2,3],current_setting('test.round1')::uuid)::text,true);
select pg_temp.ensure(jsonb_array_length(pg_temp.rounds())=2,'история сохраняется');
select pg_temp.ensure((pg_temp.rounds()->0->'snapshot'->>'amount')::numeric=87000,'вторая версия хранит новую сумму');
select pg_temp.ensure(pg_temp.rounds()->1->'decisions' @> '[{"note":"Добавьте уборку"}]'::jsonb,'комментарий первой версии сохранён');
select pg_temp.act(2);
select pg_temp.ensure(pg_temp.denied(format('select pg_temp.decide(''approved'',null,%L)',current_setting('test.round1')),'40001'),'старая вкладка не голосует за новую версию');
select pg_temp.ensure(pg_temp.decide('approved')='pending','первое решение новой версии отдельно');
select pg_temp.act(3);
select pg_temp.ensure(pg_temp.decide('approved')='approved','единогласие даёт согласование');
select pg_temp.ensure((select status from public.tasks limit 1)='decision','сама задача не закрывается');
reset role;
insert into storage.objects (bucket_id,name,user_metadata)
values('crm-task-files','00000000-0000-4000-8000-0000000000e1/00000000-0000-4000-8000-0000000000a1/00000000-0000-4000-8000-000000000010','{"filename":"Смета.pdf"}');
set local role authenticated;
select pg_temp.act(1);
select pg_temp.ensure((pg_temp.rounds()->0->>'stale')::boolean,'добавленное вложение делает решение неактуальным');
select set_config('test.round3',pg_temp.submit(array[2],current_setting('test.round2')::uuid)::text,true);
select pg_temp.ensure(pg_temp.rounds()->0->'snapshot'->'attachments'->0->>'filename'='Смета.pdf','снимок содержит вложение');
select pg_temp.act(3);
select pg_temp.ensure((select count(*) from public.tasks)=0,'прошлый согласующий не получает доступ к новой версии');
select pg_temp.act(2);
select pg_temp.ensure(pg_temp.decide('approved')='approved','одного назначенного достаточно');
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'после единогласия очередь пуста');
select pg_temp.act(1);
select set_config('test.round4',pg_temp.submit(array[2],current_setting('test.round3')::uuid)::text,true);
reset role;
insert into storage.objects(bucket_id,name)
values('crm-task-files','00000000-0000-4000-8000-0000000000e1/00000000-0000-4000-8000-0000000000a1/00000000-0000-4000-8000-000000000011');
set local role authenticated;
select pg_temp.act(2);
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'старый снимок с новыми вложениями в очереди не показывается');
select pg_temp.act(1);
select set_config('test.round5',pg_temp.submit(array[2],current_setting('test.round4')::uuid)::text,true);
select pg_temp.act(2);
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=1,'новый снимок снова в очереди');
reset role;
select pg_temp.act(1);
update public.event_members set active=false
where event_id='00000000-0000-4000-8000-0000000000e1' and user_id='00000000-0000-4000-8000-000000000002';
set local role authenticated;
select pg_temp.act(2);
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'при отключении участника очередь скрывается');
reset role;
select pg_temp.act(1);
update public.event_members set active=true
where event_id='00000000-0000-4000-8000-0000000000e1' and user_id='00000000-0000-4000-8000-000000000002';
update public.tasks set status='done' where id='00000000-0000-4000-8000-0000000000a1';
set local role authenticated;
select pg_temp.act(2);
select pg_temp.ensure((select count(*) from public.crm_my_pending_task_approvals())=0,'закрытая задача не висит в очереди');
rollback;
