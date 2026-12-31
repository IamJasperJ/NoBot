import { useQuery } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { summarizeUsage } from '../../../shared/usage.ts'
import type { PromptReport } from '../../../src/prompt/compile.ts'
import { type Chat, chatPath, request } from '../api.ts'
import { Adjustments, WireDetails } from '../connections/WireDetails.tsx'
import { useT } from '../i18n.ts'
import { useDisplay } from '../plugins/filters.ts'
import { describeSections } from '../plugins/markup.ts'
import { usageRows } from './usage.ts'
import './reports.css'

const sources = {
  connection: '连接默认值',
  preset: '预设',
  preferences: '用户设置',
  automatic: '自动',
  catalog: '模型目录',
  model: '单独设置',
  provider: '上游声明',
  shared: '共享设置',
} as const
const reasons: Record<string, string> = {
  disabled: '未启用',
  trigger: '触发条件不符',
  budget: '上下文不足',
  hook: '插件排除',
  cardBudget: '超过本书预算',
  loreBudget: '超过世界书总预算',
  probability: '概率未命中',
  cooldown: '冷却中',
  delay: '延迟激活',
  regexTimeout: '正则超时',
  regex: '正则处理后为空',
}

function Coverage({ report }: { report: PromptReport }) {
  const t = useT()
  const { coverage, budget } = report
  const omitted = report.excluded.filter(
    (e) => e.reason === 'budget' || e.reason === 'loreBudget' || e.reason === 'cardBudget',
  )
  return (
    <>
      {budget.windowSource && (
        <small>
          {t('窗口来源')} · {t(sources[budget.windowSource])}
          {budget.requestedWindow != null &&
            budget.requestedWindow !== budget.window &&
            ` (${budget.requestedWindow} → ${budget.window})`}
          {' · '}
          {t('回复来源')} · {t(sources[budget.outputSource])}
          {budget.requestedOutput != null &&
            budget.requestedOutput !== budget.output &&
            ` (${budget.requestedOutput} → ${budget.output})`}
        </small>
      )}
      {coverage ? (
        <div className="history-coverage">
          <strong>
            {t('当前分支历史')} · {coverage.included} / {coverage.total}
          </strong>
          {coverage.included > 0 && (
            <small>
              {t('首尾消息')} #{coverage.first} – #{coverage.last}
            </small>
          )}
          {!!coverage.unloaded && (
            <small>
              {t(coverage.limit == null ? '预算预读截断' : '历史条数限制')} · {coverage.unloaded}
            </small>
          )}
          {!!coverage.trimmed && (
            <small>
              {t('组装时裁剪')} · {coverage.trimmed}
            </small>
          )}
          {!!coverage.removed && (
            <small>
              {t('插件从本次请求移除')} · {coverage.removed}
            </small>
          )}
          {coverage.retain && (
            <small>
              {t('插件保留最近的历史发言')}
              {coverage.retain.user !== undefined && ` · user ${coverage.retain.user}`}
              {coverage.retain.assistant !== undefined && ` · assistant ${coverage.retain.assistant}`}
            </small>
          )}
          {!!coverage.outsideWindow && (
            <small>
              {t('已发送但超出浏览器脚本正文范围')} · {coverage.outsideWindow}
            </small>
          )}
          {!!coverage.filtered && (
            <small>
              {t('过滤或空消息')} · {coverage.filtered}
            </small>
          )}
        </div>
      ) : (
        (report.historyTruncated || report.omittedMessages > 0) && (
          <small>{t('部分历史因上下文预算或条数限制未发送。')}</small>
        )
      )}
      {!!omitted.length && (
        <details>
          <summary>
            {t('因预算未发送')} · {omitted.length}
          </summary>
          {omitted.map((e, i) => (
            <div key={i} className="prompt-stat">
              <span>{e.label || e.id}</span>
              <small>{t(reasons[e.reason]!)}</small>
            </div>
          ))}
        </details>
      )}
    </>
  )
}

const counting = { local: '本地分词', mixed: '分词与估算', estimate: '估算' }

export function Diagnostics({ report }: { report: PromptReport }) {
  const t = useT()
  const { usage, calibration, timing } = report
  const counts = usage && usageRows(summarizeUsage(usage, report.tokens))
  return (
    <>
      <div>
        {t('预计输入')} · {report.tokens} / {report.budget.available} tokens · {t(counting[report.tokenSource])}
        {report.encoding && ` · ${report.encoding}`}
        {calibration && ` · ${t('校准系数')} ×${calibration.factor.toFixed(3)} · ${t('样本数')} ${calibration.samples}`}
      </div>
      {calibration && (
        <small>
          {t('校准前输入')} {calibration.rawTokens} · {t('提示块分项按校准前用量计数。')}
        </small>
      )}
      {report.calibrationSkipped === 'mixed' && <small>{t('本次包含分段计量，已按未校准预算分配上下文。')}</small>}
      <progress value={report.tokens} max={report.budget.available} />
      <small>
        {t('上下文窗口')} {report.budget.window} · {t('预留回复')} {report.budget.output} · {t('包含消息')}{' '}
        {report.includedMessages}
      </small>
      {counts &&
        [counts.input, counts.output].map(
          (rows) =>
            rows.length > 0 && (
              <small key={rows[0]![0]}>{rows.map(([label, value]) => `${t(label)} ${value}`).join(' · ')}</small>
            ),
        )}
      {counts && !counts.input.length && !counts.output.length && <small>{t('未收到用量数据')}</small>}
      {timing && (
        <small>
          {t('准备请求')} {timing.prepareMs} ms
          {timing.loreMs !== undefined && ` (${t('其中世界书')} ${timing.loreMs} ms)`}
          {' · '}
          {t(
            timing.receiveMs !== undefined
              ? '等待首段'
              : report.received?.format === 'json'
                ? '等待完整回复'
                : '等待模型',
          )}{' '}
          {timing.waitMs} ms
          {timing.receiveMs !== undefined && ` · ${t('接收余下内容')} ${timing.receiveMs} ms`}
        </small>
      )}
      {report.stopUsage && (
        <small>
          {t('停止字符串')} · {t('本地匹配')} {report.stopUsage.local} · {t('发送给模型')} {report.stopUsage.sent}
        </small>
      )}
      <Coverage report={report} />
      <WireDetails sent={report.sent} received={report.received} />
      <Adjustments values={report.adjustments} />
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
              #{p.message + 1} · {p.label || p.id} · {p.requested !== p.role ? `${p.requested} → ${p.role}` : p.role}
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
        {report.loreScan && (
          <small>
            {t('扫描轮数')} {report.loreScan.passes} · {t('激活预算')} {report.loreScan.budget} tokens
            {report.loreScan.overflowed && ` · ${t('已触及激活预算')}`}
          </small>
        )}
        <small>{t('命中后仍可能因预算或预设被排除。')}</small>
        {report.activated.map(({ key, title, reason, position, status }) => (
          <div className="prompt-stat" key={key}>
            <span>{title || key}</span>
            <strong>{reason}</strong>
            <small>
              {status && <>{t(status === 'included' ? '已注入' : status === 'variable' ? '仅变量' : '未注入')} · </>}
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
          {report.excluded.map(({ id, reason, label }, i) => (
            <div className="prompt-stat" key={i}>
              <span>{label || id}</span>
              <strong>{t(reasons[reason] ?? reason)}</strong>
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

function Prefix({ before, after }: { before: PromptReport; after: PromptReport }) {
  const t = useT()
  const diff = before.prefixComparison
  if (!diff) return <small>{t('这两次请求没有可对照的消息摘要。')}</small>
  const { shared } = diff
  const source = (report: PromptReport, count: number) => {
    if (shared === count) return t('消息结束')
    const blocks = report.placements.filter((p) => p.message === shared)
    return (
      [...new Set(blocks.map((p) => (p.id === 'lore' ? t('世界书') : p.label || p.id)))].join(' / ') ||
      t('对话或工具消息')
    )
  }
  return (
    <div className="history-coverage">
      <strong>
        {t('相同前缀消息数')} · {shared}
      </strong>
      {shared === diff.before && shared === diff.after ? (
        <small>{t('消息序列相同。')}</small>
      ) : (
        <small>
          {t('首处差异')} #{shared + 1} · {source(before, diff.before)} → {source(after, diff.after)}
        </small>
      )}
      <small>{t('按组装后的消息逐条比较，不含模型参数和工具定义。缓存命中以服务商回报为准。')}</small>
    </div>
  )
}

function Compare({ before, after }: { before: PromptReport; after: PromptReport }) {
  const t = useT()
  const a = tokens(before),
    b = tokens(after)
  const keys = [...new Set([...a.keys(), ...b.keys()])].filter((k) => a.get(k) !== b.get(k))
  return (
    <section className="stack">
      <strong>{t('上一回复 → 当前回复')}</strong>
      <small>
        {t('预设')} · {before.presetName || before.preset} v{before.revision} → {after.presetName || after.preset} v
        {after.revision}
      </small>
      <Prefix before={before} after={after} />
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

type Line = Chat['messages'][number]

function ResponseFormat({ chat, line, report }: { chat: Chat; line: Line; report: PromptReport }) {
  const t = useT()
  const tags = useDisplay(chat.cursor.id)
  const rules = chat.streamSections?.filter((s) => !s.speakerId || s.speakerId === line.speakerId) ?? []
  const { first, sections } = describeSections(line.content, [...(tags ?? []), ...rules])
  const prefill = report.placements.find(
    (p) => p.role === 'assistant' && (p.id === 'assistantPrefill' || p.id === 'continuePrefill'),
  )
  return (
    <details>
      <summary>
        {t('回复格式')} · {first ? `<${first}>` : t('普通文本开头')}
      </summary>
      <small>
        {t('助手预填')} · {prefill ? (prefill.id === 'continuePrefill' ? t('续写') : t('已注入')) : t('未注入')}
      </small>
      {sections.map(({ name, opened, closed, unmatched }) => (
        <div key={name} className="prompt-stat">
          <span>{`<${name}>`}</span>
          <span>
            {!opened
              ? t(closed ? '仅有结束标签' : '未出现')
              : unmatched || opened !== closed
                ? t('标签未配对')
                : `${t('已配对')} × ${opened}`}
          </span>
        </div>
      ))}
      <small>{t('按保存的正文和当前显示规则检查。未出现的标签不一定是必填项。')}</small>
    </details>
  )
}

export type ReportSource = { messageId: number; line: Line } | { runId: string }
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
    queryKey: ['report', instance, path, chat.cursor.revision, previous ? index + 1 : 0],
    enabled: !previous || (messageId !== undefined && compare),
    gcTime: 0,
    staleTime: Infinity,
    retry: false,
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      request<PromptReport[]>(previous ? `${path}?previous=true&request=${index + 1}` : path, 'GET', undefined, signal),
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
        {messageId ? `#${messageId}` : t('本次任务')} · {t('预设')} {report.presetName || report.preset} · {t('版本')}{' '}
        {report.revision}
      </small>
      {picker('请求轮次', current.data, index, select)}
      {'line' in source && <ResponseFormat chat={chat} line={source.line} report={report} />}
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
