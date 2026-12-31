import { contentText, type Message } from '@earendil-works/pi-ai'
import type { GenerationContext } from '../../shared/generation.ts'
import { textSource } from '../chats/command-input.ts'
import type { PlayerMessage } from '../chats/images.ts'
import { localReply } from '../chats/message.ts'
import { labelMessage, type Speakers, withSpeaker } from '../chats/participant.ts'
import { withFiles } from '../chats/text-files.ts'
import type { HistoryRow, HistorySource } from '../chats/transcript.ts'
import type { OutgoingMessage } from '../providers/prompt.ts'
import type { MacroRenderer } from '../regex/apply.ts'
import type { Line } from '../regex/execute.ts'
import { contextProjections } from '../regex/project.ts'
import type { Round } from './context.ts'
import type { Preset, Trigger } from './preset.ts'

export function isDialogue(message: Message): message is Extract<Message, { role: 'user' | 'assistant' }> {
  return (
    message.role === 'user' ||
    (message.role === 'assistant' &&
      message.stopReason !== 'toolUse' &&
      !message.content.some((b) => b.type === 'toolCall'))
  )
}

export interface HistoryInput {
  previous: Message[]
  text?: string
  scanMessages?: Message[]
  historySource?: HistorySource
  dialogue: ReturnType<typeof prepareDialogue>
  projectedInput?: string
  commandInput?: true
}

// Read and render through one projection for this speaker. Persisted message IDs
// remain outside Pi objects. Only the current branch can reuse a measured row.
export function prepareDialogue(
  round: Round,
  index: number,
  render: MacroRenderer,
  browser?: GenerationContext,
  operation?: Trigger,
) {
  const { speakers } = round.participants[index]!
  const rules = round.regex.filter((rule) => !('speakerId' in rule) || rule.speakerId === speakers.assistant?.id)
  const { project, projectWorld, hasDialogue } = contextProjections(rules, render)
  const { structured } = round.policy
  const preset = round.selected.preset
  const names = !structured && preset.names === 'completion' ? 'content' : preset.names
  const format = dialogueFormatter(names, speakers, round.actors.length > 1, structured)
  const { history: changes, retain, windowStart } = browser ?? {}
  // A continuation extends the last assistant line. Its prefix sits at -1,
  // leaving the preceding line at depth zero for both the prompt and lore scan.
  const depthOrigin = operation === 'continue' ? -1 : 0
  const prepared = new Map<number, Message>()
  // A projection sees each stored row once, newest first. Use fresh counters
  // for each pass so previews, group speakers and re-renders are independent.
  const retention = () => {
    const counts = { user: 0, assistant: 0 }
    return (message: Message, id: number) => {
      if (!isDialogue(message)) return false
      const limit = retain?.[message.role]
      return (limit !== undefined && ++counts[message.role] > limit) || changes?.get(id) === null
    }
  }
  const omitMeasured = retention()
  const rewritten = changes?.values().some((text) => typeof text === 'string')

  function* projectMessages(
    messages: Message[],
    initial: number,
    idAt: (m: Message, i: number) => number | undefined,
    source?: HistorySource,
    scan = false,
  ) {
    if (!hasDialogue && !changes) return messages
    const result = messages.slice()
    const lines: Line[] = []
    const positions: number[] = []
    let depth = depthOrigin + initial
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]! as Message & { speakerId?: string }
      if (!isDialogue(message)) continue
      const current = depth++
      const id = idAt(message, i)
      const replacement = id === undefined ? undefined : changes?.get(id)
      const cached = id === undefined ? undefined : prepared.get(id)
      if (cached && (!scan || typeof replacement !== 'string')) {
        result[i] = cached
        continue
      }
      const edit = scan ? undefined : replacement
      const body = edit ?? (message.role === 'assistant' ? contentText(message.content) : message.content)
      const role = textSource(message.role, source?.commands?.has(message))
      const edited = id !== undefined && source?.edited?.has(id)
      const add = (text: string) => lines.push({ role, text, depth: current, speakerId: message.speakerId, edited })
      positions.push(i)
      if (typeof body === 'string') add(body)
      else for (const part of body) if (part.type === 'text') add(part.text)
    }
    const output = yield* project(lines)
    let cursor = 0
    const next = () => output[cursor++]!.text
    for (const i of positions) {
      const message = messages[i]!
      const id = idAt(message, i)
      if (message.role === 'assistant') result[i] = { ...message, content: [{ type: 'text', text: next() }] }
      else if (message.role === 'user') {
        const edited = !scan && id !== undefined && typeof changes?.get(id) === 'string'
        const content =
          edited || typeof message.content === 'string'
            ? next()
            : message.content.map((part) => (part.type === 'text' ? { ...part, text: next() } : part))
        result[i] = { ...message, content }
      }
    }
    return result
  }

  // The reader supplies descending pages. Depth counts filtered dialogue positions,
  // including staged group replies and the current input, independently of tokens.
  function* measure(page: HistoryRow[], offset: number, source?: HistorySource) {
    const ascending = page.slice().reverse()
    const messages = yield* projectMessages(
      ascending.map((r) => r.visible),
      offset,
      (_, i) => ascending[i]!.id,
      source,
    )
    return messages.reverse().map((message, i) => {
      const { id } = page[i]!
      if (hasDialogue || changes) prepared.set(id, message)
      return omitMeasured(message, id) ? undefined : format(message)
    })
  }

  function* resolve(input: HistoryInput) {
    const { previous, text, historySource, projectedInput, scanMessages } = input
    const depth = Number(text !== undefined)
    const identify = (message: Message) => historySource?.ids.get(message)
    const removed = new Set<number>()
    if (changes || retain) {
      const omit = retention()
      for (let i = previous.length - 1; i >= 0; i--) {
        const message = previous[i]!
        const id = identify(message)
        if (id !== undefined && omit(message, id)) removed.add(i)
      }
    }
    const messages = yield* projectMessages(previous, depth, identify, historySource)
    const separateScan = scanMessages ?? (rewritten && round.historyDepth ? previous : undefined)
    const scan = separateScan ? yield* projectMessages(separateScan, depth, identify, historySource, true) : messages
    const inputs =
      text === undefined
        ? []
        : projectedInput === undefined || projectedInput === text
          ? [text]
          : [text, projectedInput]
    const role = textSource('user', input.commandInput)
    const result = yield* project(inputs.map((text) => ({ role, text, depth: 0 })))
    return { messages, text: result.at(-1)?.text, scan: { messages: scan, text: result[0]?.text }, removed }
  }
  return { measure, resolve, format, names, retain, windowStart, projectWorld }
}

// Keep all tool steps in storage. Show subsequent speakers only the final reply.
function dialogueFormatter(names: Preset['names'], speakers: Speakers, grouped: boolean, structured: boolean) {
  // By default, add names only when a group or an identity change makes the speaker ambiguous.
  function format(message: Message & { speakerName?: string }) {
    const { speakerName, ...original } = message
    const current = message.role === 'user' ? (speakers.user?.data.name ?? 'User') : speakers.assistant?.data.name
    const show =
      names === 'content' ||
      (names === 'default' &&
        ((grouped && message.role === 'assistant') || (speakerName !== undefined && speakerName !== current)))
    return show ? labelMessage({ ...message, speakerName: speakerName ?? current }) : original
  }
  return (message: Message): OutgoingMessage | undefined => {
    if (!isDialogue(message)) return
    if (message.role === 'user' && typeof message.content === 'string' && 'files' in message) {
      const { files, ...plain } = message as PlayerMessage
      message = { ...plain, content: withFiles(message.content, files) }
    }
    const visible = format(message)
    const text = contentText(visible.content)
    const body = structured ? text.replaceAll('\r', '') : text
    if (message.role === 'assistant' && !body) return
    const next: OutgoingMessage = message.role === 'assistant' ? localReply(body, message.timestamp) : visible
    if (next.role === 'user' && typeof next.content === 'string' && text !== body) next.content = body
    const speaker =
      (message as Message & { speakerName?: string }).speakerName ??
      (message.role === 'user' ? (speakers.user?.data.name ?? 'User') : speakers.assistant?.data.name)
    if (names === 'completion' && speaker) next.name = apiName(speaker)
    return next
  }
}

export function visibleHistory(messages: Message[], format: ReturnType<typeof dialogueFormatter>) {
  const history: OutgoingMessage[] = []
  const indices: number[] = []
  for (const [index, m] of messages.entries()) {
    const next = format(m)
    if (!next) continue
    indices.push(index)
    history.push(next)
  }
  return { history, indices }
}

// The current input and earlier group replies are not stored messages yet. A continued
// assistant prefill still carries its original message, even after it is moved out of history.
export function historyReport(
  source: HistorySource,
  original: Message[],
  indices: number[],
  start: number,
  omitted: ReadonlySet<number>,
  { retain, windowStart }: Pick<GenerationContext, 'retain' | 'windowStart'>,
) {
  const ids = indices.map((i) => source.ids.get(original[i]!))
  const candidates = ids.slice(start)
  const retained = candidates.filter((id, i) => id !== undefined && !omitted.has(start + i))
  const removed = candidates.filter((id, i) => id !== undefined && omitted.has(start + i)).length
  const eligible = ids.reduce<number>((n, id) => n + Number(id !== undefined), 0)
  return {
    total: source.total,
    included: retained.length,
    first: retained[0],
    last: retained.at(-1),
    limit: source.limit,
    unloaded: source.total - source.loaded,
    filtered: source.loaded - eligible,
    trimmed: eligible - retained.length - removed,
    ...(removed && { removed }),
    ...(retain && { retain }),
    ...(windowStart && { outsideWindow: retained.filter((id) => id !== undefined && id < windowStart).length }),
  }
}

// Lore scans use the names recorded when each message was sent and skip intermediate tool steps.
// Scan settings control name inclusion independently of the prompt format.
export function scanHistory(messages: Message[], text: string | undefined, speakers: Speakers, includeNames: boolean) {
  const lines: string[] = []
  const record = (name: string, body: string) => lines.push(includeNames ? `${name}: ${body}` : body)
  if (text !== undefined) record(speakers.user?.data.name ?? 'User', text)
  for (let i = messages.length - 1; i >= 0 && lines.length < 1000; i--) {
    const message = messages[i]! as Message & { speakerName?: string }
    if (!isDialogue(message)) continue
    if (message.role === 'user')
      record(message.speakerName ?? speakers.user?.data.name ?? 'User', contentText(message.content))
    else {
      const body = contentText(message.content)
      if (body) record(message.speakerName ?? speakers.assistant?.data.name ?? 'NoBot', body)
    }
  }
  return lines.reverse()
}

// Bound long-lived SDK sessions just as we bound restored chats. Keep every retained reply's tool pairs intact.
export function retainHistory(messages: Message[], limit: number) {
  if (limit < 1 || messages.length <= limit + 1) return messages
  let visible = 0
  for (let i = messages.length - 1; i > 0; i--) {
    if (!isDialogue(messages[i]!)) continue
    if (++visible > limit) return [messages[0]!, ...messages.slice(i + 1)]
  }
  return messages
}

function apiName(name: string) {
  return name.replace(/[^A-Za-z0-9_]/g, '_').slice(0, 64)
}

export function playerMessage(text: string, name?: string, images?: string[], completion = false): OutgoingMessage {
  const player: PlayerMessage = { role: 'user', content: text, timestamp: 0, ...(images && { images }) }
  return completion ? { ...player, name: apiName(name ?? 'User') } : labelMessage(withSpeaker(player, name))
}
