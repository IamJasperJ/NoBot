import type { PresetRecord, PromptStore } from '../../../src/prompt/store.ts'
import { useData } from '../api.ts'
import { useT } from '../i18n.ts'
import { useVersioned } from './resources.ts'

export const presetPath = '/prompt-presets'
export type PresetHeader = ReturnType<PromptStore['list']>[number]

// Recheck the small index on each open. The editor and lore scan share the immutable body.
export function usePreset(id?: string) {
  const t = useT()
  const index = useData<PresetHeader[]>(id ? presetPath : null)
  const list = index.isFetchedAfterMount ? index.data : undefined
  const revision = list?.find((p) => p.id === id)?.revision
  const body = useVersioned<PresetRecord>(id ? `${presetPath}/${id}` : null, revision)
  const missing = list && revision === undefined
  const error = index.error ?? body.error ?? (missing ? new Error(t('预设已在别处更改，请另存。')) : null)
  return { list, data: body.data, error }
}
