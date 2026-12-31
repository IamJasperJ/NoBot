import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent, useRef, useState, useSyncExternalStore } from 'react'
import { type AutoSwipe, filtersReply } from '../../shared/auto-swipe.ts'
import { isDraftType, progress as job, type Operation, type Progress, update } from '../../shared/generation.ts'
import { sessionURL } from './accounts/session.ts'
import { type Chat, chatPath, type PanelProps, request } from './api.ts'
import type { Draft, DraftBuffer } from './chat/drafts.ts'
import { type LiveText, liveText } from './chat/stream.ts'
import { generationEvents } from './frontend-events.ts'
import { useT } from './i18n.ts'
import { prepareGeneration } from './macro-view.ts'
import { type Resume, syncRun } from './queries/resume.ts'

type Submission = {
  operation: Operation
  revision: number
  draft?: Draft
  command?: { source?: Draft }
  swipe?: { index: number; settings: AutoSwipe }
}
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
  autoSwipe?: AutoSwipe
  buffer: DraftBuffer
  onSettled: (saved: boolean) => void
  onDraft: (kind: 'impersonate' | 'summarize' | 'quiet', text: string, revision: number) => void
}

export function useRun({ chat, autoSwipe, buffer, onSettled, onDraft, onError }: Options) {
  const cache = useQueryClient()
  const t = useT()
  const chatUrl = chatPath(chat)
  const base = `${chatUrl}/runs`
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
    const task = turn.current
    const cancelled = task?.controller.signal.aborted === true
    lifecycle.current?.seal(result)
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
    const synced = await synchronize(result?.saved ? result : null, sent)
    const next = cache.getQueryData<Resume>(['/resume'])?.chat
    lifecycle.current?.finish(result, cancelled, next?.cursor.id === chatId ? next.cursor.revision : undefined)
    lifecycle.current = undefined
    const active = task && !task.controller.signal.aborted
    task?.controller.abort()
    turn.current = null
    // A recovered job, another tab, a changed branch or a failed refresh must never initiate a paid request.
    const swipe = attempt?.swipe
    const target = result?.swipeTarget
    if (
      synced &&
      active &&
      swipe &&
      autoSwipe?.enabled &&
      swipe.index < Math.min(swipe.settings.limit, autoSwipe.limit) &&
      result?.phase === 'completed' &&
      result.saved &&
      target &&
      next?.cursor.id === chatId &&
      next.cursor.worldId === worldId &&
      next.cursor.revision === target.revision &&
      next.cursor.leaf === target.id &&
      !next.run &&
      filtersReply(result.drafts[0]?.text ?? '', swipe.settings)
    ) {
      await submit(next, { type: 'retry', mode: 'swipe', id: target.id }, result.model, undefined, {
        ...swipe,
        index: swipe.index + 1,
      })
    }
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
    return true
  }
  const finish = useEffectEvent(settle)

  async function start(op: Operation, expectedModel?: string, command?: Submission['command']) {
    if (busy || submitted.current) return
    const swipe = autoSwipe?.enabled && !command ? { index: 0, settings: autoSwipe } : undefined
    return submit(chat, op, expectedModel, command, swipe)
  }

  async function submit(
    current: Chat,
    op: Operation,
    expectedModel?: string,
    command?: Submission['command'],
    swipe?: Submission['swipe'],
  ): Promise<void> {
    const { revision } = current.cursor
    setFailure(undefined)
    submitted.current = {
      operation: op,
      swipe,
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
      const { browser, accepted } = await prepareGeneration(current, op, signal, false, () => {
        lifecycle.current = generationEvents(current, op, false, !!swipe?.index)
      })
      signal.throwIfAborted()
      task.posted = true
      const next = job.parse(await request(base, 'POST', { revision, operation: op, expectedModel, browser }))
      if (next.worldId !== worldId || next.chatId !== chatId) throw new Error(t('任务与会话不匹配。'))
      accepted?.()
      setRun({ stage: 'active', progress: next })
    } catch (error) {
      lifecycle.current ??= generationEvents(current, op, false, !!swipe?.index)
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
    let imageRevision = 0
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
      if (run.imageRevision && run.imageRevision > imageRevision) {
        imageRevision = run.imageRevision
        const queryKey = [`${chatUrl}/generated-images`]
        void cache.cancelQueries({ queryKey }).then(() => cache.invalidateQueries({ queryKey }))
      }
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
  }, [id, base, chatId, worldId, t, cache, chatUrl])
  // The pending operation and reconnect snapshot refer to the same node being replaced; if it was not saved, restore the previous version with the sync state.
  const operation = run?.stage === 'starting' ? run.operation : progress?.operation
  const offset = chat.run?.id === progress?.id ? (chat.run?.completedReplies ?? 0) : 0
  const attempt = failure?.submission
  // Draft identity distinguishes a restored input from a new draft containing the same text.
  const original = useSyncExternalStore(buffer.subscribe, () => !attempt?.draft || attempt.draft === buffer.current())
  const replay = attempt?.revision === revision && original ? attempt.operation : undefined
  return {
    failure,
    autoIndex: submitted.current?.swipe?.index,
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
      turn.current?.controller.abort()
      if (id || run?.stage === 'starting') stop(true)
    },
  }
}
