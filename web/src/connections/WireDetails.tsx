import type { RequestAdjustment } from '../../../shared/endpoints.ts'
import type { WireRequest, WireResponse } from '../../../shared/generation.ts'
import { useT } from '../i18n.ts'

export const protocolNames = {
  compatible: '通用兼容协议',
  openai: 'OpenAI Chat Completions',
  openrouter: 'OpenRouter',
  deepseek: 'DeepSeek',
  native: '原生接口',
}

export function WireDetails({ sent, received }: { sent?: WireRequest; received?: WireResponse }) {
  const t = useT()
  if (!sent) return null
  return (
    <div className="stack">
      <small>
        {t(protocolNames[sent.protocol])}
        {sent.protocol === 'native' && ` · ${sent.api}`} · {t(sent.stream ? '流式请求' : '非流式请求')}
        {sent.role && ` · ${t('末条消息角色')} ${sent.role}`}
        {sent.prefix && ' · prefix=true'}
        {sent.output !== undefined && ` · ${t('请求输出上限')} ${sent.output}`}
      </small>
      {!!sent.controls.length && (
        <small>
          {t('控制字段')} · {sent.controls.join(', ')}
        </small>
      )}
      {received && (
        <small>
          {received.format.toUpperCase()} · {t('上游正文')} {received.textDeltas} {t('段')} / {received.textChars}{' '}
          {t('字符')}
          {' · '}
          {t('上游推理')} {received.thinkingDeltas} {t('段')} / {received.thinkingChars} {t('字符')}
          {received.finish && ` · ${received.finish}`}
          {!!received.invalidEvents && ` · ${t('无效事件')} ${received.invalidEvents}`}
        </small>
      )}
      {!received && sent.role === 'assistant' && sent.protocol === 'compatible' && (
        <small>{t('末条为 assistant，请确认模型支持预填，或在当前模型设置中切换末条角色。')}</small>
      )}
    </div>
  )
}

export function Adjustments({ values }: { values?: RequestAdjustment[] }) {
  const t = useT()
  if (!values?.length) return null
  return (
    <div className="history-coverage">
      <strong>{t('请求兼容性调整')}</strong>
      {values.map(({ field, from, to }) => (
        <small key={field}>
          {field === 'lastRole' ? t('末条消息角色') : field === 'probeLimit' ? t('验证回复上限') : field}
          {' · '}
          {String(from)} → {to === null ? t('省略') : String(to)}
        </small>
      ))}
    </div>
  )
}
