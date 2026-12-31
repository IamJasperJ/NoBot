import { type CSSProperties, type ReactNode, useId, useState } from 'react'
import { useT } from '../i18n.ts'

export function Drawer({ title, children }: { title: string; children: ReactNode }) {
  const [expanded, expand] = useState(false)
  return (
    <details onToggle={(e) => expand(e.currentTarget.open)}>
      <summary>{title}</summary>
      {expanded && <div className="stack">{children}</div>}
    </details>
  )
}

export function Toggle({
  label,
  value,
  change,
  disabled,
}: {
  label: string
  value?: boolean
  change: (v: boolean) => void
  disabled?: boolean
}) {
  return (
    <label>
      <input type="checkbox" checked={!!value} onChange={(e) => change(e.target.checked)} disabled={disabled} />
      {label}
    </label>
  )
}

export function Choice<T extends string>({
  label,
  value,
  options,
  change,
}: {
  label: string
  value: T
  options: Record<T, string>
  change: (v: T) => void
}) {
  const t = useT()
  return (
    <label className="field">
      {label}
      <select value={value} onChange={(e) => change(e.target.value as T)}>
        {(Object.keys(options) as T[]).map((k) => (
          <option key={k} value={k}>
            {t(options[k])}
          </option>
        ))}
      </select>
    </label>
  )
}

export const roles = { system: 'System', user: 'User', assistant: 'Assistant' }
export function flip<T>(values: readonly T[], value: T) {
  return values.includes(value) ? values.filter((v) => v !== value) : [...values, value]
}

export function Amount({
  label,
  value,
  min = 0,
  max,
  step = '1',
  range,
  slider,
  unit,
  note,
  placeholder,
  change,
}: {
  label: string
  value?: number
  min?: number
  max?: number
  step?: string
  range?: number
  slider?: { min: number; max: number; step: number }
  unit?: string
  note?: string
  placeholder?: string
  change: (v?: number) => void
}) {
  const id = useId()
  const lower = slider?.min ?? min
  const upper = slider?.max ?? Math.max(range ?? min, value ?? min)
  const position = value ?? (Number.isFinite(Number(placeholder)) ? Number(placeholder) : (lower + upper) / 2)
  const progress = upper > lower ? (Math.min(upper, Math.max(lower, position)) - lower) / (upper - lower) : 0
  const description = note ? `${id}-note` : undefined
  return (
    <div className={slider || range ? 'numeric-setting slider-counter' : 'numeric-setting'}>
      <label htmlFor={id}>
        {label}
        {unit && <span className="unit">{unit}</span>}
      </label>
      {(slider || !!range) && (
        <input
          type="range"
          min={lower}
          max={upper}
          step={slider?.step ?? (step === 'any' ? 0.01 : step)}
          aria-label={label}
          aria-describedby={description}
          aria-valuetext={value === undefined ? placeholder : undefined}
          value={Math.min(upper, Math.max(lower, position))}
          style={{ '--progress': `${progress * 100}%` } as CSSProperties}
          onChange={(e) => change(e.target.valueAsNumber)}
        />
      )}
      <input
        type="number"
        id={id}
        aria-label={label}
        aria-describedby={description}
        min={Number.isFinite(min) ? min : undefined}
        required={!!slider}
        max={max}
        step={step}
        value={value ?? ''}
        placeholder={placeholder}
        onChange={(e) => change(e.target.value === '' ? undefined : e.target.valueAsNumber)}
      />
      {note && <small id={description}>{note}</small>}
    </div>
  )
}

// Keep drafts only in the current tab. When an asynchronous submission completes, do not discard newer text entered by the user.
export function useDraft<T>(store: Map<string, T>, key: string) {
  const [draft, update] = useState(() => store.get(key))
  function set(next: T | undefined) {
    if (next !== undefined) store.set(key, next)
    else if (store.get(key) === draft) store.delete(key)
    update(store.get(key))
  }
  return [draft, set] as const
}

export const jsonFileLimit = 10_000_000
export async function readJSON(file: File, t: ReturnType<typeof useT>): Promise<unknown> {
  if (file.size > jsonFileLimit) throw new Error(t('文件过大。'))
  try {
    return JSON.parse(await file.text())
  } catch {
    throw new Error(t('无法解析 JSON 文件。'))
  }
}

export function saveJSON(name: string, data: unknown) {
  saveFile(`${name}.json`, new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }))
}

export function saveFile(name: string, content: Blob) {
  const url = URL.createObjectURL(content)
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
