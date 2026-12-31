import { useQuery } from '@tanstack/react-query'
import type { PlayStore } from '../../../src/play/store.ts'
import { type Chat, chatPath, request } from '../api.ts'

// A branch change or a document edit can change eligibility without changing the summary text.
export function useStorySummary(chat: Chat, revision: number, enabled = true) {
  const url = `${chatPath(chat)}/summary?revision=${revision}`
  return useQuery({
    queryKey: [url],
    enabled,
    queryFn: ({ signal }) => request<ReturnType<PlayStore['summary']>>(url, 'GET', undefined, signal),
  })
}
