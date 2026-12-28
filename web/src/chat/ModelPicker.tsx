import {
  faArrowsRotate,
  faCheck,
  faChevronUp,
  faPencil,
  faSliders,
  faStar,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { useLayoutEffect, useRef, useState } from 'react'
import type { Chat, PanelProps } from '../api.ts'
import {
  available,
  type Catalog,
  describe,
  split,
  useDiscovery,
  useLibrary,
  useModelBinding,
} from '../connections/catalog.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { usePopup } from '../usePopup.ts'
import './model-picker.css'

type Props = {
  chat: Chat
  model: string
  defaultModel: string
  catalog: Catalog
  disabled: boolean
  configure: () => void
  done: () => void
  onError: PanelProps['onError']
}

export function ModelPicker(props: Props) {
  const { chat, catalog, model, disabled } = props
  const t = useT()
  const { root, trigger, id, expanded, expand } = usePopup()
  const title = describe(catalog, model, t('连接不可用'))
  const compactTitle = split(model).id === 'compatible' ? split(model).name : title
  const alias = catalog.library.find((p) => p.model === model)?.alias
  const scope = chat.options.model ? t('本会话') : t('跟随默认')
  return (
    <div className="model-picker" ref={root}>
      <button
        className="model-trigger"
        type="button"
        ref={trigger}
        aria-label={t('切换会话模型')}
        title={title}
        disabled={disabled}
        aria-expanded={expanded}
        aria-controls={expanded ? id : undefined}
        onClick={() => expand(!expanded)}
      >
        <span>{scope}</span>
        <strong>{alias ? `${alias} · ${compactTitle}` : compactTitle}</strong>
        <Icon icon={faChevronUp} size={10} />
      </button>
      {expanded && (
        <section className="model-popup" id={id} aria-label={t('切换会话模型')}>
          <Choices
            {...props}
            configure={() => {
              expand(false)
              props.configure()
            }}
            done={() => {
              expand(false)
              props.done()
            }}
          />
        </section>
      )}
    </div>
  )
}

function Choices({ chat, model, defaultModel, catalog, disabled, onError, configure, done }: Props) {
  const t = useT()
  const label = (value: string) => describe(catalog, value, t('连接不可用'))
  const { providers, endpoints, shared, library } = catalog
  const sources = [
    ...endpoints,
    ...providers.filter((p) => p.configured),
    ...(shared.length ? [{ id: 'shared', name: t('共享模型') }] : []),
  ]
  const [chosen, chooseSource] = useState(split(model).id)
  const source = sources.some((s) => s.id === chosen) ? chosen : (sources[0]?.id ?? '')
  const [term, search] = useState('')
  const [editing, edit] = useState<string>()
  const aliasField = useRef<HTMLInputElement>(null)
  useLayoutEffect(() => {
    if (editing) aliasField.current?.select()
  }, [editing])
  const [limit, show] = useState(40)
  const remote = source === 'compatible' || endpoints.some((p) => p.id === source)
  const discovery = useDiscovery(catalog, source)
  const binding = useModelBinding(chat, onError)
  const preference = useLibrary(onError)
  const busy = disabled || binding.isPending || preference.isPending
  if (!sources.length)
    return (
      <button type="button" onClick={configure}>
        {t('配置连接')}
      </button>
    )
  const prefs = new Map(library.map((item) => [item.model, item]))
  const models = remote
    ? (discovery.data ?? []).map((name) => `${source}/${name}`)
    : source === 'shared'
      ? shared.map((item) => `shared/${item.id}`)
      : (providers.find((p) => p.id === source)?.models.map((item) => item.id) ?? [])
  const query = term.trim().toLowerCase()
  const matches = (value: string) =>
    !query || [label(value), prefs.get(value)?.alias].some((s) => s?.toLowerCase().includes(query))
  const saved = library.filter((p) => available(catalog, p.model) && matches(p.model))
  const groups = [
    { title: t('收藏的模型'), list: saved.filter((p) => p.favorite).map((p) => p.model) },
    { title: t('最近使用'), list: saved.filter((p) => !p.favorite && p.recent).map((p) => p.model) },
    {
      title: t('可用模型'),
      list: [
        ...new Set([...(available(catalog, model) ? [model] : []), ...saved.map((p) => p.model), ...models]),
      ].filter((p) => split(p).id === source && matches(p) && !prefs.get(p)?.favorite && !prefs.get(p)?.recent),
    },
  ]
  const bind = (next: string | null) => binding.mutate(next, { onSuccess: done })
  function row(value: string) {
    const pref = prefs.get(value)
    const title = label(value)
    if (editing === value)
      return (
        <form
          className="model-entry"
          key={value}
          onSubmit={(event) => {
            event.preventDefault()
            preference.mutate(
              { model: value, alias: String(new FormData(event.currentTarget).get('alias') ?? '') },
              { onSuccess: () => edit(undefined) },
            )
          }}
        >
          <input
            ref={aliasField}
            name="alias"
            maxLength={60}
            aria-label={t('模型别名')}
            placeholder={title}
            defaultValue={pref?.alias}
          />
          <button disabled={busy} type="submit">
            {t('保存')}
          </button>
          <IconButton icon={faXmark} label={t('取消')} onClick={() => edit(undefined)} />
        </form>
      )
    return (
      <div className="model-entry" key={value}>
        <button
          type="button"
          className="model-option"
          title={title}
          aria-pressed={model === value}
          disabled={busy || chat.options.model === value}
          onClick={() => bind(value)}
        >
          <span>{pref?.alias || title}</span>
          {pref?.alias && <small>{title}</small>}
          {model === value && <Icon icon={faCheck} size={13} />}
        </button>
        <IconButton icon={faPencil} label={t('编辑模型别名')} disabled={busy} onClick={() => edit(value)} />
        <IconButton
          icon={faStar}
          label={pref?.favorite ? t('取消收藏模型') : t('收藏模型')}
          aria-pressed={!!pref?.favorite}
          disabled={busy}
          onClick={() => preference.mutate({ model: value, favorite: !pref?.favorite })}
        />
      </div>
    )
  }
  const remaining = groups.some((group) => group.list.length > limit)
  return (
    <>
      <div className="model-entry">
        <select
          aria-label={t('模型连接')}
          value={source}
          onChange={(e) => {
            chooseSource(e.target.value)
            search('')
            show(40)
          }}
        >
          {!sources.some((p) => p.id === source) && (
            <option value={source} disabled>
              {t('连接不可用')}
            </option>
          )}
          {sources.map((p) => (
            <option value={p.id} key={p.id}>
              {p.name}
            </option>
          ))}
        </select>
        {remote && (
          <IconButton
            icon={faArrowsRotate}
            label={t('拉取模型')}
            disabled={discovery.isFetching}
            onClick={() => void discovery.refetch()}
          />
        )}
        <IconButton icon={faSliders} label={t('配置连接')} onClick={configure} />
      </div>
      <input
        type="search"
        aria-label={t('搜索模型')}
        placeholder={t('搜索模型或别名')}
        value={term}
        onChange={(e) => {
          search(e.target.value)
          show(40)
        }}
      />
      <div className="model-options">
        <button
          type="button"
          className="model-default"
          disabled={busy || !chat.options.model}
          onClick={() => bind(null)}
        >
          {t('跟随默认')} · {label(defaultModel)}
        </button>
        {groups.map(
          (group) =>
            group.list.length > 0 && (
              <section key={group.title}>
                <h4>{group.title}</h4>
                {group.list.slice(0, limit).map(row)}
              </section>
            ),
        )}
        {discovery.isFetching && <small>{t('加载中…')}</small>}
        {discovery.error && <small role="alert">{discovery.error.message || t('无法加载模型。')}</small>}
        {!discovery.isFetching && !groups.some((g) => g.list.length > 0) && <small>{t('没有匹配的模型。')}</small>}
        {remaining && (
          <button type="button" onClick={() => show(limit + 40)}>
            {t('加载更多')}
          </button>
        )}
      </div>
    </>
  )
}
