import {
  faArrowRightArrowLeft,
  faCheck,
  faCopy,
  faDice,
  faRotate,
  faRotateLeft,
} from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useId, useMemo, useState } from 'react'
import {
  type ChoiceUI,
  type FieldAction,
  type FieldUI,
  fieldError,
  fieldOptions,
  invalidFields,
  protectedFields,
  type SectionUI,
  templateSection,
  valid,
} from '../../../shared/plugin-form.ts'
import { type PluginSetting, type PluginValues, type PluginView, visibleSetting } from '../../../shared/plugins.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Amount, Toggle } from '../settings/controls.tsx'
import { Combo, type Discovery } from './Choices.tsx'
import { ProfileManager } from './ProfileManager.tsx'
import { ProfilesField } from './Profiles.tsx'
import { TemplateFields } from './StructuredFields.tsx'

const icons = {
  reset: faRotateLeft,
  swap: faArrowRightArrowLeft,
  copy: faCopy,
  refresh: faRotate,
  dice: faDice,
  apply: faCheck,
  patch: faCheck,
}
type Props = {
  plugin: PluginView
  values: PluginValues
  patch: (values: PluginValues) => boolean
  discovery: Discovery
  query?: string
  allowed?: string[]
  onRestoreGroup?: (keys: string[]) => void
  special?: (field: PluginSetting, change: (value: string) => void) => ReactNode
}
type InputProps = {
  field: Exclude<PluginSetting, { type: 'secret' }>
  ui?: FieldUI
  values: PluginValues
  options?: string[]
  change: (v: PluginValues[string]) => void
}
export function SettingInput({ children, ...props }: InputProps & { children?: ReactNode }) {
  const t = useT()
  const { field, values } = props
  const error = fieldError(field, values)
  const errorId = useId()
  return (
    <>
      {children ?? <Control {...props} errorId={error ? errorId : undefined} />}
      {error && (
        <small id={errorId} role="alert">
          {field.label} · {t(error)}
          {field.type === 'number' &&
            error === '请输入范围内的有效数值。' &&
            ` ${field.min ?? '−∞'} – ${field.max ?? '∞'}`}
        </small>
      )}
    </>
  )
}

function Control({ field: f, ui, values, options, change, errorId }: InputProps & { errorId?: string }) {
  const t = useT()
  const id = useId()
  const name = `setting.${f.key}`
  const value = values[f.key] ?? f.default
  if (f.type === 'boolean') return <Toggle label={f.label} value={value === true} change={change} />
  if (f.type === 'number' && ui?.range)
    return (
      <Amount
        slider={ui.range}
        label={f.label}
        min={f.min ?? -Infinity}
        max={f.max}
        step="any"
        value={typeof value === 'number' ? value : undefined}
        change={(v) => change(v ?? '')}
      />
    )
  if (f.type === 'text' && !f.multiline && (ui?.control === 'combobox' || options))
    return <Combo name={name} label={f.label} items={options} value={String(value)} change={change} />
  const input = { id, name, value: String(value), 'aria-invalid': !!errorId, 'aria-describedby': errorId }
  const choices = f.type === 'select' ? fieldOptions(f, values) : []
  return (
    <label className="field" htmlFor={id}>
      {f.label}
      {f.type === 'number' ? (
        <input
          {...input}
          type="number"
          min={f.min}
          max={f.max}
          step="any"
          required
          onChange={(e) => change(e.target.value === '' ? '' : e.target.valueAsNumber)}
        />
      ) : f.type === 'select' ? (
        <select {...input} onChange={(e) => change(e.target.value)}>
          {!choices.includes(input.value) && (
            <option disabled value={input.value}>
              {input.value} · {t('不兼容')}
            </option>
          )}
          {choices.map((o) => (
            <option key={o} value={o}>
              {o}
            </option>
          ))}
        </select>
      ) : f.multiline || f.template ? (
        <textarea
          {...input}
          rows={f.template ? 6 : 3}
          maxLength={4000}
          placeholder={f.placeholder}
          onChange={(e) => change(e.target.value)}
        />
      ) : (
        <input
          {...input}
          type="text"
          maxLength={4000}
          placeholder={f.placeholder}
          onChange={(e) => change(e.target.value)}
        />
      )}
    </label>
  )
}

function Derived({ item, index, patch }: { item: ChoiceUI; index: number; patch: Props['patch'] }) {
  const t = useT()
  if (item.control === 'select')
    return (
      <label className="field">
        {item.label}
        <select value={index} onChange={(e) => patch(item.options[Number(e.target.value)]!.values)}>
          <option disabled value={-1}>
            {t('自定义')}
          </option>
          {item.options.map((o, i) => (
            <option key={i} value={i}>
              {o.label}
            </option>
          ))}
        </select>
      </label>
    )
  return (
    <fieldset className="plugin-segments">
      <legend>{item.label}</legend>
      {item.options.map((o, i) => (
        <button type="button" key={i} aria-pressed={index === i} onClick={() => patch(o.values)}>
          {o.label}
        </button>
      ))}
      {index < 0 && <small>{t('自定义')}</small>}
    </fieldset>
  )
}

function layout(plugin: PluginView, allowed?: string[]) {
  const fields = new Map(plugin.settings.map((f) => [f.key, f]))
  const groups: SectionUI[] = []
  // Classify the original section before filtering by action grant or search.
  const included = new Set<string>()
  const permitted = (k: string) => !allowed || allowed.includes(k)
  const derived = new Set<string>()
  for (const section of plugin.settingsUI?.sections ?? []) {
    const items: SectionUI['items'] = []
    for (const item of section.items) {
      if ('field' in item) {
        if (permitted(item.field)) {
          items.push(item)
          included.add(item.field)
        }
      } else if (item.type === 'row') {
        const row = item.items.filter((i) => permitted(i.field))
        for (const i of row) included.add(i.field)
        if (row.length) items.push({ ...item, items: row })
      } else if (item.type === 'profiles') {
        const profile = plugin.resources?.profileSet ?? plugin.resources?.profiles
        if (profile?.keys.every(permitted)) items.push(item)
        if (plugin.resources?.profiles) included.add(plugin.resources.profiles.field)
      } else {
        const keys = Object.keys(item.options[0]!.values)
        if (keys.every(permitted)) {
          items.push(item)
          for (const k of keys) derived.add(k)
        }
      }
    }
    if (items.length)
      groups.push({ ...section, items, presentation: templateSection(section, fields) ? 'templates' : 'fields' })
  }
  let last: SectionUI | undefined
  for (const f of plugin.settings) {
    if (!permitted(f.key) || included.has(f.key) || derived.has(f.key)) continue
    const label = f.section ?? ''
    if (!last || last.label !== label) {
      last = { id: `_${groups.length}`, label, items: [] }
      groups.push(last)
    }
    last.items.push({ field: f.key })
  }
  for (const group of groups)
    if (!group.presentation) group.presentation = templateSection(group, fields) ? 'templates' : 'fields'
  return { fields, groups, derivedOnly: new Set([...derived].filter((k) => !included.has(k))) }
}

export function DefaultProfiles({
  plugin,
  values,
  patch,
  allowed,
}: Pick<Props, 'plugin' | 'values' | 'patch' | 'allowed'>) {
  if (plugin.settingsUI?.sections.some((group) => group.items.some((i) => 'type' in i && i.type === 'profiles')))
    return null
  if (!allowed && !plugin.resources?.profileSet) return null
  return <ProfileControl plugin={plugin} values={values} patch={patch} allowed={allowed} />
}

function ProfileControl({ plugin, values, patch, allowed }: Pick<Props, 'plugin' | 'values' | 'patch' | 'allowed'>) {
  const { profiles, profileSet } = plugin.resources ?? {}
  const spec = profileSet ?? profiles
  if (!spec || (allowed && !spec.keys.every((key) => allowed.includes(key)))) return null
  return profiles ? (
    <ProfilesField
      edit={!allowed}
      field={profiles}
      settings={plugin.settings}
      values={allowed ? plugin.values : values}
      activeValues={values}
      change={patch}
    />
  ) : (
    <ProfileManager plugin={plugin} values={values} patch={patch} readOnly={!!allowed} />
  )
}

export function SettingsForm({
  plugin,
  values,
  query = '',
  allowed,
  discovery,
  patch,
  special,
  onRestoreGroup,
}: Props) {
  const t = useT()
  const [expanded, setExpanded] = useState<Record<string, boolean>>({})
  const [failure, fail] = useState('')
  const { fields, groups, derivedOnly } = useMemo(() => layout(plugin, allowed), [plugin, allowed])
  const locked = protectedFields(plugin.settings, plugin.actions)
  const matches = (...parts: (string | undefined)[]) => !query || parts.some((p) => p?.toLowerCase().includes(query))
  const errors = new Set(invalidFields(plugin.settings, values).map((f) => f.key))
  const visible = (k: string) => visibleSetting(fields.get(k)!, values, plugin.settings)
  const writable = (k: string) => !locked.has(k) && (!allowed || allowed.includes(k))
  function permitted(action: FieldAction) {
    if (action.operation === 'swap') return writable(action.with)
    if (action.operation === 'patch') return Object.keys(action.values).every(writable)
    return true
  }
  function actionButton(a: FieldAction, f: PluginSetting, i: number) {
    if (!permitted(a)) return null
    const group = a.operation === 'refresh' ? discovery.resources.find((g) => g.id === a.group) : undefined
    async function run() {
      fail('')
      if (a.operation === 'refresh') {
        await Promise.all((group ? [group] : discovery.resources).map((g) => g.refresh()))
        return
      }
      if (f.type === 'secret' || !writable(f.key)) return
      if (a.operation === 'copy') {
        try {
          await navigator.clipboard.writeText(String(values[f.key] ?? f.default))
        } catch {
          fail(t('复制失败'))
        }
        return
      }
      const next =
        a.operation === 'patch'
          ? a.values
          : a.operation === 'swap'
            ? { [f.key]: values[a.with]!, [a.with]: values[f.key]! }
            : { [f.key]: f.default }
      if (!Object.entries(next).every(([k, v]) => writable(k) && valid(fields.get(k)!, v)))
        return fail(t('操作超出字段范围，未修改设置。'))
      patch(next)
    }
    return (
      <IconButton
        key={i}
        icon={icons[a.icon ?? a.operation]}
        label={a.label}
        onClick={() => void run()}
        disabled={
          a.operation === 'refresh' && (group ? [group] : discovery.resources).some((r) => r.disabled || r.busy)
        }
      />
    )
  }
  function current(k: string) {
    const f = fields.get(k)!
    return f.type === 'secret' ? '' : (values[k] ?? f.default)
  }
  function field(ui: FieldUI, single = false) {
    const f = fields.get(ui.field)!
    const change = (v: PluginValues[string]) => patch({ [f.key]: v })
    const custom = special?.(f, change)
    const wide =
      ui.span === 2 ||
      (!ui.span &&
        (single ||
          f.type === 'secret' ||
          f.type === 'boolean' ||
          (f.type === 'text' && (f.multiline || f.byCharacter)) ||
          plugin.resources?.document === f.key ||
          plugin.resources?.profiles?.field === f.key))
    const actions = [...(ui.actions ?? [])]
    const source = ui.source ?? ui.field
    if (ui.control === 'combobox' && !actions.some((a) => a.operation === 'refresh'))
      actions.push({
        operation: 'refresh',
        label: t('刷新选项'),
        group: discovery.resources.find((g) => g.keys.includes(source))?.id,
      })
    return (
      <div key={f.key} className={wide ? 'plugin-wide' : ''}>
        <div className="plugin-field-line">
          <div>
            {f.type === 'secret' ? (
              custom
            ) : (
              <SettingInput
                field={f}
                ui={ui}
                values={values}
                options={locked.has(f.key) ? undefined : discovery.choices[source]}
                change={change}
              >
                {custom}
              </SettingInput>
            )}
          </div>
          {actions.map((a, i) => actionButton(a, f, i))}
        </div>
        {f.description &&
          (ui.help === 'collapsed' ? (
            <details>
              <summary>{t('帮助')}</summary>
              <small>{f.description}</small>
            </details>
          ) : (
            <small>{f.description}</small>
          ))}
      </div>
    )
  }
  const sections = groups.map((group) => {
    const match = (k: string) => {
      const f = fields.get(k)!
      return (
        (!allowed && errors.has(k)) ||
        (visible(k) && (errors.has(k) || matches(group.label, k, f.label, f.description)))
      )
    }
    const rendered: ReactNode[] = []
    let selectedLabel: string | undefined
    const keys = new Set<string>()
    // A temporary override can become hidden after a change to another field.
    const restore = new Set<string>()
    for (const item of group.items) {
      if ('field' in item) {
        restore.add(item.field)
        if (!match(item.field)) continue
        keys.add(item.field)
        if (group.presentation !== 'templates') rendered.push(field(item, group.items.length === 1))
      } else if (item.type === 'row') {
        for (const i of item.items) restore.add(i.field)
        const row = item.items.filter((i) => match(i.field))
        if (!row.length) continue
        for (const i of row) keys.add(i.field)
        rendered.push(
          <div key={rendered.length} className="plugin-wide plugin-inline">
            {row.map((i) => field(i))}
          </div>,
        )
      } else if (item.type === 'profiles') {
        const spec = plugin.resources?.profileSet ?? plugin.resources?.profiles
        if (spec && matches(group.label, spec.label)) {
          for (const key of spec.keys) restore.add(key)
          rendered.push(
            <div key="profile-slot" className="plugin-wide">
              <ProfileControl plugin={plugin} values={values} patch={patch} allowed={allowed} />
            </div>,
          )
        }
      } else {
        const targets = Object.keys(item.options[0]!.values)
        for (const k of targets) restore.add(k)
        if (
          !targets.every(visible) ||
          (!matches(group.label, item.label, ...item.options.map((o) => o.label)) && !targets.some(match))
        )
          continue
        for (const k of targets) keys.add(k)
        const index = item.options.findIndex((o) => targets.every((k) => o.values[k] === current(k)))
        if (group.summary && !Array.isArray(group.summary) && group.summary.choice === item.id)
          selectedLabel = item.options[index]?.label ?? t('自定义')
        rendered.push(
          <div className="plugin-wide" key={rendered.length}>
            <Derived item={item} index={index} patch={patch} />
          </div>,
        )
      }
    }
    if (!rendered.length && !keys.size) return null
    const members = [...keys].map((k) => fields.get(k)!)
    const defaults = Object.fromEntries(
      members.flatMap((f) => (f.type !== 'secret' && writable(f.key) ? [[f.key, f.default]] : [])),
    )
    const reset = onRestoreGroup ? [...restore].filter(writable) : Object.keys(defaults)
    const body =
      group.presentation === 'templates' ? (
        <TemplateFields
          label={group.label}
          fields={members}
          values={values}
          change={patch}
          render={(key) => field(group.items.find((i): i is FieldUI => 'field' in i && i.field === key)!, true)}
        />
      ) : (
        <div className="plugin-fields">{rendered}</div>
      )
    const invalid = members.some((f) => errors.has(f.key))
    const open = !!query || invalid || (expanded[group.id] ?? group.defaultOpen ?? true)
    const summary = Array.isArray(group.summary)
      ? group.summary
          .filter((k) => keys.has(k))
          .map((k) => String(current(k)))
          .join(' · ')
      : selectedLabel
    if (!group.label) return <div key={group.id}>{body}</div>
    return (
      <section key={group.id} className="plugin-section">
        <div className="spread">
          {group.collapsible ? (
            <button
              type="button"
              aria-expanded={open}
              disabled={!!query || invalid}
              onClick={() => setExpanded({ ...expanded, [group.id]: !open })}
            >
              {open ? '▾' : '▸'} {t(group.label)}
            </button>
          ) : (
            <h4>{t(group.label)}</h4>
          )}
          {group.collapsible && !open && summary && <small>{summary}</small>}
          {(group.collapsible || onRestoreGroup) && open && !query && !!reset.length && (
            <IconButton
              icon={faRotateLeft}
              label={t(onRestoreGroup ? '还原本组' : '重置分组')}
              onClick={() => (onRestoreGroup ? onRestoreGroup(reset) : patch(defaults))}
            />
          )}
        </div>
        {(!group.collapsible || open) && body}
      </section>
    )
  })
  return (
    <div className="plugin-sections">
      {failure && <small role="alert">{failure}</small>}
      {[...derivedOnly]
        .filter((k) => errors.has(k) && (!allowed || visible(k)))
        .map((key) => field({ field: key }, true))}
      {sections}
      {query && !sections.some(Boolean) && <p>{t('没有匹配的设置')}</p>}
    </div>
  )
}
