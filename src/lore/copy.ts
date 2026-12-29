import type { LoreEvent } from '../prompt/store.ts'

// 副本的会话条目使用新 ID，世界书与卡片的条目仍按原始标识计时。
export function remapActivation(entries: string, ids: ReadonlyMap<string, string>) {
  if (!ids.size) return entries
  function key(raw: string) {
    if (!raw.startsWith('lore/')) return raw
    const parts = raw.split('/')
    const id = ids.get(parts[2]!)
    if (id) parts[2] = id
    return parts.join('/')
  }
  const events = JSON.parse(entries) as LoreEvent[]
  return JSON.stringify(events.map((e) => (typeof e === 'string' ? key(e) : { ...e, key: key(e.key) })))
}
