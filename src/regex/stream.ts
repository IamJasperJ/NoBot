import type { RegexRule } from '../../shared/regex.ts'
import type { ProjectionRule } from './apply.ts'

type Section = {
  name: string
  title: string
  kind: 'hide' | 'fold'
  stream: true
  caseSensitive: boolean
  speakerId?: string
}

// Only a literal paired delimiter with an unrestricted body has an unambiguous
// streaming prefix. Never send an imported regex or executable template to the UI.
function delimiter(pattern: string, flags: string) {
  const name = /^<([a-z][\w~-]{0,47})>/i.exec(pattern)?.[1]
  if (!name || !flags.includes('g')) return
  const close = `</${name}>`
  const source = pattern.replaceAll('\\/', '/')
  if (!source.endsWith(close)) return
  const body = source.slice(name.length + 2, -close.length)
  const span = body.startsWith('(') && body.endsWith(')') ? body.slice(1, -1) : body
  if (span === '[\\s\\S]*?' || span === '[\\S\\s]*?' || (flags.includes('s') && span === '.*?')) return name
}

export function streamSections(rules: readonly (RegexRule | ProjectionRule)[]) {
  const sections: Section[] = []
  for (const rule of rules) {
    if (rule.role === 'user' || ('minDepth' in rule && rule.minDepth)) continue
    const name = delimiter(rule.pattern, rule.flags)
    if (!name) continue
    const speakerId = 'speakerId' in rule ? rule.speakerId : undefined
    const summary = /<details\b[^>]*>\s*<summary\b[^>]*>([\s\S]*?)<\/summary>/i.exec(rule.replacement)?.[1]
    if (rule.replacement.trim() && !summary) continue
    const title =
      summary
        ?.replace(/<[^>]*>/g, '')
        .trim()
        .slice(0, 80) || name
    sections.push({
      name,
      title,
      stream: true,
      kind: summary ? 'fold' : 'hide',
      caseSensitive: !rule.flags.includes('i'),
      speakerId,
    })
  }
  return sections.length ? sections : undefined
}
