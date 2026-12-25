import { contentText, type Message } from '@earendil-works/pi-ai'
import { localReply } from '../chats/message.ts'
import { labelMessage, type Speakers, withSpeaker } from '../chats/participant.ts'
import type { Preset } from './preset.ts'

export function isDialogue(message: Message): message is Extract<Message, { role: 'user' | 'assistant' }> {
  return (
    message.role === 'user' ||
    (message.role === 'assistant' &&
      message.stopReason !== 'toolUse' &&
      !message.content.some((b) => b.type === 'toolCall'))
  )
}

// Keep all tool steps in storage. Show subsequent speakers only the final reply.
export function visibleHistory(messages: Message[], names: Preset['names'], speakers: Speakers, grouped: boolean) {
  // By default, add names only when a group or an identity change makes the speaker ambiguous.
  function format(message: Message & { speakerName?: string }) {
    const { speakerName, ...original } = message
    const current = message.role === 'user' ? speakers.user : speakers.assistant
    const show =
      names === 'content' ||
      (names === 'default' && ((grouped && message.role === 'assistant') || speakerName !== current?.data.name))
    return show ? labelMessage(message) : original
  }
  const result: Message[] = []
  for (const m of messages) {
    if (!isDialogue(m)) continue
    if (m.role === 'user') result.push(format(m))
    else {
      const text = contentText(format(m).content)
      if (text) result.push(localReply(text, m.timestamp))
    }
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

export function playerMessage(text: string, name?: string) {
  return labelMessage(withSpeaker({ role: 'user', content: text, timestamp: 0 }, name))
}
