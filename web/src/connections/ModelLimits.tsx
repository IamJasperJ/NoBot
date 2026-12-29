import type { FormEvent } from 'react'
import {
  type Endpoint,
  type ModelLimits as Limits,
  type ModelCapacity,
  type ModelInfo,
  modelEncoding,
  tokenEncodings,
} from '../../../shared/endpoints.ts'
import { type PanelProps, request, useAction, useData } from '../api.ts'
import { useT } from '../i18n.ts'
import { Drawer } from '../settings/controls.tsx'

type Props = { endpoint: Endpoint; model: string; disabled: boolean; props: PanelProps }

export function ModelLimits(props: Props) {
  const t = useT()
  return (
    <Drawer title={t('当前模型设置')}>
      <Editor {...props} />
    </Drawer>
  )
}

function Editor({ endpoint, model, disabled, props }: Props) {
  const t = useT()
  const { pending, run } = useAction(props, 'connections')
  const path = `/providers/capabilities?model=${encodeURIComponent(`${endpoint.id}/${model}`)}`
  const { data: limits, error } = useData<ModelCapacity & { info: ModelInfo }>(path)
  if (error) return <small role="alert">{error.message}</small>
  if (!limits) return <small>{t('加载中…')}</small>
  const { manual: saved, reported: listing } = limits.info
  const automatic = t('跟随预设')
  const save = (values: Partial<Limits> | null) =>
    run(
      () =>
        request(`/endpoints/${endpoint.id}/limits`, 'PUT', {
          revision: endpoint.revision,
          model,
          limits: values,
        }),
      t('模型设置已保存'),
    )
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const form = new FormData(event.currentTarget)
    save({
      contextWindow: Number(form.get('window')) || undefined,
      maxTokens: Number(form.get('output')) || undefined,
      encoding: tokenEncodings.find((name) => name === form.get('encoding')),
    })
  }
  return (
    <form className="model-limits stack" onSubmit={submit}>
      <strong>{model}</strong>
      {listing && (listing.contextWindow || listing.maxTokens) ? (
        <small>
          {t('上游声明')} · {t('上下文长度')} {listing.contextWindow ?? t('未声明')} · {t('最大回复')}{' '}
          {listing.maxTokens ?? t('未声明')}
        </small>
      ) : (
        <small>{t('没有可用的上游限额，留空跟随预设。')}</small>
      )}
      <div className="model-pair">
        <label className="field">
          {t('上下文上限')}
          <input
            name="window"
            type="number"
            min={256}
            max={listing?.contextWindow ?? 10_000_000}
            placeholder={listing?.contextWindow?.toString() ?? automatic}
            defaultValue={saved?.contextWindow}
          />
        </label>
        <label className="field">
          {t('回复上限')}
          <input
            name="output"
            type="number"
            min={1}
            max={listing?.maxTokens ?? 1_000_000}
            placeholder={listing?.maxTokens?.toString() ?? automatic}
            defaultValue={saved?.maxTokens}
          />
        </label>
      </div>
      <label className="field">
        {t('本地分词器')}
        <select name="encoding" defaultValue={saved?.encoding ?? ''}>
          <option value="">
            {t('自动')} · {listing?.encoding ?? modelEncoding(model)}
          </option>
          {tokenEncodings.map((name) => (
            <option key={name} value={name}>
              {name}
            </option>
          ))}
        </select>
      </label>
      <small>{t('兼容模型使用本地近似计数。若已注册专用计数器，将优先使用。')}</small>
      <small>
        {t('当前上限')} · {limits.windowSource === 'connection' ? automatic : limits.contextWindow} /{' '}
        {limits.outputSource === 'connection' ? automatic : limits.maxTokens}
      </small>
      <div className="row">
        <button className="primary" type="submit" disabled={disabled || pending}>
          {t('保存模型设置')}
        </button>
        {saved && (
          <button type="button" disabled={disabled || pending} onClick={() => save(null)}>
            {t('清除单独设置')}
          </button>
        )}
      </div>
    </form>
  )
}
