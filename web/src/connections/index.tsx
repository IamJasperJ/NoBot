import {
  faArrowsRotate,
  faCheck,
  faCircleInfo,
  faFileCirclePlus,
  faKey,
  faPencil,
  faTrashCan,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { Endpoint } from '../../../shared/endpoints.ts'
import type { ProbeResult } from '../../../src/runtime/probe.ts'
import { currentSession } from '../accounts/session.ts'
import { hasDisplayProjection, type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Drawer } from '../settings/controls.tsx'
import { Credentials, type Editing, Login } from './Credentials.tsx'
import { type Catalog, describe, split, useCatalog, useDiscovery, useModelBinding } from './catalog.ts'
import { ModelLimits } from './ModelLimits.tsx'
import { RecentGenerations } from './RecentGenerations.tsx'
import { Sharing } from './Sharing.tsx'
import { Adjustments, WireDetails } from './WireDetails.tsx'
import './connections.css'

export function Connections(props: PanelProps) {
  const t = useT()
  const { data, error } = useCatalog()
  if (error) return <div role="alert">{error.message || t('无法加载连接。')}</div>
  if (!data) return <small>{t('加载中…')}</small>
  return <ConnectionsPanel key={props.chat?.cursor.id ?? 'world'} props={props} catalog={data} />
}

function ConnectionsPanel({ props, catalog }: { props: PanelProps; catalog: Catalog }) {
  const { chat, busy } = props
  const t = useT()
  const confirm = useConfirm()
  const { pending, run } = useAction(props, 'connections')
  const binding = useModelBinding(chat, props.onError)
  const disabled = pending || busy || binding.isPending
  const { providers, endpoints, shared } = catalog
  const defaultModel = props.app.settings.model ?? catalog.defaultModel
  const active = split(chat?.options.model ?? defaultModel)
  const [choice, select] = useState(active)
  const [editing, edit] = useState<Editing>()
  const [details, showDetails] = useState(false)
  const [probe, setProbe] = useState<{ key: string; value: ProbeResult }>()
  const [started, start] = useState<string>()
  const login = started ?? catalog.pending
  const cache = useQueryClient()
  const { id, name } = choice
  const endpoint = endpoints.find((p) => p.id === id)
  const provider = providers.find((p) => p.id === id)
  const compatible = id === 'compatible' || !!endpoint
  const publicModel = id === 'shared'
  const configured = publicModel ? shared.some((p) => p.id === name) : !!(endpoint || provider?.configured)
  const model = `${id}/${name.trim()}`
  const probeKey = [
    model,
    endpoint?.revision,
    chat?.options.promptPreset ?? props.world.promptPreset,
    props.world.world.id,
  ].join('|')
  const checked = probe?.key === probeKey ? probe.value : undefined
  function test(mode: ProbeResult['mode']) {
    setProbe(undefined)
    const body = { model, mode, ...(mode !== 'connect' && { worldId: props.world.world.id, chatId: chat?.cursor.id }) }
    run(
      () => request<ProbeResult>('/providers/test', 'POST', body),
      (value) => {
        if (mode === 'connect' && value.ok) props.notify(t('连接正常'))
        setProbe({ key: probeKey, value })
      },
      [],
    )
  }
  const valid = configured && !!name.trim() && !/\s/.test(name.trim()) && model.length <= 200
  const limits = useData<Pick<Endpoint, 'contextWindow' | 'maxTokens'>>(
    (provider || publicModel) && !compatible && name && !editing
      ? `/providers/capabilities?model=${encodeURIComponent(model)}`
      : null,
  )
  const discover = useDiscovery(catalog, id, !editing)
  const label = (model: string) => describe(catalog, model, t('连接不可用'))
  function pick(next: string) {
    if (next === 'shared') {
      select({ id: next, name: shared.find((p) => p.id === active.name)?.id ?? shared[0]?.id ?? '' })
      return
    }
    const fallback = split(defaultModel)
    select(next === active.id ? active : next === fallback.id ? fallback : { id: next, name: '' })
  }
  function apply(next: string | null) {
    if (!chat) return
    binding.mutate(next, {
      onSuccess: () => {
        if (!next) select(split(defaultModel))
        props.notify(t('会话模型已更新'))
      },
    })
  }
  async function remove(path: string, action: string, message: string, revision?: number) {
    if (
      !(await confirm({
        title: `${action} · ${endpoint?.name ?? provider?.name ?? id}`,
        message,
        confirmLabel: action,
        danger: true,
      }))
    )
      return
    run(async () => {
      await request(path, 'DELETE', revision ? { revision } : undefined)
      if (endpoint) select(active)
    }, t('已移除'))
  }
  if (editing)
    return (
      <Credentials
        props={props}
        editing={editing}
        done={(saved) => {
          if (saved?.id === 'compatible') void cache.invalidateQueries({ queryKey: ['models', saved.id] })
          if (saved)
            select({
              id: saved.id,
              name:
                saved.id === id && (!endpoint || ('baseUrl' in saved && endpoint.baseUrl === saved.baseUrl))
                  ? name
                  : '',
            })
          edit(undefined)
        }}
      />
    )
  const keyState = !configured ? t('未配置') : provider?.oauth ? t('已通过 OAuth 授权') : t('已保存 API 密钥')
  return (
    <div className="stack connection-form">
      <div className="connection-tools">
        <select
          aria-label={t('连接')}
          disabled={pending}
          value={publicModel ? 'shared' : (endpoint?.id ?? '')}
          onChange={(e) => pick(e.target.value)}
        >
          <option value="">{t('未使用自定义连接')}</option>
          {(shared.length > 0 || publicModel) && <option value="shared">{t('共享模型')}</option>}
          {endpoints.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        <IconButton
          icon={faCircleInfo}
          label={t('连接信息')}
          aria-expanded={details}
          onClick={() => showDetails(!details)}
        />
        <IconButton icon={faFileCirclePlus} disabled={disabled} label={t('新建连接')} onClick={() => edit({})} />
        {endpoint && (
          <>
            <IconButton icon={faPencil} disabled={disabled} label={t('编辑连接')} onClick={() => edit({ endpoint })} />
            <IconButton
              icon={faTrashCan}
              label={t('删除连接')}
              disabled={disabled}
              onClick={() => remove(`/endpoints/${id}`, t('删除连接'), t('删除连接及其密钥？'), endpoint.revision)}
            />
          </>
        )}
      </div>
      {details && <small>{t('每条连接分别保存服务地址、密钥和默认值。选择模型后可以单独设置上限。')}</small>}
      {catalog.restricted && <small>{t('个人连接仅支持公网 HTTPS 服务。内网模型请联系管理员共享。')}</small>}
      <h3>API</h3>
      <label className="field">
        <strong>{t('聊天补全来源')}</strong>
        <select disabled={pending} value={id} onChange={(e) => pick(e.target.value)}>
          {(shared.length > 0 || publicModel) && <option value="shared">{t('共享模型')}</option>}
          {!endpoint && !provider && !publicModel && (
            <option disabled value={id}>
              {id ? t('连接不可用') : t('选择服务商')}
            </option>
          )}
          {endpoint && <option value={id}>{endpoint.name} · OpenAI Compatible</option>}
          {providers.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
              {p.configured ? ' ✓' : ''}
            </option>
          ))}
        </select>
      </label>
      {endpoint && (
        <div className="field">
          <strong>{t('服务地址')}</strong>
          <div className="connection-value">{endpoint.baseUrl}/models</div>
          <small>
            {t('连接默认值')} · {endpoint.contextWindow} / {endpoint.maxTokens}
          </small>
        </div>
      )}
      {provider && (
        <>
          {provider.endpoint && (
            <div className="field">
              <strong>{t('服务地址')}</strong>
              <div className="connection-value">
                {provider.endpoint}
                {compatible && '/models'}
              </div>
            </div>
          )}
          <div className="field">
            <strong>
              {provider.name} {provider.oauth || !provider.supportsKey ? 'OAuth' : t('API 密钥')}
            </strong>
            {!configured && provider.supportsKey && (
              <ol className="key-steps">
                <li>{t('从所选服务商获取 API 密钥。')}</li>
                <li>{t('点击钥匙图标，填写密钥和服务地址。')}</li>
              </ol>
            )}
            <div className="connection-tools">
              <div className="connection-value">
                <Icon
                  icon={configured ? faCheck : faXmark}
                  className={configured ? 'key-ok' : 'key-missing'}
                  size={18}
                />
                {keyState}
              </div>
              {provider.supportsKey && !provider.oauth && (
                <IconButton icon={faKey} disabled={disabled} label={t('设置密钥')} onClick={() => edit({ provider })} />
              )}
              {provider.source === 'local' && (
                <IconButton
                  icon={faTrashCan}
                  disabled={disabled}
                  label={t('移除密钥')}
                  onClick={() => remove(`/providers/${id}/key`, t('移除密钥'), t('删除本地密钥？'))}
                />
              )}
            </div>
          </div>
          {(provider.oauth || provider.supportsLogin) && (
            <div className="row">
              {provider.oauth ? (
                <button
                  type="button"
                  disabled={disabled}
                  onClick={() => remove(`/providers/${id}/oauth`, t('退出登录'), t('退出 OAuth 登录？'))}
                >
                  {t('退出登录')}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={disabled || !!login}
                  onClick={() =>
                    run(async () => {
                      const login = await request<{ id: string }>('/login', 'POST', { provider: id })
                      start(login.id)
                    })
                  }
                >
                  {t('通过 OAuth 登录')}
                </button>
              )}
            </div>
          )}
        </>
      )}
      {login && <Login props={props} id={login} done={() => start(undefined)} />}
      <section className="stack model-selection">
        {publicModel ? (
          <label className="field">
            <strong>{t('共享模型')}</strong>
            <select
              aria-label={t('模型')}
              value={configured ? name : ''}
              disabled={disabled}
              onChange={(e) => select({ id: 'shared', name: e.target.value })}
            >
              {!configured && (
                <option disabled value="">
                  {t('连接不可用')}
                </option>
              )}
              {shared.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
            </select>
            <small>{t('共享模型由管理员提供，使用时会将本次请求交给该模型服务。')}</small>
          </label>
        ) : compatible ? (
          <RemoteModels
            key={id}
            data={discover.data}
            error={discover.error}
            refresh={() => void discover.refetch()}
            busy={!configured || discover.isFetching}
            name={name}
            change={(name) => select({ id, name })}
          />
        ) : (
          provider && (
            <label className="field">
              <strong>
                {provider.name} {t('模型')}
              </strong>
              <select aria-label={t('模型')} value={name ? model : ''} onChange={(e) => select(split(e.target.value))}>
                <option value="" disabled>
                  {t('选择模型')}
                </option>
                {provider.models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name} · {split(m.id).name}
                  </option>
                ))}
              </select>
            </label>
          )
        )}
      </section>
      {endpoint && valid && (
        <ModelLimits
          key={`${model}/${endpoint.revision}`}
          discovering={discover.isFetching}
          endpoint={endpoint}
          model={name.trim()}
          props={props}
          disabled={disabled || discover.isFetching}
        />
      )}
      {valid && (
        <Drawer key={model} title={t('近期生成')}>
          <RecentGenerations model={model} />
        </Drawer>
      )}
      {limits.error && <small role="alert">{limits.error.message || t('无法检查模型支持。')}</small>}
      {limits.data && (
        <div className="field">
          <strong>{t('模型上限')}</strong>
          <div className="connection-value">
            {t('上下文长度')} {limits.data.contextWindow} · {t('最大回复')} {limits.data.maxTokens}
          </div>
        </div>
      )}
      {endpoint && currentSession()?.account.admin && (
        <Sharing key={endpoint.id} endpoint={endpoint} model={valid ? name.trim() : ''} props={props} />
      )}
      <footer className="row connection-actions">
        <button type="button" disabled={disabled || !valid} onClick={() => test('connect')}>
          {t('测试连接')}
        </button>
        <button
          type="button"
          className={chat ? undefined : 'primary'}
          disabled={disabled || !valid}
          onClick={() =>
            run(
              () => request('/app-settings', 'PATCH', { model }),
              t('默认模型已更新'),
              chat && !chat.options.model && hasDisplayProjection(chat)
                ? ['app', 'connections', 'chat']
                : ['app', 'connections'],
            )
          }
        >
          {t('设为默认模型')}
        </button>
        {chat && (
          <>
            <button type="button" className="primary" disabled={disabled || !valid} onClick={() => apply(model)}>
              {t('用于本会话')}
            </button>
            <button type="button" disabled={disabled || !chat.options.model} onClick={() => apply(null)}>
              {t('跟随默认')}
            </button>
          </>
        )}
      </footer>
      <div className="stack connection-probe">
        <div className="row">
          <button type="button" disabled={disabled || !valid} onClick={() => test('check')}>
            {t('检查预设')}
          </button>
          <button type="button" disabled={disabled || !valid} onClick={() => test('generate')}>
            {t('验证生成')}
          </button>
        </div>
        <small>{t('测试连接使用最多 128 Token 的短请求，保留认证和路由，忽略 OpenRouter 的自定义推理设置。')}</small>
        <small>{t('检查预设仅在本地计算。验证生成用当前预设的参数发一条测试请求，最多 512 Token，可能计费。')}</small>
        <small>{t('测试使用合成消息，不发送聊天、角色或预设正文，不执行工具和脚本。')}</small>
        {checked && (
          <div className="stack" role={checked.ok ? 'status' : 'alert'}>
            <strong>
              {checked.mode === 'connect' &&
              checked.providerStatus &&
              checked.providerStatus >= 200 &&
              checked.providerStatus < 300 &&
              checked.error
                ? `${t('连接已建立，但测试回复异常。')} ${checked.error}`
                : (checked.error ?? t(checked.mode === 'check' ? '静态检查完成，未请求模型' : '模型已返回正文'))}
            </strong>
            <small>
              {checked.preset && `${checked.preset} · `}
              {t('回复上限')} {checked.output}
              {checked.providerStatus && ` · HTTP ${checked.providerStatus}`}
              {checked.code && ` · ${checked.code}`}
            </small>
            <WireDetails sent={checked.sent} received={checked.received} />
            <Adjustments values={checked.adjustments} />
            {!!checked.unsupported.length && (
              <small>
                {t('未采用参数')} · {checked.unsupported.join(', ')}
              </small>
            )}
          </div>
        )}
      </div>
      <div className="model-summary">
        <div className="row muted">
          <span className={configured ? 'key-ok' : 'key-missing'} aria-hidden="true">
            ●
          </span>
          {keyState}
        </div>
        <small>
          {t('默认模型')} · {label(defaultModel)}
        </small>
        {chat && (
          <small>
            {t('本会话')} · {chat.options.model ? label(chat.options.model) : t('跟随默认')}
          </small>
        )}
      </div>
    </div>
  )
}

function RemoteModels({
  data,
  error,
  busy,
  name,
  change,
  refresh,
}: {
  data?: string[]
  error: Error | null
  busy: boolean
  name: string
  change: (name: string) => void
  refresh: () => void
}) {
  const t = useT()
  const [filter, search] = useState('')
  const [limit, show] = useState(50)
  const matches = (data ?? []).filter((m) => m.toLowerCase().includes(filter.toLowerCase().trim()))
  return (
    <>
      <label className="field">
        <strong>{t('模型')}</strong>
        <input value={name} placeholder={t('模型名称')} maxLength={200} onChange={(e) => change(e.target.value)} />
      </label>
      <div className="model-discovery">
        <button type="button" disabled={busy} onClick={refresh}>
          <Icon icon={faArrowsRotate} />
          {t('拉取模型')}
        </button>
        {data && data.length > 8 && (
          <input
            type="search"
            placeholder={t('搜索模型')}
            aria-label={t('搜索模型')}
            value={filter}
            onChange={(e) => {
              search(e.target.value)
              show(50)
            }}
          />
        )}
      </div>
      {error && (
        <small role="alert">
          {error.message} {t('也可以手动输入模型名称。')}
        </small>
      )}
      {data && !error && (
        <div className="stack model-choices">
          {matches.slice(0, limit).map((m) => (
            <button className="list-item" type="button" aria-pressed={m === name} key={m} onClick={() => change(m)}>
              {m}
              {m === name && <Icon icon={faCheck} />}
            </button>
          ))}
          {!matches.length && <small>{t('没有匹配的模型。')}</small>}
          {matches.length > limit && (
            <button type="button" onClick={() => show(limit + 50)}>
              {t('加载更多')}
            </button>
          )}
        </div>
      )}
    </>
  )
}
