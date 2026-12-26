import type { DatabaseSync } from 'node:sqlite'
import { ancestors } from '../chats/branch-path.ts'
import type { Speakers } from '../chats/participant.ts'
import { joinMembers, memberFace } from '../chats/participant-store.ts'
import type { ChatCursor } from '../chats/store.ts'
import { DomainError } from '../i18n/index.ts'
import type { MacroRenderer } from '../regex/apply.ts'
import { PreferenceStore } from '../storage/preferences.ts'
import { isSharedRead } from '../variables/macros.ts'
import { VariableTurn } from '../variables/runtime.ts'
import { readVariables } from '../variables/store.ts'
import { DEFAULT_WORLD_ID } from '../worlds/world.ts'
import { expandTemplate, hasMacros, type MacroOptions, type Variables } from './engine.ts'
import { participantNames } from './names.ts'

type Settings = {
  now?: number
  model?: string
  input?: string
  speaker?: string
  speakers?: Speakers
  variables?: MacroOptions['variables']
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
  function history() {
    if (!chat?.leaf) return []
    const limit = context!.preferences.historyLimit || 1000
    return db
      .prepare(`${ancestors()} SELECT m.role,m.content,m.created_at FROM path p
      CROSS JOIN messages m ON m.id=p.id WHERE m.chat_id=$chat AND m.excluded=0 LIMIT $limit`)
      .all({ world: chat.worldId, chat: chat.id, leaf: chat.leaf, limit })
      .reverse()
      .map((m) => ({
        role: m.role === 'user' ? ('user' as const) : ('assistant' as const),
        text: String(m.content),
        timestamp: Number(m.created_at),
      }))
  }
  const options: MacroOptions = {
    now,
    seed,
    randomSeed,
    variables: {
      resolve(name, args) {
        if (!isSharedRead(name)) return
        variables ??= new VariableTurn(
          chat ? readVariables(db, chat) : { entries: [], macros: false, tools: false },
        ).speaker(null)
        return variables.resolve(name, args, undefined, false)
      },
    },
  }
  const regex: MacroRenderer = (text, speakerId, escaped, unsupported, literal) => {
    const vars = environment(speakerId)
    return expandTemplate(text, literal ? { ...vars, match: () => literal('$0') } : vars, unsupported, undefined, {
      ...options,
      locale: context!.preferences.language,
      transformValue: escaped ? RegExp.escape : undefined,
      literal,
    })
  }
  regex.speakers = () => {
    context ??= read()
    return context.actors.map((actor) => actor.id)
  }
  function message(text: string, role: 'user' | 'assistant', speakerId?: string | null, unsupported?: Set<string>) {
    if (!hasMacros(text) && !text.includes('\\{') && !text.includes('\\}')) return text
    const vars = environment(speakerId)
    let recent: MacroOptions['history']
    const body = expandTemplate(
      text,
      role === 'user' ? { ...vars, input: settings.input ?? '' } : vars,
      unsupported,
      undefined,
      {
        ...options,
        locale: context!.preferences.language,
        get history() {
          if (role !== 'user' && !settings.history) return undefined
          recent ??= settings.history ? settings.history(role) : history()
          return recent
        },
      },
    )
    if (body.length > (role === 'user' ? 40000 : 80000)) throw new DomainError('PROMPT_EXPANSION_TOO_LARGE')
    return body
  }
  return { message, regex }
}
