import { contentText } from '@earendil-works/pi-ai'
import { imagePrefix, isImageUrl } from '../../shared/images.ts'
import { type InputSource, maxActionInput } from '../../shared/plugins.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { completionOptions } from '../providers/completions.ts'
import { defaultModel } from '../providers/models.ts'
import { imageInput } from '../runtime/image-input.ts'
import { worldRules } from '../worlds/world.ts'

export function actionCast(store: ChatStore, chat: ChatCursor, actor?: string) {
  const cast = store.participants.summary(chat)
  const actors = cast.filter((p) => p.controller === 'ai')
  const character = actor ? actors.find((a) => a.id === actor) : actors.length === 1 ? actors[0] : undefined
  if (actor && !character) throw new DomainError('INVALID_ACTOR')
  return { character, user: cast.find((p) => p.controller === 'human') }
}

// Fetch only an explicitly selected source. Never include hidden entries, discarded branches or private comments.
export function sourceText(store: ChatStore, chat: ChatCursor, source: InputSource, actor?: string) {
  const shared = !worldRules(chat.worldId).isDefault
  const { character, user } = actionCast(store, chat, actor)
  const recent = (raw = false) =>
    store.timeline
      .page(chat, undefined, 12)
      .filter((m) => m.kind !== 'comment' && !m.excluded)
      .map((m) => (raw ? m.content : (m.displayContent ?? m.content)))
      .filter((s) => s.trim())
  function parts() {
    if (source === 'last' || source === 'raw') return [recent(source === 'raw').at(-1)]
    if (source === 'recent') return recent().slice(-6)
    if (source === 'character' || source === 'portrait' || source === 'persona') {
      const who = source === 'persona' ? user : character
      if (!who) return []
      const data = store.participants.get(chat, who.id).data
      return [data.name, shared ? data.publicDescription : data.description]
    }
    const place = shared ? store.atlas.get(chat.worldId, chat.id) : undefined
    const scene = [place?.name, place?.description, store.options(chat).scene]
    if (source === 'background') return [...scene, ...recent().slice(-1)]
    return [...scene, ...recent().slice(-3)]
  }
  const text = parts().filter(Boolean).join('\n').trim()
  if (!text) throw new DomainError('PLUGIN_SOURCE_UNAVAILABLE')
  return text.slice(-maxActionInput)
}

// Do not hand plugins a general file reader or a chat store. Avatar bytes are available only by explicit consent.
export function actionIdentity(store: ChatStore, chat: ChatCursor, actor?: string, avatars?: boolean) {
  const cast = actionCast(store, chat, actor)
  const names = { char: cast.character?.data.name ?? '', user: cast.user?.data.name ?? 'User' }
  return {
    replies: store.timeline.replies(chat),
    expand: (s: string) =>
      s.replace(/\{\{(char|user)\}\}/gi, (_, name: string) =>
        name.toLowerCase() === 'char' ? names.char : names.user,
      ),
    avatar: (role: 'user' | 'character') => {
      if (!avatars) return
      const url = cast[role]?.data.avatar
      if (url && isImageUrl(url)) return store.images.get(url.slice(imagePrefix.length)).body.toString('base64')
    },
  }
}

// Send only the selected material. Avatar captioning requires separate consent.
export async function rewriteInput(
  store: ChatStore,
  chat: ChatCursor,
  text: string,
  instruction: string,
  signal: AbortSignal,
  avatar?: string,
) {
  const name = store.options(chat).model || store.preferences.read().model || defaultModel
  const { models, modelRequest } = store.catalog
  const { model, apiKey, connection, transport } = await modelRequest(name)
  const options = { apiKey, signal, fetch: transport, maxTokens: Math.min(1024, model.maxTokens) }
  if (avatar && !model.input.includes('image')) throw new DomainError('PLUGIN_VISION_REQUIRED')
  const context = {
    messages: imageInput(store.images)([
      { role: 'system' as const, content: instruction, timestamp: 0 },
      { role: 'user' as const, content: text, timestamp: 0, ...(avatar && { images: [avatar] }) },
    ]),
  }
  try {
    const reply =
      model.provider === 'compatible'
        ? await models.complete(model, context, {
            ...options,
            ...completionOptions(model, { connection, transport }),
          })
        : await models.completeSimple(model, context, options)
    const result = contentText(reply.content).trim()
    if ((reply.stopReason === 'stop' || reply.stopReason === 'length') && result && result.length <= maxActionInput)
      return result
  } catch {
    // Provider responses may contain private input or authentication details.
  }
  throw new DomainError('PLUGIN_REWRITE_FAILED')
}
