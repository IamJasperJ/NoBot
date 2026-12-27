import { useLayoutEffect, useRef, useState } from 'react'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { type Chat, chatPath, type PanelProps, request, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { MessageImages } from './Images.tsx'

export function SearchPassage({ chat, id }: { chat: Chat; id: number }) {
  const t = useT()
  const hit = useRef<HTMLElement>(null)
  const { data, error } = useData<VisibleMessage[]>(
    `${chatPath(chat)}/messages/${id}/passage?revision=${chat.cursor.revision}`,
  )
  useLayoutEffect(() => {
    if (data) hit.current?.scrollIntoView({ block: 'center' })
  }, [data])
  if (error) return <p role="alert">{error.message}</p>
  if (!data) return <small>{t('加载中…')}</small>
  return (
    <>
      {data.map((line) => (
        <section
          key={line.id}
          ref={line.id === id ? hit : undefined}
          aria-current={line.id === id ? 'location' : undefined}
          className="search-passage"
        >
          <strong>
            #{line.id} · {line.speakerName ?? (line.role === 'user' ? t('我') : t('旁白'))}
          </strong>
          <p>{line.displayContent ?? line.content}</p>
          <MessageImages images={line.images} />
        </section>
      ))}
    </>
  )
}

type Mark = { id: string; name: string; preview: string; messageId: number; updatedAt: number }
type Props = Pick<PanelProps, 'notify' | 'onError'> & {
  chat: Chat
  messageId?: number
  refresh: () => Promise<void>
  restore: (id: string) => void
  close: () => void
}

export function Checkpoints({ chat, messageId, refresh, restore, close, onError, notify }: Props) {
  const t = useT()
  const confirm = useConfirm()
  const base = `${chatPath(chat)}/checkpoints`
  const { revision, leaf } = chat.cursor
  const { data, error } = useData<Mark[]>(`${base}?revision=${revision}`)
  const [renaming, rename] = useState<Mark>()
  const [pending, wait] = useState(false)
  const [problem, fail] = useState('')
  const target = renaming?.messageId ?? messageId ?? leaf
  async function save(method: 'POST' | 'PUT' | 'DELETE', name?: string, mark?: Mark) {
    if (pending) return
    if (
      method === 'DELETE' &&
      !(await confirm({
        title: t('删除检查点'),
        message: `${mark?.name} · ${t('仅删除标记，剧情仍保留。')}`,
        danger: true,
      }))
    )
      return
    wait(true)
    fail('')
    try {
      await request(mark ? `${base}/${mark.id}` : base, method, {
        revision,
        name,
        messageId: name ? target : undefined,
      })
      await refresh()
      rename(undefined)
      if (method === 'POST' && messageId) close()
      notify(t(method === 'DELETE' ? '检查点已删除' : '检查点已保存'))
    } catch (e) {
      fail(e instanceof Error ? e.message : t('读取失败，请重试。'))
      onError(e)
    } finally {
      wait(false)
    }
  }
  return (
    <>
      <small>{t('恢复检查点会切换到该消息。后续内容保留在原分支中。')}</small>
      {target !== null && (
        <form
          key={renaming?.id ?? revision}
          className="stack"
          onSubmit={(e) => {
            e.preventDefault()
            const value = String(new FormData(e.currentTarget).get('name')).trim()
            if (value) void save(renaming ? 'PUT' : 'POST', value, renaming)
          }}
        >
          <label className="field">
            {t('检查点名称')} · #{target}
            <input name="name" required maxLength={100} defaultValue={renaming?.name} />
          </label>
          <div className="row">
            <button type="submit" className="primary" disabled={pending}>
              {t(renaming ? '保存名称' : '保存检查点')}
            </button>
            {renaming && (
              <button type="button" disabled={pending} onClick={() => rename(undefined)}>
                {t('取消')}
              </button>
            )}
          </div>
        </form>
      )}
      {problem && <p role="alert">{problem}</p>}
      {error ? (
        <p role="alert">{error.message}</p>
      ) : !data ? (
        <small>{t('加载中…')}</small>
      ) : !data.length ? (
        <small>{t('还没有检查点')}</small>
      ) : (
        data.map((mark) => (
          <div className="stack" key={mark.id}>
            <strong>
              {mark.name} · #{mark.messageId}
            </strong>
            <small>{mark.preview}</small>
            <div className="row">
              <button
                type="button"
                aria-label={`${t('恢复检查点')} · ${mark.name}`}
                disabled={pending || leaf === mark.messageId}
                onClick={() => restore(mark.id)}
              >
                {t(leaf === mark.messageId ? '当前位置' : '恢复检查点')}
              </button>
              <button
                type="button"
                aria-label={`${t('重命名检查点')} · ${mark.name}`}
                disabled={pending}
                onClick={() => rename(mark)}
              >
                {t('重命名')}
              </button>
              <button
                type="button"
                aria-label={`${t('删除检查点')} · ${mark.name}`}
                disabled={pending}
                onClick={() => void save('DELETE', undefined, mark)}
              >
                {t('删除')}
              </button>
            </div>
          </div>
        ))
      )}
    </>
  )
}
