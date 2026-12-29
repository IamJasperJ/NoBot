import { DomainError } from '../i18n/index.ts'
// The default world holds independent chats. Its ID determines its rules, so renaming it has no effect.
export const DEFAULT_WORLD_ID = 1

export interface World {
  id: number
  name: string
  description: string
  worldTime: string | null
  createdAt: number
  updatedAt: number
}

export function worldRules(id: number) {
  const isDefault = id === DEFAULT_WORLD_ID
  return {
    isDefault,
    allowBranches: isDefault,
    syncWorldTime: !isDefault,
  }
}

export type WorldSettings = Pick<World, 'name' | 'description' | 'worldTime'>

// Preserve the author's story time as text to support fictional calendars and relative dates.
export function parseStoryTime(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 160 || /[\r\n]/.test(value)) {
    throw new DomainError('INVALID_STORY_TIME')
  }
  return value.trim()
}

export function parseWorld(value: unknown): WorldSettings {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('INVALID_WORLD_SETTINGS')
  for (const key of Object.keys(value)) {
    if (!['name', 'description', 'worldTime'].includes(key)) throw new DomainError('UNKNOWN_WORLD_FIELD', { key })
  }
  const name = 'name' in value && typeof value.name === 'string' ? value.name.trim() : ''
  if (!name || /[\r\n]/.test(name)) throw new DomainError('INVALID_WORLD_NAME')
  const description = 'description' in value ? value.description : ''
  if (typeof description !== 'string') throw new DomainError('INVALID_WORLD_DESCRIPTION')

  const worldTime = 'worldTime' in value && value.worldTime !== null ? parseStoryTime(value.worldTime) : null
  return { name, description, worldTime }
}
