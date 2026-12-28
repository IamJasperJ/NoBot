import { useState } from 'react'
import { z } from 'zod'
import type { PluginSetting, PluginValues } from '../../../shared/plugins.ts'
import type { Chat } from '../api.ts'
import { useT } from '../i18n.ts'

const records = z.record(z.string().uuid(), z.record(z.string(), z.string()))
export function CharacterFields({
  fields,
  label,
  chat,
  raw,
  change,
}: {
  label: string
  fields: { key: string; label: string }[]
  chat: Chat | null
  raw: string
  change: (s: string) => void
}) {
  const t = useT()
  const actors = chat?.members.filter((m) => m.controller === 'ai') ?? []
  const [selected, select] = useState('')
  const [full, setFull] = useState(false)
  const actor = actors.find((a) => a.characterId === selected) ?? actors[0]
  if (!actor) return <small>{t('请先打开有角色的会话。')}</small>
  let all: ReturnType<typeof records.parse>
  try {
    all = records.parse(JSON.parse(raw))
  } catch {
    return <small role="alert">{t('角色设置格式无效。')}</small>
  }
  const id = actor.characterId
  const current = all[id] ?? {}
  function update(next: typeof current) {
    const json = JSON.stringify({ ...all, [id]: Object.values(next).some(Boolean) ? next : undefined })
    setFull(json.length > 4000)
    if (json.length <= 4000) change(json)
  }
  return (
    <details>
      <summary>
        {t(label)} · {actor.data.name}
      </summary>
      <div className="stack">
        {actors.length > 1 && (
          <select aria-label={t('使用角色')} value={id} onChange={(e) => select(e.target.value)}>
            {actors.map((a) => (
              <option key={a.characterId} value={a.characterId}>
                {a.data.name}
              </option>
            ))}
          </select>
        )}
        {fields.map(({ key, label }) => (
          <label className="field" key={key}>
            {t(label)}
            <textarea
              rows={2}
              value={current[key] ?? ''}
              onChange={(e) => update({ ...current, [key]: e.target.value })}
            />
          </label>
        ))}
        {full && <small role="alert">{t('预设存储已满。')}</small>}
      </div>
    </details>
  )
}

export function TemplateFields({
  label,
  fields,
  values,
  change,
}: {
  label: string
  fields: PluginSetting[]
  values: PluginValues
  change: (patch: PluginValues) => void
}) {
  const t = useT()
  const [selected, select] = useState('')
  const item = fields.find((f) => f.key === selected) ?? fields[0]
  if (item?.type !== 'text') return null
  const text = String(values[item.key] ?? item.default)
  return (
    <div className="stack">
      <div className="row">
        <select aria-label={t(label)} value={item.key} onChange={(e) => select(e.target.value)}>
          {fields.map((f) => (
            <option key={f.key} value={f.key}>
              {f.label}
            </option>
          ))}
        </select>
        <button type="button" disabled={text === item.default} onClick={() => change({ [item.key]: item.default })}>
          {t('恢复默认模板')}
        </button>
      </div>
      <textarea
        aria-label={item.label}
        rows={6}
        maxLength={4000}
        required
        value={text}
        onChange={(e) => change({ [item.key]: e.target.value })}
      />
    </div>
  )
}
