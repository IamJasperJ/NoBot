import { useQueries } from '@tanstack/react-query'
import { useId, useMemo, useState } from 'react'
import { fieldError } from '../../../shared/plugin-form.ts'
import type { PluginValues, PluginView, ResourceResult } from '../../../shared/plugins.ts'
import { request } from '../api.ts'
import { useT } from '../i18n.ts'

export function useChoices(plugin: PluginView, values: PluginValues, blocked = false) {
  const groups = plugin.resources?.discovery ?? (plugin.resources?.discover ? [{ id: '', keys: [], inputs: [] }] : [])
  const changedAddress = plugin.settings.some(
    (f) => f.type === 'secret' && f.urlKey && values[f.urlKey] !== plugin.values[f.urlKey],
  )
  const queries = groups.map((g) => {
    const inputs = Object.fromEntries((g.inputs ?? []).map((k) => [k, values[k]]))
    const disabled =
      blocked ||
      !plugin.active ||
      changedAddress ||
      Object.keys(inputs).some((k) => !!fieldError(plugin.settings.find((f) => f.key === k)!, values))
    return {
      disabled,
      queryKey: ['plugin-choices', plugin.id, plugin.revision, g.id, inputs],
      enabled: false,
      retry: false,
      staleTime: Infinity,
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const result = await request<ResourceResult>(
          `/plugins/${plugin.id}/resources`,
          'POST',
          g.id ? { op: 'discover', group: g.id, revision: plugin.revision, values: inputs } : { op: 'discover' },
          signal,
        )
        if (result.error) throw new Error(result.error)
        return result
      },
    }
  })
  const results = useQueries({ queries })
  const choices: Record<string, string[]> = {}
  const resources = groups.map((g, i) => {
    const result = results[i]!
    const disabled = queries[i]!.disabled
    if (!disabled)
      for (const [key, items] of Object.entries(result.data?.choices ?? {}))
        if (!g.id || g.keys.includes(key)) choices[key] = items
    return {
      ...g,
      disabled,
      busy: result.isFetching,
      status: disabled ? undefined : result.data?.message,
      error: result.error?.message,
      refresh: () => result.refetch({ cancelRefetch: false }),
    }
  })
  return { choices, resources, blocked: blocked || changedAddress }
}
export type Discovery = ReturnType<typeof useChoices>

// Bound the rendered list and keep manual values intact when an endpoint drops a choice.
export function Combo({
  label,
  value,
  items,
  change,
  name,
}: {
  label: string
  name?: string
  value: string
  items?: string[]
  change: (value: string) => void
}) {
  const t = useT()
  const id = useId()
  const [open, show] = useState(false)
  const [query, search] = useState('')
  const [active, focus] = useState(-1)
  const known = useMemo(() => items && new Set(items), [items])
  const matches: string[] = []
  if (open && known) {
    const term = query.toLowerCase()
    for (const item of known) {
      if (!term || item.toLowerCase().includes(term)) matches.push(item)
      if (matches.length === 100) break
    }
  }
  function close() {
    show(false)
    search('')
    focus(-1)
  }
  function pick(item: string) {
    change(item)
    close()
  }
  return (
    <div className="field plugin-combo">
      <label htmlFor={id}>{label}</label>
      <input
        id={id}
        name={name}
        role="combobox"
        autoComplete="off"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={`${id}-list`}
        aria-activedescendant={open && matches[active] !== undefined ? `${id}-${active}` : undefined}
        maxLength={4000}
        value={value}
        onFocus={(e) => {
          e.target.select()
          show(true)
        }}
        onClick={() => show(true)}
        onBlur={close}
        onChange={(e) => {
          change(e.target.value)
          search(e.target.value)
          focus(-1)
          show(true)
        }}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return
          if (e.key === 'Escape' && open) {
            e.preventDefault()
            e.stopPropagation()
            close()
          } else if (e.key === 'Enter' && open) {
            e.preventDefault()
            if (matches[active] !== undefined) pick(matches[active]!)
            else close()
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            e.preventDefault()
            show(true)
            const index = e.key === 'ArrowDown' ? Math.min(matches.length - 1, active + 1) : Math.max(0, active - 1)
            focus(index)
            document.getElementById(`${id}-${index}`)?.scrollIntoView({ block: 'nearest' })
          }
        }}
      />
      {open && (
        <div id={`${id}-list`} role="listbox" aria-label={label} className="plugin-options">
          {matches.map((item, i) => (
            <div
              key={i}
              id={`${id}-${i}`}
              role="option"
              tabIndex={-1}
              aria-selected={active === i}
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick(item)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') pick(item)
              }}
            >
              {item}
            </div>
          ))}
          {matches.length === 100 && <small>{t('仅显示前 100 项，请输入关键词筛选。')}</small>}
        </div>
      )}
      {known && value && !known.has(value) && <small>{t('当前值未在列表中，已保留手动输入。')}</small>}
    </div>
  )
}
