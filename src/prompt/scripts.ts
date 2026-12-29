export type PresetScript = { name: string; content: string }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

// Keep enabled source as inert text. Nothing from the file is executed while importing or preparing a prompt.
export function presetScripts(extensions: unknown) {
  const helper = record(record(extensions).tavern_helper)
  const scripts: PresetScript[] = []
  let skipped = 0
  let remaining = 8 * 1024 * 1024
  let entries = 256

  function visit(list: unknown, enabled: boolean, depth: number) {
    if (!Array.isArray(list)) {
      skipped++
      return
    }
    for (const [index, item] of list.entries()) {
      if (depth > 8 || entries-- <= 0 || scripts.length >= 32) {
        skipped += list.length - index
        break
      }
      const { type, name, content, enabled: active, scripts: nested, children } = record(item)
      if (type === 'folder') {
        visit(nested ?? children, enabled && (active === undefined || active === true), depth + 1)
        continue
      }
      if (
        !enabled ||
        active !== true ||
        type !== 'script' ||
        typeof content !== 'string' ||
        !content.trim() ||
        content.includes('\0')
      ) {
        skipped++
        continue
      }
      const bytes = Buffer.byteLength(content)
      if (bytes > remaining) {
        skipped++
        continue
      }
      remaining -= bytes
      scripts.push({ name: typeof name === 'string' ? name.trim().slice(0, 160) : '', content })
    }
  }
  if (helper.scripts !== undefined) visit(helper.scripts, helper.enabled === undefined || helper.enabled === true, 0)
  return { scripts, skipped }
}
