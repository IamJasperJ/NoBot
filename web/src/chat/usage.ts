import { summarizeUsage, type UsageSummary } from '../../../shared/usage.ts'
import type { ReplyInfo } from '../../../src/chats/message.ts'

const percent = new Intl.NumberFormat('en', { style: 'percent', maximumFractionDigits: 2 })

export function replyUsage(info: ReplyInfo) {
  return summarizeUsage({
    inputTokens: info.input,
    outputTokens: info.output,
    cacheRead: info.cacheRead,
    cacheWrite: info.cacheWrite,
    reasoningTokens: info.reasoning,
  })
}

export function usageHint(t: (key: string) => string, usage: UsageSummary) {
  // Older message metadata has no cache-write counter. Only the receipt can supply an exact total.
  const input = usage.totalInput === undefined ? t('新增输入') : t('总输入')
  return `${input} ${usage.totalInput ?? usage.inputTokens ?? '—'} · ${t('总输出')} ${usage.outputTokens ?? '—'}`
}

type Row = [string, string | number]
function fields(rows: [string, string | number | undefined][]) {
  return rows.filter((row): row is Row => row[1] !== undefined)
}

export function usageRows(usage: UsageSummary) {
  const { estimateError, cacheRatio, reasoningRatio } = usage
  return {
    input: fields([
      ['总输入', usage.totalInput],
      ['新增输入', usage.inputTokens],
      ['缓存读取', usage.cacheRead],
      ['缓存写入', usage.cacheWrite],
      ['缓存命中率', cacheRatio === undefined ? undefined : percent.format(cacheRatio)],
      [
        '预估偏差',
        estimateError === undefined ? undefined : (estimateError > 0 ? '+' : '') + percent.format(estimateError),
      ],
    ]),
    output: fields([
      ['总输出', usage.outputTokens],
      ['推理 Token', usage.reasoningTokens],
      ['推理占比', reasoningRatio === undefined ? undefined : percent.format(reasoningRatio)],
      ['非推理输出', usage.nonReasoningOutput],
    ]),
  }
}
