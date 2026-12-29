import { useEffect, useRef, useState } from 'react'
import { type BookFormat, bookFormat, type ExportIssue, type ExportNotice } from '../../../shared/lorebook.ts'
import type { BookLibrary } from '../../../src/lore/books.ts'
import { type PanelProps, request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { scoped } from './BookList.tsx'
import { saveJSON } from './controls.tsx'

type Exported = ReturnType<BookLibrary['export' | 'exportWorldInfo']>
const reasons: Record<ExportIssue['reason'], string> = {
  visibility: '目标格式无法保留当前可见范围',
  regex: '目标格式无法准确表达关键词条件',
  invalid: '条目格式、位置或长度无效',
}
const notices: Record<ExportNotice, string> = {
  uid: '重复或无效的条目编号将重新分配。',
  order: 'World Info 使用同一顺序分配预算和排列内容，已采用插入顺序。',
  budget: 'World Info 不使用单本世界书预算，请在目标预设中检查总预算。',
  filters: '已保留原始角色、人设或标签标识，请在目标端核对对应关系。',
  actor: '独立文件不包含本地角色关联，请在目标端将书绑定给对应角色。',
  persona: '独立文件不包含本地人设关联，请在目标端重新绑定。',
  regexCase: '未指定大小写的正则将使用默认的不区分大小写模式。',
}

function Review({ result, count }: { result: Exported; count: number }) {
  const t = useT()
  const [limit, show] = useState(25)
  return (
    <>
      <p>
        {t('可导出条目')} {count} · {t('已跳过条目')} {result.skipped}
      </p>
      {result.notices.map((key) => (
        <p key={key}>{t(notices[key])}</p>
      ))}
      {result.unmapped > 0 && (
        <p>
          {t('未映射角色、人设或标签')} · {result.unmapped}
        </p>
      )}
      {result.issues.slice(0, limit).map((issue) => (
        <div key={issue.index}>
          #{issue.index + 1} {issue.title} · {t(reasons[issue.reason])}
        </div>
      ))}
      {limit < result.issues.length && (
        <button type="button" onClick={() => show(limit + 25)}>
          {t('加载更多')}
        </button>
      )}
    </>
  )
}

export function BookExport({
  path,
  chatId,
  disabled,
  props,
}: {
  path: string
  chatId?: number
  disabled: boolean
  props: PanelProps
}) {
  const t = useT()
  const confirm = useConfirm()
  const [format, select] = useState<BookFormat>('v3')
  const [pending, setPending] = useState(false)
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [path, chatId])
  async function download() {
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setPending(true)
    try {
      const result = await request<Exported>(
        scoped(`${path}/export?format=${format}`, chatId),
        'GET',
        undefined,
        signal,
      )
      signal.throwIfAborted()
      const { book, skipped } = result
      const payload = 'data' in book ? book.data : book
      const count = Array.isArray(payload.entries) ? payload.entries.length : Object.keys(payload.entries).length
      if (skipped || result.notices.length) {
        const accepted = await confirm({
          title: `${t('导出世界书')} · ${payload.name}`,
          message: <Review result={result} count={count} />,
          confirmLabel: t('确认下载'),
        })
        if (!accepted || signal.aborted) return
        await request(scoped(`${path}/export/check`, chatId), 'POST', { stamp: result.stamp }, signal)
        signal.throwIfAborted()
      }
      saveJSON(payload.name, book)
      props.notify(`${t('已导出条目')} ${count} · ${t('已跳过条目')} ${skipped}`, skipped ? 'warning' : 'success')
    } catch (error) {
      if (!signal.aborted) props.onError(error)
    } finally {
      if (active.current === controller) {
        active.current = null
        setPending(false)
      }
    }
  }
  return (
    <>
      <select
        aria-label={t('世界书导出格式')}
        disabled={disabled || pending}
        value={format}
        onChange={(event) => select(bookFormat.parse(event.currentTarget.value))}
      >
        <option value="v3">Lorebook V3</option>
        <option value="world-info">SillyTavern World Info</option>
      </select>
      <button type="button" disabled={disabled || pending} onClick={() => void download()}>
        {t('导出世界书')}
      </button>
    </>
  )
}
