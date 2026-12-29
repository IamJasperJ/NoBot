import type { DatabaseSync } from 'node:sqlite'
import type { GenerationContext } from '../../shared/generation.ts'
import { ancestors, segments, visiblePathCount } from '../chats/branch-path.ts'
import type { Speakers } from '../chats/participant.ts'
import { joinMembers, memberFace } from '../chats/participant-store.ts'
import type { ChatCursor } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import { lastPromptState } from '../prompt/receipts.ts'
import { macroRenderer } from '../regex/bindings.ts'
import { cacheFor } from '../regex/cache.ts'
import { PreferenceStore } from '../storage/preferences.ts'
import { scopedReader } from '../variables/documents.ts'
import { isSharedRead } from '../variables/macros.ts'
import { type SpeakerVariables, VariableTurn } from '../variables/runtime.ts'
import { readVariables } from '../variables/store.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { expandTemplate, hasMacros, type MacroOptions, type MacroState, type Variables } from './engine.ts'
import { participantNames } from './names.ts'

type Settings = {
  trigger?: string
  fields?: (options: MacroOptions) => Variables
  stagedCount?: number
  useWindowRange?: boolean
  pendingInput?: boolean
  swipeMessageId?: number
  firstIncludedMessageId?: number
  browser?: GenerationContext
  now?: number
  model?: string
  input?: string
  speaker?: string
  speakers?: Speakers
  variables?: SpeakerVariables
  history?: (role: 'user' | 'assistant') => NonNullable<MacroOptions['history']>
}

// Chat and regex macros may read public identities, world data and shared variables. They cannot write state.
export function chatMacros(db: DatabaseSync, chat?: ChatCursor, settings: Settings = {}) {
  const now = settings.now ?? Date.now()
  const seed = chat ? `${chat.worldId}/${chat.id}` : ''
  const randomSeed = `${seed}/${chat?.leaf ?? 0}/${chat?.revision ?? 0}`
  let variables = settings.variables
  let context: ReturnType<typeof read> | undefined
  const names = new Map<string, Variables>()
  function read() {
    const preferences = new PreferenceStore(db).read()
    const args = { world: chat?.worldId ?? 0, chat: chat?.id ?? 0 }
    const cast = chat
      ? db
          .prepare(`SELECT p.id,p.controller,p.muted,${memberFace},
       json_extract(a.definition,'$.v3.nickname') AS nickname
       ${joinMembers} AND p.controller IS NOT NULL ORDER BY p.position,p.rowid`)
          .all(args)
      : []
    const actors = cast
      .filter((m) => m.controller === 'ai')
      .map((m) => ({
        id: String(m.id),
        name: String(m.name),
        char: String(m.nickname || m.name),
        muted: !!m.muted,
      }))
    const user = settings.speakers
      ? (settings.speakers.user?.data.name ?? 'User')
      : String(cast.find((m) => m.controller === 'human')?.name ?? 'User')
    const place = chat
      ? db
          .prepare(`SELECT c.model,w.name,w.world_time,l.name AS location FROM chats c
      JOIN worlds w ON c.world_id=w.id LEFT JOIN locations l ON l.chat_id=c.id
      WHERE c.id=$chat AND c.world_id=$world`)
          .get(args)
      : undefined
    const fields = {
      world: chat?.worldId === DEFAULT_WORLD_ID ? '' : String(place?.name ?? ''),
      location: String(place?.location ?? ''),
      storytime: chat?.syncWorldTime ? String(place?.world_time ?? '') : '',
      model: String(settings.model ?? place?.model ?? preferences.model ?? '')
        .split('/')
        .slice(1)
        .join('/'),
    }
    return { actors, user, fields, preferences }
  }
  function environment(speakerId?: string | null) {
    context ??= read()
    const { actors, user, fields } = context
    const id = speakerId ?? settings.speaker
    const current = settings.speakers?.assistant
    const actor =
      current && id === current.id
        ? { id: current.id, char: current.data.v3?.nickname || current.data.name }
        : id
          ? actors.find((a) => a.id === id)
          : actors[0]
    const key = actor?.id ?? ''
    let vars = names.get(key)
    if (!vars) {
      vars = { ...participantNames(user, actor?.char ?? 'NoBot', actors, actor?.id), ...fields }
      names.set(key, vars)
    }
    return vars
  }
  // Outside generation only the latest message of each public role is needed. Keep text out of the walk.
  function history() {
    if (!chat?.leaf) return []
    const limit = context!.preferences.historyLimit ?? 1000
    const rows = db.prepare(`${ancestors()} SELECT m.id,m.role,m.created_at FROM path p
      CROSS JOIN messages m ON m.id=p.id WHERE m.chat_id=$chat AND m.excluded=0 LIMIT $limit`)
    const content = db.prepare('SELECT content FROM messages WHERE id=?')
    const recent: { role: 'assistant' | 'user'; timestamp: number; text: string }[] = []
    for (const m of rows.iterate({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, limit })) {
      if (m.role === recent[0]?.role) continue
      recent.unshift({
        role: m.role === 'user' ? 'user' : 'assistant',
        timestamp: Number(m.created_at),
        text: String(content.get(Number(m.id))!.content),
      })
      if (recent.length === 2) break
    }
    return recent
  }
  // Query sibling metadata only when a swipe macro is actually evaluated.
  const target = settings.swipeMessageId ?? chat?.leaf
  let swipes: { current: number; count: number } | null | undefined
  function swipe() {
    if (swipes !== undefined || !chat || !target || settings.useWindowRange) return swipes
    const row = db
      .prepare(`SELECT count(*) n, sum(s.id<=m.id) AS current FROM messages m
      JOIN chats c ON c.id=m.chat_id JOIN messages s ON s.chat_id=m.chat_id AND s.parent_id IS m.parent_id
      AND s.speaker_id IS m.speaker_id AND (m.speaker_id IS NOT NULL OR s.speaker_name IS m.speaker_name)
      WHERE m.chat_id=$chat AND c.world_id=$world AND m.id=$id AND m.role='assistant'
      AND m.kind IN ('dialogue','character') AND m.excluded=0 AND s.role='assistant' AND s.kind IN ('dialogue','character') AND s.excluded=0`)
      .get({ chat: chat.id, world: chat.worldId, id: target })
    swipes = row?.n ? { current: Number(row.current), count: Number(row.n) } : null
    return swipes
  }
  let previous: ReturnType<typeof lastPromptState> | null
  function receipt() {
    if (!chat?.leaf || settings.useWindowRange) return
    if (previous === undefined)
      previous =
        lastPromptState(db, settings.swipeMessageId ? { ...chat, leaf: settings.swipeMessageId } : chat) ?? null
    return previous
  }
  let count: number | undefined
  function visibleCount() {
    if (count !== undefined) return count
    count = (chat ? visiblePathCount(db, chat) : 0) + (settings.stagedCount ?? 0)
    return count
  }
  let displayed: number | null | undefined
  function firstDisplayed() {
    const id = settings.browser?.firstDisplayed
    if (!id || !chat?.leaf || settings.useWindowRange) return
    if (displayed === undefined) {
      const row = db
        .prepare(`${segments} SELECT count(*) AS n FROM selected s CROSS JOIN messages m
        WHERE m.chat_id=$chat AND m.excluded=0 AND m.id BETWEEN s.first_id AND min(s.last_id,$first)
        HAVING max(m.id)=$first`)
        .get({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, first: id })
      displayed = row ? Number(row.n) - 1 : null
    }
    return displayed ?? undefined
  }
  const state: MacroState = {
    visibleCount: settings.useWindowRange ? undefined : visibleCount,
    get lastGenerationType() {
      return settings.trigger ?? receipt()?.lastGenerationType
    },
    get firstIncludedMessageId() {
      return settings.firstIncludedMessageId ?? receipt()?.firstIncludedMessageId
    },
    isMobile: settings.browser?.isMobile,
    get firstDisplayedMessageId() {
      return firstDisplayed()
    },
    currentSwipeId: () => swipe()?.current,
    lastSwipeId: () => swipe()?.count,
  }
  function shared() {
    variables ??= new VariableTurn(
      chat ? readVariables(db, chat) : { entries: [], macros: false, tools: false },
      chat ? scopedReader(db, chat) : undefined,
    ).speaker(null)
    return variables
  }
  const options: MacroOptions = {
    state,
    now,
    seed,
    randomSeed,
    variables: {
      resolve(name, args) {
        if (!isSharedRead(name)) return
        return shared().resolve(name, args, undefined, false)
      },
    },
  }
  const regex = macroRenderer(environment, {
    ...options,
    get locale() {
      context ??= read()
      return context.preferences.language
    },
  })
  regex.cache = cacheFor(db)
  regex.speakers = () => {
    context ??= read()
    return context.actors.map((actor) => actor.id)
  }
  regex.snapshot = (ids) => {
    context ??= read()
    const speakers = context.actors.map((actor) => actor.id)
    const names = new Map([null, ...speakers, ...ids].map((id) => [id, environment(id)]))
    return {
      speakers,
      names,
      variables: shared().publicState(),
      now,
      seed,
      randomSeed,
      locale: context.preferences.language,
      state: {
        lastGenerationType: state.lastGenerationType,
        firstIncludedMessageId: state.firstIncludedMessageId,
        firstDisplayedMessageId: state.firstDisplayedMessageId,
        isMobile: state.isMobile,
        currentSwipeId: state.currentSwipeId?.(),
        lastSwipeId: state.lastSwipeId?.(),
        visibleCount: state.visibleCount?.(),
      },
    }
  }
  function message(text: string, role: 'user' | 'assistant', speakerId?: string | null, unsupported?: Set<string>) {
    if (!hasMacros(text) && !text.includes('\\{') && !text.includes('\\}')) return text
    const vars = environment(speakerId)
    let recent: MacroOptions['history']
    const scope: MacroOptions = {
      ...options,
      locale: context!.preferences.language,
      pendingMessages: role === 'assistant' && settings.pendingInput ? 1 : 0,
      get history() {
        if (role !== 'user' && !settings.history) return undefined
        recent ??= settings.history ? settings.history(role) : history()
        return recent
      },
    }
    const fields = role === 'user' ? { ...vars, ...settings.fields?.(scope), input: settings.input ?? '' } : vars
    const body = expandTemplate(text, fields, unsupported, undefined, scope)
    if (body.length > (role === 'user' ? 40000 : 80000)) throw new DomainError('PROMPT_EXPANSION_TOO_LARGE')
    return body
  }
  return { message, regex, state }
}
