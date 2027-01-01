import { lstatSync, readdirSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { missingCapabilities, type PluginManifest, pluginManifest, presetRunnerId } from '../../shared/plugins.ts'
import { DomainError } from '../i18n/index.ts'
import { logFailure } from '../runtime/log.ts'
import type { PluginHost } from './host.ts'
import { packageText } from './sandbox/files.ts'
import { activateGuest, type SandboxScope } from './sandbox/runtime.ts'

export type DiscoveryIssue = { directory: string; reason: 'invalid' | 'duplicate' | 'unsupported'; missing?: string[] }
type DiscoveryOptions = SandboxScope & {
  directory?: string
  directPanels?: ReadonlySet<string>
  contextPanels?: ReadonlySet<string>
}

function packageDirectory(root: string, name: string) {
  const folder = join(root, name)
  const file = join(folder, 'index.mjs')
  if (!lstatSync(root).isDirectory() || !lstatSync(folder).isDirectory() || !lstatSync(file).isFile())
    throw new DomainError('PLUGIN_INVALID')
  return folder
}

export async function loadPlugins(
  host: PluginHost,
  { directory = join(import.meta.dirname, '../../plugins'), directPanels, contextPanels, ...scope }: DiscoveryOptions,
) {
  const root = resolve(directory)
  const issues: DiscoveryIssue[] = []
  const report = (directory: string, error: unknown, pluginId = 'unknown') => {
    const duplicate = error instanceof DomainError && error.code === 'PLUGIN_DUPLICATE'
    issues.push({ directory, reason: duplicate ? 'duplicate' : 'invalid' })
    logFailure({ event: 'plugin.failed', pluginId, stage: 'discover' }, error)
  }
  let names: string[]
  try {
    const stat = lstatSync(root, { throwIfNoEntry: false })
    if (!stat) return issues
    if (!stat.isDirectory()) throw new DomainError('PLUGIN_INVALID')
    names = readdirSync(root).sort()
  } catch (error) {
    report(basename(root), error)
    return issues
  }

  // Registration starts enabled plugins. Read every manifest first to catch duplicate IDs before loading either copy.
  const candidates: { name: string; manifest: PluginManifest }[] = []
  for (const name of names) {
    try {
      const folder = join(root, name)
      const stat = lstatSync(folder)
      if (stat.isSymbolicLink()) throw new DomainError('PLUGIN_INVALID')
      if (!stat.isDirectory()) continue
      const definition = packageText(folder, 'manifest.json', 128 * 1024)
      candidates.push({ name, manifest: pluginManifest.parse(JSON.parse(definition)) })
    } catch (error) {
      report(name, error)
    }
  }

  const groups = Map.groupBy(candidates, (c) => c.manifest.id)
  for (const { name, manifest } of candidates) {
    try {
      if (manifest.id === presetRunnerId || groups.get(manifest.id)!.length > 1)
        throw new DomainError('PLUGIN_DUPLICATE')
      const missing = missingCapabilities(manifest)
      if (missing.length) {
        issues.push({ directory: name, reason: 'unsupported', missing })
        continue
      }
      packageDirectory(root, name)
      // Recheck the directory and entry point before import to catch symlinks substituted after discovery.
      // Only host policy can authorize an installation, never a manifest or guest script.
      const direct = name === manifest.id && directPanels?.has(name)
      const contextAutomation = name === manifest.id && contextPanels?.has(name)
      if (direct && contextAutomation) throw new DomainError('PLUGIN_CAPABILITY_DENIED')
      await host.register(
        manifest,
        () => ({
          contextAutomation,
          panelScript: (file) => packageText(packageDirectory(root, name), file, 2 * 1024 * 1024),
          activate: (context) => activateGuest(context, manifest, packageDirectory(root, name), scope),
        }),
        direct,
      )
    } catch (error) {
      report(name, error, manifest.id)
    }
  }
  return issues
}
