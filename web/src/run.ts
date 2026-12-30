import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react'
import { isDraftType, progress as job, type Operation, type Progress, update } from '../../shared/generation.ts'
import { sessionURL } from './accounts/session.ts'
import { type Chat, chatPath, type PanelProps, request } from './api.ts'
import type { Draft, DraftBuffer } from './chat/drafts.ts'
import { type LiveText, liveText } from './chat/stream.ts'
import { generationEvents } from './frontend-events.ts'
import { useT } from './i18n.ts'
import { prepareGeneration } from './macro-view.ts'
import { type Resume, syncRun } from './queries/resume.ts'

type Submission = { operation: Operation; revision: number; draft?: Draft; command?: { source?: Draft } }
export type RunFailure = Pick<Progress, 'id' | 'model' | 'operation' | 'error' | 'diagnostic' | 'completedReplies'> & {
  submission?: Submission
}

type Run =
  | { stage: 'starting'; operation: Operation }
  | { stage: 'active'; progress: Progress; stream?: LiveText }
  | { stage: 'syncing'; progress: Progress | null }
  | { stage: 'unsynced'; progress: Progress | null; error: string }

interface Options extends Pick<PanelProps, 'onError'> {
  chat: Chat
  buffer: DraftBuffer
  onSettled: (saved: boolean) => void
  onDraft: (kind: 'impersonate' | 'summarize' | 'quiet', text: string, revision: number) => void
}

export function useRun({ chat, buffer, onSettled, onDraft, onError }: Options) {
  const cache = useQueryClient()
  const t = useT()
  const base = `${chatPath(chat)}/runs`
  const { worldId, id: chatId, revision } = chat.cursor
  const [run, setRun] = useState<Run | null>(() => (chat.run ? { stage: 'active', progress: chat.run } : null))
  const progress = run && run.stage !== 'starting' ? run.progress : null
  const [stopping, stop] = useState(false)
  const [reconnecting, reconnect] = useState(false)
  const submitted = useRef<Submission | null>(null)
  const lifecycle = useRef<ReturnType<typeof generationEvents>>(undefined)
  const turn = useRef<{ controller: AbortController; posted: boolean } | null>(null)
  useEffect(
    () => () => {
      turn.current?.controller.abort()
      lifecycle.current?.dispose()
    },
    [],
  )
  const [failure, setFailure] = useState<RunFailure>()
  const finished = useRef<string | undefined>(undefined)
  const id = run?.stage === 'active' ? run.progress.id : undefined
  const busy = run !== null

  useEffect(() => {
    if (!busy && chat.run && finished.current !== chat.run.id) {
      setFailure(undefined)
      setRun({ stage: 'active', progress: chat.run })
    }
  }, [chat.run, busy])

  async function settle(result?: Progress, error?: unknown, sent = true) {
    const cancelled = turn.current?.controller.signal.aborted === true
    lifecycle.current?.seal(result)
    turn.current?.controller.abort()
    turn.current = null
    const attempt = submitted.current
    const op = attempt?.operation
    finished.current = result?.id ?? id
    stop(false)
    reconnect(false)
    if (error) onError(error)
    if (result?.phase === 'failed') {
      const { id, model, operation, error, diagnostic, completedReplies, saved } = result
      // Never replay partially committed sequences, recovered jobs or private draft operations.
      const replay =
        !saved &&
        !attempt?.command &&
        (op?.type === 'ask' || op?.type === 'follow' || op?.type === 'retry' || op?.type === 'continue')
      setFailure({
        id,
        model,
        operation,
        error,
        diagnostic,
        completedReplies,
        submission: replay && attempt ? attempt : undefined,
      })
    }
    if (result?.phase === 'completed') {
      const kind = result.operation.type
      if (isDraftType(kind)) onDraft(kind, result.drafts.at(-1)?.text ?? '', attempt?.revision ?? revision)
      if (attempt?.command?.source) buffer.clear(attempt.command.source)
    }
    if (op?.type === 'ask' && !result?.saved) onSettled(false)
    await synchronize(result?.saved ? result : null, sent)
    const cursor = cache.getQueryData<Resume>(['/resume'])?.chat?.cursor
    lifecycle.current?.finish(result, cancelled, cursor?.id === chatId ? cursor.revision : undefined)
    lifecycle.current = undefined
  }

  // A completed turn is durable. Reading it again must never start another model request.
  async function synchronize(saved: Progress | null, sent = true) {
    setRun({ stage: 'syncing', progress: saved })
    if (sent) {
      try {
        await syncRun(cache, chat, saved ?? undefined)
      } catch (error) {
        const message = error instanceof Error && error.message ? error.message : t('无法连接到 NoBot。')
        setRun({ stage: 'unsynced', progress: saved, error: message })
        return
      }
    }
    if (saved && submitted.current?.operation?.type === 'ask') onSettled(true)
    submitted.current = null
    setRun(null)
  }
  const finish = useEffectEvent(settle)

  async function start(op: Operation, expectedModel?: string, command?: Submission['command']) {
    if (busy || submitted.current) return
    setFailure(undefined)
    submitted.current = {
      operation: op,
      revision,
      command,
      draft: op.type === 'ask' && !command ? buffer.current() : undefined,
    }
    setRun({ stage: 'starting', operation: op })
    const task = { controller: new AbortController(), posted: false }
    turn.current = task
    const { signal } = task.controller
    try {
      // A failed browser projection cannot have started a run. Restore the draft without fetching history.
      const { browser, accepted } = await prepareGeneration(chat, op, signal, false, () => {
        lifecycle.current = generationEvents(chat, op, false)
      })
      signal.throwIfAborted()
      task.posted = true
      const next = job.parse(await request(base, 'POST', { revision, operation: op, expectedModel, browser }))
      if (next.worldId !== worldId || next.chatId !== chatId) throw new Error(t('任务与会话不匹配。'))
      accepted?.()
      setRun({ stage: 'active', progress: next })
    } catch (error) {
      lifecycle.current ??= generationEvents(chat, op, false)
      await settle(undefined, signal.aborted ? undefined : error, task.posted)
    }
  }
  const failed = useEffectEvent((error: unknown) => {
    stop(false)
    onError(error)
  })
  useEffect(() => {
    if (!stopping || !id) return
    void request(`${base}/${id}`, 'DELETE').catch(failed)
  }, [base, id, stopping])

  useEffect(() => {
    if (!id) return
    if (progress) lifecycle.current ??= generationEvents(chat, progress.operation, true)
    const path = `${base}/${id}`
    const controller = new AbortController()
    const { signal } = controller
    let source: EventSource
    let stream: LiveText | undefined
    let frame = 0,
      delta = '',
      retry = 0
    function close() {
      controller.abort()
      source.close()
      cancelAnimationFrame(frame)
      clearTimeout(retry)
    }
    function end(run?: Progress, error?: unknown) {
      if (signal.aborted) return
      close()
      void finish(run, error)
    }
    function accept(run: Progress) {
      if (run.id !== id || run.chatId !== chatId || run.worldId !== worldId)
        return end(undefined, new Error(t('任务与会话不匹配。')))
      if (run.phase !== 'writing') return end(run)
      lifecycle.current?.snapshot(run)
      // The new snapshot already includes previous deltas; the server remains the source of truth for tool round trips and stream recovery.
      delta = ''
      reconnect(false)
      stream = liveText(run.drafts.at(-1)?.text)
      setRun({ stage: 'active', progress: run, stream })
    }
    function draw() {
      frame = 0
      if (delta) stream?.append(delta)
      delta = ''
    }
    function connect() {
      source = new EventSource(sessionURL(`/api${path}/events`))
      source.onmessage = (event) => {
        if (signal.aborted || event.data === 'null') return
        try {
          const part = update.parse(JSON.parse(event.data))
          if (part.type === 'snapshot') return accept(part.value)
          lifecycle.current?.append(part.value)
          delta += part.value
          if (!frame) frame = requestAnimationFrame(draw)
        } catch {
          end(undefined, new Error(t('无法读取生成进度。')))
        }
      }
      source.onerror = async () => {
        if (signal.aborted) return
        reconnect(true)
        if (source.readyState !== EventSource.CLOSED) return
        try {
          const snapshot = await request(path, 'GET', undefined, signal)
          if (signal.aborted) return
          accept(job.parse(snapshot))
          if (!signal.aborted) retry = window.setTimeout(connect, 3000)
        } catch (e) {
          end(undefined, e)
        }
      }
    }
    connect()
    return close
  }, [id, base, chatId, worldId, t])
  // The pending operation and reconnect snapshot refer to the same node being replaced; if it was not saved, restore the previous version with the sync state.
  const operation = run?.stage === 'starting' ? run.operation : progress?.operation
  const offset = chat.run?.id === progress?.id ? (chat.run?.completedReplies ?? 0) : 0
  const attempt = failure?.submission
  // Draft identity distinguishes a restored input from a new draft containing the same text.
  const original = useSyncExternalStore(buffer.subscribe, () => !attempt?.draft || attempt.draft === buffer.current())
  const replay = attempt?.revision === revision && original ? attempt.operation : undefined
  return {
    failure,
    dismissFailure: () => setFailure(undefined),
    replay,
    stream: run?.stage === 'active' ? run.stream : undefined,
    retryId: operation?.type === 'retry' ? operation.id : undefined,
    progress: offset && progress ? { ...progress, drafts: progress.drafts.slice(offset) } : progress,
    busy,
    syncing: run?.stage === 'syncing',
    unsynced: run?.stage === 'unsynced' ? { error: run.error, resume: () => synchronize(run.progress) } : undefined,
    stopping,
    reconnecting,
    start,
    draftOnly: !!operation && isDraftType(operation.type),
    stop: () => {
      // A submitted run must return its ID so the server can cancel the right job.
      if (turn.current && !turn.current.posted) turn.current.controller.abort()
      if (id || run?.stage === 'starting') stop(true)
    },
  }
}
