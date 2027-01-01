import { useQuery } from '@tanstack/react-query'
import { useId, useState } from 'react'
import type { Operation } from '../../../shared/generation.ts'
import { shouldWriteOnly } from '../../../shared/group.ts'
import type { TextFile } from '../../../shared/text-files.ts'
import type { ChatStore } from '../../../src/chats/store.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import type { ChatSession } from '../../../src/runtime/session.ts'
import { type Chat, chatPath, request, useData } from '../api.ts'
import { useT } from '../i18n.ts'
import { generationContext } from '../macro-view.ts'
import { GreetingPicker } from './GreetingPicker.tsx'
import { MessageImages } from './Images.tsx'
import { Diagnostics } from './Reports.tsx'
import { alternatives, canRetry, useReplyOptions, type Variant } from './replies.ts'

export function Versions({
  chat,
  id,
  choose,
  fork,
}: {
  chat: Chat
  id?: number
  choose: (target: number) => void
  fork: (anchor: number, choice: number) => void
}) {
  const t = useT()
  const [expanded, expand] = useState<number>()
  const { data, error } = useData<Variant[]>(id ? alternatives(chat, id) : `${chatPath(chat)}/branches`)
  if (!data) return <p>{error ? error.message : t('加载中…')}</p>
  return data.map((v, i) => {
    const preview = (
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
    )
    if (id === undefined)
      return (
        <div key={v.id} className="variant-row">
          {preview}
          {v.id !== chat.cursor.leaf && <BranchComparison chat={chat} target={v.id} />}
        </div>
      )
    const open = v.id === expanded
    const action = t(open ? '收起全文' : '展开全文')
    return (
      <div key={v.id} className="variant-row">
        {preview}
        <button
          type="button"
          aria-expanded={open}
          aria-label={`${action} ${i + 1}`}
          onClick={() => expand(open ? undefined : v.id)}
        >
          {action}
        </button>
        {open && <AlternativeText chat={chat} anchor={id} choice={v.id} fork={() => fork(id, v.id)} />}
      </div>
    )
  })
}

function BranchComparison({ chat, target }: { chat: Chat; target: number }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const { data, error } = useData<ReturnType<ChatStore['compareBranch']>>(
    open ? `${chatPath(chat)}/branches/${target}?revision=${chat.cursor.revision}` : null,
  )
  return (
    <>
      <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
        {t(open ? '收起' : '对比状态')}
      </button>
      {open && (
        <div className="variant-body stack">
          {error ? (
            <small role="alert">{error.message}</small>
          ) : !data ? (
            <small>{t('加载中…')}</small>
          ) : (
            <>
              {!data.variables.length && <small>{t('会话共享变量没有变化')}</small>}
              {data.variables.map((v) => (
                <div key={v.key}>
                  <b>{v.key}</b>{' '}
                  <code>
                    {v.from ?? '∅'} → {v.to ?? '∅'}
                  </code>
                </div>
              ))}
              <small>
                {t('目标分支的剧情摘要')}
                {data.summary ? ` · #${data.summary.through}` : ''}
              </small>
              {data.summary?.pending ? t('待复核的摘要') : (data.summary?.text ?? t('暂无摘要'))}
            </>
          )}
        </div>
      )}
    </>
  )
}
function AlternativeText({
  chat,
  anchor,
  choice,
  fork,
}: {
  chat: Chat
  anchor: number
  choice: number
  fork: () => void
}) {
  const t = useT()
  const [notice, setNotice] = useState('')
  const { data, error } = useReading((signal) =>
    request<ReturnType<ChatStore['alternative']>>(
      `${alternatives(chat, anchor)}/${choice}?revision=${chat.cursor.revision}`,
      'GET',
      undefined,
      signal,
    ),
  )
  if (!data) return <p role={error ? 'alert' : 'status'}>{error ? error.message : t('加载中…')}</p>
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text)
      setNotice(t('已复制'))
    } catch {
      setNotice(t('此浏览器无法访问剪贴板。'))
    }
  }
  return (
    <div className="stack variant-body">
      {data.excluded && <small>{t('已排除')}</small>}
      <div className="variant-text">{data.content}</div>
      <div className="row">
        <button type="button" onClick={() => void copy(data.content)} disabled={!data.content}>
          {t('复制正文')}
        </button>
        <button type="button" onClick={fork}>
          {t('从此备选另开会话')}
        </button>
      </div>
      {notice && <small role="status">{notice}</small>}
    </div>
  )
}

// Release the content as soon as its reader closes.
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
  const messages = data.messages.map(({ role, name, content, images, parts, ordered, prefix }) => {
    if (ordered)
      return {
        role,
        name,
        content: ordered.map((p) => (p.type === 'text' ? p : { type: 'image_url', image_url: { url: p.url } })),
      }
    if (!parts && !images?.length) return { role, name, content, prefix }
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

export function Preview({
  chat,
  text,
  images,
  files,
  allowBranches,
}: {
  chat: Chat
  text: string
  images?: string[]
  files?: TextFile[]
  allowBranches: boolean
}) {
  const t = useT()
  const { last, actors, autoBlocked, canContinue } = useReplyOptions(chat)
  const modes: { label: string; operation: Operation }[] = []
  if (text.trim() || images?.length || files?.length)
    modes.push({ label: t('发送'), operation: { type: 'ask', text, images, files } })
  if (last) {
    modes.push({ label: t('让角色接话'), operation: { type: 'follow' } })
    if (canContinue) {
      modes.push({ label: t('续写'), operation: { type: 'continue' } })
      if (canRetry(last, allowBranches))
        modes.push(
          { label: t('重新生成'), operation: { type: 'retry', mode: 'regenerate', id: last.id } },
          { label: t('生成备选'), operation: { type: 'retry', mode: 'swipe', id: last.id } },
        )
    }
    if (!autoBlocked) modes.push({ label: t('自动接话'), operation: { type: 'auto', count: 1 } })
    modes.push({ label: t('剧情摘要'), operation: { type: 'summarize' } })
  }
  modes.push({ label: t('代拟我的台词'), operation: { type: 'impersonate' } })
  const [index, set] = useState(0)
  const [target, choose] = useState('')
  const mode = modes[index]!
  const selectable = mode.operation.type === 'ask' || mode.operation.type === 'follow'
  const needsActor =
    actors.length > 1 &&
    (mode.operation.type === 'ask'
      ? shouldWriteOnly(chat.options.mode, actors, text, images, files)
      : mode.operation.type === 'follow' && actors.every((m) => m.muted))
  const operation = selectable && target ? { ...mode.operation, target } : mode.operation
  return (
    <>
      <label className="field">
        {t('预览操作')}
        <select
          value={index}
          onChange={(e) => {
            set(Number(e.target.value))
            choose('')
          }}
        >
          {modes.map((m, i) => (
            <option value={i} key={m.label}>
              {m.label}
            </option>
          ))}
        </select>
      </label>
      {selectable && actors.length > 1 && (
        <label className="field">
          {t('指定发言人')}
          <select value={target} onChange={(e) => choose(e.target.value)}>
            <option value="" disabled={needsActor}>
              {t(needsActor ? '选择发言人后预览' : '按当前调度')}
            </option>
            {actors.map((m) => (
              <option key={m.id} value={m.id}>
                {m.data.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {(!needsActor || target) && <RequestPreview key={`${index}/${target}`} chat={chat} operation={operation} />}
    </>
  )
}

function RequestPreview({ chat, operation }: { chat: Chat; operation: Operation }) {
  const t = useT()
  const [json, show] = useState<string>()
  const { data, error } = useReading(async (s) =>
    request<PreviewData>(
      `${chatPath(chat)}/prompt-preview`,
      'POST',
      {
        browser: await generationContext(chat, operation, s),
        revision: chat.cursor.revision,
        operation,
      },
      s,
    ),
  )
  if (!data) return <p>{error ? error.message : t('加载中…')}</p>
  return (
    <>
      <strong>{data.modelLabel}</strong>
      <Diagnostics report={data} />
      {data.pluginChanges?.length ? (
        <details>
          <summary>
            {t('插件提示词变更')} · {data.pluginChanges.length}
          </summary>
          {data.pluginChanges.map(({ plugin, action, block, before, after }, index) => (
            <div key={index} className="spread">
              <span>
                {plugin} ·{' '}
                {t(
                  {
                    add: '添加',
                    change: '修改',
                    remove: '移除',
                    history: '筛选历史',
                    lore: '筛选世界书',
                    prefix: '替换历史',
                    parameter: '生成参数',
                  }[action],
                )}{' '}
                {block}
              </span>
              {after !== undefined && (
                <small>
                  {before ?? 0} → {after} {t(action === 'history' || action === 'lore' ? '条' : '字符')}
                </small>
              )}
            </div>
          ))}
        </details>
      ) : null}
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
