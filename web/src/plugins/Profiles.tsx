import { useState } from 'react'
import { z } from 'zod'
import { valid } from '../../../shared/plugin-form.ts'
import { type PluginManifest, type PluginSetting, type PluginValues, visibleSetting } from '../../../shared/plugins.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'

type Profiles = NonNullable<NonNullable<PluginManifest['resources']>['profiles']>
const schema = z.array(
  z.strictObject({ name: z.string().trim().min(1).max(80), values: z.record(z.string(), z.string()) }),
)

export function ProfilesField({
  field,
  settings,
  values,
  activeValues,
  change,
  edit = false,
}: {
  field: Profiles
  settings?: PluginSetting[]
  values: PluginValues
  activeValues?: PluginValues
  change: (patch: PluginValues) => void
  edit?: boolean
}) {
  const t = useT()
  const ask = useConfirm()
  const [name, set] = useState('')
  const [error, fail] = useState('')
  const raw = String(values[field.field] ?? '[]')
  const data = schema.safeParse(parse(raw))
  if (!data.success) return <small role="alert">{t('预设格式无效。')}</small>
  const list = data.data
  const current = activeValues ?? values
  const matched = list.find((p) => field.keys.every((k) => (p.values[k] ?? '') === String(current[k] ?? '')))
  const selected = edit ? list.find((p) => p.name === name.trim()) : matched
  const visibleKeys = settings
    ? field.keys.filter((k) => {
        const def = settings.find((s) => s.key === k)
        return !def || visibleSetting(def, current, settings)
      })
    : field.keys
  const included = visibleKeys.map((k) => settings?.find((s) => s.key === k)?.label ?? k).join(' / ')

  function write(next: typeof list) {
    const value = JSON.stringify(next)
    if (value.length > 4000) return fail(t('预设存储已满。'))
    change({ [field.field]: value })
    fail('')
  }
  async function save() {
    const trimmed = name.trim()
    if (!trimmed) return
    const existing = list.find((p) => p.name === trimmed)
    if (existing && !(await ask({ title: t('覆盖同名预设？'), message: trimmed, confirmLabel: t('保存') }))) return
    const entry = { name: trimmed, values: Object.fromEntries(field.keys.map((k) => [k, String(current[k] ?? '')])) }
    write([...list.filter((p) => p !== existing), entry])
  }
  if (!list.length && !edit) return null
  return (
    <div className="stack">
      {list.length > 0 && (
        <label className="field">
          {edit ? field.label : t('本次使用的预设')}
          <div className="row">
            <select
              value={(edit ? (selected?.name ?? matched?.name) : matched?.name) ?? ''}
              onChange={(event) => {
                const item = list.find((p) => p.name === event.target.value)
                set(event.target.value)
                if (!item) return
                const patch: PluginValues = {}
                for (const key of field.keys) {
                  const def = settings?.find((f) => f.key === key)
                  const raw = item.values[key] ?? ''
                  const value =
                    def?.type === 'number' && raw.trim()
                      ? Number(raw)
                      : def?.type === 'boolean' && (raw === 'true' || raw === 'false')
                        ? raw === 'true'
                        : raw
                  if (!def || !valid(def, value)) return fail(t('预设格式无效。'))
                  patch[key] = value
                }
                fail('')
                change(patch)
              }}
            >
              <option disabled value="">
                {t('请选择')}
              </option>
              {list.map((item) => (
                <option key={item.name} value={item.name}>
                  {item.name}
                </option>
              ))}
            </select>
            {edit && (
              <button
                type="button"
                disabled={!selected}
                onClick={() => {
                  write(list.filter((p) => p !== selected))
                  set('')
                }}
              >
                {t('删除所选预设')}
              </button>
            )}
          </div>
        </label>
      )}
      {edit && (
        <>
          <input name={`setting.${field.field}`} type="hidden" value={raw} />
          <div className="row">
            <input
              aria-label={t('预设名称')}
              placeholder={t('预设名称')}
              maxLength={80}
              value={name}
              onChange={(e) => set(e.target.value)}
            />
            <button type="button" disabled={!name.trim()} onClick={() => void save()}>
              {t('保存当前预设')}
            </button>
          </div>
          <small>
            {t('包含字段')}：{included}
          </small>
          {error && <small role="alert">{error}</small>}
        </>
      )}
    </div>
  )
}

function parse(value: string): unknown {
  try {
    return JSON.parse(value)
  } catch {
    return null
  }
}
