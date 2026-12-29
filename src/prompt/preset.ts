import { z } from 'zod'
import { promptBlockLimit } from '../../shared/prompt-exchange.ts'
import { presetRegex } from '../../shared/regex.ts'
import { loreSettings } from '../lore/settings.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { completionSchema, generationSchema } from './generation.ts'

export const promptRole = z.enum(['system', 'user', 'assistant'])
export const trigger = z.enum(['ask', 'retry', 'follow', 'continue', 'impersonate', 'summarize'])
// The same generation type drives macros, world info and prompt triggers.
export function generationType(operation: Trigger, mode?: 'swipe' | 'regenerate') {
  if (operation === 'retry') return mode ?? 'swipe'
  if (operation === 'summarize') return 'quiet'
  if (operation === 'ask' || operation === 'follow') return 'normal'
  return operation
}
export type PromptRole = z.infer<typeof promptRole>
export type Trigger = z.infer<typeof trigger>
export const promptTrigger = trigger.or(z.enum(['swipe', 'regenerate', 'quiet']))
export type PromptTrigger = z.infer<typeof promptTrigger>

const identifier = z.string().trim().min(1).max(128)
const template = z.string().max(40000)

// An empty SillyTavern Chat Completion template explicitly disables its prompt.
const templates: Record<string, string> = {
  main: "Write {{char}}'s next reply in a fictional chat between {{charIfNotGroup}} and {{user}}.",
  groupNudge: '[Write the next reply only as {{char}}.]',
  continueNudge: '[Continue your last message without repeating its original content.]',
  enhanceDefinitions: 'Enrich {{char}} only when consistent with the character sheet.',
}
const formats = z.strictObject({
  newChat: template.default(''),
  newGroupChat: template.default(''),
  newExampleChat: template.default(''),
  personality: template.default('{{personality}}'),
  scenario: template.default('{{scenario}}'),
  worldInfo: template.default('{0}'),
  impersonation: template.default("[Write {{user}}'s next reply in {{user}}'s style, using the chat history.]"),
  summary: template.default('Summarize the story so far. Write in the same language as the conversation.'),
})

export const noteSchema = z.strictObject({
  text: z.string().max(12000),
  scan: z.boolean().optional(),
  interval: z.number().int().min(0).max(1000).default(1),
  depth: z.number().int().min(0).max(500).default(4),
  role: promptRole.default('system'),
  order: z.number().int().min(-100000).max(100000).default(100),
})
export type AuthorNote = z.infer<typeof noteSchema>

// A null depth follows preset order. Numeric depths count back from the last visible message.
export const definitionSchema = z.strictObject({
  identifier,
  metadata: z
    .record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/), z.string().max(256))
    .refine((v) => Object.keys(v).length <= 16)
    .optional(),
  name: z.string().max(160).optional(),
  role: promptRole.default('system'),
  content: z.string().max(40000).default(''),
  depth: z.number().int().min(0).max(500).nullable().default(null),
  order: z.number().int().min(-100000).max(100000).default(100),
  triggers: z.array(promptTrigger).max(9).default([]),
  forbidOverrides: z.boolean().default(false),
})
export type Definition = z.infer<typeof definitionSchema>
const slot = z.strictObject({ identifier, enabled: z.boolean().default(true) })
export const presetSchema = z
  .strictObject({
    name: z.string().trim().min(1).max(120),
    formats: formats.prefault({}),
    generation: generationSchema.optional(),
    completion: completionSchema.optional(),
    keepPrompt: z.boolean().default(false),
    regex: presetRegex.optional(),
    temporaryVariables: z.boolean().default(false),
    names: z.enum(['default', 'none', 'content', 'completion']).default('default'),
    squashSystemMessages: z.boolean().default(false),
    messageMode: z.enum(['auto', 'preserve', 'singleSystem']).default('auto'),
    samplingMode: z.enum(['standard', 'extended']).optional(),
    prompts: z.array(definitionSchema).min(1).max(promptBlockLimit),
    order: z.array(slot).min(1).max(promptBlockLimit),
    groupMode: z.enum(['swap', 'join']).default('swap'),
    includeMuted: z.boolean().default(true),
    preferCardPrompt: z.boolean().default(true),
    preferCardInstructions: z.boolean().default(true),
    pinExamples: z.boolean().default(false),
    ...loreSettings.shape,
  })
  .refine(({ prompts, order }) => {
    const ids = new Set(prompts.map((p) => p.identifier))
    return (
      ids.size === prompts.length &&
      new Set(order.map((x) => x.identifier)).size === order.length &&
      order.every((x) => ids.has(x.identifier)) &&
      order.some((x) => x.enabled && x.identifier === 'chatHistory') &&
      prompts.every((p) => p.identifier !== 'chatHistory' || (p.depth === null && !p.triggers.length))
    )
  })
export type Preset = z.infer<typeof presetSchema>

const tavern = [
  'main',
  'worldInfoBefore',
  'personaDescription',
  'groupMembers',
  'charDescription',
  'charPersonality',
  'scenario',
  'enhanceDefinitions',
  'nsfw',
  'worldInfoAfter',
  'dialogueExamples',
  'authorsNote',
  'charDepth',
  'summary',
  'chatHistory',
  'follow',
  'groupNudge',
  'continueNudge',
  'jailbreak',
]
// Keep public group details before speaker-specific templates so speakers can share the prompt prefix.
const world = [
  'worldDefinition',
  'personaDescription',
  'groupMembers',
  'scenario',
  'location',
  'authorsNote',
  'charDepth',
  'summary',
  'main',
  'chatHistory',
  'worldInfoBefore',
  'charDescription',
  'charPersonality',
  'enhanceDefinitions',
  'nsfw',
  'worldInfoAfter',
  'dialogueExamples',
  'storyTime',
  'follow',
  'groupNudge',
  'continueNudge',
  'jailbreak',
]

function builtin(name: string, sequence: string[], shared: boolean): Preset {
  return presetSchema.parse({
    name,
    groupMode: shared ? 'join' : 'swap',
    formats: {
      newChat: '[Start a new Chat]',
      newGroupChat: '[Start a new group chat. Group members: {{group}}]',
      newExampleChat: '[Example Chat]',
    },
    prompts: sequence.map((identifier) => ({
      identifier,
      content: templates[identifier] ?? '',
    })),
    order: sequence.map((identifier) => ({ identifier, enabled: identifier !== 'enhanceDefinitions' })),
  })
}

export const builtins = new Map([
  ['tavern', builtin('Classic', tavern, false)],
  ['world', builtin('World', world, true)],
])
export function defaultPreset(worldId: number) {
  return worldId === DEFAULT_WORLD_ID ? 'tavern' : 'world'
}
