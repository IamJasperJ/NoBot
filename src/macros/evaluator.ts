import { seededRandom } from '../../shared/random.ts'
import type { SpeakerVariables } from '../variables/runtime.ts'
import { resolveShorthand } from './reads.ts'
import { timeValue } from './time.ts'

export class MacroError extends Error {
  declare readonly code: 'PROMPT_EXPANSION_TOO_LARGE' | 'INVALID_HOOK_RESULT'
  constructor(code: MacroError['code']) {
    super(code)
    this.code = code
  }
}
export interface ReadOnlyOutlets {
  get: (key: string) => string | undefined
}

export type Variables = Record<string, string | ((args: readonly string[]) => string | undefined)>

export interface MacroState {
  floorCount?: () => number
  lastGenerationType?: string
  firstIncludedMessageId?: number
  firstDisplayedMessageId?: number
  isMobile?: boolean
  currentSwipeId?: () => number | undefined
  lastSwipeId?: () => number | undefined
}

export interface MacroOptions {
  state?: MacroState
  pendingMessages?: number
  variables?: Pick<SpeakerVariables, 'resolve'> & Partial<Pick<SpeakerVariables, 'finishBlock'>>
  block?: string
  history?: readonly Readonly<{ role: 'user' | 'assistant'; text: string; timestamp?: number }>[]
  seed?: string
  randomSeed?: string
  now?: number
  offset?: number
  locale?: 'zh' | 'en'
  literal?: (text: string) => string
  transformValue?: (value: string) => string
  resolve?: (name: string, args: readonly string[]) => string | undefined
}

function truth(value: string) {
  return !/^(false|0|off|no|)$/i.test(value.trim())
}

const maxDepth = 16
const maxLength = 250000
function limit(): never {
  throw new MacroError('PROMPT_EXPANSION_TOO_LARGE')
}

interface Tag {
  start: number
  end: number
  name: string
  args: string[]
  preserve?: boolean
  alternate?: Tag
  close?: Tag
  malformed?: boolean
}

// Cache syntax positions for short templates only. All values, including plugin results, are resolved afresh.
const parsed = new Map<string, { tags: Tag[]; levels: number }>()
const delimiters = /\\[{}]|\{\{|\}\}|::|<(user|char|bot|group|charifnotgroup)>/gi
const unescapeText = (text: string) => (text.includes('\\') ? text.replace(/\\([{}])/g, '$1') : text)
export const hasMacros = (text: string) =>
  text.includes('{{') || (text.includes('<') && /<(user|char|bot|group|charifnotgroup)>/i.test(text))

function makeTag(text: string, start: number, end: number, parts: string[]): Tag {
  const head = parts.shift()!
  const preserve = head.startsWith('#')
  const id = preserve ? head.slice(1).trimStart() : head
  if (id.startsWith('.') || id.startsWith('$')) {
    return { start, end, name: id[0]!, args: [text.slice(start + 2, end - 2).trim()] }
  }
  const clock = /^time_(UTC[+-]\d{1,2})$/i.exec(id)
  if (clock && !parts.length) return { start, end, name: 'time', args: [clock[1]!], preserve }
  const spaced = /^([\w.-]+|\/\/)(?:\s*:\s*|\s+)([\s\S]*)$/.exec(id)
  if (spaced) parts.unshift(spaced[2]!)
  let name = (spaced?.[1] ?? id).toLowerCase()
  if (name.startsWith('//') && name !== '///') name = '//'
  return { start, end, name, args: parts, preserve }
}

// Match closing tags from the right so complete inline calls cannot consume the enclosing block's closing tag.
const scopeArgs = new Map([
  ['if', 1],
  ['//', 0],
  ['comment', 0],
  ['trim', 0],
  ['reverse', 0],
  ['upper', 0],
  ['lower', 0],
  ['length', 0],
  ['setvar', 1],
  ['setprivate', 1],
  ['addvar', 1],
  ['setvarkey', 2],
  ['setvarindex', 2],
])
function pair(tags: Tag[]) {
  const closers = new Map<string, Tag[]>()
  for (let i = tags.length - 1; i >= 0; i--) {
    const tag = tags[i]!
    const { name, args } = tag
    if (name.startsWith('/') && name !== '//') {
      const id = name.slice(1)
      const stack = closers.get(id)
      if (stack) stack.push(tag)
      else closers.set(id, [tag])
    } else if (args.length <= (scopeArgs.get(name) ?? Infinity)) {
      tag.close = closers.get(name)?.pop()
      if (tag.close?.args.length) tag.malformed = true
    }
  }
  // Bind else to the current scope. Comments and nested blocks cannot change an outer condition.
  const scopes: Tag[] = []
  for (const tag of tags) {
    while (scopes.length && scopes.at(-1)!.close!.start <= tag.start) scopes.pop()
    const outer = scopes.at(-1)
    if (tag.name === 'else' && outer?.name === 'if') {
      if (outer.alternate || tag.args.length) outer.malformed = true
      outer.alternate = tag
    }
    if (tag.close) {
      if (outer && tag.close.end > outer.close!.start) outer.malformed = true
      scopes.push(tag)
      if (scopes.length > maxDepth) limit()
    }
  }
}

function scan(text: string, depth: number) {
  const cached = parsed.get(text)
  if (cached) {
    if (cached.levels + depth > maxDepth) limit()
    return cached.tags
  }
  const tags: Tag[] = []
  let nesting = 0
  let levels = 0
  let start = 0
  let parts: string[] = []
  let offset = 0
  let work = 0
  let scoped = false
  for (const match of text.matchAll(delimiters)) {
    const at = match.index
    const marker = match[0]
    if (marker === '{{') {
      if (!nesting) {
        start = at
        offset = at + 2
        parts = []
      }
      nesting++
      if (++work > 20000 || nesting + depth > maxDepth) limit()
      levels = Math.max(levels, nesting)
    } else if (marker === '::' && nesting === 1) {
      if (++work > 20000) limit()
      parts.push(text.slice(offset, at).trim())
      offset = at + 2
    } else if (marker === '}}' && nesting > 0) {
      if (--nesting > 0) continue
      parts.push(text.slice(offset, at).trim())
      const tag = makeTag(text, start, at + 2, parts)
      if (tag.name.startsWith('/') || tag.name === 'else') scoped = true
      tags.push(tag)
    } else if (match[1] && !nesting) {
      const alias = match[1].toLowerCase()
      tags.push({ start: at, end: at + marker.length, name: alias === 'bot' ? 'char' : alias, args: [] })
    }
  }
  if (nesting) tags.push({ start, end: text.length, name: 'unclosed', args: [], malformed: true })
  if (scoped) pair(tags)
  if (text.length <= 4096 && tags.length <= 96 && work <= 256) {
    if (parsed.size >= 128) parsed.delete(parsed.keys().next().value!)
    parsed.set(text, { tags, levels })
  }
  return tags
}

function endOf(tag: Tag, text: string) {
  return tag.close?.end ?? (tag.name === 'if' && tag.args.length <= 1 ? text.length : tag.end)
}

// Named regex groups can share names with legacy aliases such as <char> and <user>.
function namedCapture(source: string, tag: Tag) {
  return source[tag.start] === '<' && source[tag.start - 1] === '$'
}

// Keep private profiles and callbacks out of the SDK. History and variables require separate grants.
const publicFields = new Set([
  'user',
  'char',
  'charifnotgroup',
  'group',
  'lastmessageid',
  'firstincludedmessageid',
  'lastgenerationtype',
  'noop',
])
const dialogueFields = new Set(['lastusermessage', 'lastcharmessage', 'lastmessage'])
export function publicTemplate(text: string, variables: boolean, partial: boolean) {
  return (
    !hasMacros(text) ||
    scan(text, 0).every(({ name, args }) => {
      if (name === '//' || name === 'comment') return true
      if (name === 'getvar' || name === 'setvar') return variables && !args.some(hasMacros)
      return !args.length && (publicFields.has(name) || (!partial && dialogueFields.has(name)))
    })
  )
}

// Parse capture references only in literal text, preserving the boundaries of conditions and nested arguments.
export function splitTemplate(text: string): (string | { macro: string })[] {
  if (text.length > maxLength) limit()
  const parts: (string | { macro: string })[] = []
  let cursor = 0
  for (const tag of scan(text, 0)) {
    if (tag.start < cursor || namedCapture(text, tag)) continue
    if (cursor < tag.start) parts.push(text.slice(cursor, tag.start))
    cursor = endOf(tag, text)
    parts.push({ macro: text.slice(tag.start, cursor) })
  }
  if (cursor < text.length) parts.push(text.slice(cursor))
  return parts
}

// Only a top-level else splits an inline condition. Skip nested conditions and comments.
function inlineBranch(body: string, depth: number, chosen: boolean) {
  let end = 0
  let split: Tag | undefined
  for (const tag of scan(body, depth)) {
    if (tag.start < end) continue
    end = endOf(tag, body)
    if (tag.name !== 'else') continue
    if (split || tag.args.length) return
    split = tag
  }
  return chosen ? body.slice(0, split?.start) : split ? body.slice(split.end) : ''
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

// Legacy single-argument choices permit escaped commas. Split only at top-level separators in the source.
function choices(args: string[]) {
  const raw = args[0]
  if (args.length !== 1 || !raw?.includes(',')) return args
  const list: string[] = []
  let from = 0
  let nesting = 0
  for (const match of raw.matchAll(/\\[{},]|\{\{|\}\}|,/g)) {
    if (match[0] === '{{') nesting++
    if (match[0] === '}}') nesting--
    if (match[0] === ',' && !nesting) {
      if (list.length >= 20000) limit()
      list.push(raw.slice(from, match.index).trim().replaceAll('\\,', ','))
      from = match.index + 1
    }
  }
  list.push(raw.slice(from).trim().replaceAll('\\,', ','))
  return list
}

// Parse arguments and branches before evaluation. Inserted values cannot introduce macros, separators or writes.
export function expandTemplate(
  text: string,
  vars: Variables,
  unsupported?: Set<string>,
  outlets?: ReadOnlyOutlets,
  options?: MacroOptions,
) {
  if (text.length > maxLength) limit()
  function literal(input: string, active = true) {
    const text = unescapeText(input)
    if (!active || !text || !options?.literal) return text
    const result = options.literal(text)
    if (result.length > maxLength) limit()
    return result
  }
  if (!hasMacros(text)) return literal(text)
  let usedOriginal = false
  let unknown = 0
  let seed: number | undefined
  let random: number | undefined
  let work = 0
  let remaining = 4 * maxLength
  function rng(stable: boolean, position: number) {
    seed ??= seededRandom(`${options?.seed ?? ''}\n${text}`)()
    if (stable) return seededRandom(`${seed}/${position}`)
    random ??= seededRandom(`${seed}/${options?.randomSeed ?? ''}`)()
    return seededRandom(`${random}/${position}`)
  }
  function resolve(name: string, args: readonly string[], block: string | undefined, writable: boolean) {
    const value =
      options?.variables?.resolve(name, args, block, writable) ?? options?.resolve?.(name, Object.freeze(args))
    if (value !== undefined && typeof value !== 'string') throw new MacroError('INVALID_HOOK_RESULT')
    return value
  }
  function lookup(name: string, args: string[], position: number, writable = false): string | undefined {
    if (name === 'outlet' && args.length === 1 && outlets) return outlets.get(args[0]!) ?? ''
    if (name === 'original' && !args.length) {
      if (usedOriginal) return ''
      usedOriginal = true
    }
    if (Object.hasOwn(vars, name)) {
      const value = vars[name]!
      return typeof value === 'function' ? value(Object.freeze(args)) : args.length ? undefined : value
    }
    if (name === 'space' || name === 'newline') {
      if (args.length > 1 || !/^\d+$/.test(args[0] ?? '1')) return
      const count = Number(args[0] ?? 1)
      if (count > maxLength) limit()
      return (name === 'space' ? ' ' : '\n').repeat(count)
    }
    if (args.length === 1) {
      const value = args[0]!
      if (name === 'reverse') return Array.from(value).reverse().join('')
      if (name === 'upper') return value.toUpperCase()
      if (name === 'lower') return value.toLowerCase()
      if (name === 'length') return String(Array.from(value).length)
      if (name === 'not') return String(!truth(value))
    }
    if (args.length === 2) {
      if (name === 'eq') return String(args[0] === args[1])
      if (name === 'contains') return String(args[0]!.includes(args[1]!))
      if (name === 'startswith') return String(args[0]!.startsWith(args[1]!))
      if (name === 'endswith') return String(args[0]!.endsWith(args[1]!))
    }
    if (name === 'roll' && args.length === 1) {
      const match = /^(?:(\d*)d)?(\d+)(?:\s*([+-])\s*(\d+))?$/i.exec(args[0]!)
      if (!match) return
      const count = Number(match[1] || 1)
      const sides = Number(match[2])
      let result = Number(match[4] ?? 0) * (match[3] === '-' ? -1 : 1)
      if (!count || !sides || !Number.isSafeInteger(result) || sides > 1e9) return
      work += count
      if (count > 1000 || work > 20000) limit()
      const next = rng(false, position)
      for (let i = 0; i < count; i++) result += 1 + Math.floor(next() * sides)
      return Number.isSafeInteger(result) ? String(result) : undefined
    }
    if (!args.length) {
      if (name === 'noop') return ''
      if (name === 'ismobile' && options?.state?.isMobile !== undefined) return String(options.state.isMobile)
      if (name === 'lastgenerationtype') return options?.state?.lastGenerationType ?? ''
      if (name === 'currentswipeid') return String(options?.state?.currentSwipeId?.() ?? '')
      if (name === 'lastswipeid') return String(options?.state?.lastSwipeId?.() ?? '')
      if (name === 'firstincludedmessageid') return String(options?.state?.firstIncludedMessageId ?? '')
      if (name === 'firstdisplayedmessageid' && options?.state?.firstDisplayedMessageId !== undefined)
        return String(options.state.firstDisplayedMessageId)
      if (name === 'lastmessage') return options?.history?.at(-1)?.text ?? ''
      if (name === 'lastusermessage' || name === 'lastcharmessage') {
        const role = name === 'lastusermessage' ? 'user' : 'assistant'
        return options?.history?.findLast((m) => m.role === role)?.text ?? ''
      }
      if (name === 'lastmessageid' || name === 'allchatrange') {
        const length = options?.state?.floorCount
          ? options.state.floorCount() + (options.pendingMessages ?? 0)
          : (options?.history?.length ?? 0)
        return length ? `${name === 'allchatrange' ? '0-' : ''}${length - 1}` : ''
      }
    }
    if (!/^[a-z][\w.-]*$/i.test(name)) return
    return timeValue(name, args, options) ?? resolve(name, args, options?.block, writable)
  }
  function render(source: string, depth: number, writable: boolean, path: number, captures = true): string {
    if (source.length > maxLength || depth > maxDepth) limit()
    if (!hasMacros(source)) {
      const raw = literal(source, captures)
      remaining -= raw.length
      if (remaining < 0) limit()
      return raw
    }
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
      if (cursor > tag.start || (options?.literal && namedCapture(source, tag))) continue
      if (++work > 20000) limit()
      append(literal(source.slice(cursor, tag.start), captures))
      const { name, args, close } = tag
      cursor = endOf(tag, source)
      if (name === 'trim' && args.length <= 1 && !close) {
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
      const position = (Math.imul(path, 31) + tag.start) | 0
      const before = unknown
      const child = (value: string, index = 0, write = false, interpolate = captures) =>
        render(value, depth + 1, write, Math.imul(position + 1, 31) + index, interpolate)
      const shorthand = (value: string, write: boolean) =>
        resolveShorthand(value, resolve, options?.block, write, (rhs) => {
          const result = child(rhs, 0, false, false)
          return before === unknown ? result : undefined
        })
      const scoped = (body: string) => (tag.preserve ? body : trimScope(body))
      let value: string | undefined
      if (name === '//' || name === 'comment') value = ''
      else if ((name === '.' || name === '$') && !tag.malformed) value = shorthand(args[0]!, writable)
      else if ((name === 'and' || name === 'or') && args.length && !close) {
        const want = name === 'or'
        for (const [index, arg] of args.entries()) {
          const flag = child(arg, index, false, false)
          if (unknown !== before) {
            value = undefined
            break
          }
          value = String(truth(flag))
          if (truth(flag) === want) break
        }
      } else if (name === 'if') {
        if (!tag.malformed && (close ? args.length === 1 : args.length === 2)) {
          const [test, inline] = args
          const key = test!.replace(/^!\s*/, '')
          const field = key.toLowerCase()
          const flag = /^(true|false|on|off|yes|no|[+-]?\d+)$/.test(field)
            ? field
            : key.startsWith('.') || key.startsWith('$')
              ? shorthand(key, false)
              : key.includes('{{')
                ? child(key, 0, false, false)
                : lookup(field, [], position)
          if (flag !== undefined && unknown === before) {
            const chosen = truth(flag) !== test!.startsWith('!')
            const branch =
              inline !== undefined
                ? inlineBranch(inline, depth + 1, chosen)
                : chosen
                  ? source.slice(tag.end, tag.alternate?.start ?? close!.start)
                  : source.slice(tag.alternate?.end ?? close!.start, close!.start)
            if (branch !== undefined) value = scoped(child(branch, 0, writable))
          }
        }
      } else if ((name === 'pick' || name === 'random') && args.length) {
        const list = choices(args)
        const i = Math.floor(rng(name === 'pick', position)() * list.length)
        value = child(list[i]!, i, writable)
      } else if (!tag.malformed && !['else', 'pick', 'random'].includes(name) && !name.startsWith('/')) {
        const expanded = args.map((arg, i) => child(arg, i))
        if (close) expanded.push(scoped(child(source.slice(tag.end, close.start), args.length)))
        if (before === unknown)
          value = name === 'trim' && close ? expanded.at(-1) : lookup(name, expanded, position, writable)
      }
      if (value === undefined) {
        unknown++
        unsupported?.add(name.slice(0, 64))
        append(source.slice(tag.start, cursor))
      } else {
        if (value.length > maxLength) limit()
        append(depth === 0 && options?.transformValue ? options.transformValue(value) : value)
      }
    }
    append(literal(source.slice(cursor), captures))
    return pieces.join('')
  }
  return render(text, 0, true, 0)
}
