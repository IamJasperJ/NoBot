import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useEffectEvent } from 'react'
import { chatPageSize, type Progress } from '../../../shared/generation.ts'
import type { resumeView } from '../../../src/server/chats.ts'
import { type Chat, request, type World } from '../api.ts'
import { rememberModel } from '../connections/catalog.ts'
import { invalidate } from './resources.ts'

export type Resume = { worldId: number; chat: Chat | null; stamp?: string }
type Response = Resume & { delta?: Awaited<ReturnType<typeof resumeView>>['delta'] }
const key = ['/resume']

// Load the destination before publishing the selection. The shell must not unmount
// between the new chat snapshot and its world's metadata.
export async function loadDestination(cache: QueryClient, id: number) {
  const path = `/worlds/${id}`
  await cache.fetchQuery({
    queryKey: [path],
    staleTime: 0,
    queryFn: ({ signal }) => request<World>(path, 'GET', undefined, signal),
  })
}

// A receipt belongs to exactly one previous revision. Never append across a swipe, another tab's edit or a selection change.
export function mergeTurn(base: Resume, response: Response): Resume | undefined {
  const { worldId, chat, delta } = response
  if (!delta) return { worldId, chat, stamp: response.stamp }
  const prior = base.chat
  if (
    !prior ||
    !chat ||
    base.worldId !== worldId ||
    chat.cursor.id !== prior.cursor.id ||
    prior.cursor.revision !== delta.revision ||
    prior.cursor.leaf !== delta.leaf ||
    chat.messages.length !== delta.count + (delta.refreshed ?? 0) ||
    prior.messages.at(-1)?.displayRevision !== chat.messages.at(-1)?.displayRevision
  )
    return
  const kept = prior.messages.length - Number(delta.replace) - (delta.refreshed ?? 0)
  if (kept < 0) return
  const prefix = prior.messages.slice(0, kept)
  let parent = prefix.at(-1)?.id ?? null
  for (const item of chat.messages) {
    if (item.parentId !== parent) return
    parent = item.id
  }
  if (parent !== chat.cursor.leaf) return
  return {
    worldId,
    stamp: response.stamp,
    chat: { ...chat, messages: [...prefix, ...chat.messages].slice(-chatPageSize) },
  }
}

// Keep older pages on local actions. A remote refresh replaces the page and invalidates
// outstanding pagination so a late read cannot put a stale message back in the editor.
function withHistory(base: Resume | undefined, next: Resume, remote = false): Resume {
  if (!next.chat || base?.chat?.cursor.id !== next.chat.cursor.id) return next
  const historyEpoch = (base.chat.historyEpoch ?? 0) + Number(remote)
  return { ...next, chat: { ...next.chat, historyEpoch } }
}

export function useResume() {
  const cache = useQueryClient()
  return useQuery({
    queryKey: key,
    queryFn: async ({ signal }) => {
      const base = cache.getQueryData<Resume>(key)
      return withHistory(base, await request<Resume>('/resume', 'GET', undefined, signal, { position: base }))
    },
  })
}

// A foreground check never replaces a newer selection, in-progress edit or stream refresh.
export function useTabSync(busy: boolean, onError: (error: unknown) => void) {
  const cache = useQueryClient()
  const check = useEffectEvent(async (signal: AbortSignal) => {
    const base = cache.getQueryData<Resume>(key)
    if (busy || !base || cache.isFetching({ queryKey: key })) return
    const next = await request<Resume>('/resume', 'GET', undefined, signal, {
      position: base,
      cached: base.stamp ? { stamp: base.stamp, value: base } : undefined,
    })
    if (signal.aborted || cache.getQueryData(key) !== base || cache.isFetching({ queryKey: key }) || next === base)
      return
    if (next.worldId !== base.worldId) await loadDestination(cache, next.worldId)
    if (signal.aborted || cache.getQueryData(key) !== base) return
    cache.setQueryData(key, withHistory(base, next, true))
    await invalidate(cache, [
      'app',
      'world',
      'history',
      'messages',
      'roster',
      'presets',
      'books',
      'regex',
      'variables',
      'plugins',
    ])
  })
  const fail = useEffectEvent(onError)
  useEffect(() => {
    let pending: AbortController | undefined
    function changed() {
      pending?.abort()
      if (document.hidden) return
      const attempt = new AbortController()
      pending = attempt
      void check(attempt.signal).catch((error) => {
        if (!attempt.signal.aborted) fail(error)
      })
    }
    document.addEventListener('visibilitychange', changed)
    return () => {
      pending?.abort()
      document.removeEventListener('visibilitychange', changed)
    }
  }, [])
}

export async function syncRun(cache: QueryClient, current: Chat, run?: Progress) {
  const base = cache.getQueryData<Resume>(key)
  if (!base?.chat || base.chat.cursor.id !== current.cursor.id) return
  const incremental = run?.saved && run.phase === 'completed'
  await cache.cancelQueries({ queryKey: key, exact: true })
  const response = await request<Response>('/resume', 'GET', undefined, undefined, {
    position: base,
    ...(incremental && {
      run: run.id,
      display: base.chat.messages.at(-1)?.displayRevision,
      cached: base.stamp ? { stamp: base.stamp, value: base } : undefined,
    }),
  })
  let next = mergeTurn(base, response)
  // A later selection or mutation owns the cache. Read a full page only if this chat is still current.
  const latest = cache.getQueryData<Resume>(key)
  if (latest?.chat?.cursor.id !== current.cursor.id) return
  if (!next || latest !== base) {
    next = await request<Resume>('/resume', 'GET', undefined, undefined, { position: base })
    if (cache.getQueryData(key) !== latest) return
  }
  cache.setQueryData(key, withHistory(base, next, Boolean(incremental && !response.delta)))
  if (run?.saved) rememberModel(cache, run.model)
  if (next.chat?.cursor.id !== current.cursor.id || next.worldId !== base.worldId)
    await invalidate(cache, ['app', 'world', 'history'])
  else if (run?.saved)
    await invalidate(
      cache,
      run.operation.type === 'retry' || run.operation.type === 'continue' ? ['messages', 'history'] : ['history'],
      current.cursor.worldId,
    )
}
