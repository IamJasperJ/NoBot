import { faChevronLeft, faMagnifyingGlass } from '@fortawesome/free-solid-svg-icons'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import {
  type PluginSetting,
  type PluginUpdate,
  type PluginValues,
  type PluginView,
  visibleSetting,
} from '../../../shared/plugins.ts'
import { type PanelProps, request, useAction } from '../api.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { PluginPanel } from './Panel.tsx'
import { ProfilesField } from './Profiles.tsx'
import { Resources, useResource } from './Resources.tsx'
import { CharacterFields, TemplateFields } from './StructuredFields.tsx'

type Props = {
  plugin: PluginView
  props: PanelProps
  draft?: PluginUpdate
  change: (next?: PluginUpdate) => void
  back?: () => void
}

export function SettingInput({
  field,
  value,
  options,
  name,
  change,
}: {
  field: Exclude<PluginSetting, { type: 'secret' }>
  value: string | number | boolean
  options?: string[]
  name?: string
  change: (value: string | boolean) => void
}) {
  const t = useT()
  const id = useId()
  if (field.type === 'boolean')
    return (
      <label>
        <input type="checkbox" name={name} checked={value === true} onChange={(e) => change(e.target.checked)} />
        {field.label}
      </label>
    )
  const str = String(value)
  return (
    <>
      <label className="field" htmlFor={id}>
        {field.label}
        {field.type === 'number' ? (
          <input
            id={id}
            name={name}
            type="number"
            min={field.min}
            max={field.max}
            step="any"
            required
            value={str}
            onChange={(e) => change(e.target.value)}
          />
        ) : field.type === 'select' ? (
          <select id={id} name={name} value={str} onChange={(e) => change(e.target.value)}>
            {field.options.map((option) => (
              <option key={option} value={option}>
                {option}
              </option>
            ))}
          </select>
        ) : field.multiline ? (
          <textarea
            id={id}
            name={name}
            rows={3}
            maxLength={4000}
            placeholder={field.placeholder}
            value={str}
            onChange={(e) => change(e.target.value)}
          />
        ) : (
          <input
            id={id}
            name={name}
            type="text"
            maxLength={4000}
            placeholder={field.placeholder}
            value={str}
            onChange={(e) => change(e.target.value)}
          />
        )}
      </label>
      {!!options?.length && (
        <select
          value={options.includes(str) ? str : ''}
          aria-label={`${field.label} · ${t('可用选项')}`}
          onChange={(e) => change(e.target.value)}
        >
          <option value="" disabled>
            {t('可用选项')}（{options.length}）
          </option>
          {options.map((item, i) => (
            <option value={item} key={i}>
              {item}
            </option>
          ))}
        </select>
      )}
    </>
  )
}

function SecretInput({
  field,
  saved,
  draft,
  onChange,
}: {
  field: Extract<PluginSetting, { type: 'secret' }>
  saved: boolean
  draft?: string | null
  onChange: (next?: string | null) => void
}) {
  const t = useT()
  const id = useId()
  const placeholder =
    draft === null ? t('保存后将清除已保存的密钥') : saved ? t('已保存密钥，留空保留') : field.placeholder
  return (
    <div className="field">
      <label htmlFor={id}>{field.label}</label>
      <div className="row">
        <input
          id={id}
          name={`secret.${field.key}`}
          type="password"
          autoComplete="new-password"
          maxLength={10000}
          placeholder={placeholder}
          value={typeof draft === 'string' ? draft : ''}
          onChange={(e) => onChange(e.target.value || undefined)}
        />
        {saved && draft !== null && (
          <button type="button" onClick={() => onChange(null)}>
            {t('清除密钥')}
          </button>
        )}
      </div>
    </div>
  )
}

function groupSettings(settings: PluginSetting[]) {
  const groups: { title: string; items: PluginSetting[] }[] = []
  for (const item of settings) {
    const title = item.section ?? ''
    const last = groups.at(-1)
    if (last && last.title === title) last.items.push(item)
    else groups.push({ title, items: [item] })
  }
  return groups
}

export function Editor({ plugin, props, draft, change, back }: Props) {
  const t = useT()
  const cache = useQueryClient()
  const { run, pending } = useAction(props, 'plugins')
  const [query, search] = useState('')
  const [toggle, setToggle] = useState<boolean>()
  const { busy: discovering, status: discoverText, error: discoverError, send } = useResource(plugin.id)
  const choicesKey = ['plugin-choices', plugin.id, plugin.revision]
  const { data: choices = {} } = useQuery<Record<string, string[]>>({
    queryKey: choicesKey,
    enabled: false,
    staleTime: Infinity,
  })

  const { enabled, values, revision } = draft ?? plugin
  const secrets = draft?.secrets
  const stale = revision !== plugin.revision
  const retry = !draft && (!!plugin.error || plugin.enabled !== plugin.active)
  const term = query.trim().toLowerCase()
  const visible = plugin.settings.filter((f) => visibleSetting(f, values, plugin.settings))
  const fields = new Set(
    visible.filter(
      (f) => !term || [f.label, f.key, f.description, f.section].some((text) => text?.toLowerCase().includes(term)),
    ),
  )
  const resources = plugin.resources
  const resourceField = resources?.document ?? plugin.settings[0]?.key
  const patch = (valuesPatch: PluginValues) =>
    change({ revision, enabled, values: { ...values, ...valuesPatch }, ...(secrets && { secrets }) })
  const patchSecret = (key: string, next?: string | null) => {
    const nextSecrets: Record<string, string | null> = { ...secrets }
    if (next === undefined) delete nextSecrets[key]
    else nextSecrets[key] = next
    change({ revision, enabled, values, ...(Object.keys(nextSecrets).length > 0 && { secrets: nextSecrets }) })
  }

  function normalizedSettings(): PluginValues {
    const settings: PluginValues = {}
    for (const field of plugin.settings) {
      if (field.type === 'secret') continue
      const value = values[field.key] ?? field.default
      settings[field.key] = field.type === 'number' ? Number(value) : value
    }
    return settings
  }

  const toggleOnly = !plugin.settings.length && !plugin.resources
  function save(nextEnabled = enabled) {
    if (stale || pending || (!draft && !retry && nextEnabled === plugin.enabled)) return
    const settings = normalizedSettings()
    if (toggleOnly) setToggle(nextEnabled)
    run(
      async () => {
        try {
          const saved = await request<PluginView>(`/plugins/${plugin.id}`, 'PUT', {
            revision,
            enabled: nextEnabled,
            values: settings,
            ...(secrets && { secrets }),
          })
          await cache.cancelQueries({ queryKey: ['/plugins'], exact: true })
          cache.setQueryData<PluginView[]>(['/plugins'], (list) =>
            list?.map((item) => (item.id === saved.id && item.revision <= saved.revision ? saved : item)),
          )
          return saved
        } finally {
          if (toggleOnly) setToggle(undefined)
        }
      },
      (saved) => {
        if (saved.error || saved.enabled !== saved.active) return
        change()
        props.notify(t('插件设置已保存'))
      },
    )
  }

  function renderField(field: PluginSetting, singleInGroup: boolean) {
    const manage = resources?.document && field.key === resourceField
    const profile = resources?.profiles
    const style = profile?.field === field.key
    const wide =
      manage ||
      style ||
      field.type === 'boolean' ||
      field.type === 'secret' ||
      (field.type === 'text' && field.multiline) ||
      singleInGroup
    const update = (value: string | boolean) => patch({ [field.key]: value })
    return (
      <div key={field.key} hidden={!fields.has(field)} className={wide ? 'plugin-wide' : ''}>
        {field.type === 'text' && field.byCharacter ? (
          <CharacterFields
            label={field.label}
            fields={field.byCharacter}
            chat={props.chat}
            raw={String(values[field.key])}
            change={update}
          />
        ) : style ? (
          <ProfilesField edit field={profile} settings={plugin.settings} values={values} change={patch} />
        ) : field.type === 'secret' ? (
          <>
            <SecretInput
              field={field}
              saved={
                !!plugin.secrets?.includes(field.key) &&
                (!field.urlKey || (values[field.urlKey] ?? '') === (plugin.values[field.urlKey] ?? ''))
              }
              draft={secrets?.[field.key]}
              onChange={(next) => patchSecret(field.key, next)}
            />
            {field.description && <small>{field.description}</small>}
          </>
        ) : (
          <>
            <SettingInput
              field={field}
              name={`setting.${field.key}`}
              value={values[field.key] ?? field.default}
              options={choices[field.key]}
              change={update}
            />
            {field.description && <small>{field.description}</small>}
            {manage && (
              <Resources
                plugin={plugin}
                fieldValue={String(values[field.key] ?? field.default)}
                draftValues={normalizedSettings()}
                pick={update}
              />
            )}
          </>
        )}
      </div>
    )
  }

  const hasSections = plugin.settings.some((f) => f.section)
  const sections = hasSections ? groupSettings(plugin.settings) : []

  return (
    <form
      aria-label={plugin.name}
      className="plugin-editor"
      onSubmit={(e) => {
        e.preventDefault()
        save()
      }}
      onInvalidCapture={() => search('')}
    >
      <div className="plugin-heading">
        <div className="plugin-title">
          {back && <IconButton icon={faChevronLeft} className="plugin-back" label={t('返回插件列表')} onClick={back} />}
          <h3>{plugin.name}</h3>
          <small>{plugin.version}</small>
          <label>
            <input
              name="enabled"
              type="checkbox"
              checked={toggle ?? enabled}
              disabled={pending || stale || toggle !== undefined}
              onChange={(e) =>
                toggleOnly
                  ? save(e.target.checked)
                  : change({ revision, enabled: e.target.checked, values, ...(secrets && { secrets }) })
              }
            />
            {t('启用插件')}
          </label>
        </div>
        {(visible.length > 6 || !!term) && (
          <label className="plugin-search">
            <Icon icon={faMagnifyingGlass} size={13} />
            <input
              type="search"
              placeholder={t('搜索设置')}
              aria-label={t('搜索设置')}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.preventDefault()
                if (e.key === 'Escape' && query) e.stopPropagation()
              }}
              value={query}
              onChange={(e) => search(e.target.value)}
            />
            <small>{term ? `${fields.size} / ${visible.length}` : visible.length}</small>
          </label>
        )}
      </div>
      <div className="plugin-scroll">
        {plugin.error && <small role="alert">{plugin.error}</small>}
        {stale && <small role="alert">{t('插件已在其他页面更新。取消草稿后可查看最新设置。')}</small>}
        {!term && plugin.description && <p>{plugin.description}</p>}
        {resources?.discover && (
          <div className="stack plugin-discover">
            <div className="row">
              <button
                type="button"
                disabled={!plugin.active || !!draft || pending || discovering}
                onClick={() =>
                  void send({ op: 'discover' }, (result) => {
                    if (result.choices) cache.setQueryData(choicesKey, result.choices)
                  })
                }
              >
                {resources.discover}
              </button>
              {!plugin.active ? (
                <small>{t('启用插件并保存后，可管理资源和读取服务选项。')}</small>
              ) : draft ? (
                <small>{t('保存修改后可测试新配置。')}</small>
              ) : null}
            </div>
            {discovering && <small role="status">{t('正在读取…')}</small>}
            {discoverError && <small role="alert">{discoverError}</small>}
            {discoverText && <small role="status">{discoverText}</small>}
          </div>
        )}
        {plugin.active && plugin.panel?.start === 'preset' && props.chat && (
          <small>
            {props.chat.scriptPreset ? t('当前预设的助手脚本随会话自动运行。') : t('当前预设没有启用的脚本。')}
          </small>
        )}
        {plugin.active && plugin.panel && !plugin.panel.start && (
          <PluginPanel
            plugin={plugin}
            panel={plugin.panel}
            values={values}
            patch={!stale && !pending ? patch : undefined}
            props={props}
          />
        )}
        {term && !fields.size && <p className="muted">{t('没有匹配的设置')}</p>}
        <fieldset disabled={pending || stale} className={hasSections ? 'plugin-sections' : 'plugin-fields'}>
          {hasSections
            ? sections.map((section, idx) => {
                const visibleCount = section.items.filter((f) => fields.has(f)).length
                const grid = section.items.every((f) => f.type === 'text' && f.template) ? (
                  <TemplateFields
                    label={section.title}
                    fields={section.items.filter((f) => fields.has(f))}
                    values={values}
                    change={patch}
                  />
                ) : (
                  <div className="plugin-fields">
                    {section.items.map((field) => renderField(field, visibleCount === 1))}
                  </div>
                )
                return (
                  <section key={section.title || `section-${idx}`} className="plugin-section" hidden={!visibleCount}>
                    {section.title && <h4>{t(section.title)}</h4>}
                    {grid}
                  </section>
                )
              })
            : plugin.settings.map((field) => renderField(field, fields.size === 1))}
        </fieldset>
      </div>
      {(!toggleOnly || retry) && (
        <footer className="plugin-actions">
          <small>
            {draft
              ? t('未保存')
              : `${plugin.enabled ? t('已启用') : t('已停用')} · ${plugin.active ? t('运行中') : t('未运行')}`}
          </small>
          {draft && (
            <button type="button" disabled={pending} onClick={() => change()}>
              {t('取消')}
            </button>
          )}
          <button type="submit" className="primary" disabled={pending || stale || (!draft && !retry)}>
            {retry ? t('重试') : t('保存修改')}
          </button>
        </footer>
      )}
    </form>
  )
}
