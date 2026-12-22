import { Component, lazy, Suspense, useEffect, useState, type ReactNode } from 'react'
import { HashRouter, Link, Navigate, Route, Routes, useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  canEditTaskAmount, daysUntil, deadlineDay, eventStatuses, eventTabPath, eventTabTitle, formatDate, isOverdue, loadEvent, loadEvents,
  managesDepartment, orderedEventTabs, pages, taskAmountKinds, taskPriorities, taskStatuses,
  type DepartmentMembership, type EventSummary, type EventWorkspace, type Task,
} from './events'
import { PendingApprovals } from './PendingApprovals'
import { ChatInbox, EventChat, useUnreadChats } from './EventChat'
import { DirectionLeadership } from './DirectionLeadership'
import { formatAmount } from './CounterpartyFields'

const TaskEditor = lazy(() => import('./TaskEditor').then((m) => ({ default: m.TaskEditor })))

const TaskDetails = lazy(() => import('./TaskDetails').then((m) => ({ default: m.TaskDetails })))

const TaskApprovals = lazy(() => import('./TaskApprovals').then((m) => ({ default: m.TaskApprovals })))

const EventSettings = lazy(() => import('./EventAdministration').then((m) => ({ default: m.EventSettings })))
const EventTeam = lazy(() => import('./EventAdministration').then((m) => ({ default: m.EventTeam })))

const EventSections = lazy(() => import('./EventSections').then((m) => ({ default: m.EventSections })))

const DirectionRecordRoute = lazy(() => import('./DirectionRecords').then((m) => ({ default: m.DirectionRecordRoute })))
const DirectionRecords = lazy(() => import('./DirectionRecords').then((m) => ({ default: m.DirectionRecords })))

const TicketWorkspace = lazy(() => import('./TicketWorkspace').then((m) => ({ default: m.TicketWorkspace })))

const EventFinances = lazy(() => import('./EventFinances').then((m) => ({ default: m.EventFinances })))

// A stale tab or temporary network failure must not blank the CRM when a
// deferred section is fetched after a release. Keep navigation available.
class SectionLoadBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (!this.state.failed) return this.props.children
    return <section className="panel">
      <p role="alert">Не удалось открыть раздел. Проверьте соединение и обновите страницу.</p>
      <button className="button" type="button" onClick={() => window.location.reload()}>Обновить страницу</button>
    </section>
  }
}

type RequestState<T> = { data: T; error?: never } | { error: string; data?: never } | null
type EventReader = { client: SupabaseClient; userId: string }

export default function Workspace({ client, userId, onSignOut, signOutFailed }: EventReader & {
  onSignOut: () => void
  signOutFailed: boolean
}) {
  const inbox = useUnreadChats(client, userId)
  const unread = new Map(inbox.rows.map((entry) => [entry.event_id, entry.unread_count]))
  const totalUnread = inbox.rows.reduce((sum, entry) => sum + entry.unread_count, 0)
  return (
    <HashRouter>
      <header className="site-header">
        <div className="site-header-inner">
          <Link className="brand" to="/">CRM</Link>
          <nav aria-label="Основное меню" className="event-nav"><Link to="/">Мой рабочий стол</Link><Link to="/events">Мероприятия</Link>{totalUnread > 0 && <Link className="chat-unread" to="/">Новые сообщения · {totalUnread}</Link>}</nav>
          <button type="button" className="button" onClick={onSignOut}>Выйти</button>
        </div>
      </header>
      <main className="workspace">
        {signOutFailed && <p role="alert" className="message error">Не удалось выйти. Попробуйте ещё раз.</p>}
        <Routes>
          <Route path="/" element={<PersonalDashboard client={client} userId={userId} inbox={inbox.rows} />} />
          <Route path="/events" element={<EventList client={client} />} />
          <Route path="/events/:eventId/*" element={<EventRoute client={client} userId={userId} unread={unread} onRead={inbox.refresh} />} />
          <Route path="*" element={<Unavailable>Страница не найдена.</Unavailable>} />
        </Routes>
      </main>
    </HashRouter>
  )
}

type PersonalTask = Pick<Task, 'id' | 'title' | 'status' | 'due_at' | 'owner_id'> & { event_id: string }
function isPersonalTaskOverdue(task: PersonalTask, now: number) {
  return task.due_at !== null && Date.parse(task.due_at) < now
}
type PersonalData = { events: EventSummary[]; tasks: PersonalTask[] }

function PersonalDashboard({ client, userId, inbox }: EventReader & { inbox: ReturnType<typeof useUnreadChats>['rows'] }) {
  const [state, setState] = useState<RequestState<PersonalData>>(null)
  const [tasksLoading, setTasksLoading] = useState(true)
  const [tasksError, setTasksError] = useState(false)
  const [taskDiagnostics, setTaskDiagnostics] = useState<string[]>([])
  useEffect(() => {
    const controller = new AbortController()
    setTasksLoading(true)
    setTasksError(false)
    setTaskDiagnostics([])
    const started = performance.now()
    const mark = (name: string, ms: number) => {
      if (!controller.signal.aborted) setTaskDiagnostics((previous) => [...previous, `${name}: ${(ms / 1000).toFixed(1)} с`])
    }
    const timed = async <T,>(name: string, query: PromiseLike<T>): Promise<T> => {
      const startedAt = performance.now()
      try {
        return await query
      } finally {
        mark(name, performance.now() - startedAt)
      }
    }
    const signal = controller.signal
    const columns = 'id,event_id,title,status,due_at,owner_id'

    // Load independent requests together. RLS still limits all rows to the
    // current member; we intersect tasks with the visible non-archived events.
    const eventsPromise = timed('Мероприятия', loadEvents(client, signal))
      .then((rows) => rows.filter((event) => event.status !== 'archived'))
    const tasksPromise = Promise.all([
      timed('Задачи ответственного', pages<PersonalTask>((from, to) =>
        client.from('tasks').select(columns).eq('owner_id', userId)
          .not('status', 'in', '("done","cancelled")')
          .order('id').range(from, to).abortSignal(signal))),
      // The composite foreign key includes event_id as well as task_id.
      // Fetch only active assignments and their visible, open tasks.
      timed('Назначенные задачи', pages<{ task: PersonalTask }>((from, to) =>
        client.from('task_assignees')
          .select(`task:tasks!task_assignees_event_id_task_id_fkey!inner(${columns})`)
          .eq('user_id', userId).eq('active', true)
          .not('task.status', 'in', '("done","cancelled")')
          .order('event_id').order('task_id').range(from, to).abortSignal(signal)
          .returns<{ task: PersonalTask }[]>())),
    ]).then(([owned, assigned]) => ({
      tasks: [...owned, ...assigned.map(({ task }) => task)],
      error: false as const,
    }), () => ({ tasks: [], error: true as const }))

    void (async () => {
      const events = await eventsPromise
      if (signal.aborted) return
      setState({ data: { events, tasks: [] } })
      const result = await tasksPromise
      if (signal.aborted) return
      const ids = new Set(events.map((event) => event.id))
      const tasks = [...new Map(result.tasks
        .filter((task) => ids.has(task.event_id))
        .map((task) => [task.id, task])).values()]
      setState({ data: { events, tasks } })
      setTasksError(result.error && events.length > 0)
      setTasksLoading(false)
      mark('Всего с начала загрузки', performance.now() - started)
    })().catch(() => {
      if (!signal.aborted) {
        setState({ error: 'Не удалось загрузить мероприятия.' })
        setTasksError(true)
        setTasksLoading(false)
      }
    })
    return () => controller.abort()
  }, [client, userId])

  if (!state) return <p role="status">Загружаем рабочий стол…</p>
  if (state.error) return <p role="alert" className="message error">{state.error}</p>

  const { events, tasks } = state.data ?? { events: [], tasks: [] }
  const eventNames = new Map(events.map((event) => [event.id, event.name]))
  const now = Date.now()
  const overdue = tasks.filter((task) => isPersonalTaskOverdue(task, now)).length
  const today = tasks.filter((task) => task.due_at && !isPersonalTaskOverdue(task, now) &&
    deadlineDay(task.due_at) === deadlineDay(new Date(now).toISOString())).length
  const ordered = [...tasks].sort((a, b) =>
    (a.due_at ? Date.parse(a.due_at) : Infinity) -
    (b.due_at ? Date.parse(b.due_at) : Infinity))

  return <div className="dashboard">
    <div className="section-heading"><h1>Мой рабочий стол</h1><Link to="/events">Все мероприятия</Link></div>
    <ChatInbox rows={inbox} />
    <ul className="card-grid metric-grid">
      <li className="panel metric"><strong>{tasksLoading ? "…" : tasksError ? "—" : tasks.length}</strong><span>Мои открытые задачи</span></li>
      <li className="panel metric"><strong>{tasksLoading ? "…" : tasksError ? "—" : today}</strong><span>Срок сегодня</span></li>
      <li className="panel metric"><strong>{tasksLoading ? "…" : tasksError ? "—" : overdue}</strong><span>Просрочено</span></li>
    </ul>
    <section>
      <h2>Мои задачи</h2>
      {tasksLoading ? <p role="status">Загружаем задачи…</p> : tasksError ? <p role="alert" className="message error">Не удалось загрузить задачи. Обновите страницу для повторной попытки.</p> : ordered.length === 0 ? <p className="message">Нет открытых задач, назначенных вам.</p> :
        <ul className="card-grid">{ordered.slice(0, 20).map((task) =>
          <li className="panel" key={task.id}>
            <Link className="card-title" to={`/events/${task.event_id}/tasks/${task.id}`}>{task.title}</Link>
            <p>{eventNames.get(task.event_id)} · {taskStatuses[task.status]}</p>
            {task.due_at && <p>{isPersonalTaskOverdue(task, now) ? 'Просрочено · ' : 'Срок · '}{formatDate(task.due_at)}</p>}
          </li>)}</ul>}
      {ordered.length > 20 && <p>Показаны первые 20 задач по сроку.</p>}
      {(tasksLoading || tasksError) && <p className="message">Если загрузка длится долго, сообщи мне, что показано здесь.</p>}
      {taskDiagnostics.length > 0 && <p className="message">Диагностика: {taskDiagnostics.join(" · ")}</p>}
    </section>
    <section>
      <h2>Мои мероприятия</h2>
      <ul className="card-grid">{events.map((event) => <li className="panel" key={event.id}>
        <Link className="card-title" to={`/events/${event.id}`}>{event.name}</Link>
        <p>{formatDate(event.starts_at)}</p>
      </li>)}</ul>
    </section>
  </div>
}

function EventList({ client }: { client: SupabaseClient }) {
  const [state, setState] = useState<RequestState<EventSummary[]>>(null)
  useEffect(() => {
    const controller = new AbortController()
    void loadEvents(client, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setState({ data }) })
      .catch(() => { if (!controller.signal.aborted) setState({ error: 'Не удалось загрузить мероприятия.' }) })
    return () => controller.abort()
  }, [client])

  return <>
    <h1>Мероприятия</h1>
    {!state && <p role="status">Загружаем мероприятия…</p>}
    {state?.error && <p role="alert" className="message error">{state.error}</p>}
    {state?.data?.length === 0 && <p className="message">У вас пока нет доступных мероприятий.</p>}
    <div className="event-list">
      {(['active', 'planned', 'archived'] as const).map((status) => {
        const events = state?.data?.filter((event) => event.status === status) ?? []
        if (events.length === 0) return null
        const heading = { active: 'Активные', planned: 'Будущие', archived: 'Архивные' }[status]
        return <section key={status} aria-label={heading}>
          <h2>{heading}</h2>
          <ul className="card-grid">
            {events.map((event) => <li key={event.id} className="panel">
              <Link className="card-title" to={`/events/${event.id}`}>{event.name}</Link>
              <p><time dateTime={event.starts_at}>{formatDate(event.starts_at)}</time></p>
              {event.venue && <p>{event.venue}</p>}
            </li>)}
          </ul>
        </section>
      })}
    </div>
  </>
}

type ChatRouteProps = EventReader & { unread: Map<string, number>; onRead: () => void }

function EventRoute(props: ChatRouteProps) {
  const { eventId } = useParams()
  return eventId && /^[0-9a-f-]{36}$/i.test(eventId)
    ? <EventPage key={eventId} eventId={eventId} {...props} />
    : <Unavailable>Мероприятие недоступно.</Unavailable>
}

function EventPage({ client, eventId, userId, unread, onRead }: ChatRouteProps & { eventId: string }) {
  const [state, setState] = useState<RequestState<EventWorkspace | null>>(null)
  const [revision, setRevision] = useState(0)
  const navigate = useNavigate()
  const { pathname } = useLocation()
  useEffect(() => {
    const controller = new AbortController()
    void loadEvent(client, eventId, userId, controller.signal)
      .then((data) => { if (!controller.signal.aborted) setState({ data }) })
      .catch(() => { if (!controller.signal.aborted) setState({ error: 'Не удалось загрузить мероприятие.' }) })
    return () => controller.abort()
  }, [client, eventId, userId, revision])

  if (!state) return <p role="status">Загружаем мероприятие…</p>
  if (state.error) return <p role="alert" className="message error">{state.error}</p>
  if (!state.data) return <Unavailable>Мероприятие недоступно.</Unavailable>

  const model = state.data
  const { event } = model
  const base = `/events/${event.id}`
  const tabs = orderedEventTabs(model).filter((tab) => !tab.archived &&
    (model.coordinator || (tab.builtin !== 'settings' && tab.builtin !== 'finance')))
  const firstTab = tabs[0]
  function refresh(preserveView = false) {
    if (!preserveView) setState(null)
    setRevision((current) => current + 1)
  }

  function leadershipSaved(membership: DepartmentMembership) {
    setState((current) => {
      if (!current?.data) return current
      const other = current.data.departmentMemberships.filter((row) =>
        row.department_id !== membership.department_id || row.user_id !== membership.user_id)
      return { data: { ...current.data, departmentMemberships: [...other, membership] } }
    })
  }
  return <>
    <div className="event-heading">
      <Link className="back-link" to="/events">Все мероприятия</Link>
      <h1>{event.name}</h1>
      <p>
        <span className="status">{eventStatuses[event.status]}</span>
        <time dateTime={event.starts_at}>{formatDate(event.starts_at)}</time>
        {event.venue && <span>{event.venue}</span>}
      </p>
    </div>
    <nav className="event-nav" aria-label="Разделы мероприятия">
      {tabs.map((tab) => <Link key={tab.id} to={eventTabPath(base, tab)}>{tab.name}</Link>)}
      <Link to={`${base}/chat`}>Чат{(unread.get(eventId) ?? 0) > 0 && ` · ${unread.get(eventId)}`}</Link>
      {model.coordinator && <Link className="event-admin-link" to={`${base}/sections`}>Управление разделами</Link>}
    </nav>
    <SectionLoadBoundary key={pathname}>
    <Suspense fallback={<p role="status">Загружаем раздел…</p>}>
    <Routes>
      <Route index element={
        !firstTab ? <p className="message">Для этого мероприятия нет активных вкладок.</p>
          : firstTab.builtin === 'dashboard' ? <Dashboard model={model} client={client} />
            : <Navigate replace to={eventTabPath(base, firstTab)} />
      } />
      <Route path="chat" element={<EventChat key={eventId} client={client} model={model} onRead={onRead} />} />
      <Route path="finance" element={model.coordinator
        ? <EventFinances model={model} client={client} />
        : <Unavailable>Финансы недоступны.</Unavailable>} />
      <Route path="directions" element={<Directions model={model} openDirection />} />
      <Route path="directions/new" element={model.coordinator
        ? <Navigate replace to={`${base}/sections?section=direction&edit=new`} />
        : <Unavailable>Создание направления недоступно.</Unavailable>} />
      <Route path="directions/:departmentId" element={<DirectionCard model={model} client={client}
        leadershipSaved={leadershipSaved} />} />
      <Route path="directions/:departmentId/cards/new" element={<DirectionRecordRoute client={client} model={model} creating />} />
      <Route path="directions/:departmentId/cards/:cardId" element={<DirectionRecordRoute client={client} model={model} />} />
      <Route path="tasks" element={<TaskList model={model} />} />
      <Route path="tasks/new" element={<TaskEditor client={client} model={model} saved={refresh} cancel={() => navigate(`${base}/tasks`)} />} />
      <Route path="tasks/:taskId" element={<TaskCard model={model} client={client} saved={refresh} />} />
      <Route path="team" element={<EventTeam model={model} client={client} saved={() => refresh(true)}
        leadershipSaved={leadershipSaved} />} />
      <Route path="settings" element={model.coordinator
        ? <EventSettings model={model} client={client} saved={() => { refresh(); navigate(base) }} />
        : <Unavailable>Настройки недоступны.</Unavailable>} />
      <Route path="sections" element={model.coordinator
        ? <EventSections client={client} model={model} saved={() => refresh(true)} />
        : <Unavailable>Управление разделами недоступно.</Unavailable>} />
      <Route path="pages/:tabId" element={<EventTextPage model={model} />} />
      <Route path="*" element={<Unavailable>Раздел недоступен.</Unavailable>} />
    </Routes>
    </Suspense>
    </SectionLoadBoundary>
  </>
}

function EventTextPage({ model }: { model: EventWorkspace }) {
  const { tabId } = useParams()
  const tab = model.tabs.find((row) => row.id === tabId && row.builtin === null)
  if (!tab || (tab.archived && !model.coordinator)) return <Unavailable>Вкладка недоступна.</Unavailable>
  return <section className="panel">
    <h2>{tab.name}</h2>
    {tab.archived && <p><span className="status">В архиве</span></p>}
    {tab.body && <p className="preserve-lines">{tab.body}</p>}
  </section>
}

function Dashboard({ model, client }: { model: EventWorkspace; client: SupabaseClient }) {
  const { event, tasks, coordinator } = model
  const parentIds = new Set(tasks.map((task) => task.parent_id))
  const leaves = tasks.filter((task) => !parentIds.has(task.id) && task.status !== 'cancelled')
  const now = new Date()
  const until = daysUntil(event.starts_at, now)
  const tasksUrl = `/events/${event.id}/tasks`
  const metrics = [
    { name: 'Всего задач', count: leaves.length, filter: 'leaf=1' },
    { name: 'Выполнено', count: leaves.filter((task) => task.status === 'done').length, filter: 'leaf=1&status=done' },
    { name: 'В работе', count: leaves.filter((task) => task.status === 'in_progress').length, filter: 'leaf=1&status=in_progress' },
    { name: 'Просрочено', count: leaves.filter((task) => isOverdue(task, now.getTime())).length, filter: 'leaf=1&deadline=overdue' },
    { name: 'Ожидает решения', count: leaves.filter((task) => task.status === 'decision').length, filter: 'leaf=1&status=decision' },
  ]
  const upcoming = leaves.filter((task) => task.due_at && !isOverdue(task, now.getTime()) && task.status !== 'done')
    .sort((left, right) => Date.parse(left.due_at!) - Date.parse(right.due_at!)).slice(0, 5)
  const overdue = leaves.filter((task) => isOverdue(task, now.getTime()))
    .sort((left, right) => Date.parse(left.due_at!) - Date.parse(right.due_at!)).slice(0, 5)
  const blocked = leaves.filter((task) => task.status === 'blocked')
  const decisions = leaves.filter((task) => task.status === 'decision')
  const finance = coordinator && model.tabs.find((tab) => tab.builtin === 'finance' && !tab.archived)
  return <div className="dashboard">
    <section>
      <div className="section-heading">
        <h2>{eventTabTitle(model, 'dashboard', 'Дашборд')}</h2>
        {finance && <Link className="button" to={eventTabPath(`/events/${event.id}`, finance)}>Открыть финансы</Link>}
      </div>
      {until >= 0 && <p>{until === 0 ? 'Мероприятие сегодня' : `Дней до мероприятия — ${until}`}</p>}
      <ul className="card-grid metric-grid">
        {metrics.map((metric) => <li key={metric.name}>
          <Link className="panel metric" to={`${tasksUrl}?${metric.filter}`}>
            <strong>{metric.count}</strong>
            <span>{metric.name}</span>
          </Link>
        </li>)}
      </ul>
    </section>
    <PendingApprovals key={model.userId} client={client} userId={model.userId} eventId={event.id} />
    <Directions model={model} />
    <div className="card-grid">
      <TaskSection title="Ближайшие дедлайны" tasks={upcoming} model={model} href={`${tasksUrl}?leaf=1&deadline=upcoming`} />
      <TaskSection title="Просрочки" tasks={overdue} model={model} href={`${tasksUrl}?leaf=1&deadline=overdue`} />
      <TaskSection title="Блокировки" tasks={blocked.slice(0, 5)} model={model} href={`${tasksUrl}?leaf=1&status=blocked`} />
      {coordinator && <TaskSection title="Вопросы к координатору" tasks={decisions.slice(0, 5)} model={model}
        description="Задачи со статусом «Ожидает решения»."
        href={`${tasksUrl}?leaf=1&status=decision`} />}
    </div>
  </div>
}

function Directions({ model, openDirection = false }: { model: EventWorkspace; openDirection?: boolean }) {
  const parentIds = new Set(model.tasks.map((task) => task.parent_id))
  const departments = model.departments.filter((department) => !department.archived)
  return <section>
    <div className="section-heading">
      <h2>{openDirection ? eventTabTitle(model, 'directions', 'Направления') : 'Направления'}</h2>
      {openDirection && model.coordinator && <Link className="button button-primary"
        to={`/events/${model.event.id}/directions/new`}>Новое направление</Link>}
    </div>
    {departments.length === 0 && <p className="message">Активных направлений пока нет.</p>}
    <ul className="card-grid">
      {departments.map((department) => {
        const leaves = model.tasks.filter((task) => task.department_id === department.id &&
          !parentIds.has(task.id) && task.status !== 'cancelled')
        const done = leaves.filter((task) => task.status === 'done').length
        const percent = leaves.length ? Math.round(100 * done / leaves.length) : null
        const directionUrl = `/events/${model.event.id}/directions/${department.id}`
        const taskUrl = `/events/${model.event.id}/tasks?department=${department.id}&leaf=1`
        const progress = percent === null ? null : `${percent}% · ${done} из ${leaves.length}`
        const hasWorkspace = department.sponsor_workspace || department.ticket_workspace
        return <li className="panel" key={department.id}>
          <Link className="card-title" to={openDirection || hasWorkspace ? directionUrl : taskUrl}>
            {department.name}
          </Link>
          {percent === null ? <p>Нет данных о задачах</p> : <>
            <p>{!openDirection && hasWorkspace
              ? <Link to={taskUrl} aria-label={`Задачи направления «${department.name}» — ${progress}`}>{progress}</Link>
              : progress}</p>
            <progress value={done} max={leaves.length} aria-label={`Выполнение направления «${department.name}»`} />
          </>}
        </li>
      })}
    </ul>
  </section>
}

function DirectionCard({ model, client, leadershipSaved }: {
  model: EventWorkspace; client: SupabaseClient; leadershipSaved: (membership: DepartmentMembership) => void
}) {
  const { departmentId } = useParams()
  const department = model.departments.find((item) => item.id === departmentId)
  if (!department) return <Unavailable>Направление недоступно.</Unavailable>
  const base = `/events/${model.event.id}`
  const tasks = model.tasks.filter((task) => task.department_id === department.id)
  return <section className="panel" key={department.id}>
    <Link className="back-link" to={`${base}/directions`}>Все направления</Link>
    <h2>{department.name}</h2>
    {department.archived && <p><span className="status">В архиве</span></p>}
    {model.coordinator && <p><Link to={`${base}/sections?section=direction&edit=${department.id}`}>
      Редактировать направление
    </Link></p>}
    <DirectionLeadership key={department.id} client={client} model={model} departmentId={department.id} saved={leadershipSaved} />
    {department.ticket_workspace && <Suspense fallback={<p role="status">Загружаем билеты…</p>}><TicketWorkspace client={client} eventId={model.event.id}
      departmentId={department.id} coordinator={model.coordinator}
      canManage={!department.archived && managesDepartment(model, department.id)} /></Suspense>}
    <Suspense fallback={<p role="status">Загружаем карточки направления…</p>}><DirectionRecords key={department.id} client={client} model={model} department={department} /></Suspense>
    <p><Link to={`${base}/tasks?department=${department.id}`}>Задачи направления</Link></p>
    {tasks.length > 0 ? <TaskRows tasks={tasks} model={model} /> : <p>Задач пока нет.</p>}
  </section>
}

function TaskSection({ title, tasks, model, href, description }: {
  title: string; tasks: Task[]; model: EventWorkspace; href: string; description?: string
}) {
  return <section className="panel">
    <h2><Link to={href}>{title}</Link></h2>
    {description && <p>{description}</p>}
    {tasks.length === 0 ? <p>Задач нет</p> : <TaskRows tasks={tasks} model={model} />}
  </section>
}

function TaskRows({ tasks, model }: { tasks: Task[]; model: EventWorkspace }) {
  const owners = new Map(model.teammates.map((person) => [person.id, person.display_name]))
  return <ul className="task-list">
    {tasks.map((task) => <li key={task.id}>
      <Link to={`/events/${model.event.id}/tasks/${task.id}`}>{task.title}</Link>
      <span>{owners.get(task.owner_id) ?? 'Нет имени'}{task.due_at && <> · <time dateTime={task.due_at}>{formatDate(task.due_at)}</time></>}</span>
    </li>)}
  </ul>
}

function TaskList({ model }: { model: EventWorkspace }) {
  const [params, setParams] = useSearchParams()
  const parentIds = new Set(model.tasks.map((task) => task.parent_id))
  const now = Date.now()
  const department = params.get('department') ?? ''
  const owner = params.get('owner') ?? ''
  const status = params.get('status') ?? ''
  const deadline = params.get('deadline') ?? ''
  const leaf = params.get('leaf') === '1'
  const calendar = params.get('view') === 'calendar'
  const month = params.get('month') ?? deadlineDay(new Date().toISOString()).slice(0, 7)
  const tasks = model.tasks.filter((task) => {
    return (!department || department === task.department_id) &&
      (!owner || owner === task.owner_id) &&
      (!status || status === task.status) &&
      (!leaf || (!parentIds.has(task.id) && task.status !== 'cancelled')) &&
      (deadline !== 'overdue' || isOverdue(task, now)) &&
      (deadline !== 'upcoming' || (task.due_at !== null && !isOverdue(task, now) &&
        task.status !== 'done' && task.status !== 'cancelled'))
  }).sort((a, b) => (a.due_at ? Date.parse(a.due_at) : Infinity) -
    (b.due_at ? Date.parse(b.due_at) : Infinity) || a.title.localeCompare(b.title, 'ru'))

  function filter(name: string, value: string) {
    const next = new URLSearchParams(params)
    if (value) next.set(name, value)
    else next.delete(name)
    setParams(next)
  }

  return <section>
    <div className="section-heading">
      <h2>{eventTabTitle(model, 'tasks', 'Задачи')}</h2>
      {model.departments.some((row) => !row.archived && managesDepartment(model, row.id)) &&
        <Link className="button button-primary" to={`/events/${model.event.id}/tasks/new${department ? `?department=${department}` : ''}`}>
          Новая задача
        </Link>}
    </div>
    <div className="form-buttons view-switch">
      <button type="button" className="button" aria-pressed={!calendar} onClick={() => filter('view', '')}>Список</button>
      <button type="button" className="button" aria-pressed={calendar} onClick={() => filter('view', 'calendar')}>Календарь</button>
    </div>
    <div className="filters">
      <label>Направление<select value={department} onChange={(e) => filter('department', e.target.value)}>
        <option value="">Все направления</option>
        {model.departments.map((item) => <option value={item.id} key={item.id}>
          {item.name}{item.archived ? ' (в архиве)' : ''}
        </option>)}
      </select></label>
      <label>Ответственный<select value={owner} onChange={(e) => filter('owner', e.target.value)}>
        <option value="">Все ответственные</option>
        {model.teammates.map((person) => <option value={person.id} key={person.id}>{person.display_name}</option>)}
      </select></label>
      <label>Статус<select value={status} onChange={(e) => filter('status', e.target.value)}>
        <option value="">Все статусы</option>
        {Object.entries(taskStatuses).map(([value, name]) => <option value={value} key={value}>{name}</option>)}
      </select></label>
      <label>Срок<select value={deadline} onChange={(e) => filter('deadline', e.target.value)}>
        <option value="">Все сроки</option>
        <option value="overdue">Просроченные</option>
        <option value="upcoming">Предстоящие</option>
      </select></label>
      <label className="check-filter"><input type="checkbox" checked={leaf} onChange={(e) => filter('leaf', e.target.checked ? '1' : '')} />
        Конечные задачи без отменённых
      </label>
      {calendar && <label>Месяц<input type="month" value={month} onChange={(e) => filter('month', e.target.value)} /></label>}
    </div>
    {calendar ? <TaskCalendar tasks={tasks} model={model} month={month} /> :
      tasks.length === 0 ? <p className="message">Задач по этим фильтрам нет.</p> : <TaskRows tasks={tasks} model={model} />}
  </section>
}

function TaskCalendar({ tasks, model, month }: { tasks: Task[]; model: EventWorkspace; month: string }) {
  const byDay = new Map<string, Task[]>()
  for (const task of tasks) {
    if (!task.due_at) continue
    const day = deadlineDay(task.due_at)
    if (!day.startsWith(`${month}-`)) continue
    const onDay = byDay.get(day)
    if (onDay) onDay.push(task)
    else byDay.set(day, [task])
  }
  if (!byDay.size) return <p className="message">В этом месяце нет задач по выбранным фильтрам.</p>

  const label = new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'long', weekday: 'long', timeZone: 'UTC',
  })
  return <div className="event-list">
    {Array.from(byDay, ([day, rows]) => <section className="panel" key={day}>
      <h3><time dateTime={day}>{label.format(new Date(day))}</time></h3>
      <TaskRows tasks={rows} model={model} />
    </section>)}
  </div>
}

function TaskCard({ model, client, saved }: { model: EventWorkspace; client: SupabaseClient; saved: () => void }) {
  const { taskId } = useParams()
  const task = model.tasks.find((row) => row.id === taskId)
  if (!task) return <Unavailable>Задача недоступна.</Unavailable>
  return <TaskArticle key={task.id} task={task} model={model} client={client} saved={saved} />
}

function TaskArticle({ task, model, client, saved }: {
  task: Task; model: EventWorkspace; client: SupabaseClient; saved: () => void
}) {
  const [editing, setEditing] = useState(false)
  const department = model.departments.find((row) => row.id === task.department_id)
  const parent = model.tasks.find((row) => row.id === task.parent_id)
  const owner = model.teammates.find((row) => row.id === task.owner_id)
  const children = model.tasks.filter((row) => row.parent_id === task.id)
  const base = `/events/${model.event.id}/tasks`
  const canManage = managesDepartment(model, task.department_id)
  const canWork = canManage || task.owner_id === model.userId || model.assignedTasks.has(task.id)
  return <article className="panel task-card">
    <Link className="back-link" to={base}>Все задачи</Link>
    <div className="section-heading">
      <h2>{task.title}</h2>
      {canEditTaskAmount(model, task) && !editing &&
        <button type="button" className="button" onClick={() => setEditing(true)}>Редактировать</button>}
    </div>
    {editing && <TaskEditor client={client} model={model} task={task}
      saved={() => { setEditing(false); saved() }} cancel={() => setEditing(false)} />}
    <dl>
      <div><dt>Статус</dt><dd>{taskStatuses[task.status]}</dd></div>
      {department && <div><dt>Направление</dt><dd><Link to={`${base}?department=${department.id}`}>{department.name}</Link></dd></div>}
      <div><dt>Ответственный</dt><dd>{owner?.display_name ?? 'Нет имени'}</dd></div>
      <div><dt>Сумма</dt><dd>{task.amount === null ? 'Не указана' : `${taskAmountKinds[task.amount_kind]} · ${formatAmount(task.amount)}`}</dd></div>
      {task.priority && <div><dt>Приоритет</dt><dd>{taskPriorities[task.priority]}</dd></div>}
      {task.due_at && <div><dt>Срок</dt><dd><time dateTime={task.due_at}>{formatDate(task.due_at)}</time></dd></div>}
      {parent && <div><dt>Родительская задача</dt><dd><Link to={`${base}/${parent.id}`}>{parent.title}</Link></dd></div>}
    </dl>
    {task.description && <section><h3>Описание</h3><p className="preserve-lines">{task.description}</p></section>}
    {task.result && <section><h3>Результат</h3><p className="preserve-lines">{task.result}</p></section>}
    {children.length > 0 && <section><h3>Подзадачи</h3><TaskRows tasks={children} model={model} /></section>}
    <TaskApprovals client={client} model={model} task={task} canWork={canWork} refreshTask={saved} />
    <TaskDetails client={client} model={model} task={task} canManage={canManage} canWork={canWork} />
  </article>
}

function Unavailable({ children }: { children: string }) {
  return <section className="panel">
    <h2>{children}</h2>
    <Link to="/">Перейти к мероприятиям</Link>
  </section>
}
