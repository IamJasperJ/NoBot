import { useQuery } from '@tanstack/react-query'
import { type FormEvent, Fragment, useEffect, useEffectEvent, useState } from 'react'
import {
  connectionDefaults,
  type Endpoint,
  endpointBase,
  type GenerationTimeouts,
  generationTimeouts,
  maxGenerationTimeout,
  protocols,
} from '../../../shared/endpoints.ts'
import type { listProviders } from '../../../src/providers/models.ts'
import type { LoginState } from '../../../src/runtime/login.ts'
import { type PanelProps, request, useAction } from '../api.ts'
import { useT } from '../i18n.ts'
import { protocolNames } from './WireDetails.tsx'

export type Provider = Awaited<ReturnType<typeof listProviders>>[number]
export type Editing = { endpoint?: Endpoint; provider?: Provider }

const timeoutFields = [
  ['first', '流式 · 等待首次输出'],
  ['idle', '流式 · 两次输出的最长间隔'],
  ['buffered', '非流式 · 等待完整回复'],
] as const

export function Credentials({
  props,
  editing,
  done,
}: {
  props: PanelProps
  editing: Editing
  done: (saved?: Endpoint | Provider) => void
}) {
  const { endpoint, provider } = editing
  const t = useT()
  const { pending, run } = useAction(props, 'connections')
  const [address, change] = useState(endpoint?.baseUrl ?? provider?.endpoint ?? '')
  const [keyEntered, keyReady] = useState(false)
  const compatible = !provider || provider.id === 'compatible'
  const normalize = (value: string) =>
    compatible ? endpointBase(value, endpoint?.baseUrl ?? provider?.endpoint) : value.trim() || undefined
  const baseUrl = normalize(address)
  const destination = baseUrl ?? address
  const [cleared, notifyCleared] = useState(false)
  const hostname = !provider && baseUrl ? new URL(baseUrl).hostname : ''
  const changed = endpoint && endpoint.baseUrl !== baseUrl
  const [auth, setAuth] = useState(endpoint?.auth ?? 'bearer')
  const required = auth === 'bearer' && (!endpoint || changed || endpoint.auth === 'none')
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = e.currentTarget
    const key = form.querySelector<HTMLInputElement>('input[type="password"]')
    const read = (name: string) => (form.elements.namedItem(name) as HTMLInputElement).value.trim()
    run(async () => {
      const apiKey = key?.value.trim() || undefined
      if (key) key.value = ''
      keyReady(false)
      if (provider) {
        await request(`/providers/${provider.id}/key`, 'PUT', { baseUrl: address.trim() || undefined, apiKey })
        done(provider)
        return
      }
      function object(field: string) {
        const source = read(field)
        if (!source) return undefined
        try {
          const value: unknown = JSON.parse(source)
          if (typeof value === 'object' && value !== null && !Array.isArray(value)) return value
        } catch {}
        throw new Error(t('请填写有效的 JSON 对象。'))
      }
      const timeouts: GenerationTimeouts = {}
      for (const [field] of timeoutFields) {
        const seconds = read(field)
        if (seconds) timeouts[field] = Number(seconds)
      }
      const data = {
        auth,
        timeouts,
        headers: object('headers'),
        body: object('body') ?? {},
        omit: read('omit')
          .split(/[\s,]+/)
          .filter(Boolean),
        protocol: read('protocol'),
        reasoning: new FormData(form).has('reasoning'),
        name: read('name') || hostname,
        baseUrl: address,
        apiKey,
        revision: endpoint?.revision,
        contextWindow: Number(read('contextWindow')),
        maxTokens: Number(read('maxTokens')),
      }
      if (data.maxTokens >= data.contextWindow) throw new Error(t('最大回复需要小于上下文长度。'))
      const saved = await request<Endpoint>(
        endpoint ? `/endpoints/${endpoint.id}` : '/endpoints',
        endpoint ? 'PUT' : 'POST',
        data,
      )
      done(saved)
    }, t('凭据已保存'))
  }
  return (
    <form className="stack connection-form" autoComplete="off" onSubmit={save}>
      <strong>{provider?.name ?? (endpoint ? t('编辑连接') : t('新建连接'))}</strong>
      {!provider && (
        <label className="field">
          {t('连接名称')}
          <input name="name" placeholder={hostname} maxLength={80} defaultValue={endpoint?.name} />
        </label>
      )}
      <label className="field">
        {t('服务地址')}
        <input
          type="url"
          value={address}
          required={compatible}
          maxLength={2048}
          onChange={(e) => {
            const next = e.target.value
            if ((normalize(next) ?? next) !== destination) {
              const form = e.currentTarget.form
              if (
                keyEntered ||
                form?.querySelector<HTMLTextAreaElement>('[name=headers]')?.value ||
                form?.querySelector<HTMLTextAreaElement>('[name=body]')?.value ||
                form?.querySelector<HTMLInputElement>('[name=omit]')?.value
              )
                notifyCleared(true)
              keyReady(false)
            }
            change(next)
          }}
          placeholder={compatible ? 'https://example.com/v1' : t('留空使用官方端点')}
        />
      </label>
      {compatible && <small>{baseUrl ? `${baseUrl}/models` : t('请输入兼容 OpenAI 的服务地址。')}</small>}
      {!provider && (
        <label className="field">
          {t('请求协议')}
          <select key={destination} name="protocol" defaultValue={changed ? 'auto' : (endpoint?.protocol ?? 'auto')}>
            <option value="auto">{t('自动识别')}</option>
            {protocols.map((v) => (
              <option value={v} key={v}>
                {t(protocolNames[v])}
              </option>
            ))}
          </select>
          <small>{t('仅自动识别官方地址，其余按通用兼容协议发送。可为单个模型另选协议。')}</small>
        </label>
      )}
      {!provider && (
        <label className="field">
          {t('认证方式')}
          <select
            value={auth}
            onChange={(e) => {
              keyReady(false)
              setAuth(e.target.value as 'none' | 'bearer')
            }}
          >
            <option value="bearer">Bearer API Key</option>
            <option value="none">{t('无认证或仅使用自定义请求头')}</option>
          </select>
        </label>
      )}
      {auth === 'bearer' && (
        <label className="field">
          {t('API 密钥')}
          <input
            key={destination}
            autoComplete="new-password"
            type="password"
            maxLength={10000}
            required={required}
            placeholder={required ? '' : t('留空保留原密钥')}
            onChange={(e) => keyReady(!!e.target.value.trim())}
          />
        </label>
      )}
      {changed && auth === 'bearer' && <small>{t('更改地址后请重新输入密钥。')}</small>}
      {cleared && <small role="status">{t('地址已变更，请重新核对密钥、请求头和自定义字段。')}</small>}
      {!provider && (
        <details>
          <summary>{t('自定义请求')}</summary>
          <Fragment key={destination}>
            <label className="row">
              <input type="checkbox" name="reasoning" defaultChecked={changed ? false : endpoint?.reasoning} />
              {t('支持推理强度参数')}
            </label>
            <label className="field">
              {t('请求头 JSON')}
              <textarea name="headers" rows={3} spellCheck={false} placeholder='{"X-API-Key":"…"}' />
            </label>
            {!changed && endpoint?.headerNames?.length ? (
              <small>
                {t('已保存的请求头')} · {endpoint.headerNames.join(', ')}
              </small>
            ) : null}
            <small>{t('请求头不会回显。留空保留，输入 {} 清除。更换地址后需重新填写。')}</small>
            <label className="field">
              {t('附加请求字段 JSON')}
              <textarea
                name="body"
                rows={4}
                spellCheck={false}
                placeholder='{"min_p":0.05}'
                defaultValue={!changed && endpoint?.body ? JSON.stringify(endpoint.body, null, 2) : ''}
              />
            </label>
            <small>{t('字段会覆盖预设并出现在预览中。请勿填写密钥。')}</small>
            <label className="field">
              {t('移除请求字段')}
              <input
                name="omit"
                placeholder="stream_options, top_p"
                defaultValue={changed ? '' : endpoint?.omit?.join(', ')}
              />
            </label>
          </Fragment>
        </details>
      )}
      {!provider && (
        <details>
          <summary>{t('连接默认值')}</summary>
          <small>{t('上游未声明时优先使用预设。预设留空时才使用这些默认值。')}</small>
          <div className="model-pair">
            <label className="field">
              {t('上下文长度')}
              <input
                required
                name="contextWindow"
                type="number"
                defaultValue={endpoint?.contextWindow ?? connectionDefaults.contextWindow}
                min={256}
                max={10000000}
              />
            </label>
            <label className="field">
              {t('最大回复')}
              <input
                required
                name="maxTokens"
                type="number"
                defaultValue={endpoint?.maxTokens ?? connectionDefaults.maxTokens}
                min={1}
                max={1000000}
              />
            </label>
          </div>
        </details>
      )}
      {!provider && (
        <details>
          <summary>{t('生成超时（秒）')}</summary>
          <div className="stack">
            <small>{t('适用于此连接的所有模型。留空使用框内的默认值。')}</small>
            {timeoutFields.map(([field, label]) => (
              <label key={field} className="field">
                {t(label)}
                <input
                  name={field}
                  type="number"
                  min={1}
                  max={maxGenerationTimeout}
                  placeholder={String(generationTimeouts[field])}
                  defaultValue={endpoint?.timeouts?.[field]}
                />
              </label>
            ))}
          </div>
        </details>
      )}
      <div className="row">
        <button
          className="primary"
          type="submit"
          disabled={props.busy || pending || (compatible && !baseUrl) || (required && !keyEntered)}
        >
          {compatible ? t('保存并拉取模型') : t('保存密钥')}
        </button>
        <button type="button" disabled={pending} onClick={() => done()}>
          {t('取消')}
        </button>
      </div>
    </form>
  )
}

export function Login({ id, props, done }: { id: string; props: PanelProps; done: () => void }) {
  const t = useT()
  const { pending, run } = useAction(props, 'connections')
  const { data, error, refetch } = useQuery({
    queryKey: ['login', id],
    gcTime: 0,
    retry: false,
    queryFn: ({ signal }) => request<LoginState>(`/login/${id}`, 'GET', undefined, signal),
    refetchInterval: ({ state }) => (state.data?.status === 'waiting' && !state.error ? 1500 : false),
  })
  const finish = useEffectEvent((result: LoginState) => {
    if (result.status === 'success') props.notify(t('授权成功'))
    if (result.status === 'failed') props.onError(new Error(result.error || t('授权失败。')))
    done()
    void props.refresh(['connections']).catch(props.onError)
  })
  useEffect(() => {
    if (data && data.status !== 'waiting') finish(data)
  }, [data])
  return (
    <section className="stack">
      {error ? (
        <>
          <span role="alert">{error.message || t('无法读取授权状态。')}</span>
          <button type="button" onClick={() => void refetch()}>
            {t('重试')}
          </button>
        </>
      ) : (
        <strong>
          {data?.provider} · {t('等待授权')}
        </strong>
      )}
      {data?.url && (
        <a href={data.url} target="_blank" rel="noopener noreferrer">
          {t('打开授权页')}
        </a>
      )}
      {data?.code && <code>{data.code}</code>}
      <button
        type="button"
        disabled={pending}
        onClick={() =>
          run(async () => {
            await request(`/login/${id}`, 'DELETE')
            done()
          })
        }
      >
        {t('取消授权')}
      </button>
    </section>
  )
}
