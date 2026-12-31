import { useState } from 'react'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import type { Chat } from '../api.ts'
import { useT } from '../i18n.ts'
import { Sheet } from './Sheet.tsx'

export type EditSource = VisibleMessage | (() => Promise<VisibleMessage>)

type Content = { text: string; reasoning?: string }

function content(line: VisibleMessage): Content {
  return {
    text: line.content,
    reasoning: line.role === 'assistant' && !line.excluded ? (line.reasoning?.text ?? '') : undefined,
  }
}

// The draft belongs to the edit, not the virtualized row. Only an explicit review
// can advance its revision. Keep fields the user did not edit at their latest value.
export function beginEdit(line: VisibleMessage, chat: Chat, previous?: { original: Content; draft: Content }) {
  const original = content(line)
  let draft = { ...original }
  if (previous) {
    if (previous.draft.text !== previous.original.text) draft.text = previous.draft.text
    if (previous.draft.reasoning !== previous.original.reasoning) draft.reasoning = previous.draft.reasoning
  }
  return {
    id: line.id,
    revision: chat.cursor.revision,
    historyEpoch: chat.historyEpoch,
    original,
    get draft(): Content {
      return draft
    },
    update(text: string, reasoning?: string) {
      draft = { text, reasoning }
    },
  }
}
export type MessageEdit = ReturnType<typeof beginEdit>

export function EditConflict({
  edit,
  latest,
  disabled,
  resume,
  discard,
}: {
  edit: MessageEdit
  latest?: VisibleMessage
  disabled: boolean
  resume: (line: VisibleMessage) => void
  discard: () => void
}) {
  const t = useT()
  const [open, show] = useState(false)
  const [status, report] = useState('')
  const current = latest && content(latest)
  const draft = edit.draft
  const canResume = latest && (draft.reasoning === edit.original.reasoning || current?.reasoning !== undefined)
  async function copy(value: string) {
    try {
      await navigator.clipboard.writeText(value)
      report(t('已复制'))
    } catch {
      report(t('此浏览器无法访问剪贴板。'))
    }
  }
  const view = (value: Content, label: string) => (
    <>
      <label className="field">
        {label}
        <textarea readOnly rows={4} value={value.text} />
      </label>
      {value.reasoning && (
        <details>
          <summary>{t('公开推理片段')}</summary>
          <textarea readOnly rows={3} aria-label={t('公开推理片段')} value={value.reasoning} />
        </details>
      )}
    </>
  )
  return (
    <div className="sync-notice">
      <span role="alert">
        {t('会话有更新，已保留编辑草稿。')} #{edit.id}
      </span>
      <button type="button" onClick={() => show(true)}>
        {t('核对草稿')}
      </button>
      {open && (
        <Sheet title={t('核对编辑草稿')} close={() => show(false)} wide>
          <details>
            <summary>{t('编辑前的内容')}</summary>
            {view(edit.original, t('原始正文'))}
          </details>
          {current ? (
            view(current, t('最新正文'))
          ) : (
            <p>{t('原消息已不在当前页面。可复制草稿，或返回原分支后继续。')}</p>
          )}
          {view(draft, t('我的编辑草稿'))}
          <div className="row">
            <button type="button" onClick={() => void copy(draft.text)}>
              {t('复制正文')}
            </button>
            {draft.reasoning && (
              <button type="button" onClick={() => void copy(draft.reasoning!)}>
                {t('复制推理片段')}
              </button>
            )}
            <small role="status">{status}</small>
          </div>
          {canResume && <small>{t('继续编辑会保留你改过的字段，其他字段采用最新版。保存前仍可修改。')}</small>}
          <div className="row">
            <button type="button" onClick={discard}>
              {t('放弃编辑草稿')}
            </button>
            {canResume && latest && (
              <button type="button" className="primary" disabled={disabled} onClick={() => resume(latest)}>
                {t('继续编辑')}
              </button>
            )}
          </div>
        </Sheet>
      )}
    </div>
  )
}
