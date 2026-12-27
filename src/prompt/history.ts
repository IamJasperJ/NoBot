import { contentText, type Message } from '@earendil-works/pi-ai'
import type { PlayerMessage } from '../chats/images.ts'
import { localReply } from '../chats/message.ts'
import { labelMessage, type Speakers, withSpeaker } from '../chats/participant.ts'
import { DomainError } from '../i18n/index.ts'
import type { OutgoingMessage } from '../providers/prompt.ts'
import { applyRules, type MacroRenderer } from '../regex/apply.ts'
import type { Round } from './context.ts'
import type { Preset } from './preset.ts'

export function isDialogue(message: Message): message is Extract<Message, { role: 'user' | 'assistant' }> {
  return (
    message.role === 'user' ||
    (message.role === 'assistant' &&
      message.stopReason !== 'toolUse' &&
      !message.content.some((b) => b.type === 'toolCall'))
  )
}

export function replaceLastReply(previous: Message[], text: string): Message[] {
  const last = previous.at(-1)
  if (last?.role !== 'assistant' || !isDialogue(last)) throw new DomainError('PLUGIN_DATA_INVALID')
  return [...previous.slice(0, -1), { ...last, content: [{ type: 'text', text }] }]
}

// Project dialogue for this prompt while retaining bylines, images and tool history in the original session.
export function contextMessages(
  rules: Round['regex'],
  previous: Message[],
  text?: string,
  scanMessages?: Message[],
  render?: MacroRenderer,
) {
  if (!rules.length) return { previous, text, scanMessages }
  return applyRules(
    rules,
    (transform) => {
      function project(messages: Message[]) {
        // Count new input at depth zero. Tool steps and system instructions do not count as dialogue.
        let depth = Number(text !== undefined)
        const result = messages.slice()
        for (let i = result.length - 1; i >= 0; i--) {
          const message = result[i]! as Message & { speakerId?: string }
          if (!isDialogue(message)) continue
          if (message.role === 'assistant') {
            const body = transform('assistant', contentText(message.content), depth, message.speakerId)
            result[i] = { ...message, content: [{ type: 'text', text: body }] }
          } else {
            const content =
              typeof message.content === 'string'
                ? transform('user', message.content, depth)
                : message.content.map((part) =>
                    part.type === 'text' ? { ...part, text: transform('user', part.text, depth) } : part,
                  )
            result[i] = { ...message, content }
          }
          depth++
        }
        return result
      }
      return {
        previous: project(previous),
        text: text === undefined ? undefined : transform('user', text, 0),
        scanMessages: scanMessages && project(scanMessages),
      }
    },
    render,
  )
}

// Keep all tool steps in storage. Show subsequent speakers only the final reply.
export function visibleHistory(messages: Message[], names: Preset['names'], speakers: Speakers, grouped: boolean) {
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
  const result: OutgoingMessage[] = []
  for (const m of messages) {
    if (!isDialogue(m)) continue
    const visible = format(m)
    const body = contentText(visible.content)
    if (m.role === 'assistant' && !body) continue
    const next: OutgoingMessage = m.role === 'assistant' ? localReply(body, m.timestamp) : visible
    const speaker =
      (m as Message & { speakerName?: string }).speakerName ??
      (m.role === 'user' ? (speakers.user?.data.name ?? 'User') : speakers.assistant?.data.name)
    if (names === 'completion' && speaker) next.name = apiName(speaker)
    result.push(next)
  }
  return result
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
