import { z } from 'zod'
import { isImageUrl } from '../../shared/images.ts'
import {
  actionInput,
  type InputSource,
  type PluginAction,
  type PluginValues,
  pluginValues,
} from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { worldRules } from '../worlds/world.ts'
import { actionCast, actionIdentity, rewriteInput } from './input.ts'

type Spec = NonNullable<PluginAction['input']>
export type ImageInputHandler = (event: Record<string, unknown>, signal: AbortSignal) => unknown
export type Preparation = {
  value?: string
  source?: InputSource
  actor?: string
  parameters?: PluginValues
  manual?: boolean
  edited?: boolean
  repeat?: boolean
  retry?: boolean
  origin?: string
  overrides?: PluginValues
}

const plan = z.strictObject({
  value: actionInput,
  instruction: z.string().trim().min(1).max(50000).optional(),
  avatar: z.enum(['character', 'user']).optional(),
  review: z.boolean().optional(),
  overrides: pluginValues.optional(),
})

// Only an explicit, single-line diagnostic can leave the preparation boundary.
const rejection = z.strictObject({
  error: z
    .string()
    .max(440)
    .regex(/^[^\p{Cc}\u2028\u2029]+$/u)
    .trim()
    .min(1)
    .refine((s) => !s.startsWith('{') && !s.startsWith('[')),
})
const preparation = z.union([plan, rejection])
const finish = z.union([actionInput, rejection])

type PreparationPolicy = {
  allowAvatar: boolean
  validate: (overrides?: PluginValues) => void
  redact: (message: string) => string
  progress?: (text: string) => void
}

// Bound the material to the target message and exclude hidden entries and private comments.
export function actionMaterial(
  store: ChatStore,
  chat: ChatCursor,
  spec: Spec,
  source: InputSource,
  actor?: string,
  messageId?: number,
) {
  const fields = spec.materials?.[source]
  if (!fields) throw new DomainError('PLUGIN_ACTION_INVALID')
  if (messageId) store.timeline.actionMessage(chat, messageId)
  const { character, user } = actionCast(store, chat, actor)
  const restricted = !worldRules(chat.worldId).isDefault
  const describe = (person: typeof character) => {
    if (!person) return
    const data = store.participants.get(chat, person.id).data
    return { name: data.name, description: restricted ? data.publicDescription : data.description }
  }
  const place = fields.scene && restricted ? store.atlas.get(chat.worldId, chat.id) : undefined
  const lines = fields.lines
    ? store.timeline
        .page(messageId ? { ...chat, leaf: messageId } : chat, undefined, fields.lines)
        .filter((m) => !m.excluded && m.kind !== 'comment' && m.content.trim())
        .map((m) => ({
          speaker: m.speakerName,
          actor: m.speakerId === character?.id,
          text: fields.raw ? m.content : (m.displayContent ?? m.content),
        }))
    : []
  return {
    lines,
    character: fields.character ? describe(character) : undefined,
    user: fields.user ? describe(user) : undefined,
    scene: fields.scene
      ? [
          place?.name,
          place?.description,
          !restricted && character ? store.participants.get(chat, character.id).data.scenario : undefined,
          store.options(chat).scene,
        ].filter(Boolean)
      : undefined,
  }
}

export function actionCard(store: ChatStore, chat: ChatCursor, actor: string | undefined, key: string) {
  const { character } = actionCast(store, chat, actor)
  if (!character) return
  const extension = worldRules(chat.worldId).isDefault
    ? store.participants.get(chat, character.id).data.extensions[key]
    : undefined
  return { id: character.characterId, extension }
}

export async function prepareImageInput(
  store: ChatStore,
  chat: ChatCursor,
  messageId: number | undefined,
  spec: Spec,
  handler: ImageInputHandler,
  request: Preparation,
  signal: AbortSignal,
  policy: PreparationPolicy,
) {
  const reject = (reason: string): never => {
    throw new DomainError('PLUGIN_PREPARATION_REJECTED', { reason: policy.redact(reason).slice(0, 440) })
  }
  const { actor, source, value } = request
  if (source && !spec.sources?.includes(source)) throw new DomainError('PLUGIN_ACTION_INVALID')
  const material = !value && source ? actionMaterial(store, chat, spec, source, actor, messageId) : undefined
  const result = await handler({ stage: 'prepare', ...request, material }, signal)
  if (result === null) throw new DomainError('PLUGIN_SOURCE_UNAVAILABLE')
  signal.throwIfAborted()
  const prepared = preparation.parse(result)
  if ('error' in prepared) return reject(prepared.error)
  policy.validate(prepared.overrides)
  if (!prepared.instruction) return prepared
  if (!spec.rewrite || (prepared.avatar && (!spec.avatars || !policy.allowAvatar)))
    throw new DomainError('PLUGIN_ACTION_INVALID')
  policy.progress?.(prepared.value)
  const avatar = prepared.avatar ? actionCast(store, chat, actor)[prepared.avatar]?.data.avatar : undefined
  if (prepared.avatar && (!avatar || !isImageUrl(avatar))) throw new DomainError('PLUGIN_AVATAR_REQUIRED')
  const instruction = actionIdentity(store, chat, actor).expand(prepared.instruction)
  const reply = await rewriteInput(store, chat, prepared.value, instruction, signal, avatar ?? undefined)
  const output = finish.safeParse(
    await handler({ stage: 'finish', source, parameters: request.parameters, reply }, signal),
  )
  if (!output.success) throw new DomainError('PLUGIN_REWRITE_FAILED')
  if (typeof output.data !== 'string') return reject(output.data.error)
  return { ...prepared, value: output.data }
}

export function imageHistory(store: ChatStore, chat: ChatCursor, plugin: string) {
  const cast = store.participants.summary(chat)
  const user = cast.find((p) => p.controller === 'human')?.data.name ?? 'User'
  const actors = new Map(cast.filter((p) => p.controller === 'ai').map((p) => [p.id, p.data.name]))
  return store.generatedImages.descriptions(chat, plugin).flatMap((row) => {
    const name = row.actor === null ? '' : actors.get(String(row.actor))
    if (name === undefined) return []
    return [
      {
        origin: row.origin === null ? undefined : String(row.origin),
        value: String(row.value),
        ...(typeof row.generationText === 'string' && { generationText: row.generationText }),
        char: name,
        user,
      },
    ]
  })
}
