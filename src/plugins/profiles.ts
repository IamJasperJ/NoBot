import { matchesProfile, profileSummary } from '../../shared/plugin-form.ts'
import type { PluginManifest, PluginValues } from '../../shared/plugins.ts'
import { DomainError } from '../i18n/index.ts'
import type { PluginSettingsStore } from '../storage/plugin-settings.ts'

// HTTP management and guest reads enforce the same field set, even after a manifest change.
export function profileAccess(manifest: PluginManifest) {
  const keys = manifest.resources?.profileSet?.keys
  if (!keys) throw new DomainError('PLUGIN_ACTION_INVALID')
  return (values: PluginValues) => matchesProfile(manifest.settings, keys, values)
}

export function profileReader(store: PluginSettingsStore, manifest: PluginManifest, signal: AbortSignal) {
  const access = manifest.resources?.profileSet && profileAccess(manifest)
  function check() {
    signal.throwIfAborted()
    if (!access) throw new DomainError('PLUGIN_CAPABILITY_DENIED')
    return access
  }
  async function read(by: 'id' | 'name', value: string) {
    const allowed = check()
    const input = profileSummary.shape[by].safeParse(value)
    if (!input.success) throw new DomainError('PLUGIN_CONFIG')
    const profile = store.profile(manifest.id, by, input.data)
    if (profile && !allowed(profile.values)) throw new DomainError('PLUGIN_CONFIG')
    return profile
  }
  return Object.freeze({
    async list() {
      check()
      return store.profileSummaries(manifest.id)
    },
    get: (id: string) => read('id', id),
    findByName: (name: string) => read('name', name),
  })
}
