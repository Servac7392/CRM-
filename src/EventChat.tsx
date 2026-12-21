import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { Link } from 'react-router-dom'
import { formatDate, pages, type EventWorkspace } from './events'

type ChatMessage = {
  id: number; author_id: string; author_name: string; body: string; created_at: string
  recipient_id: string | null; recipient_name: string | null; task_id: string | null; task_title: string | null
}
type UnreadChat = { event_id: string; event_name: string; unread_count: number }

export function useUnreadChats(client: SupabaseClient, userId: string) {
  const [rows, setRows] = useState<UnreadChat[]>([])
  const [version, setVersion] = useState(0)
  const refresh = useCallback(() => setVersion((x) => x + 1), [])
  useEffect(() => {
    let active: AbortController | undefined
    const load = async () => {
      active?.abort()
      active = new AbortController()
      const signal = active.signal
      try {
        const data = await pages<UnreadChat>(async (from, to) => {
          const { data, error } = await client.rpc('crm_my_unread_event_chats')
            .order('unread_count', { ascending: false }).order('event_id').range(from, to).abortSignal(signal)
          return { data: Array.isArray(data) ? data as UnreadChat[] : null, error }
        })
        if (!signal.aborted) setRows(data)
      } catch { /* A transient refresh failure must not erase the existing inbox. */ }
    }
    void load()
    const visible = () => { if (document.visibilityState === 'visible') void load() }
    const timer = window.setInterval(visible, 12000)
    document.addEventListener('visibilitychange', visible)
    return () => {
      active?.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [client, userId, version])
  return { rows, refresh }
}

export function ChatInbox({ rows }: { rows: UnreadChat[] }) {
  if (!rows.length) return null
  return <section><h2>Непрочитанные сообщения</h2>
    <ul className="card-grid">{rows.map((row) => <li className="panel" key={row.event_id}>
      <Link className="card-title" to={`/events/${row.event_id}/chat`}>{row.event_name}</Link>
      <p>Непрочитанных: {row.unread_count}</p>
    </li>)}</ul>
  </section>
}

const pageSize = 50
const mergeMessages = (old: ChatMessage[], added: ChatMessage[]) =>
  [...new Map([...old, ...added].map((m) => [m.id, m])).values()].sort((a,b) => a.id-b.id)

export function EventChat({ client, model, onRead }: {
  client: SupabaseClient; model: EventWorkspace; onRead: () => void
}) {
  const eventId = model.event.id
  const [messages, setMessages] = useState<ChatMessage[] | null>(null)
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(false)
  const [olderBusy, setOlderBusy] = useState(false)
  const [loadError, setLoadError] = useState(false)
  const [problem, setProblem] = useState('')
  const [version, setVersion] = useState(0)
  const [draft, setDraft] = useState('')
  const [recipient, setRecipient] = useState('')
  const [taskId, setTaskId] = useState('')
  const recipients = model.teammates.filter((person) => person.id !== model.userId)
  const feed = useRef<HTMLDivElement>(null)
  const pinned = useRef(true)
  const first = useRef(true)
  const readThrough = useRef(0)
  const newest = messages?.at(-1)?.id ?? 0

  const markVisible = useCallback(() => {
    if (!newest || !pinned.current || document.visibilityState !== 'visible' || newest <= readThrough.current) return
    const before = readThrough.current
    readThrough.current = newest
    void (async () => {
      try {
        const { error } = await client.rpc('crm_mark_event_chat_read', { p_event: eventId, p_through: newest })
        if (error) throw error
        onRead()
      } catch {
        if (readThrough.current === newest) readThrough.current = before
      }
    })()
  }, [client, eventId, newest, onRead])

  useEffect(() => {
    let active: AbortController | undefined
    const load = async () => {
      active?.abort()
      active = new AbortController()
      const signal = active.signal
      try {
        const { data, error } = await client.rpc('crm_read_event_chat_with_context', { p_event: eventId }).abortSignal(signal)
        if (signal.aborted) return
        if (error || !Array.isArray(data)) throw error
        const rows = data as ChatMessage[]
        if (first.current) {
          first.current = false
          setMore(rows.length === pageSize)
        }
        setMessages((current) => mergeMessages(current ?? [], rows))
        setLoadError(false)
      } catch { if (!signal.aborted) setLoadError(true) }
    }
    const visible = () => { if (document.visibilityState === 'visible') void load() }
    void load()
    const timer = window.setInterval(visible, 8000)
    document.addEventListener('visibilitychange', visible)
    return () => {
      active?.abort()
      clearInterval(timer)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [client, eventId, version])

  useEffect(() => {
    if (!messages || !feed.current) return
    const box = feed.current
    if (pinned.current) box.scrollTop = box.scrollHeight
    markVisible()
  }, [messages, markVisible])

  async function older() {
    const before = messages?.[0]?.id
    if (!before || olderBusy || !feed.current) return
    setOlderBusy(true)
    setProblem('')
    const box = feed.current
    const height = box.scrollHeight
    const top = box.scrollTop
    pinned.current = false
    try {
      const { data, error } = await client.rpc('crm_read_event_chat_with_context', { p_event: eventId, p_before: before })
      if (error || !Array.isArray(data)) throw error
      setMore(data.length === pageSize)
      setMessages((current) => mergeMessages(current ?? [], data as ChatMessage[]))
      requestAnimationFrame(() => { if (feed.current === box) box.scrollTop = top + box.scrollHeight - height })
    } catch { setProblem('Не удалось загрузить более ранние сообщения.') }
    finally { setOlderBusy(false) }
  }

  async function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (busy || !draft.trim()) return
    setBusy(true)
    setProblem('')
    const body = draft.trim()
    try {
      const { error } = await client.rpc('crm_send_event_chat_with_context', {
        p_event: eventId, p_body: body, p_recipient: recipient || null, p_task: taskId || null,
      })
      if (error) {
        setProblem(['22023','42501'].includes(error.code) ? error.message : 'Не удалось отправить сообщение.')
      } else {
        setDraft('')
        setRecipient('')
        setTaskId('')
        pinned.current = true
        setVersion((v) => v + 1)
      }
    } catch { setProblem('Не удалось отправить сообщение. Проверьте подключение.') }
    finally { setBusy(false) }
  }

  return <section className="panel event-chat">
    <h2>Чат мероприятия</h2>
    <p>Переписку видят участники этого мероприятия.</p>
    {loadError && <p role="alert" className="message error">Не удалось обновить чат.{' '}
      <button className="button" type="button" onClick={() => setVersion((v) => v + 1)}>Повторить</button></p>}
    {problem && <p role="alert" className="message error">{problem}</p>}
    {messages === null && !loadError && <p role="status">Загружаем чат…</p>}
    {messages !== null && <div className="event-chat-feed" ref={feed} aria-label="Сообщения" role="log" tabIndex={0}
      onScroll={(event) => {
        const box = event.currentTarget
        pinned.current = box.scrollHeight-box.scrollTop-box.clientHeight < 36
        markVisible()
      }}>
      {more && <button className="button" type="button" disabled={olderBusy} onClick={() => { void older() }}>Ранние сообщения</button>}
      {messages.length === 0 && <p>Сообщений пока нет.</p>}
      <ul className="task-detail-list">{messages.map((m) => <li key={m.id} className={m.author_id === model.userId ? 'chat-message is-own' : 'chat-message'}>
        <strong>{m.author_name}</strong>{' · '}<time dateTime={m.created_at}>{formatDate(m.created_at)}</time>
        {m.recipient_name && <div><strong>{m.recipient_id === model.userId ? 'Вам' : `Кому: ${m.recipient_name}`}</strong></div>}
        {m.task_id && m.task_title && <div>Задача: <Link to={`/events/${eventId}/tasks/${m.task_id}`}>{m.task_title}</Link></div>}
        <p className="preserve-lines">{m.body}</p>
      </li>)}</ul>
    </div>}
    {messages && model.event.status !== 'archived' && <form className="form" onSubmit={(e) => { void send(e) }}>
      <div className="filters">
        <label>Кому<select value={recipient} onChange={(e) => setRecipient(e.target.value)} disabled={busy}>
          <option value="">Всем</option>
          {recipients.map((person) => <option key={person.id} value={person.id}>{person.display_name}</option>)}
        </select></label>
        <label>Задача<select value={taskId} onChange={(e) => setTaskId(e.target.value)} disabled={busy}>
          <option value="">Без задачи</option>
          {model.tasks.map((task) => <option key={task.id} value={task.id}>{task.title}</option>)}
        </select></label>
      </div>
      {(recipient || taskId) && <p>Сообщение увидит команда. Ссылка на задачу видна только участникам с доступом.</p>}
      <label>Сообщение<textarea value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={2000} rows={3} required disabled={busy} /></label>
      <div className="form-buttons"><button className="button button-primary" disabled={busy || !draft.trim()}>Отправить</button></div>
    </form>}
    {model.event.status === 'archived' && <p>Архивный чат доступен только для чтения.</p>}
  </section>
}
