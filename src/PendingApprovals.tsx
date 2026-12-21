import { useEffect, useState } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { Link } from 'react-router-dom'
import { formatDate, pages } from './events'

type PendingApproval = {
  round_id: string; event_id: string; task_id: string; task_title: string; due_at: string
}
type LoadState = { rows: PendingApproval[]; error: boolean }

export function PendingApprovals({ client, userId, eventId }: { client: SupabaseClient; userId: string; eventId: string }) {
  const [state, setState] = useState<LoadState | null>(null)
  const [refresh, setRefresh] = useState(0)
  const [limit, setLimit] = useState(20)

  useEffect(() => {
    let active: AbortController | undefined
    const load = async () => {
      active?.abort()
      const controller = new AbortController()
      const signal = controller.signal
      active = controller
      try {
        const rows = await pages<PendingApproval>(async (from, to) => {
          const { data, error } = await client.rpc('crm_my_pending_task_approvals')
            .eq('event_id', eventId).order('due_at').order('round_id').range(from, to).abortSignal(signal)
          return { data: Array.isArray(data) ? data as PendingApproval[] : null, error }
        })
        if (!signal.aborted) setState({ rows, error: false })
      } catch {
        if (!signal.aborted) setState({ rows: [], error: true })
      }
    }
    void load()
    const visible = () => { if (document.visibilityState === 'visible') void load() }
    const tick = window.setInterval(visible, 45000)
    document.addEventListener('visibilitychange', visible)
    return () => {
      active?.abort()
      window.clearInterval(tick)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [client, userId, eventId, refresh])

  const now = Date.now()
  return <section aria-labelledby="pending-approvals-heading">
    <h2 id="pending-approvals-heading">Ждут моего согласования{state && !state.error ? ` · ${state.rows.length}` : ''}</h2>
    {!state ? <p role="status">Загружаем согласования…</p> : state.error ?
      <p role="alert" className="message error">Не удалось загрузить согласования.{' '}
        <button className="button" type="button" onClick={() => {
          setState(null)
          setRefresh((n) => n + 1)
        }}>Повторить</button></p> : state.rows.length === 0 ?
        <p className="message">В этом мероприятии нет задач, которые ждут вашего решения.</p> :
        <>
          <ul className="card-grid">{state.rows.slice(0, limit).map((row) => {
            const overdue = Date.parse(row.due_at) < now
            return <li className="panel" key={row.round_id}>
              <Link className="card-title" to={`/events/${row.event_id}/tasks/${row.task_id}`}>{row.task_title}</Link>
              <p>{overdue ? 'Просрочено' : 'Срок согласования'} · <time dateTime={row.due_at}>{formatDate(row.due_at)}</time></p>
            </li>
          })}</ul>
          {state.rows.length > limit &&
            <button className="button" type="button" onClick={() => setLimit((n) => n + 20)}>Показать ещё</button>}
        </>}
  </section>
}
