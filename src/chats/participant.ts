import type { Message, TextContent } from '@earendil-works/pi-ai'
import type { CharacterData } from '../characters/character.ts'
import type { WorldOverrides } from '../worlds/overrides.ts'

export type Controller = 'human' | 'ai'

export interface ChatParticipant {
  id: string
  chatId: number
  characterId: string
  // A chat has at most one player. AI speakers take turns using a shared agent.
  controller: Controller | null
  muted: boolean
  overrides: WorldOverrides
  data: CharacterData
}

export interface Speakers {
  user?: ChatParticipant
  assistant?: ChatParticipant
}

export type ParticipantChange =
  | { type: 'select'; controller: Controller; characterId: string | null }
  | { type: 'edit'; participantId: string; patch: unknown }
  | { type: 'reset'; participantId: string }

// Preserve the speaker's name at send time without altering message content or tool calls.
export function withSpeaker(
  message: Message,
  name?: string,
  id?: string,
): Message & { speakerName?: string; speakerId?: string } {
  if (!name || message.role === 'toolResult' || message.role === 'system') return message
  return { ...message, speakerName: name, ...(message.role === 'assistant' && id && { speakerId: id }) }
}

export function labelMessage(message: Message & { speakerName?: string }): Message {
  if (!message.speakerName) return message
  const { speakerName, ...original } = message
  const label: TextContent = { type: 'text', text: `${speakerName}: ` }
  if (original.role === 'user') {
    if (typeof original.content === 'string') return { ...original, content: label.text + original.content }
    return { ...original, content: [label, ...original.content] }
  }
  if (original.role === 'assistant') {
    // Label only the first visible text block to preserve the order of reasoning and tool calls.
    const index = original.content.findIndex((block) => block.type === 'text')
    const content = original.content.slice()
    const block = content[index]
    if (block?.type === 'text') content[index] = { ...block, text: label.text + block.text }
    return { ...original, content }
  }
  return original
}
