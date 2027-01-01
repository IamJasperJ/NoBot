import { faChevronLeft, faMagnifyingGlass } from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { useId, useState } from 'react'
import { invalidFields } from '../../../shared/plugin-form.ts'
import {
  type PluginSetting,
  type PluginUpdate,
  type PluginValues,
  type PluginView,
  resolveValues,
  visibleSetting,
} from '../../../shared/plugins.ts'
import { type PanelProps, request, useAction } from '../api.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { useChoices } from './Choices.tsx'
import { Diagnostics } from './Diagnostics.tsx'
import { PluginPanel } from './Panel.tsx'
import { ProfilesField } from './Profiles.tsx'
import { Resources } from './Resources.tsx'
import { DefaultProfiles, SettingsForm } from './SettingsForm.tsx'
import { CharacterFields } from './StructuredFields.tsx'

export type DraftChange = { values: PluginValues } | { enabled: boolean } | { key: string; value?: string | null }

type Props = {
  plugin: PluginView
  props: PanelProps
  draft?: PluginUpdate
  change: (edit?: DraftChange) => boolean
  back?: () => void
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

export function Editor({ plugin, props, draft, change, back }: Props) {
  const t = useT()
  const cache = useQueryClient()
  const { run, pending } = useAction(props, 'plugins')
  const [query, search] = useState('')
  const [toggle, setToggle] = useState<boolean>()
  const [writing, setWriting] = useState(false)
  const { enabled, values, revision } = draft ?? plugin
  const secrets = draft?.secrets
  const stale = revision !== plugin.revision
  const retry = !draft && (!!plugin.error || plugin.enabled !== plugin.active)
  const term = query.trim().toLowerCase()
  const visible = plugin.settings.filter((f) => visibleSetting(f, values, plugin.settings))
  const resources = plugin.resources
  const discovery = useChoices(plugin, values, stale || !!secrets)
  const normalized = resolveValues(plugin.settings, values)
  const issues = normalized ? [] : invalidFields(plugin.settings, values)
  function patch(values: PluginValues) {
    if (change({ values })) return true
    props.notify(t('设置已变更，已保留当前草稿。请重新选择。'), 'warning')
    return false
  }

  const toggleOnly = !plugin.settings.length && !plugin.resources
  function save(nextEnabled = enabled) {
    if (stale || pending || writing || (!draft && !retry && nextEnabled === plugin.enabled)) return
    if (!normalized) {
      search('')
      return
    }
    const settings = normalized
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
          if (plugin.panel?.displaySources || saved.panel?.displaySources)
            await props.refresh(['chat', 'messages']).catch(props.onError)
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

  function special(field: PluginSetting, update: (value: string) => void) {
    if (field.type === 'secret')
      return (
        <SecretInput
          field={field}
          saved={
            !!plugin.secrets?.includes(field.key) &&
            (!field.urlKey || values[field.urlKey] === plugin.values[field.urlKey])
          }
          draft={secrets?.[field.key]}
          onChange={(value) => change({ key: field.key, value })}
        />
      )
    if (field.type === 'text' && field.byCharacter)
      return (
        <CharacterFields
          label={field.label}
          fields={field.byCharacter}
          chat={props.chat}
          raw={String(values[field.key] ?? field.default)}
          change={update}
        />
      )
    if (resources?.profiles?.field === field.key)
      return <ProfilesField edit field={resources.profiles} settings={plugin.settings} values={values} change={patch} />
    if (resources?.document === field.key && plugin.active)
      return (
        <Resources
          key={plugin.revision}
          plugin={plugin}
          fieldValue={String(values[field.key] ?? field.default)}
          draftValues={normalized}
          pick={update}
          setWriting={setWriting}
        />
      )
  }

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
              onChange={(e) => (toggleOnly ? save(e.target.checked) : change({ enabled: e.target.checked }))}
            />
            {t('启用插件')}
          </label>
        </div>
        {(visible.length > 6 || !!term || plugin.settingsUI) && (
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
            {!term && <small>{visible.length}</small>}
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
                disabled={pending || discovery.resources.some((r) => r.disabled || r.busy)}
                onClick={() => {
                  for (const g of discovery.resources) void g.refresh()
                }}
              >
                {resources.discover}
              </button>
              {!plugin.active ? (
                <small>{t('启用插件并保存后，可管理资源和读取服务选项。')}</small>
              ) : discovery.blocked ? (
                <small>{t('保存修改后可测试新配置。')}</small>
              ) : null}
            </div>
            {discovery.resources.map((g) => (
              <div key={g.id}>
                {g.busy && <small role="status">{t('正在读取…')}</small>}
                {g.error && <small role="alert">{g.error}</small>}
                {g.status && <small role="status">{g.status}</small>}
              </div>
            ))}
          </div>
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
        <fieldset disabled={pending || stale}>
          {!term && <DefaultProfiles plugin={plugin} values={values} patch={patch} />}
          <SettingsForm
            plugin={plugin}
            values={values}
            patch={patch}
            discovery={discovery}
            query={term}
            special={special}
          />
        </fieldset>
        {!term && plugin.active && <Diagnostics id={plugin.id} revision={plugin.revision} />}
      </div>
      {(!toggleOnly || retry) && (
        <footer className="plugin-actions">
          {!normalized ? (
            <small role="alert">
              {t('请检查设置中的无效值。')} {issues.map((field) => field.label).join(' · ')}
            </small>
          ) : (
            <small>
              {draft
                ? t('未保存')
                : `${plugin.enabled ? t('已启用') : t('已停用')} · ${plugin.active ? t('运行中') : t('未运行')}`}
            </small>
          )}
          {draft && (
            <button type="button" disabled={pending} onClick={() => change()}>
              {t('取消')}
            </button>
          )}
          <button
            type="submit"
            className="primary"
            disabled={!normalized || pending || writing || stale || (!draft && !retry)}
          >
            {retry ? t('重试') : t('保存修改')}
          </button>
        </footer>
      )}
    </form>
  )
}
