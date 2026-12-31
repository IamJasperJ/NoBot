import { useMemo, useState } from 'react'
import type { ZodType } from 'zod'
import { isImageUrl } from '../../../shared/images.ts'
import { readDeviceSetting, storageKey } from '../accounts/session.ts'
import { type Chat, type PanelProps, request } from '../api.ts'
import { useT } from '../i18n.ts'

// Account-scoped UI preferences never contain chat text or variable values.
export function useDeviceOptions<T extends object>(
  name: string,
  schema: ZodType<T>,
  read?: (name: string) => string | null,
) {
  const key = storageKey(name)
  const [{ value, error }, set] = useState(() => {
    try {
      const raw = read ? read(name) : localStorage.getItem(key)
      return { value: schema.parse(JSON.parse(raw ?? '{}')), error: false }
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

export function useBackground(chat: Chat | null, notify: PanelProps['notify']) {
  const t = useT()
  const key = chat && `nobot.background.${chat.cursor.worldId}.${chat.cursor.id}`
  const [change, setChange] = useState<{ key: string; url?: string }>()
  const { custom, error } = useMemo(() => {
    if (!key) return {}
    if (key === change?.key) return { custom: change.url }
    try {
      const url = readDeviceSetting(key)
      return { custom: url && isImageUrl(url) ? url : undefined }
    } catch {
      return { error: true }
    }
  }, [key, change])
  async function background(url?: string) {
    if (!key || (url && !isImageUrl(url))) return
    try {
      if (url) {
        await request(`${url.slice('/api'.length)}/wallpaper`, 'POST')
        localStorage.setItem(storageKey(key), url)
      } else localStorage.removeItem(storageKey(key))
      setChange({ key, url })
      notify(t(url ? '已设置当前会话背景' : '已恢复默认背景'))
    } catch {
      notify(t('无法读写此设备的阅读设置。'), 'warning')
    }
  }
  return { custom, background, error }
}
