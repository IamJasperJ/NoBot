import type { QueryClient } from '@tanstack/react-query'
import { chatPageSize, type Progress } from '../../../shared/generation.ts'
import type { resumeView } from '../../../src/server/chats.ts'
import { type Chat, request, type World } from '../api.ts'
import { rememberModel } from '../connections/catalog.ts'
import { invalidate } from './resources.ts'

export type Resume = { worldId: number; chat: Chat | null }
type Response = Awaited<ReturnType<typeof resumeView>>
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
  if (!delta) return { worldId, chat }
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
  return { worldId, chat: { ...chat, messages: [...prefix, ...chat.messages].slice(-chatPageSize) } }
}

export async function syncRun(cache: QueryClient, current: Chat, run?: Progress) {
  const base = cache.getQueryData<Resume>(key)
  if (!base?.chat || base.chat.cursor.id !== current.cursor.id) return
  const incremental = run?.saved && run.phase === 'completed'
  await cache.cancelQueries({ queryKey: key, exact: true })
  const response = await request<Response>(
    '/resume',
    'GET',
    undefined,
    undefined,
    incremental ? { run: run.id, display: base.chat.messages.at(-1)?.displayRevision } : undefined,
  )
  let next = mergeTurn(base, response)
  // A later selection or mutation owns the cache. Read a full page only if this chat is still current.
  const latest = cache.getQueryData<Resume>(key)
  if (latest?.chat?.cursor.id !== current.cursor.id) return
  if (!next || latest !== base) {
    next = await request<Resume>('/resume')
    if (cache.getQueryData(key) !== latest) return
  }
  cache.setQueryData(key, next)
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
