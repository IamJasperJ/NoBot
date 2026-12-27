import {
  faChevronDown,
  faChevronRight,
  faClockRotateLeft,
  faFolderPlus,
  faGear,
  faMagnifyingGlass,
  faMap,
  faPlus,
  faThumbtack,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { useInfiniteQuery } from '@tanstack/react-query'
import { lazy, useContext, useEffect, useState } from 'react'
import type { ChatMatch } from '../../../src/chats/search.ts'
import type { ChatSummary } from '../../../src/chats/timeline.ts'
import { AsyncSection } from '../AsyncSection.tsx'
import { currentSession } from '../accounts/session.ts'
import { type PanelProps, request } from '../api.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { Language, useT } from '../i18n.ts'
import { Face } from './face.tsx'

const WorldForm = lazy(async () => ({ default: (await import('../world/WorldSettings.tsx')).WorldForm }))

type Select = PanelProps['select']
const size = 18

function when(at: number, locale: string, t: ReturnType<typeof useT>) {
  const date = new Date(at)
  const today = new Date()
  const yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1)
  if (date.toDateString() === today.toDateString())
    return date.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  if (date.toDateString() === yesterday.toDateString()) return t('昨天')
  return date.toLocaleDateString(locale, {
    month: 'numeric',
    day: 'numeric',
    year: date.getFullYear() !== today.getFullYear() ? '2-digit' : undefined,
  })
}

export function Sessions({
  id,
  query,
  current,
  locked,
  select,
  limit,
}: {
  id: number
  query?: string
  current?: number
  locked: boolean
  select: Select
  limit?: number
}) {
  const t = useT()
  const locale = useContext(Language)
  const path = `/worlds/${id}/${query ? 'search' : 'chats'}`
  const list = useInfiniteQuery({
    queryKey: [path, 'navigator', query],
    meta: { historyWorld: id },
    initialPageParam: 0,
    queryFn: async ({ signal, pageParam }) => {
      const params = new URLSearchParams({ limit: String(size + 1) })
      if (query) params.set('q', query)
      if (pageParam) params.set('after', String(pageParam))
      const entries = await request<(ChatSummary | ChatMatch)[]>(`${path}?${params}`, 'GET', undefined, signal)
      return { items: entries.slice(0, size), next: entries.length > size ? entries[size - 1]?.id : undefined }
    },
    getNextPageParam: (page) => page.next,
    staleTime: 30_000,
    gcTime: query ? 0 : 120_000,
  })
  const items = list.data?.pages.flatMap((page) => page.items).slice(0, limit)
  return (
    <div className="project-chats">
      {list.isPending && <small role="status">{t(query ? '正在搜索…' : '加载中…')}</small>}
      {list.error && (
        <div role="alert">
          <small>{list.error.message || t('读取失败，请重试。')}</small>
          <button type="button" onClick={() => void list.refetch()}>
            {t('重新加载')}
          </button>
        </div>
      )}
      {items?.length === 0 && <small>{t(query ? '没有匹配的记录' : limit ? '无最近聊天' : '还没有会话')}</small>}
      {items?.map((item) => {
        const chat = 'actors' in item ? item : undefined
        const title = item.title || `${t('会话')} #${item.id}`
        const group = (chat?.actors.length ?? 0) > 1
        const actor = group ? undefined : chat?.actors[0]
        const hit =
          'messageId' in item && item.messageId !== null
            ? { messageId: item.messageId, revision: item.revision }
            : undefined
        const snippet = item.preview
          ?.replace(/[\n\r\t ]+/g, ' ')
          .replace(/(^|\s)[*_]+|[*_]+(?=\s|$)/g, '$1')
          .trim()
        const author = chat?.speakerName
        return (
          <button
            type="button"
            key={item.id}
            className="project-chat"
            disabled={locked}
            aria-current={current === item.id ? 'page' : undefined}
            aria-label={`${t('打开会话')} · ${title}`}
            title={title}
            onClick={() => void select(id, item.id, hit)}
          >
            <Face name={actor?.name ?? title} image={chat?.groupAvatar ?? actor?.avatar} group={group} />
            <span className="project-copy">
              <span className="project-line">
                {chat?.pinned && <Icon icon={faThumbtack} size={10} aria-label={t('已置顶')} />}
                <strong>{title}</strong>
                <time dateTime={new Date(item.updatedAt).toISOString()}>{when(item.updatedAt, locale, t)}</time>
              </span>
              <small>
                {snippet
                  ? `${author ? `${author} · ` : ''}${snippet}`
                  : t(chat?.leaf !== null && item.preview === '' ? '[图片]' : '暂无消息')}
              </small>
            </span>
          </button>
        )
      })}
      {!limit && list.hasNextPage && (
        <button
          className="more-chats"
          type="button"
          disabled={list.isFetching}
          onClick={() => void list.fetchNextPage()}
        >
          {t('加载更多')}
        </button>
      )}
    </div>
  )
}

export function useWorldTree(id: number) {
  const [expanded, expand] = useState(() => new Set([id]))
  useEffect(() => {
    expand((prev) => (prev.has(id) ? prev : new Set([...prev, id])))
  }, [id])
  function toggle(key: number) {
    expand((prev) => {
      const next = new Set(prev)
      if (!next.delete(key)) next.add(key)
      return next
    })
  }
  return { expanded, toggle }
}
export function Worlds({ tree, ...props }: PanelProps & { tree: ReturnType<typeof useWorldTree> }) {
  const { app, world, chat, open, busy, onError } = props
  const t = useT()
  const id = world.world.id
  const { expanded, toggle } = tree
  const [input, type] = useState('')
  const [query, search] = useState('')
  const [pending, setPending] = useState(false)
  const [creating, create] = useState(false)
  const account = currentSession()?.account
  const locked = busy || pending
  async function select(
    worldId: number,
    chatId?: number | null,
    hit?: { messageId: number; revision: number },
    start = false,
  ) {
    if (locked) return
    setPending(true)
    try {
      if (!start || id !== worldId) await props.select(worldId, chatId, hit)
      if (start) open('cast')
      search('')
      type('')
    } catch (error) {
      onError(error)
    } finally {
      setPending(false)
    }
  }
  return (
    <section className="projects" aria-label={t('按世界浏览会话')}>
      <div className="project-tools">
        <form
          className="project-search"
          onSubmit={(e) => {
            e.preventDefault()
            search(input.trim())
          }}
        >
          <Icon icon={faMagnifyingGlass} size={13} />
          <input
            type="search"
            enterKeyHint="search"
            placeholder={t('搜索本世界的会话…')}
            aria-label={t('在当前世界搜索')}
            value={input}
            maxLength={120}
            onChange={(e) => {
              type(e.target.value)
              if (!e.target.value) search('')
            }}
          />
          {input && (
            <IconButton
              icon={faXmark}
              size={12}
              label={t('清除搜索')}
              onClick={() => {
                type('')
                search('')
              }}
            />
          )}
        </form>
        <IconButton icon={faClockRotateLeft} label={t('会话与群聊管理')} onClick={() => open('chats')} />
      </div>
      <div className="project-scroll">
        {query ? (
          <>
            <h3>{world.world.name}</h3>
            <Sessions id={id} query={query} current={chat?.cursor.id} locked={locked} select={select} />
          </>
        ) : (
          app.worlds.map((project) => {
            const here = project.id === id
            const visible = expanded.has(project.id)
            return (
              <section key={project.id} className="project" data-selected={here}>
                <div className="project-heading">
                  <button
                    type="button"
                    className="icon"
                    aria-expanded={visible}
                    aria-label={`${t(visible ? '折叠世界' : '展开世界')} · ${project.name}`}
                    onClick={() => toggle(project.id)}
                  >
                    <Icon icon={visible ? faChevronDown : faChevronRight} size={10} />
                  </button>
                  <button
                    className="project-name"
                    type="button"
                    aria-current={here ? 'true' : undefined}
                    title={project.name}
                    disabled={locked}
                    onClick={() => (here ? toggle(project.id) : void select(project.id))}
                  >
                    <svg
                      width="16"
                      height="16"
                      viewBox="0 0 20 20"
                      aria-hidden="true"
                      fill="none"
                      stroke="currentColor"
                      strokeWidth="1.55"
                      strokeLinejoin="round"
                    >
                      <path d="M2 5a1.7 1.7 0 0 1 1.7-1.7h4L10 5.8h6.3A1.7 1.7 0 0 1 18 7.5v7A1.7 1.7 0 0 1 16.3 16.2H3.7A1.7 1.7 0 0 1 2 14.5Z" />
                    </svg>
                    <span>{project.name}</span>
                    <small>{project.chats}</small>
                  </button>
                  {here && !world.rules.isDefault && (
                    <>
                      <IconButton icon={faMap} size={13} label={t('世界地图')} onClick={() => open('atlas')} />
                      <IconButton icon={faGear} size={13} label={t('世界设置')} onClick={() => open('world')} />
                    </>
                  )}
                  <IconButton
                    icon={faPlus}
                    size={14}
                    label={`${t('发起对话')} · ${project.name}`}
                    disabled={locked}
                    onClick={() => void select(project.id, undefined, undefined, true)}
                  />
                </div>
                {visible && (
                  <Sessions
                    id={project.id}
                    current={here ? chat?.cursor.id : undefined}
                    locked={locked}
                    select={select}
                  />
                )}
              </section>
            )
          })
        )}
        {!query && (
          <div className="new-world">
            <button type="button" className="create-project" aria-expanded={creating} onClick={() => create(!creating)}>
              <Icon icon={creating ? faXmark : faFolderPlus} size={14} />
              {t(creating ? '取消' : '新建世界')}
            </button>
            {creating && (
              <AsyncSection message={t('设置面板加载失败。')} loading={<small>{t('加载中…')}</small>}>
                <WorldForm {...props} created={() => create(false)} />
              </AsyncSection>
            )}
          </div>
        )}
      </div>
      <footer className="profile-line">
        <Face name={account?.username ?? 'NoBot'} />
        <span>{account?.username ?? 'NoBot'}</span>
        <IconButton icon={faGear} label={t('打开偏好设置')} onClick={() => open('prefs')} />
      </footer>
    </section>
  )
}
