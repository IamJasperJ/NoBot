import { faXmark } from '@fortawesome/free-solid-svg-icons'
import { useQuery } from '@tanstack/react-query'
import { type ReactNode, useId, useLayoutEffect, useRef, useState } from 'react'
import type { ChatStore } from '../../../src/chats/store.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import type { ChatSession } from '../../../src/runtime/session.ts'
import { type Chat, chatPath, request, useData } from '../api.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { generationContext } from '../macro-view.ts'
import { GreetingPicker } from './GreetingPicker.tsx'
import { MessageImages } from './Images.tsx'
import { alternatives, type Variant } from './Message.tsx'
import { Diagnostics } from './Reports.tsx'

export function Sheet({
  title,
  close,
  wide,
  children,
}: {
  title: string
  close: () => void
  wide?: boolean
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const t = useT()
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      className={wide ? 'chat-sheet chat-sheet-wide' : 'chat-sheet'}
      aria-label={title}
      ref={dialog}
      onCancel={close}
      closedby="any"
    >
      <header className="spread chat-sheet-head">
        <strong>{title}</strong>
        <IconButton icon={faXmark} label={t('关闭')} onClick={close} />
      </header>
      <div className="stack chat-sheet-body">{children}</div>
    </dialog>
  )
}

export function Versions({ chat, id, choose }: { chat: Chat; id?: number; choose: (target: number) => void }) {
  const t = useT()
  const { data, error } = useData<Variant[]>(id ? alternatives(chat, id) : `${chatPath(chat)}/branches`)
  if (!data) return <p>{error ? error.message : t('加载中…')}</p>
  return data.map((v, i) => (
    <button
      key={v.id}
      type="button"
      className="list-item"
      aria-pressed={v.id === (id ?? chat.cursor.leaf)}
      onClick={() => choose(v.id)}
    >
      <strong>{i + 1}</strong> {v.preview}
      {v.hasContinuation && <small>{t('已有后续')}</small>}
    </button>
  ))
}

// 搜索内容和未发送草稿都只保留到弹窗关闭为止。
function useReading<T>(queryFn: (signal: AbortSignal) => Promise<T>, seq = 1) {
  const id = useId()
  return useQuery({
    queryKey: ['inspection', id, seq],
    queryFn: ({ signal }) => queryFn(signal),
    retry: false,
    gcTime: 0,
    staleTime: Infinity,
    enabled: seq > 0,
  })
}

export function Greetings({
  chat,
  choose,
}: {
  chat: Chat
  choose: (choice: { target: string; index: number }) => void
}) {
  const t = useT()
  const actors = chat.members.filter((member) => member.controller === 'ai')
  const [speaker, setSpeaker] = useState(0)
  const [index, setIndex] = useState<number>()
  const target = actors[speaker]!.id
  const { data, error } = useReading(
    (signal) =>
      request<ReturnType<ChatStore['greetings']>>(
        `${chatPath(chat)}/greetings?target=${target}`,
        'GET',
        undefined,
        signal,
      ),
    speaker + 1,
  )
  const selected = index ?? data?.lines[0]?.index ?? 0
  return (
    <>
      {actors.length > 1 && (
        <label className="field">
          {t('开场角色')}
          <select
            value={speaker}
            onChange={(e) => {
              setSpeaker(Number(e.target.value))
              setIndex(undefined)
            }}
          >
            {actors.map((actor, i) => (
              <option key={actor.id} value={i}>
                {actor.data.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {error ? (
        <p role="alert">{error.message}</p>
      ) : !data ? (
        <p>{t('加载中…')}</p>
      ) : !data.lines.length ? (
        <p>{t('该角色没有可用的开场白。')}</p>
      ) : (
        <>
          <GreetingPicker lines={data.lines} value={selected} onChange={setIndex} />
          {chat.cursor.leaf !== null && <small>{t('将从这条开场白开始。原剧情会保留在「剧情分支」中。')}</small>}
          <button type="button" className="primary" onClick={() => choose({ target: data.speakerId, index: selected })}>
            {t('使用这条开场白')}
          </button>
        </>
      )}
    </>
  )
}

type Match = Pick<VisibleMessage, 'id' | 'content' | 'starred' | 'images'> & { name?: string }
function Passage({ path, hit }: { path: string; hit: Match }) {
  const t = useT()
  const { data, error } = useReading((s) =>
    request<VisibleMessage[]>(`${path}/messages?before=${hit.id}`, 'GET', undefined, s),
  )
  return (
    <>
      {error && <p role="alert">{error.message}</p>}
      {data && data.length > 0 && (
        <details>
          <summary>
            {t('展开前文')} · {data.length}
          </summary>
          {data.map((m) => (
            <section key={m.id}>
              <small>{m.speakerName}</small>
              <p>{m.content}</p>
              <MessageImages images={m.images} />
            </section>
          ))}
        </details>
      )}
      <section>
        <strong>{hit.name}</strong>
        <p>{hit.content}</p>
        <MessageImages images={hit.images} />
      </section>
    </>
  )
}

export function Search({ chat, jump }: { chat: Chat; jump: (id: number) => boolean }) {
  const t = useT()
  const path = chatPath(chat)
  const [q, setQ] = useState('')
  const [filters, search] = useState({ query: '', stars: false, id: 0 })
  const [hit, show] = useState<Match>()
  const { data, error, isFetching } = useReading(
    (s) =>
      request<Match[]>(
        `${path}/search?stars=${filters.stars}&q=${encodeURIComponent(filters.query)}`,
        'GET',
        undefined,
        s,
      ),
    filters.id,
  )
  function submit(stars: boolean) {
    search({ query: q.trim(), stars, id: filters.id + 1 })
  }
  if (hit)
    return (
      <>
        <button type="button" onClick={() => show(undefined)}>
          {t('返回搜索结果')}
        </button>
        <Passage path={path} hit={hit} />
      </>
    )
  return (
    <>
      <form
        className="row"
        onSubmit={(e) => {
          e.preventDefault()
          submit(filters.stars)
        }}
      >
        <input
          type="search"
          value={q}
          maxLength={500}
          aria-label={t('搜索当前会话')}
          placeholder={t('搜索当前会话')}
          onChange={(e) => setQ(e.target.value)}
        />
        <button type="submit">{t('搜索')}</button>
      </form>
      <label className="row">
        <input type="checkbox" checked={filters.stars} onChange={(e) => submit(e.target.checked)} />
        {t('只看收藏')}
      </label>
      {error && <p role="alert">{error.message}</p>}
      {isFetching && <p>{t('加载中…')}</p>}
      {data && !data.length && <p>{t('没有匹配的记录')}</p>}
      {data?.map((item) => {
        const start = Math.max(0, item.content.toLowerCase().indexOf(filters.query.toLowerCase()) - 30)
        return (
          <button
            key={item.id}
            className="list-item search-hit"
            type="button"
            onClick={() => {
              if (!jump(item.id)) show(item)
            }}
          >
            <small>
              {item.starred ? '★ ' : ''}
              {item.name ?? t('消息')}
            </small>
            <span>
              {item.images?.length && `[${t('图片')} × ${item.images.length}] `}
              {item.content.slice(start, start + 115)}
            </span>
          </button>
        )
      })}
    </>
  )
}
type PreviewData = ReturnType<ChatSession['preview']>

// Build the JSON view only when opened. It shares the same prompt snapshot and never loads image bytes.
function requestJSON(data: PreviewData) {
  const messages = data.messages.map(({ role, name, content, images, parts, ordered }) => {
    if (ordered)
      return {
        role,
        name,
        content: ordered.map((p) => (p.type === 'text' ? p : { type: 'image_url', image_url: { url: p.url } })),
      }
    if (!parts && !images?.length) return { role, name, content }
    const text = parts ?? (content ? [content] : [])
    return {
      role,
      name,
      content: [
        ...text.map((value) => ({ type: 'text', text: value })),
        ...(images ?? []).map((url) => ({ type: 'image_url', image_url: { url } })),
      ],
    }
  })
  return JSON.stringify({ ...data.requestParams, messages }, null, 2)
}

export function Preview({ chat, text, images }: { chat: Chat; text: string; images?: string[] }) {
  const t = useT()
  const [json, show] = useState<string>()
  const { data, error } = useReading(async (s) =>
    request<PreviewData>(
      `${chatPath(chat)}/prompt-preview`,
      'POST',
      {
        browser: await generationContext(chat, text),
        revision: chat.cursor.revision,
        operation: text.trim() || images?.length ? { type: 'ask', text, images } : { type: 'follow' },
      },
      s,
    ),
  )
  if (!data) return <p>{error ? error.message : t('加载中…')}</p>
  return (
    <>
      <strong>{data.modelLabel}</strong>
      <Diagnostics report={data} />
      {data.requestParams && (
        <details className="request-body" onToggle={(e) => show(e.currentTarget.open ? requestJSON(data) : undefined)}>
          <summary>{t('请求 JSON')}</summary>
          <small>{t('仅预览首轮请求，不含连接凭据。图片以本地引用显示。')}</small>
          {json && <pre>{json}</pre>}
        </details>
      )}
      {data.messages.map((m, i) => (
        <section key={`${m.role}-${i}`}>
          <small>
            {m.role}
            {m.name && ` · ${m.name}`}
          </small>
          <p>{m.content}</p>
          <MessageImages images={m.images} />
        </section>
      ))}
    </>
  )
}
