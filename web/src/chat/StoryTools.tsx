import { useMutation } from '@tanstack/react-query'
import { useState } from 'react'
import type { Operation } from '../../../shared/generation.ts'
import { type Chat, chatPath, request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import type { DraftBuffer } from './drafts.ts'
import { useStorySummary } from './summary.ts'

type Generate = (op: Operation) => void
type Actions = { task: DialogTask; chat: Chat; close: () => void; refresh: () => Promise<void> }
export type SummaryDraft = { text: string; revision: number }

export type DialogTask = ReturnType<typeof useDialogTask>
export function useDialogTask() {
  const t = useT()
  const task = useMutation({ gcTime: 0, mutationFn: (work: () => Promise<void>) => work() })
  return {
    pending: task.isPending,
    submit: task.mutate,
    problem: task.error && <small role="alert">{task.error.message || t('无法连接到 NoBot。')}</small>,
  }
}

export function SummaryEditor({
  task,
  chat,
  draft,
  generate,
  busy,
  refresh,
  close,
}: Actions & { draft?: SummaryDraft; generate: Generate; busy: boolean }) {
  const t = useT()
  const confirm = useConfirm()
  const [revision] = useState(draft?.revision ?? chat.cursor.revision)
  const [text, edit] = useState(draft?.text)
  const path = `${chatPath(chat)}/summary`
  const { data, error, isFetchedAfterMount } = useStorySummary(chat, revision)
  const { pending, submit, problem } = task
  if (text === undefined) {
    if (error) return <small role="alert">{error.message}</small>
    if (!isFetchedAfterMount || data === undefined) return <small>{t('加载中…')}</small>
  }
  const value = text ?? data?.text ?? ''
  const stale = revision !== chat.cursor.revision
  const unchanged = data?.needsReview && !draft && value.trim() === data.text
  const locked = stale || busy || pending || !!error || !isFetchedAfterMount
  function save(next: string | null) {
    submit(async () => {
      await request(path, 'PUT', { revision, text: next })
      await refresh()
      close()
    })
  }
  return (
    <>
      <small>{t('摘要仅对当前剧情路径及其后续生效。生成结果经你保存后才会进入上下文。')}</small>
      {data && (
        <small>
          {t('已保存至消息')} #{data.messageId}
        </small>
      )}
      {data?.needsReview && !stale && (
        <div role="status">
          <strong>{t('待复核的摘要')}</strong>
          <p>{t('聊天内容已变更，旧摘要已暂停发送给模型。请核对后确认原文、编辑保存或重新生成摘要。')}</p>
        </div>
      )}
      {draft && <strong>{t('待确认的摘要')}</strong>}
      <label className="field">
        {t('摘要正文')}
        <textarea rows={9} value={value} maxLength={12000} onChange={(e) => edit(e.target.value)} />
      </label>
      <small>{value.length} / 12000</small>
      {error && <small role="alert">{error.message}</small>}
      {problem}
      {stale && <small role="alert">{t('会话已变化，请复制草稿并重新打开。')}</small>}
      <div className="row">
        <button
          type="button"
          disabled={locked}
          onClick={async () => {
            if (
              text !== undefined &&
              value !== data?.text &&
              !(await confirm({
                title: t('重新生成摘要？'),
                message: t('未保存的摘要会被替换。'),
                confirmLabel: t('继续'),
              }))
            )
              return
            generate({ type: 'summarize' })
          }}
        >
          {t('生成摘要')}
        </button>
        {data && (
          <button
            type="button"
            className="danger"
            disabled={locked}
            onClick={async () => {
              if (
                await confirm({
                  title: t('清除剧情摘要？'),
                  message: t('当前路径将不再使用这份摘要。其他分支和历史消息会保留。'),
                  confirmLabel: t('清除'),
                  danger: true,
                })
              )
                save(null)
            }}
          >
            {t('清除摘要')}
          </button>
        )}
        <button
          type="button"
          className="primary"
          disabled={locked || !value.trim() || value.length > 12000}
          onClick={() => save(value.trim())}
        >
          {t(unchanged ? '确认并重新使用原摘要' : '保存摘要')}
        </button>
      </div>
    </>
  )
}

export function WriteCharacter({ task, chat, buffer, refresh, close }: Actions & { buffer: DraftBuffer }) {
  const actors = chat.members.filter((m) => m.controller === 'ai')
  const t = useT()
  const [original] = useState(buffer.current)
  const [revision] = useState(chat.cursor.revision)
  const [target, choose] = useState(actors[0]?.id ?? '')
  const [text, edit] = useState(original.text)
  const { pending, submit, problem } = task
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        if (!target || !text.trim() || pending) return
        submit(async () => {
          await request(`${chatPath(chat)}/messages`, 'POST', { revision, line: { kind: 'character', target, text } })
          if (text === original.text) buffer.clear(original)
          await refresh()
          close()
        })
      }}
    >
      <label className="field">
        {t('发言角色')}
        <select value={target} onChange={(e) => choose(e.target.value)}>
          {actors.map((m) => (
            <option key={m.id} value={m.id}>
              {m.data.name}
            </option>
          ))}
        </select>
      </label>
      <label className="field">
        {t('角色台词')}
        <textarea rows={5} required maxLength={40000} value={text} onChange={(e) => edit(e.target.value)} />
      </label>
      {problem}
      <small>{t('以所选角色的身份写入消息，不请求模型。')}</small>
      <button type="submit" disabled={pending || !text.trim() || !target}>
        {t('写入角色台词')}
      </button>
    </form>
  )
}

export function Impersonate({ generate }: { generate: Generate }) {
  const t = useT()
  const [hint, edit] = useState('')
  return (
    <form
      className="stack"
      onSubmit={(e) => {
        e.preventDefault()
        generate({ type: 'impersonate', hint: hint.trim() || undefined })
      }}
    >
      <label className="field">
        {t('代写要求（可选）')}
        <textarea rows={3} value={hint} maxLength={4000} onChange={(e) => edit(e.target.value)} />
      </label>
      <small>{t('先预览代写内容，采用后只放入输入框。')}</small>
      <button type="submit" className="primary">
        {t('生成代写草稿')}
      </button>
    </form>
  )
}
