import { DomainError } from '../i18n/index.ts'

type Row = Record<string, unknown>
type Format = 'Kobold Lite' | 'CAI Tools' | 'Ooba' | 'Agnai' | 'RisuAI'
type Conversation = { format?: Format; rows: Iterable<unknown> }

function object(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new DomainError('INVALID_CHAT_FORMAT')
  return value as Row
}

function array(value: unknown): unknown[] {
  if (!Array.isArray(value)) throw new DomainError('INVALID_CHAT_FORMAT')
  if (value.length > 50000) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
  return value
}

function parse(text: string) {
  try {
    return object(JSON.parse(text))
  } catch {
    throw new DomainError('INVALID_JSONL')
  }
}

function* jsonLines(first: Row, text: string, start: number) {
  yield first
  let remaining = 50000
  while (start < text.length) {
    if (remaining-- === 0) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
    const end = text.indexOf('\n', start)
    const line = text.slice(start, end < 0 ? text.length : end).trim()
    if (line) yield parse(line)
    if (end < 0) break
    start = end + 1
  }
}

// Normalize only dialogue. Never copy foreign settings, IDs, tools or scripts into the chat.
function* convert(format: Format, root: Row) {
  switch (format) {
    case 'Ooba':
      for (const pair of array(root.data_visible)) {
        if (!Array.isArray(pair) || pair.length !== 2) throw new DomainError('INVALID_CHAT_FORMAT')
        for (const [i, mes] of pair.entries()) {
          if (mes != null && mes !== '') yield { is_user: i === 0, mes }
        }
      }
      break
    case 'Agnai':
      for (const entry of array(root.messages)) {
        const row = object(entry)
        yield { is_user: !!row.userId, mes: row.msg }
      }
      break
    case 'CAI Tools':
      for (const entry of array(root.msgs)) {
        const row = object(entry)
        const user = object(row.src).is_human
        if (typeof user !== 'boolean') throw new DomainError('INVALID_CHAT_FORMAT')
        yield { is_user: user, mes: row.text }
      }
      break
    case 'RisuAI':
      for (const entry of array(object(root.data).message)) {
        const row = object(entry)
        if (row.role !== 'user' && row.role !== 'char' && row.role !== 'assistant')
          throw new DomainError('INVALID_CHAT_FORMAT')
        yield { is_user: row.role === 'user', mes: row.data, name: row.name ?? undefined, send_date: row.time }
      }
      break
    case 'Kobold Lite': {
      const settings = object(root.savedsettings)
      const opponent = settings.chatopponent
      const actor = typeof opponent === 'string' ? opponent.split('||$||')[0] : undefined
      const message = (value: unknown) => {
        if (typeof value !== 'string') throw new DomainError('INVALID_CHAT_FORMAT')
        const user = value.includes('{{[INPUT]}}')
        return {
          is_user: user,
          name: user ? settings.chatname : actor,
          mes: value.replaceAll('{{[INPUT]}}', '').replaceAll('{{[OUTPUT]}}', '').trim(),
        }
      }
      if (root.prompt) yield message(root.prompt)
      for (const action of array(root.actions)) yield message(action)
    }
  }
}

export function conversations(source: string): Conversation[] {
  const text = source.trim()
  if (!text) throw new DomainError('EMPTY_CHAT_IMPORT')
  // Parse pretty-printed documents once. JSONL keeps its bounded, incremental row validation.
  const end = text.indexOf('\n')
  if (end >= 0) {
    let first: unknown
    try {
      first = JSON.parse(text.slice(0, end))
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error
      // A pretty-printed document has an incomplete first line. Validate the complete document below.
    }
    if (first !== undefined) {
      return [{ rows: jsonLines(object(first), text, end + 1) }]
    }
  }
  const root = parse(text)
  const formats: Format[] = []
  if ('savedsettings' in root) formats.push('Kobold Lite')
  if ('histories' in root) formats.push('CAI Tools')
  if ('data_visible' in root) formats.push('Ooba')
  if ('messages' in root) formats.push('Agnai')
  if (root.type === 'risuChat') formats.push('RisuAI')
  if (formats.length > 1) throw new DomainError('INVALID_CHAT_FORMAT')
  const format = formats[0]
  if (!format) return [{ rows: [root] }]
  const entries = format === 'CAI Tools' ? array(object(root.histories).histories) : [root]
  if (!entries.length) throw new DomainError('EMPTY_CHAT_IMPORT')
  if (entries.length > 32) throw new DomainError('CHAT_IMPORT_BATCH_LIMIT')
  return entries.map((entry) => ({ format, rows: convert(format, object(entry)) }))
}
