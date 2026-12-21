import { useEffect, useState, type FormEvent } from 'react'
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatDate, parseDeadline, taskAmountKinds, type EventWorkspace, type Task } from './events'
import { formatAmount } from './CounterpartyFields'

type Answer = 'approved' | 'returned'
type Decision = { reviewer_id: string; name: string; active: boolean; decision: Answer | null; note: string | null; decided_at: string | null }
type FileRef = { id: string; path: string; filename: string }
type Round = {
  id: string; version: number; due_at: string; created_at: string
  outcome: Answer | 'pending'; stale: boolean; decisions: Decision[]
  snapshot: {
    title: string; description: string | null; result: string | null
    amount: number | null; amount_kind: keyof typeof taskAmountKinds; attachments: FileRef[]
  }
}
const labels = { pending: 'На согласовании', approved: 'Согласовано', returned: 'На доработке' }

export function TaskApprovals({ client, model, task, canWork, refreshTask }: {
  client: SupabaseClient; model: EventWorkspace; task: Task; canWork: boolean; refreshTask: () => void
}) {
  const [rounds, setRounds] = useState<Round[] | null>(null)
  const [version, setVersion] = useState(0)
  const [busy, setBusy] = useState(false)
  const [loadFailed, setLoadFailed] = useState(false)
  const [error, setError] = useState('')
  const [formOpen, setFormOpen] = useState(false)
  const [returning, setReturning] = useState<string | null>(null)
  const [fileLink, setFileLink] = useState<{ path: string; url: string } | null>(null)
  const eventId = model.event.id
  const current = rounds?.[0]
  const mine = current?.decisions.find((r) => r.reviewer_id === model.userId)
  const eligible = model.teammates.filter((p) => p.id !== model.userId)
  const canStart = canWork && task.status !== 'done' && task.status !== 'cancelled'
  const refresh = () => setVersion((v) => v + 1)

  useEffect(() => {
    let previous: AbortController | undefined
    const load = async () => {
      previous?.abort()
      const controller = new AbortController()
      previous = controller
      const signal = controller.signal
      try {
        const { data, error } = await client.rpc('crm_task_approvals', { p_event: eventId, p_task: task.id }).abortSignal(signal)
        if (!signal.aborted) {
          if (error || !Array.isArray(data)) setLoadFailed(true)
          else {
            setRounds(data as Round[])
            setLoadFailed(false)
          }
        }
      } catch {
        if (!signal.aborted) setLoadFailed(true)
      }
    }
    void load()
    const visible = () => { if (document.visibilityState === 'visible') void load() }
    const timer = window.setInterval(visible, 20000)
    window.addEventListener('focus', visible)
    return () => {
      previous?.abort()
      window.clearInterval(timer)
      window.removeEventListener('focus', visible)
    }
  }, [client, eventId, task.id, task.updated_at, version])

  async function write(name: string, values: Record<string, unknown>, done: () => void) {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      const { error: failure } = await client.rpc(name, { p_event: eventId, p_task: task.id, ...values })
      if (failure) {
        setError(['22023', '42501', '40001'].includes(failure.code) ? failure.message : 'Не удалось сохранить согласование.')
        if (failure.code === '40001') refreshTask()
      } else done()
    } catch {
      setError('Не удалось сохранить изменение. Проверьте подключение.')
    } finally {
      refresh()
      setBusy(false)
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    const reviewers = form.getAll('reviewers').map(String)
    if (!reviewers.length) return setError('Выберите хотя бы одного согласующего.')
    let deadline: string
    try { deadline = parseDeadline(String(form.get('deadline') ?? '')) }
    catch { return setError('Укажите корректный срок согласования.') }
    void write('crm_submit_task_approval', {
      p_reviewers: reviewers, p_due_at: deadline, p_task_updated_at: task.updated_at, p_previous: current?.id ?? null,
    }, () => setFormOpen(false))
  }

  function decide(answer: Answer, note: string | null = null) {
    if (!current) return
    if (answer === 'returned' && !note?.trim()) return setError('Напишите, что нужно доработать.')
    void write('crm_decide_task_approval', {
      p_round: current.id, p_decision: answer, p_note: note,
    }, () => setReturning(null))
  }

  async function attachment(file: FileRef) {
    setError('')
    try {
      const { data, error } = await client.storage.from('crm-task-files').createSignedUrl(file.path, 300, { download: file.filename })
      if (error || !data) throw error
      setFileLink({ path: file.path, url: data.signedUrl })
    } catch { setError('Не удалось подготовить ссылку на вложение.') }
  }

  function details(r: Round) {
    const approved = r.decisions.filter((entry) => entry.decision === 'approved').length
    const waiting = r.decisions.filter((entry) => entry.decision === null)
    return <>
      <p><strong>{r.stale ? `Архив · ${labels[r.outcome]}` : labels[r.outcome]}</strong>
        {' · '}{approved} из {r.decisions.length} согласовали</p>
      {r.stale && current?.id === r.id && <p>Версия больше не актуальна. Требуется новое согласование.</p>}
      {!r.stale && r.outcome === 'pending' && waiting.length > 0 && <p>Ждём: {waiting.map((entry) => entry.name).join(', ')}</p>}
      <p>Срок: <time dateTime={r.due_at}>{formatDate(r.due_at)}</time>
        {!r.stale && r.outcome === 'pending' && Date.parse(r.due_at) < Date.now() && ' · Просрочено'}</p>
      <ul className="task-detail-list">{r.decisions.map((d) => <li key={d.reviewer_id}>
        <strong>{d.name}</strong> · {d.decision === 'approved' ? 'Согласовано' :
          d.decision === 'returned' ? 'Возвращено' : d.active ? 'Нет ответа' : 'Участник недоступен'}
        {d.decided_at && <> · <time dateTime={d.decided_at}>{formatDate(d.decided_at)}</time></>}
        {d.note && <p className="preserve-lines">{d.note}</p>}
      </li>)}</ul>
      <details>
        <summary>Что отправили на согласование</summary>
        <p><strong>{r.snapshot.title}</strong></p>
        {r.snapshot.amount !== null && <p>{taskAmountKinds[r.snapshot.amount_kind]}: {formatAmount(r.snapshot.amount)}</p>}
        {r.snapshot.description && <p className="preserve-lines">{r.snapshot.description}</p>}
        {r.snapshot.result && <p className="preserve-lines">{r.snapshot.result}</p>}
        {r.snapshot.attachments.length > 0 && <ul className="task-detail-list">{r.snapshot.attachments.map((file) =>
          <li key={file.id}>{fileLink?.path === file.path ? <a href={fileLink.url} rel="noreferrer">Скачать {file.filename}</a> :
            <button className="button" type="button" onClick={() => { void attachment(file) }}>Подготовить {file.filename}</button>}</li>)}</ul>}
      </details>
    </>
  }

  return <section aria-label="Согласование">
    <div className="section-heading"><h3>Согласование</h3>
      <button className="button" type="button" disabled={busy} onClick={() => { refresh(); refreshTask() }}>Обновить</button>
    </div>
    {error && <p className="message error" role="alert">{error}</p>}
    {loadFailed && <p className="message error" role="alert">Не удалось загрузить согласование.</p>}
    {!rounds && !loadFailed && <p role="status">Загружаем согласование…</p>}
    {rounds && !loadFailed && <>
      {!current && <p>Эту задачу пока не отправляли на согласование.</p>}
      {current && <>
        <h4>Версия {current.version}</h4>
        {details(current)}
        {!current.stale && current.outcome === 'pending' && mine && !mine.decision && <div key={current.id}>
          {returning !== current.id ? <div className="form-buttons">
            <button type="button" className="button button-primary" disabled={busy} onClick={() => decide('approved')}>Согласовать</button>
            <button type="button" className="button" disabled={busy} onClick={() => setReturning(current.id)}>Вернуть на доработку</button>
          </div> : <form className="form" onSubmit={(e) => {
            e.preventDefault()
            decide('returned', String(new FormData(e.currentTarget).get('note') ?? ''))
          }}>
            <label>Что нужно доработать<textarea name="note" required maxLength={2000} /></label>
            <div className="form-buttons">
              <button className="button button-primary" disabled={busy}>Вернуть задачу</button>
              <button className="button" type="button" disabled={busy} onClick={() => setReturning(null)}>Отмена</button>
            </div>
          </form>}
        </div>}
      </>}
      {canStart && eligible.length > 0 && (!formOpen ?
        <button className="button" type="button" disabled={busy} onClick={() => setFormOpen(true)}>
          {current ? 'Начать новое согласование' : 'Отправить на согласование'}
        </button> :
        <form className="form" onSubmit={submit} key={current?.id ?? 'first'}>
          {current && <p>Решения предыдущей версии останутся в истории, но не перейдут в новую.</p>}
          <fieldset>
            <legend>Кто согласует</legend>
            <p>Выбранные участники увидят карточку и её вложения. Нужно согласие каждого.</p>
            <ul className="task-detail-list">{eligible.map((p) => <li key={p.id}>
              <label><input type="checkbox" name="reviewers" value={p.id}
                defaultChecked={current?.decisions.some((d) => d.reviewer_id === p.id)} />{' '}{p.display_name}</label>
            </li>)}</ul>
          </fieldset>
          <label>Срок согласования по Владивостоку<input type="datetime-local" name="deadline" required /></label>
          <div className="form-buttons">
            <button className="button button-primary" disabled={busy}>Отправить на согласование</button>
            <button className="button" type="button" disabled={busy} onClick={() => setFormOpen(false)}>Отмена</button>
          </div>
        </form>)}
      {canStart && eligible.length === 0 && <p>Для согласования нужен другой активный участник мероприятия.</p>}
      {rounds.length > 1 && <details>
        <summary>История согласования ({rounds.length - 1})</summary>
        {rounds.slice(1).map((r) => <section key={r.id}><h4>Версия {r.version}</h4>{details(r)}</section>)}
      </details>}
    </>}
  </section>
}
