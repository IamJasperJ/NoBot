import { useT } from '../i18n.ts'
import type { Face } from './controls.tsx'

export function PersonaCandidates({
  available,
  value,
  change,
  disabled,
}: {
  available: Face[]
  value: string[]
  change: (next: string[]) => void
  disabled: boolean
}) {
  const t = useT()
  const selected = new Set(value)
  const options = available.filter((p) => !selected.has(p.id))
  const names = new Map(available.map((p) => [p.id, p.name]))
  return (
    <div className="stack">
      <label className="field">
        {t('候选人设')}
        <select
          disabled={disabled || !options.length || value.length >= 100}
          value=""
          onChange={(e) => change([...value, e.target.value])}
        >
          <option disabled value="">
            {t('添加候选人设')}
          </option>
          {options.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </label>
      {value.length > 0 && (
        <div className="row card-tags">
          {value.map((id) => (
            <button
              key={id}
              type="button"
              disabled={disabled}
              title={t('移除候选人设')}
              onClick={() => change(value.filter((p) => p !== id))}
            >
              {names.get(id) ?? t('人设不可用')} ×
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
