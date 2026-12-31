import { Fragment } from 'react'
import { summarizeUsage } from '../../../shared/usage.ts'
import { type Catalog, describe } from '../connections/catalog.ts'
import { WireDetails } from '../connections/WireDetails.tsx'
import { useT } from '../i18n.ts'
import type { RunFailure } from '../run.ts'
import { Toast } from '../Toast.tsx'
import { usageRows } from './usage.ts'

const stages = {
  setup: '准备请求',
  request: '请求模型',
  response: '接收回复',
  filter: '处理回复',
  macros: '展开宏',
  commit: '保存回复',
}

function Diagnostics({ failure, catalog }: { failure: RunFailure; catalog?: Catalog }) {
  const t = useT()
  const d = failure.diagnostic
  const { input, output } = usageRows(summarizeUsage(d ?? {}))
  const rows: [string, string | number | undefined][] = [
    ['错误码', d?.code],
    ['失败阶段', d && t(stages[d.stage])],
    ['模型名称', d?.model && describe(catalog, d.model, t('连接不可用'))],
    ['HTTP', d?.providerStatus],
    ['结束原因', d?.stopReason],
    ['请求轮次', d?.request],
    ['耗时', d && `${d.elapsedMs} ms`],
    ...input,
    ...output,
    ['已解析正文片段', d?.textDeltas],
    ['已解析推理片段', d?.thinkingDeltas],
    ['原始正文字符数', d?.textChars],
    ['推理字符数', d?.thinkingChars],
    ['处理后字符数', d?.filteredChars],
    ['宏展开后字符数', d?.finalChars],
    ['任务编号', failure.id],
  ]
  return (
    <dl className="generation-diagnostics">
      {rows.map(
        ([label, value]) =>
          value !== undefined && (
            <Fragment key={label}>
              <dt>{t(label)}</dt>
              <dd>{value}</dd>
            </Fragment>
          ),
      )}
    </dl>
  )
}

export function GenerationFailure({
  failure,
  catalog,
  dismiss,
  inspect,
  retry,
  disabled,
}: {
  failure: RunFailure
  catalog?: Catalog
  dismiss: () => void
  inspect: () => void
  retry?: () => void
  disabled: boolean
}) {
  const t = useT()
  const cause = failure.error || t('生成失败。')
  const operation = {
    ask: '发送',
    follow: '让角色接话',
    continue: '续写',
    retry: '重新生成',
    auto: '自动接话',
    impersonate: '代拟我的台词',
    summarize: '生成摘要',
    quiet: '生成草稿',
  }[failure.operation.type]
  const model = failure.diagnostic?.model && describe(catalog, failure.diagnostic.model, t('连接不可用'))
  const message = failure.completedReplies ? `${cause} ${t('已保存的回复')} · ${failure.completedReplies}` : cause
  return (
    <Toast
      notice={{ kind: 'error', message: `${message}  ${t(operation)}${model ? ` · ${model}` : ''}` }}
      dismiss={dismiss}
      details={
        <div className="stack">
          <Diagnostics failure={failure} catalog={catalog} />
          <WireDetails sent={failure.diagnostic?.sent} received={failure.diagnostic?.received} />
          <button type="button" onClick={inspect}>
            {t('查看本次请求记录')}
          </button>
          <small>{t('任务记录临时保留约两分钟，可能包含对话正文。')}</small>
        </div>
      }
      action={
        retry && (
          <button type="button" className="generation-retry" onClick={retry} disabled={disabled}>
            {t('重试生成')}
          </button>
        )
      }
    />
  )
}
