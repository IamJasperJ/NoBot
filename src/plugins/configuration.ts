import { fieldError } from '../../shared/plugin-form.ts'
import {
  type PluginChange,
  type PluginManifest,
  type PluginUpdate,
  type PluginValues,
  pluginUpdate,
  resolveValues,
  settingValues,
} from '../../shared/plugins.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import type { PluginSettingsStore, SecretUpdate } from '../storage/plugin-settings.ts'

export function configurationError(
  settings: PluginManifest['settings'],
  input: PluginValues,
  scope: 'values' | 'overrides' = 'values',
) {
  const code = scope === 'values' ? 'PLUGIN_CONFIG' : 'PLUGIN_ACTION_INVALID'
  const values = settingValues(settings, input)
  for (const field of settings) {
    const label = fieldError(field, values)
    if (label) return new DomainError(code, {}, { label, name: field.label, field: `${scope}.${field.key}` })
  }
  return new DomainError(code)
}

// Check the merged configuration, but keep the sparse overrides intact for the action.
export function checkOverrides(
  settings: PluginManifest['settings'],
  saved: PluginValues,
  allowed: readonly string[] | undefined,
  overrides?: PluginValues,
) {
  if (!overrides) return
  if (Object.keys(overrides).some((key) => !allowed?.includes(key))) throw new DomainError('PLUGIN_ACTION_INVALID')
  const merged = { ...saved, ...overrides }
  if (!resolveValues(settings, merged)) throw configurationError(settings, merged, 'overrides')
}

export function secretBindings(manifest: PluginManifest, values: PluginValues) {
  const urls = new Map<string, string | undefined>()
  for (const field of manifest.settings)
    if (field.type === 'secret')
      urls.set(field.key, field.urlKey ? String(values[field.urlKey] ?? '').trim() : undefined)
  return urls
}

export function configuration(manifest: PluginManifest, current: PluginChange, raw: PluginUpdate) {
  const { revision, enabled, values: input, secrets = {} } = pluginUpdate.parse(raw)
  if (revision !== current.revision) throw new Conflict('PLUGIN_SETTINGS_CONFLICT')
  const values = resolveValues(manifest.settings, input)
  if (!values) throw configurationError(manifest.settings, input)
  const bindings = secretBindings(manifest, values)
  const old = secretBindings(manifest, current.values)
  if (Object.keys(secrets).some((k) => !bindings.has(k))) throw new DomainError('PLUGIN_CONFIG')
  const changes: SecretUpdate[] = []
  for (const [name, baseUrl] of bindings) {
    if (Object.hasOwn(secrets, name)) {
      const secret = secrets[name]?.trim() || null
      if (secret && /[\r\n\0]/.test(secret)) throw new DomainError('PLUGIN_CONFIG')
      changes.push({ name, secret, baseUrl })
    } else if (baseUrl !== old.get(name)) changes.push({ name, secret: null })
  }
  return { state: { revision, enabled, values }, changes }
}

// A running turn must never start using credentials from a newer plugin instance.
export function secretSnapshot(
  store: PluginSettingsStore,
  manifest: PluginManifest,
  values: PluginValues,
  changes: readonly SecretUpdate[],
) {
  const snapshot = store.secrets(manifest.id, secretBindings(manifest, values))
  for (const { name, secret } of changes) {
    if (secret === null) snapshot.delete(name)
    else snapshot.set(name, secret)
  }
  return snapshot
}
