import { useState } from 'react'
import type { ZodType } from 'zod'
import { storageKey } from '../accounts/session.ts'

// Account-scoped UI preferences never contain chat text or variable values.
export function useDeviceOptions<T extends object>(name: string, schema: ZodType<T>) {
  const key = storageKey(name)
  const [{ value, error }, set] = useState(() => {
    try {
      return { value: schema.parse(JSON.parse(localStorage.getItem(key) ?? '{}')), error: false }
    } catch {
      return { value: schema.parse({}), error: true }
    }
  })
  function save(changes: Partial<T>) {
    const next = { ...value, ...changes }
    try {
      localStorage.setItem(key, JSON.stringify(next))
      set({ value: next, error: false })
    } catch {
      set({ value: next, error: true })
    }
  }
  return { value, error, save }
}
