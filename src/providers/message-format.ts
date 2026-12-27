import { contentText } from '@earendil-works/pi-ai'
import type { MessagePart } from '../../shared/images.ts'
import { imageRefs, type PlayerMessage } from '../chats/images.ts'
import { localReply } from '../chats/message.ts'
import type { Block } from '../prompt/blocks.ts'
import type { CompletionSettings } from '../prompt/generation.ts'
import type { OutgoingMessage } from './prompt.ts'

export interface FormatPolicy {
  mode: NonNullable<CompletionSettings['processing']>
  user: string
  assistant: string
  members: string[]
}

type Group = { role: Block['role']; parts: MessagePart[]; time: number }

function materialize({ role, parts, time }: Group): OutgoingMessage {
  const text = parts.flatMap((p) => (p.type === 'text' ? [p.text] : [])).join('\n\n')
  if (role === 'assistant') return localReply(text, time)
  if (role === 'system') return { role, content: text, timestamp: time }
  const images = parts.flatMap((p) => (p.type === 'image' ? [p.url] : []))
  const message: PlayerMessage = { role, content: text, timestamp: time }
  if (images.length) {
    message.images = images
    message.ordered = parts
  }
  return message
}

// Keep media in place and fold the byline into text before grouping adjacent roles.
// The private tool transcript is appended separately by the agent after this projection.
export function formatMessages(messages: OutgoingMessage[], positions: Map<Block, number>, policy: FormatPolicy) {
  const { mode, user, assistant, members } = policy
  const single = mode === 'single'
  const strict = mode.startsWith('strict')
  const normalize = strict || mode.startsWith('semi')
  const groups: Group[] = []
  const indices: number[] = []
  let leading = true
  const placeholder = () =>
    groups.push({ role: 'user', parts: [{ type: 'text', text: "Let's get started." }], time: 0 })
  for (const original of messages) {
    if (original.role === 'toolResult') continue
    const { role, name } = original
    let text = contentText(original.content)
    const label =
      role === 'system'
        ? name === 'example_user'
          ? user
          : name === 'example_assistant'
            ? assistant
            : undefined
        : (name ?? (single ? (role === 'user' ? user : assistant) : undefined))
    if (
      label &&
      !text.startsWith(`${label}: `) &&
      !(label === assistant && members.some((n) => text.startsWith(`${n}: `)))
    )
      text = `${label}: ${text}`
    const next = single ? 'user' : normalize && role === 'system' && !leading ? 'user' : role
    if (strict && next === 'assistant' && leading) placeholder()
    if (role !== 'system') leading = false
    if (groups.at(-1)?.role !== next) groups.push({ role: next, parts: [], time: original.timestamp })
    const parts = groups.at(-1)!.parts
    const tail = parts.at(-1)
    if (text && tail?.type === 'text') tail.text += `\n\n${text}`
    else if (text) parts.push({ type: 'text', text })
    for (const url of imageRefs(original) ?? []) parts.push({ type: 'image', url })
    indices.push(groups.length - 1)
  }
  if (strict && leading) placeholder()
  for (const [b, idx] of positions) positions.set(b, indices[idx]!)
  return groups.map(materialize)
}
