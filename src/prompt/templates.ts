import { groupRandom } from '../chats/group.ts'
import type { ChatParticipant, Speakers } from '../chats/participant.ts'
import { DomainError } from '../i18n/index.ts'
import type { Round } from './context.ts'

// Keep or drop each example dialogue as a whole, preserving multiline speech and actions.
export function dialogueExamples(text: string, expand: (value: string) => string) {
  return text
    .split(/<START>/gi)
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 100)
    .map(expand)
}

// Greetings, presets, and cards share the same names. In groups, {{char}} always means the current speaker.
function speakerNames({ user, assistant }: Speakers, actors: ChatParticipant[]) {
  const player = user?.data.name || 'User'
  const char = assistant?.data.name || 'NoBot'
  const group = actors.length > 1 ? actors.map((p) => p.data.name).join(', ') : char
  return {
    user: player,
    char,
    group,
    charifnotgroup: group,
    groupnotmuted:
      actors.length > 1
        ? actors
            .filter((p) => !p.muted)
            .map((p) => p.data.name)
            .join(', ')
        : char,
    notchar: [...actors.filter((p) => p.id !== assistant?.id).map((p) => p.data.name), player].join(', '),
  }
}

export function personaText(user: ChatParticipant | undefined, shared: boolean) {
  if (!user) return ''
  if (shared) return user.data.publicDescription
  return [user.data.description, user.data.personality, user.data.scenario].filter(Boolean).join('\n')
}

interface ReadOnlyOutlets {
  get: (key: string) => string | undefined
}

type Variables = Record<string, string | (() => string)>

// Resolve names inside each field on demand to skip unused examples and prevent recursive references.
export function cardVariables(
  speakers: Speakers,
  actors: ChatParticipant[],
  persona: string,
  scene = '',
  publicOnly = false,
  options?: MacroOptions,
): Variables {
  const names = speakerNames(speakers, actors)
  const data = speakers.assistant?.data
  function field(text = '') {
    let value: string | undefined
    return () => {
      value ??= expandTemplate(text, names, undefined, undefined, options)
      return value
    }
  }
  const examples = field(publicOnly ? '' : data?.exampleDialogue)
  return {
    ...names,
    persona: field(persona),
    description: field(publicOnly ? data?.publicDescription : data?.description),
    personality: field(publicOnly ? '' : data?.personality),
    scenario: field(scene || (publicOnly ? '' : data?.scenario)),
    mesexamplesraw: examples,
    mesexamples: () => dialogueExamples(examples(), (part) => `<START>\n${part}\n`).join(''),
  }
}

export interface MacroOptions {
  history?: readonly Readonly<{ role: 'user' | 'assistant'; text: string }>[]
  seed?: string
  resolve?: (name: string, args: readonly string[]) => string | undefined
}

const maxDepth = 16
const maxLength = 250000
function limit() {
  throw new DomainError('PROMPT_EXPANSION_TOO_LARGE')
}

interface Tag {
  start: number
  end: number
  name: string
  args: string[]
  alternate?: Tag
  close?: Tag
  malformed?: boolean
}

// Locate delimiters before substitution. Only authored source can introduce arguments or control flow.
function scan(text: string, depth: number) {
  const tags: Tag[] = []
  const scopes: Tag[] = []
  let nesting = 0
  let start = 0
  let parts: string[] = []
  let offset = 0
  for (const match of text.matchAll(/\\[{}]|\{\{|\}\}|::|<(user|char|bot|group|charifnotgroup)>/gi)) {
    const at = match.index
    const marker = match[0]
    if (marker === '{{') {
      if (!nesting) {
        start = at
        offset = at + 2
        parts = []
      }
      nesting++
      if (depth + scopes.length + nesting > maxDepth) limit()
    } else if (marker === '::' && nesting === 1) {
      parts.push(text.slice(offset, at).trim())
      offset = at + 2
    } else if (marker === '}}' && nesting > 0) {
      nesting--
      if (nesting > 0) continue
      parts.push(text.slice(offset, at).trim())
      const head = parts.shift()!
      const spaced = /^(#?[\w.-]+)\s+([\s\S]+)$/.exec(head)
      if (spaced) parts.unshift(spaced[2]!)
      const name = (spaced?.[1] ?? head).toLowerCase()
      const tag: Tag = { start, end: at + 2, name, args: parts }
      tags.push(tag)
      const scope = scopes.at(-1)
      if (name === 'if' || name === '#if') scopes.push(tag)
      else if (name === 'else' && scope) {
        if (scope.alternate || parts.length) scope.malformed = true
        scope.alternate = tag
      } else if (name === '/if' && scope) {
        if (parts.length) scope.malformed = true
        scope.close = tag
        scopes.pop()
      }
    } else if (match[1] && !nesting) {
      const alias = match[1].toLowerCase()
      tags.push({ start: at, end: at + marker.length, name: alias === 'bot' ? 'char' : alias, args: [] })
    }
  }
  if (nesting) tags.push({ start, end: text.length, name: 'unclosed', args: [], malformed: true })
  return tags
}

function trimScope(body: string) {
  const pad = body.match(/(?:^|\n)([ \t]*)\S/)?.[1]
  if (!pad) return body.trim()
  return body
    .split('\n')
    .map((line) => (line.startsWith(pad) ? line.slice(pad.length) : line))
    .join('\n')
    .trim()
}

// Recurse only into selected template branches. Treat resolved text as an opaque value, including user messages.
export function expandTemplate(
  text: string,
  vars: Variables,
  unsupported?: Set<string>,
  outlets?: ReadOnlyOutlets,
  options?: MacroOptions,
) {
  let usedOriginal = false
  let unknown = 0
  let seed: number | undefined
  let work = 0
  // Bound intermediate allocations too, even if a custom macro discards all its arguments.
  let remaining = 4 * maxLength
  function lookup(name: string, args: string[]): string | undefined {
    if (name === 'outlet' && args.length === 1 && outlets) return outlets.get(args[0]!) ?? ''
    if (!args.length) {
      if (name === 'noop') return ''
      if (name === 'newline') return '\n'
      if (name === 'original') {
        if (usedOriginal) return ''
        usedOriginal = true
      }
      if (Object.hasOwn(vars, name)) {
        const value = vars[name]!
        return typeof value === 'function' ? value() : value
      }
      if (name === 'lastmessage') return options?.history?.at(-1)?.text ?? ''
      if (name === 'lastusermessage' || name === 'lastcharmessage') {
        const role = name === 'lastusermessage' ? 'user' : 'assistant'
        return options?.history?.findLast((m) => m.role === role)?.text ?? ''
      }
    }
    if (
      !/^[a-z][\w.-]*$/i.test(name) ||
      Object.hasOwn(vars, name) ||
      ['lastmessage', 'lastusermessage', 'lastcharmessage', 'original', 'newline', 'noop', 'outlet'].includes(name)
    )
      return
    const result = options?.resolve?.(name, Object.freeze(args))
    if (result !== undefined && typeof result !== 'string') throw new DomainError('INVALID_HOOK_RESULT')
    return result
  }
  function render(source: string, depth: number): string {
    if (source.length > maxLength || depth > maxDepth) limit()
    if (!source.includes('{{') && !source.includes('<')) return source.replace(/\\([{}])/g, '$1')
    const pieces: string[] = []
    let cursor = 0
    let length = 0
    let trim = false
    function append(value: string) {
      if (trim) value = value.replace(/^[\r\n]+/, '')
      if (!value) return
      trim = false
      length += value.length
      remaining -= value.length
      if (length > maxLength || remaining < 0) limit()
      pieces.push(value)
    }
    for (const tag of scan(source, depth)) {
      if (cursor > tag.start) continue
      if (++work > 20000) limit()
      append(source.slice(cursor, tag.start).replace(/\\([{}])/g, '$1'))
      const { name, args } = tag
      cursor = tag.end
      if (name === 'trim' && !args.length) {
        trim = true
        while (pieces.length) {
          const piece = pieces.pop()!
          let end = piece.length
          while (end && (piece[end - 1] === '\r' || piece[end - 1] === '\n')) end--
          length -= piece.length - end
          if (end) {
            pieces.push(piece.slice(0, end))
            break
          }
        }
        continue
      }
      let value: string | undefined
      const before = unknown
      if (name === 'if' || name === '#if') {
        cursor = tag.close?.end ?? source.length
        if (tag.close && !tag.malformed && args.length === 1) {
          const condition = args[0]!
          const key = condition.replace(/^!\s*/, '')
          const field = key.toLowerCase()
          const flag = /^(true|false|on|off|yes|no|[+-]?\d+)$/.test(field)
            ? field
            : key.includes('{{')
              ? render(key, depth + 1)
              : lookup(field, [])
          if (flag !== undefined && before === unknown) {
            const truthy = !/^(false|0|off|no|)$/i.test(flag.trim())
            const chosen = truthy !== condition.startsWith('!')
            const body = chosen
              ? source.slice(tag.end, tag.alternate?.start ?? tag.close.start)
              : source.slice(tag.alternate?.end ?? tag.close.start, tag.close.start)
            value = render(name === '#if' ? body : trimScope(body), depth + 1)
          }
        }
      } else if (name === 'pick' && args.length) {
        seed ??= groupRandom(`${options?.seed ?? ''}\n${text}`)()
        const roll = groupRandom(`${seed}/${tag.start}`)()
        value = render(args[Math.floor(roll * args.length)]!, depth + 1)
      } else if (name.startsWith('//')) value = ''
      else if (!tag.malformed && !['else', '/if', 'pick', 'trim'].includes(name)) {
        const expanded = args.map((arg) => render(arg, depth + 1))
        if (before === unknown) value = lookup(name, expanded)
      }
      if (value === undefined) {
        unknown++
        unsupported?.add(name.slice(0, 64))
        value = source.slice(tag.start, cursor)
      }
      append(value)
    }
    append(source.slice(cursor).replace(/\\([{}])/g, '$1'))
    return pieces.join('')
  }
  return render(text, 0)
}

export function macros(round: Round, { user, assistant }: Speakers, outlets?: ReadOnlyOutlets, options?: MacroOptions) {
  const actors = round.actors.filter((a) => round.selected.preset.includeMuted || !a.muted || assistant?.id === a.id)
  const unsupported = new Set<string>()
  const persona = personaText(user, round.shared)
  const variables = new Map<ChatParticipant | undefined, Variables>()
  const expand = (text: string, original = '', as = assistant, fields: Record<string, string> = {}) => {
    let vars = variables.get(as)
    if (!vars) {
      vars = cardVariables({ user, assistant: as }, actors, persona, round.scene, false, options)
      variables.set(as, vars)
    }
    return expandTemplate(
      text,
      {
        ...vars,
        original,
        world: round.world?.name ?? '',
        location: round.location?.name ?? '',
        storytime: round.storyTime ?? '',
        ...fields,
      },
      unsupported,
      outlets,
      options,
    )
  }
  function format(field: 'personality' | 'scenario' | 'worldInfo', value: string, actor = assistant) {
    const pattern = round.selected.preset.formats[field]
    if (!pattern) return value
    // Expand the outer template once so inserted card and lore text cannot trigger another expansion.
    const template = field === 'worldInfo' ? pattern.replaceAll('{0}', '{{worldInfo}}') : pattern
    return expand(template, '', actor, { [field.toLowerCase()]: value })
  }
  const example = (part: string) =>
    [expand(round.selected.preset.formats.newExampleChat), part].filter(Boolean).join('\n')
  return { persona, expand, format, example, unsupported }
}
