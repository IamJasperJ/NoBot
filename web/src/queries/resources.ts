import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query'
import { useCallback, useState } from 'react'
import { request } from '../api.ts'

// A mutation names the resources it changes. Inactive versioned bodies remain reusable until their header changes.
const resources = {
  tasks: (p: string) => p === '/activity',
  media: (p: string) => p.endsWith('/generated-images'),
  app: (p: string) => p === '/bootstrap',
  chat: (p: string) => p === '/resume',
  world: (p: string) => /^\/worlds(?:\/\d+)?$/.test(p),
  history: (p: string) => /\/(chats|search|chat-versions)$/.test(p),
  messages: (p: string) => /\/messages\//.test(p),
  roster: (p: string) =>
    p.startsWith('/characters') || p.endsWith('/opening') || /\/(cast|members|groups)(\/|$)/.test(p),
  connections: (p: string) => p.startsWith('/providers') || p === '/admin/models',
  presets: (p: string) => p === '/prompt-presets',
  books: (p: string) => /\/(books|lore)(\/|$)/.test(p),
  variables: (p: string) => /\/variables(\/|$)/.test(p),
  regex: (p: string) => /\/regex(\/|$)/.test(p),
  plugins: (p: string) => p.startsWith('/plugins'),
  accounts: (p: string) => p.startsWith('/admin/accounts') || p.startsWith('/admin/invitations'),
  themes: (p: string) => p.startsWith('/themes'),
}
export type Resource = keyof typeof resources
export type Refresh = (targets?: readonly Resource[]) => Promise<void>
export const selection = ['app', 'chat', 'world', 'history'] as const
export const people = [...selection, 'roster', 'books', 'regex'] as const

export function invalidate(cache: QueryClient, targets?: readonly Resource[], historyWorld?: number) {
  if (targets && !targets.length) return Promise.resolve()
  return cache.invalidateQueries({
    predicate: ({ queryKey: [key], meta }) => {
      if (typeof key !== 'string' || !key.startsWith('/')) return false
      if (!targets) return true
      if (meta?.versioned) return false
      if (historyWorld !== undefined && meta?.historyWorld !== undefined && meta.historyWorld !== historyWorld)
        return false
      const path = key.split('?')[0]!
      return targets.some((resource) => resources[resource](path))
    },
  })
}

// Open plugin panels also depend on books and rules that can change without advancing the chat.
export function useRefresh() {
  const cache = useQueryClient()
  const [changes, setChanges] = useState({ books: 0, regex: 0, presets: 0, variables: 0 })
  const refresh = useCallback<Refresh>(
    async (targets) => {
      await invalidate(cache, targets)
      const books = !targets || targets.includes('books')
      const regex = !targets || targets.includes('regex')
      const presets = !targets || targets.includes('presets')
      const variables = !targets || targets.includes('variables')
      if (books || regex || presets || variables)
        setChanges((current) => ({
          books: current.books + Number(books),
          regex: current.regex + Number(regex),
          presets: current.presets + Number(presets),
          variables: current.variables + Number(variables),
        }))
    },
    [cache],
  )
  return { refresh, changes }
}

export function useVersioned<T>(path: string | null, version: string | number | undefined) {
  return useQuery<T>({
    queryKey: [path, version],
    enabled: !!path && version !== undefined,
    meta: { versioned: true },
    staleTime: Infinity,
    gcTime: 120_000,
    queryFn: ({ signal }) => request<T>(path!, 'GET', undefined, signal),
  })
}
