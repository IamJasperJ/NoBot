import './library.css'
import {
  faAngleLeft,
  faAngleRight,
  faAnglesLeft,
  faAnglesRight,
  faMagnifyingGlass,
} from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useState } from 'react'
import type { ChatSummary } from '../../../src/chats/timeline.ts'
import { type PanelProps, request, useData, type World } from '../api.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Face as ProfileFace } from '../workspace/face.tsx'

export type Face = World['cast'][number]

export function ChatPreview({ chat }: { chat: ChatSummary }) {
  const t = useT()
  return chat.preview !== null && <span>{chat.preview === '' && chat.leaf !== null ? t('[图片]') : chat.preview}</span>
}

export function Avatar({ person }: { person: Pick<Face, 'name' | 'avatar'> }) {
  return <ProfileFace className="avatar" name={person.name} image={person.avatar} />
}

export async function start(
  { world, open }: PanelProps,
  actors: string[],
  greeting?: number | null,
  player?: string | null,
) {
  await request(`/worlds/${world.world.id}/chats`, 'POST', {
    roster: { actors, muted: [], player },
    greeting,
    options: actors.length > 1 ? { mode: 'natural' } : {},
  })
  open(null)
}

type PaginationProps = {
  full?: boolean
  first?: () => void
  last?: () => void
  previous?: () => void
  next?: () => void
  children: ReactNode
}

export function Pagination({ full, first, previous, next, last, children }: PaginationProps) {
  const t = useT()
  return (
    <div className="library-pages">
      <div className="page-arrows">
        {full && <IconButton icon={faAnglesLeft} size={13} label={t('首页')} disabled={!first} onClick={first} />}
        <IconButton icon={faAngleLeft} label={t('上一页')} disabled={!previous} onClick={previous} />
        <IconButton icon={faAngleRight} label={t('下一页')} disabled={!next} onClick={next} />
        {full && <IconButton icon={faAnglesRight} size={13} label={t('末页')} disabled={!last} onClick={last} />}
      </div>
      {children}
    </div>
  )
}

// Fetch one extra item to determine whether there is another page; there is no need to count the entire character library or history.
export function Listing<T extends { id: number | string }>({
  path,
  label,
  actions,
  render,
}: {
  path: string
  label: string
  actions?: ReactNode
  render: (row: T) => ReactNode
}) {
  const t = useT()
  const [query, search] = useState('')
  const [pages, turn] = useState<string[]>([])
  const limit = 40
  const params = new URLSearchParams({ q: query, limit: String(limit + 1) })
  const after = pages.at(-1)
  if (after) params.set('after', after)
  const { data, error } = useData<T[]>(path + (path.includes('?') ? '&' : '?') + params)
  const next = data?.[limit] ? data[limit - 1] : undefined
  return (
    <section className="stack library-catalog">
      <form
        className="library-bar"
        onSubmit={(event) => {
          event.preventDefault()
          search(String(new FormData(event.currentTarget).get('q')).trim())
          turn([])
        }}
      >
        {actions}
        <input
          type="search"
          name="q"
          placeholder={t('搜索…')}
          aria-label={label}
          maxLength={120}
          onChange={(event) => {
            if (!event.target.value && query) {
              search('')
              turn([])
            }
          }}
        />
        <IconButton type="submit" label={t('搜索')} icon={faMagnifyingGlass} />
      </form>
      {error ? (
        <p role="alert">{error.message || t('读取失败，请重试。')}</p>
      ) : !data ? (
        <small>{t('加载中…')}</small>
      ) : data.length ? (
        <ul className="library-list">
          {data.slice(0, limit).map((item) => (
            <li key={item.id}>{render(item)}</li>
          ))}
        </ul>
      ) : (
        <small className="muted">{t('没有匹配项')}</small>
      )}
      {(after || next) && (
        <Pagination
          previous={after ? () => turn(pages.slice(0, -1)) : undefined}
          next={next ? () => turn([...pages, String(next.id)]) : undefined}
        >
          {pages.length + 1}
        </Pagination>
      )}
    </section>
  )
}
