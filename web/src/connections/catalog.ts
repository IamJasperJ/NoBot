import { type QueryClient, useIsMutating, useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import type { PublishedModel } from '../../../shared/accounts.ts'
import { type Endpoint, type ModelPreference, recentModelLimit } from '../../../shared/endpoints.ts'
import { type Chat, chatPath, contentRevision, hasDisplayProjection, request, useData } from '../api.ts'
import { invalidate } from '../queries/resources.ts'
import type { Resume } from '../queries/resume.ts'
import type { Provider } from './Credentials.tsx'

export type Catalog = {
  providers: Provider[]
  endpoints: Endpoint[]
  shared: PublishedModel[]
  library: ModelPreference[]
  restricted: boolean
  defaultModel: string
  pending: string | null
}

const path = '/providers'
const key = [path]

export function useCatalog() {
  return useData<Catalog>(path, 30_000)
}

export function split(model: string) {
  const i = model.indexOf('/')
  return { id: model.slice(0, i), name: model.slice(i + 1) }
}

export function available(catalog: Catalog, model: string) {
  const { id, name } = split(model)
  if (id === 'shared') return catalog.shared.some((p) => p.id === name)
  return catalog.endpoints.some((p) => p.id === id) || catalog.providers.some((p) => p.id === id && p.configured)
}

export function describe(catalog: Catalog | undefined, model: string, unavailable: string) {
  const { id, name } = split(model)
  if (id === 'shared') return catalog?.shared.find((p) => p.id === name)?.name ?? unavailable
  const endpoint = catalog?.endpoints.find((p) => p.id === id)
  if (endpoint) return `${endpoint.name} · ${name}`
  return id.startsWith('endpoint-') ? `${unavailable} · ${name}` : model
}

// Discovery is shared with the connection editor. Never probe other connections in the background.
export function useDiscovery(catalog: Catalog, id: string, enabled = true) {
  const provider = catalog.providers.find((p) => p.id === id)
  const endpoint = catalog.endpoints.find((p) => p.id === id)
  return useQuery({
    queryKey: ['models', id, endpoint?.revision, provider?.source, provider?.endpoint],
    enabled: enabled && (!!endpoint || (id === 'compatible' && !!provider?.configured)),
    retry: false,
    queryFn: ({ signal }) => request<string[]>(`/providers/${id}/models`, 'POST', undefined, signal),
    staleTime: 300000,
  })
}

export function rememberModel(cache: QueryClient, model: string) {
  cache.setQueryData<Catalog>(key, (prev) => {
    if (!prev || (prev.library[0]?.model === model && prev.library[0].recent)) return prev
    const saved = prev.library.find((p) => p.model === model)
    const first = { model, alias: saved?.alias ?? '', favorite: !!saved?.favorite, recent: true }
    let count = 1
    const others = prev.library
      .filter((p) => p.model !== model)
      .map((p) => (p.recent && ++count > recentModelLimit ? { ...p, recent: false } : p))
    return { ...prev, library: [first, ...others.filter((p) => p.recent || p.favorite || p.alias)] }
  })
}

export function useLibrary(onError: (error: unknown) => void) {
  const cache = useQueryClient()
  return useMutation({
    mutationFn: (change: { model: string; alias?: string; favorite?: boolean }) =>
      request<ModelPreference[]>('/model-library', 'PATCH', change),
    onSuccess: (library) => {
      cache.setQueryData<Catalog>(key, (prev) => prev && { ...prev, library })
    },
    onError,
  })
}

const bindingKey = ['chat-model']
export function useBindingPending() {
  return useIsMutating({ mutationKey: bindingKey }) > 0
}
export function useModelBinding(chat: Chat | null, onError: (error: unknown) => void) {
  const cache = useQueryClient()
  return useMutation({
    mutationKey: bindingKey,
    onError,
    mutationFn: async (model: string | null) => {
      if (!chat) return
      const { revision, id, worldId, leaf } = chat.cursor
      const cursor = await request<Chat['cursor']>(chatPath(chat), 'PATCH', { revision, options: { model } })
      if (model) rememberModel(cache, model)
      // Only a successful, model-only update on the exact base can retain the rendered page.
      const resume = ['/resume']
      const previous = cache.getQueryData<Resume>(resume)
      const base = previous?.chat
      if (
        base?.cursor.id !== id ||
        base.cursor.revision !== revision ||
        hasDisplayProjection(base) ||
        cursor.revision !== revision + 1 ||
        cursor.leaf !== leaf ||
        cursor.worldId !== worldId ||
        cursor.id !== id ||
        cache.isFetching({ queryKey: resume })
      ) {
        await invalidate(cache, ['chat'])
        return
      }
      cache.setQueryData<Resume>(resume, {
        worldId,
        chat: { ...base, cursor, contentRevision: contentRevision(base), options: { ...base.options, model } },
      })
    },
  })
}
