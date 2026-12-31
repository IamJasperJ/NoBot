import { useQuery } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import {
  assistantEndings,
  type Endpoint,
  effortLevels,
  inputModes,
  type ModelCapacity,
  type ModelCompatibility,
  type ModelInfo,
  type ModelSettings,
  modelEncoding,
  protocols,
  samplingPolicies,
  tokenEncodings,
  tokenFields,
} from '../../../shared/endpoints.ts'
import { type PanelProps, request, useAction } from '../api.ts'
import { useT } from '../i18n.ts'
import { Drawer } from '../settings/controls.tsx'
import { protocolNames } from './WireDetails.tsx'

type Props = { endpoint: Endpoint; model: string; disabled: boolean; discovering: boolean; props: PanelProps }

export function ModelLimits(props: Props) {
  const t = useT()
  return (
    <Drawer title={t('当前模型设置')}>
      <Editor {...props} />
    </Drawer>
  )
}

function Editor({ endpoint, model, disabled, discovering, props }: Props) {
  const t = useT()
  const { pending, run } = useAction(props, 'connections')
  const path = `/providers/capabilities?model=${encodeURIComponent(`${endpoint.id}/${model}`)}`
  // 拉取模型会更新服务端的能力快照。等它完成再读，刷新时保留打开的抽屉及未保存的输入。
  const { data: limits, error } = useQuery({
    queryKey: [path, endpoint.revision],
    enabled: !discovering,
    staleTime: 0,
    queryFn: ({ signal }) =>
      request<ModelCapacity & { info: ModelInfo; automatic: ModelCompatibility }>(path, 'GET', undefined, signal),
  })
  if (error) return <small role="alert">{error.message}</small>
  if (!limits) return <small>{t('加载中…')}</small>
  const { manual: saved, reported: listing } = limits.info
  const automatic = t('跟随预设')
  const save = (values: ModelSettings | null) =>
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
    const mode = form.get('effortMode')
    const levels = effortLevels.filter((level) => form.getAll('effort').includes(level))
    if (mode === 'custom' && !levels.length) return props.notify(t('请至少选择一个支持的推理档位。'), 'warning')
    save({
      protocol: protocols.find((v) => v === form.get('protocol')),
      tokenField: tokenFields.find((v) => v === form.get('tokenField')),
      input: inputModes.find((v) => v === form.get('input')),
      lastAssistant: assistantEndings.find((v) => v === form.get('lastAssistant')),
      sampling: samplingPolicies.find((v) => v === form.get('sampling')),
      efforts: mode === 'custom' ? levels : mode === 'omit' ? [] : mode === 'preserve' ? 'preserve' : undefined,
      reasoningBudget: form.get('reasoningBudget') ? form.get('reasoningBudget') === 'yes' : undefined,
      contextWindow: Number(form.get('window')) || undefined,
      maxTokens: Number(form.get('output')) || undefined,
      calibrate: form.has('calibrate') || undefined,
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
      <label>
        <input type="checkbox" name="calibrate" defaultChecked={saved?.calibrate} /> {t('按实际用量校准文本估算')}
      </label>
      <small>{t('同一会话和预设至少需要 6 次稳定回执，最多下调 15%。路由变化可能导致超限。重启后重新采样。')}</small>
      <small>
        {t('当前上限')} · {limits.windowSource === 'connection' ? automatic : limits.contextWindow} /{' '}
        {limits.outputSource === 'connection' ? automatic : limits.maxTokens}
      </small>
      <Compatibility automatic={limits.automatic} saved={saved} />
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

const endings = { preserve: '保持原角色', user: '将末条 assistant 转为 user' }
const sampling = { preserve: '按预设发送', limited: '温度与 Top P 二选一，温度最高为 1', omit: '省略采样参数' }

function Compatibility({ automatic, saved }: { automatic: ModelCompatibility; saved?: ModelSettings }) {
  const t = useT()
  const levels = saved?.efforts
  const [mode, select] = useState(
    levels === 'preserve' ? 'preserve' : levels ? (levels.length ? 'custom' : 'omit') : 'auto',
  )
  const autoLevels = automatic.efforts?.join(', ') ?? t('按预设发送')
  const [protocol, selectProtocol] = useState<string>(saved?.protocol ?? '')
  const modes = { text: '仅文字', image: '文字和图片' }
  return (
    <details>
      <summary>{t('请求兼容性')}</summary>
      <div className="stack">
        <label className="field">
          {t('模型请求协议')}
          <select name="protocol" value={protocol} onChange={(event) => selectProtocol(event.target.value)}>
            <option value="">
              {t('跟随连接')} · {t(protocolNames[automatic.protocol])}
            </option>
            {protocols.map((v) => (
              <option value={v} key={v}>
                {t(protocolNames[v])}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {t('回复长度字段')}
          <select name="tokenField" defaultValue={saved?.tokenField ?? ''}>
            <option value="">
              {t('自动')} · {automatic.tokenField}
            </option>
            {tokenFields.map((v) => (
              <option key={v} value={v}>
                {v}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {t('输入能力')}
          <select name="input" defaultValue={saved?.input ?? ''}>
            <option value="">
              {t('自动')} · {t(automatic.input ? modes[automatic.input] : '未声明')}
            </option>
            {inputModes.map((v) => (
              <option key={v} value={v}>
                {t(modes[v])}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {t('末条助手消息')}
          <select name="lastAssistant" defaultValue={saved?.lastAssistant ?? ''}>
            <option value="">
              {t('自动')} · {t(automatic.userWhileThinking ? '推理开启时转为 user' : endings[automatic.lastAssistant])}
            </option>
            {assistantEndings.map((v) => (
              <option key={v} value={v}>
                {t(endings[v])}
              </option>
            ))}
          </select>
        </label>
        <small>{t('仅调整发送给模型的消息角色，保留原文、预设和聊天记录。')}</small>
        <label className="field">
          {t('采样兼容性')}
          <select name="sampling" defaultValue={saved?.sampling ?? ''}>
            <option value="">
              {t('自动')} · {t(sampling[automatic.sampling])}
            </option>
            {samplingPolicies.map((v) => (
              <option key={v} value={v}>
                {t(sampling[v])}
              </option>
            ))}
          </select>
        </label>
        <label className="field">
          {t('支持的推理档位')}
          <select name="effortMode" value={mode} onChange={(event) => select(event.target.value)}>
            <option value="auto">
              {t('自动')} · {autoLevels || t('省略推理参数')}
            </option>
            <option value="preserve">{t('按预设发送')}</option>
            <option value="omit">{t('省略推理参数')}</option>
            <option value="custom">{t('指定支持的档位')}</option>
          </select>
        </label>
        {mode === 'custom' && (
          <div className="model-efforts">
            {effortLevels.map((level) => (
              <label key={level}>
                <input
                  type="checkbox"
                  name="effort"
                  value={level}
                  defaultChecked={(Array.isArray(levels) ? levels : automatic.efforts)?.includes(level)}
                />
                {level}
              </label>
            ))}
          </div>
        )}
        <small>
          {t('推理强度仍由预设选择。不支持时优先使用较低的可用档位，没有合适档位则省略。可在预览提示词中查看调整。')}
        </small>
        {(protocol || automatic.protocol) === 'openrouter' && mode !== 'omit' && (
          <label className="field">
            {t('支持独立推理预算')}
            <select
              name="reasoningBudget"
              defaultValue={saved?.reasoningBudget === undefined ? '' : saved.reasoningBudget ? 'yes' : 'no'}
            >
              <option value="">
                {t('自动')} · {t(automatic.reasoningBudget ? '支持' : '未声明')}
              </option>
              <option value="yes">{t('支持')}</option>
              <option value="no">{t('不支持')}</option>
            </select>
            <small>{t('仅为支持 reasoning.max_tokens 的模型开启。具体上限在生成设置中配置。')}</small>
          </label>
        )}
      </div>
    </details>
  )
}
