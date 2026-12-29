import { bookData, filterKey, filterSources, type Mappings } from '../../shared/lorebook.ts'
import { pngPayload } from '../characters/cards.ts'
import type { ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { mappingIndex } from './store.ts'

export function readBookFile(file: Buffer) {
  try {
    const bytes = file[0] === 137 ? pngPayload(file, 'naidata') : file
    const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    // 仅验证文件结构。解码器仍需要 V3 外壳来区分独立书和角色卡中的正则约定。
    if (bookData(raw)) return raw
  } catch (e) {
    if (e instanceof DomainError) throw e
  }
  throw new DomainError('INVALID_LORE_FILE')
}

// Resolve only explicit mappings. External names, tag IDs and persona IDs are not local identifiers.
export function checkedMappings(store: ChatStore, world: number, raw: unknown, bindings: Mappings = []) {
  if (!bindings.length) return bindings
  mappingIndex(bindings)
  const keys = new Set(filterSources(raw).map((item) => filterKey(item.type, item.name)))
  const people = new Set(store.cast.list(world).map((c) => c.id))
  const tags = new Set(bindings.some((x) => x.type === 'tag') ? store.characters.tags(world).map((row) => row.tag) : [])
  for (const { type, source, target } of bindings) {
    if (!keys.has(filterKey(type, source)) || !(type === 'tag' ? tags : people).has(target))
      throw new DomainError('INVALID_LORE_MAPPING')
  }
  return bindings
}
