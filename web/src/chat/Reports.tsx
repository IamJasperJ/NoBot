import { useQuery } from '@tanstack/react-query'
import { useId, useState } from 'react'
import type { PromptReport } from '../../../src/prompt/compile.ts'
import { type Chat, chatPath, request } from '../api.ts'
import { useT } from '../i18n.ts'
import './reports.css'

const counting = { local: '本地分词', mixed: '分词与估算', estimate: '估算' }

export function Diagnostics({ report }: { report: PromptReport }) {
  const t = useT()
  const { usage } = report
  return (
    <>
      <div>
        {t('预计输入')} · {report.tokens} / {report.budget.available} tokens · {t(counting[report.tokenSource])}
        {report.encoding && ` · ${report.encoding}`}
      </div>
      <progress value={report.tokens} max={report.budget.available} />
      <small>
        {t('上下文窗口')} {report.budget.window} · {t('预留回复')} {report.budget.output} · {t('包含消息')}{' '}
        {report.includedMessages}
      </small>
      {usage && (
        <small>
          {t('实际输入')} {usage.inputTokens} · {t('实际输出')} {usage.outputTokens} · {t('缓存读取')} {usage.cacheRead}{' '}
          · {t('缓存写入')} {usage.cacheWrite}
        </small>
      )}
      {(report.historyTruncated || report.omittedMessages > 0) && (
        <small>{t('部分历史因上下文预算或条数限制未发送。')}</small>
      )}
      {!!report.unsupportedGeneration.length && (
        <p>
          {t('未采用参数')} · {report.unsupportedGeneration.join(', ')}
        </p>
      )}
      {!!report.unsupportedMacros.length && (
        <p>
          {t('未解析宏')} · {report.unsupportedMacros.join(', ')}
        </p>
      )}
      <details>
        <summary>
          {t('提示块用量')} · {report.placements.length}
        </summary>
        <small>{t('仅统计各块文本，历史、工具和协议开销包含在总量中。')}</small>
        {report.placements.map((p, i) => (
          <div className="prompt-stat" key={i}>
            <span>
              #{p.message + 1} · {p.id} · {p.requested !== p.role ? `${p.requested} → ${p.role}` : p.role}
            </span>
            <strong>{p.tokens} tokens</strong>
            <small>{[p.source, p.placement, p.reason].filter(Boolean).join(' · ')}</small>
          </div>
        ))}
      </details>
      <details>
        <summary>
          {t('世界书命中')} · {report.activated.length}
        </summary>
        <small>{t('命中后仍可能因预算或预设被排除。')}</small>
        {report.activated.map(({ key, title, reason, position }) => (
          <div className="prompt-stat" key={key}>
            <span>{title || key}</span>
            <strong>{reason}</strong>
            <small>
              {position} · {key}
            </small>
          </div>
        ))}
      </details>
      {!!report.excluded.length && (
        <details>
          <summary>
            {t('已排除')} · {report.excluded.length}
          </summary>
          {report.excluded.map(({ id, reason }, i) => (
            <div className="prompt-stat" key={i}>
              <span>{id}</span>
              <strong>
                {reason === 'cardBudget' ? t('超过本书预算') : reason === 'loreBudget' ? t('超过世界书总预算') : reason}
              </strong>
            </div>
          ))}
        </details>
      )}
    </>
  )
}

function RequestText({ report }: { report: PromptReport }) {
  const t = useT()
  const [expanded, toggle] = useState(false)
  const [status, notify] = useState('')
  const prompt = report.prompt
  if (!prompt) return <small>{t('此轮未留存提示词原文。')}</small>
  const json = expanded ? JSON.stringify(prompt, null, 2) : ''
  return (
    <details className="request-body" onToggle={(e) => toggle(e.currentTarget.open)}>
      <summary>{t('已留存的提示词')}</summary>
      {expanded && (
        <>
          <small>{t('仅显示文本消息，不含图片字节、工具往返或请求头。')}</small>
          <button
            type="button"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(json)
                notify(t('已复制'))
              } catch {
                notify(t('此浏览器无法访问剪贴板。'))
              }
            }}
          >
            {t('复制提示词原文')}
          </button>
          <small role="status">{status}</small>
          <pre>{json}</pre>
        </>
      )}
    </details>
  )
}

function tokens(report: PromptReport) {
  const totals = new Map<string, number>()
  for (const p of report.placements) {
    const key = p.id === p.source ? p.id : `${p.id} · ${p.source}`
    totals.set(key, (totals.get(key) ?? 0) + p.tokens)
  }
  return totals
}

function Compare({ before, after }: { before: PromptReport; after: PromptReport }) {
  const t = useT()
  const a = tokens(before),
    b = tokens(after)
  const keys = [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k))
  return (
    <section className="stack">
      <strong>{t('上一回复 → 当前回复')}</strong>
      <div>
        {t('预计输入')} · {before.tokens} → {after.tokens} tokens
      </div>
      <small>
        {t('包含消息')} {before.includedMessages} → {after.includedMessages} · {t('世界书命中')}{' '}
        {before.activated.length} → {after.activated.length}
      </small>
      {keys.length ? (
        keys.map((k) => (
          <div className="prompt-stat" key={k}>
            <span>{k}</span>
            <strong>
              {a.get(k) ?? '—'} → {b.get(k) ?? '—'}
            </strong>
          </div>
        ))
      ) : (
        <small>{t('提示块计数相同。')}</small>
      )}
      <details>
        <summary>{t('上一回复详情')}</summary>
        <div className="stack">
          <Diagnostics report={before} />
          <RequestText report={before} />
        </div>
      </details>
    </section>
  )
}

export type ReportSource = { messageId: number } | { runId: string }
export function Reports({ chat, source }: { chat: Chat; source: ReportSource }) {
  const t = useT()
  const instance = useId()
  const [index, select] = useState(0)
  const [compare, show] = useState(false)
  const [priorIndex, pick] = useState(0)
  const messageId = 'messageId' in source ? source.messageId : undefined
  const path =
    'runId' in source
      ? `${chatPath(chat)}/runs/${source.runId}/prompts`
      : `${chatPath(chat)}/messages/${source.messageId}/prompts`
  const query = (previous: boolean) => ({
    queryKey: ['report', instance, path, chat.cursor.revision, previous],
    enabled: !previous || (messageId !== undefined && compare),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      request<PromptReport[]>(previous ? `${path}?previous=true` : path, 'GET', undefined, signal),
  })
  const current = useQuery(query(false))
  const prior = useQuery(query(true))
  if (current.error) return <p role="alert">{current.error.message}</p>
  if (!current.data) return <small>{t('加载中…')}</small>
  const report = current.data[index]
  const before = prior.data?.[priorIndex]
  if (!report)
    return <small>{t(messageId ? '此消息没有生成记录。' : '任务未进入模型请求阶段，暂无提示词记录。')}</small>
  function picker(label: string, rows: PromptReport[], value: number, set: (i: number) => void) {
    return (
      <label className="field">
        {t(label)}
        <select value={value} onChange={(e) => set(Number(e.target.value))}>
          {rows.map((row, i) => (
            <option key={i} value={i}>
              {i + 1} / {rows.length} · {row.trigger} · {row.tokens} tokens
            </option>
          ))}
        </select>
      </label>
    )
  }
  return (
    <>
      <small>
        {messageId ? `#${messageId}` : t('本次任务')} · {t('预设')} {report.preset} · {t('版本')} {report.revision}
      </small>
      {picker('请求轮次', current.data, index, select)}
      <Diagnostics report={report} />
      <RequestText key={index} report={report} />
      {messageId !== undefined && (
        <label className="row">
          <input type="checkbox" checked={compare} onChange={(event) => show(event.target.checked)} />
          {t('与上一回复对照')}
        </label>
      )}
      {compare &&
        (prior.error ? (
          <p role="alert">{prior.error.message}</p>
        ) : !prior.data ? (
          <small>{t('加载中…')}</small>
        ) : !before ? (
          <small>{t('当前分支没有更早的生成记录。')}</small>
        ) : (
          <>
            {prior.data.length > 1 && picker('上一回复轮次', prior.data, priorIndex, pick)}
            <Compare key={priorIndex} before={before} after={report} />
          </>
        ))}
    </>
  )
}
