import { matchesProfile, type ProfileWrite, profileSummary } from '../../shared/plugin-form.ts'
import type { PluginManifest, PluginValues } from '../../shared/plugins.ts'
import { DomainError } from '../i18n/index.ts'
import type { PluginSettingsStore } from '../storage/plugin-settings.ts'

// HTTP management and guest reads enforce the same field set, even after a manifest change.
export function profileAccess(store: PluginSettingsStore, manifest: PluginManifest) {
  const keys = manifest.resources?.profileSet?.keys
  if (!keys) throw new DomainError('PLUGIN_ACTION_INVALID')
  const allowed = (values: PluginValues) => matchesProfile(manifest.settings, keys, values)
  const plugin = manifest.id
  return {
    list: () => store.profileSummaries(plugin),
    detail(by: 'id' | 'name', value: string) {
      const input = profileSummary.shape[by].safeParse(value)
      if (!input.success) throw new DomainError('PLUGIN_CONFIG')
      const profile = store.profile(plugin, by, input.data)
      if (profile && !allowed(profile.values)) return { ...profile, values: {}, incompatible: true as const }
      return profile
    },
    write(change: ProfileWrite) {
      if (change.op !== 'remove' && !allowed(change.values)) throw new DomainError('PLUGIN_CONFIG')
      return store.updateProfile(plugin, change)
    },
  }
}

export function profileReader(store: PluginSettingsStore, manifest: PluginManifest, signal: AbortSignal) {
  const access = manifest.resources?.profileSet && profileAccess(store, manifest)
  function check() {
    signal.throwIfAborted()
    if (!access) throw new DomainError('PLUGIN_CAPABILITY_DENIED')
    return access
  }
  async function read(by: 'id' | 'name', value: string) {
    const profile = check().detail(by, value)
    if (profile && 'incompatible' in profile) throw new DomainError('PLUGIN_CONFIG')
    return profile
  }
  return Object.freeze({
    async list() {
      return check().list()
    },
    get: (id: string) => read('id', id),
    findByName: (name: string) => read('name', name),
  })
}
