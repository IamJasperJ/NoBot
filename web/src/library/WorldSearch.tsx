import { useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { ChatMatch } from '../../../src/chats/search.ts'
import { type PanelProps, request } from '../api.ts'
import { useT } from '../i18n.ts'
import { Pagination } from './controls.tsx'

const pageSize = 20

export function WorldSearch({ world, select, onError, disabled }: PanelProps & { disabled: boolean }) {
  const t = useT()
  const id = world.world.id
  const [query, search] = useState<{ q: string; character: string; serial: number }>()
  const [pages, turn] = useState<number[]>([])
  const [opening, open] = useState(false)
  const params = new URLSearchParams({ q: query?.q ?? '', limit: String(pageSize + 1) })
  if (query?.character) params.set('character', query.character)
  if (pages.length) params.set('after', String(pages.at(-1)))
  const { data, isFetching, error } = useQuery({
    queryKey: ['worldSearch', id, query, pages.at(-1)],
    enabled: !!query,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    queryFn: ({ signal }) => request<ChatMatch[]>(`/worlds/${id}/search?${params}`, 'GET', undefined, signal),
  })
  const next = data?.[pageSize] ? data[pageSize - 1] : undefined
  async function visit(item: ChatMatch) {
    if (disabled || opening) return
    open(true)
    try {
      await select(
        id,
        item.id,
        item.messageId === null ? undefined : { messageId: item.messageId, revision: item.revision },
      )
    } catch (e) {
      onError(e)
    } finally {
      open(false)
    }
  }
  return (
    <details>
      <summary className="standout">{t('跨会话全文搜索')}</summary>
      <form
        className="stack"
        onSubmit={(event) => {
          event.preventDefault()
          const form = new FormData(event.currentTarget)
          const q = String(form.get('q')).trim()
          if (!q) return
          search({ q, character: String(form.get('character')), serial: (query?.serial ?? 0) + 1 })
          turn([])
        }}
      >
        <small>{t('搜索本世界的会话标题和当前剧情正文，多个关键词以空格分隔。')}</small>
        <label className="field">
          {t('过滤角色')}
          <select name="character">
            <option value="">{t('全部角色')}</option>
            {world.cast.map((person) => (
              <option value={person.id} key={person.id}>
                {person.name}
              </option>
            ))}
          </select>
        </label>
        <div className="library-bar">
          <input
            type="search"
            name="q"
            aria-label={t('跨会话关键词')}
            maxLength={120}
            required
            onChange={(event) => {
              if (!event.target.value) search(undefined)
            }}
          />
          <button type="submit">{t('全文搜索')}</button>
        </div>
      </form>
      {isFetching && <small role="status">{t('正在搜索…')}</small>}
      {error && <small role="alert">{error.message || t('读取失败，请重试。')}</small>}
      {data && !data.length && <small>{t('没有匹配的记录')}</small>}
      {data && (
        <ul className="library-list">
          {data.slice(0, pageSize).map((item) => (
            <li key={item.id}>
              <button
                type="button"
                className="list-item"
                disabled={disabled || opening}
                onClick={() => void visit(item)}
              >
                <span className="stack chat-summary">
                  <strong>{item.title ?? `${t('会话')} #${item.id}`}</strong>
                  <small>
                    {new Date(item.updatedAt).toLocaleString()} ·{' '}
                    {item.messageId ? `#${item.messageId}` : t('标题命中')}
                  </small>
                  {item.preview && <span>{item.preview}</span>}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
      {(pages.length > 0 || next) && (
        <Pagination
          previous={pages.length ? () => turn(pages.slice(0, -1)) : undefined}
          next={next ? () => turn([...pages, next.id]) : undefined}
        >
          {pages.length + 1}
        </Pagination>
      )}
    </details>
  )
}
