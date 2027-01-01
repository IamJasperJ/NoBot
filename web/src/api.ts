import { useMutation, useQuery } from '@tanstack/react-query'
import type { DataPermission, PanelPresentation } from '../../shared/plugins.ts'
import type { ThemeInput } from '../../shared/themes.ts'
import type { chatView } from '../../src/server/chats.ts'
import type { bootstrap } from '../../src/server/workspace.ts'
import type { worldView } from '../../src/server/worlds.ts'
import { currentSession } from './accounts/session.ts'
import type { Refresh, Resource } from './queries/resources.ts'

export type Chat = Awaited<ReturnType<typeof chatView>> & { contentRevision?: number; historyEpoch?: number }
// A display projection can depend on model, history depth and macro values.
export const hasDisplayProjection = (chat: Chat) => chat.messages[0]?.displayRevision !== undefined
export const contentRevision = (chat: Chat) => chat.contentRevision ?? chat.cursor.revision
export type World = ReturnType<typeof worldView>
export type Bootstrap = ReturnType<typeof bootstrap>
export type Panel =
  | 'gen'
  | 'format'
  | 'link'
  | 'lore'
  | 'prefs'
  | 'scene'
  | 'plugins'
  | 'persona'
  | 'cast'
  | 'chats'
  | 'regex'
  | 'variables'
  | 'world'
  | 'atlas'
  | 'importChat'
export type PanelSession = {
  id: string
  revision: number
  world: number
  chat?: number
  permissions: DataPermission[]
  key: number | string
  preset?: string
  sidebar?: string
}
export interface PanelProps {
  app: Bootstrap
  colorScheme: ThemeInput['colorScheme']
  world: World
  chat: Chat | null
  busy: boolean
  runningPanels?: readonly PanelSession[]
  stopPanel?: (id: string) => void
  launchPanel?: (
    id: string,
    revision: number,
    permissions: DataPermission[],
    presentation: PanelPresentation,
    sidebar?: string,
  ) => void
  open: (panel: Panel | null) => void
  select: (worldId: number, chatId?: number | null, hit?: { messageId: number; revision: number }) => Promise<void>
  changes: { books: number; regex: number; presets: number; variables: number }
  refresh: Refresh
  notify: (message: string, kind?: 'success' | 'warning') => void
  onError: (e: unknown) => void
}

export class ApiError extends Error {
  readonly status: number
  readonly field?: string
  constructor(status: number, message: string, field?: string) {
    super(message)
    this.status = status
    this.field = field
  }
}
export function chatPath({ cursor }: Chat) {
  return `/worlds/${cursor.worldId}/chats/${cursor.id}`
}
// A fresh document opens the account default. Reloads and cloned tabs never share a live panel grant.
const tab = Array.from(crypto.getRandomValues(new Uint8Array(16)), (b) => b.toString(16).padStart(2, '0')).join('')
interface ReadOptions {
  run?: string
  display?: number | string
  position?: { worldId: number; chat: Chat | null }
}

export async function sendRequest(
  path: string,
  method = 'GET',
  data?: unknown,
  signal?: AbortSignal,
  options?: ReadOptions & { cached?: { stamp: number | string } },
): Promise<Response> {
  const headers = new Headers()
  if (options?.position) {
    headers.set('X-NoBot-World', String(options.position.worldId))
    headers.set('X-NoBot-Chat', String(options.position.chat?.cursor.id ?? 0))
  }
  if (options?.run) headers.set('X-NoBot-Run', options.run)
  if (options?.display !== undefined) headers.set('X-NoBot-Display', String(options.display))
  if (options?.cached) headers.set('If-None-Match', `"${options.cached.stamp}"`)
  const session = currentSession()
  if (session) {
    headers.set('X-NoBot-Session', session.id)
    headers.set('X-NoBot-Tab', tab)
  }
  if (method !== 'GET') headers.set('X-NoBot', '1')
  if (data !== undefined && !(data instanceof Blob)) headers.set('Content-Type', 'application/json')
  const response = await fetch(`/api${path}`, {
    method,
    headers,
    signal,
    body: data instanceof Blob ? data : JSON.stringify(data),
  })
  if (session && response.status === 401 && !path.startsWith('/access')) location.reload()
  if (!response.ok && !(response.status === 304 && options?.cached)) {
    const error = response.headers.get('content-type')?.includes('application/json') ? await response.json() : undefined
    throw new ApiError(
      response.status,
      typeof error?.error === 'string' ? error.error : '',
      typeof error?.field === 'string' ? error.field : undefined,
    )
  }
  return response
}

export async function request<T>(
  path: string,
  method = 'GET',
  data?: unknown,
  signal?: AbortSignal,
  options?: ReadOptions & { cached?: { stamp: number | string; value: T } },
): Promise<T> {
  const response = await sendRequest(path, method, data, signal, options)
  if (response.status === 304 && options?.cached) return options.cached.value
  if (!response.headers.get('content-type')?.includes('application/json')) throw new ApiError(response.status, '')
  return response.json()
}

export function useData<T>(path: string | null, staleTime = 0) {
  return useQuery({
    queryKey: [path],
    enabled: !!path,
    staleTime,
    queryFn: ({ signal }) => request<T>(path!, 'GET', undefined, signal),
  })
}

export function useAction(
  { refresh, notify, onError }: Pick<PanelProps, 'refresh' | 'notify' | 'onError'>,
  ...resources: [Resource, ...Resource[]]
) {
  const { mutate, isPending: pending } = useMutation({
    gcTime: 0,
    mutationFn: (task: () => Promise<void>) => task(),
    onError,
  })
  function run<T>(task: () => Promise<T>, success?: string | ((result: T) => void), changes?: readonly Resource[]) {
    mutate(async () => {
      const result = await task()
      await refresh(changes ?? resources)
      if (typeof success === 'function') success(result)
      else if (success) notify(success)
    })
  }
  return { pending, run }
}
