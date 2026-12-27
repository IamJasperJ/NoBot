import { lstatSync, readdirSync, readFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { type PluginManifest, pluginManifest } from '../../shared/plugins.ts'
import { DomainError } from '../i18n/index.ts'
import { logFailure } from '../runtime/log.ts'
import type { PluginHost } from './host.ts'

export type DiscoveryIssue = { directory: string; reason: 'invalid' | 'duplicate' }

function entryURL(root: string, name: string) {
  const folder = join(root, name)
  const file = join(folder, 'index.mjs')
  if (!lstatSync(root).isDirectory() || !lstatSync(folder).isDirectory() || !lstatSync(file).isFile())
    throw new DomainError('PLUGIN_INVALID')
  return pathToFileURL(file).href
}

export async function loadPlugins(
  host: PluginHost,
  directory = join(import.meta.dirname, '../../plugins'),
  directPanels: ReadonlySet<string> = new Set(),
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
      const file = join(folder, 'manifest.json')
      const info = lstatSync(file)
      if (!info.isFile() || info.size > 128 * 1024) throw new DomainError('PLUGIN_INVALID')
      candidates.push({ name, manifest: pluginManifest.parse(JSON.parse(readFileSync(file, 'utf8'))) })
    } catch (error) {
      report(name, error)
    }
  }

  const groups = Map.groupBy(candidates, (c) => c.manifest.id)
  for (const { name, manifest } of candidates) {
    try {
      if (groups.get(manifest.id)!.length > 1) throw new DomainError('PLUGIN_DUPLICATE')
      entryURL(root, name)
      // Recheck the directory and entry point before import to catch symlinks substituted after discovery.
      // Direct mode is host policy, never a permission a manifest can request.
      const direct = name === manifest.id && directPanels.has(name)
      await host.register(manifest, () => import(entryURL(root, name)), direct)
    } catch (error) {
      report(name, error, manifest.id)
    }
  }
  return issues
}
