import { parseCharacter } from '../characters/character.ts'
import type { ChatParticipant, Speakers } from '../chats/participant.ts'
import type { ChatCursor, ChatStore } from '../chats/store.ts'
import { Conflict } from '../i18n/index.ts'
import { speakerLore } from '../lore/candidates.ts'
import type { ResolvedModel } from '../providers/models.ts'
import { promptPolicy } from '../providers/prompt.ts'
import { worldRules } from '../worlds/world.ts'
import { completionCounter } from './encoding.ts'
import type { Preset } from './preset.ts'
import { finish, type Result } from './work.ts'

// Pass only public fields across speakers so macros and lorebooks never see another character's private data.
function publicView(member: ChatParticipant): ChatParticipant {
  const { name, publicDescription } = member.data
  return { ...member, overrides: {}, data: parseCharacter({ name, publicDescription }) }
}

// Take one snapshot of shared context per turn. Later speakers also see earlier replies from this turn.
function* readRound(
  store: ChatStore,
  worldId: number,
  chat: ChatCursor | undefined,
  model: ResolvedModel,
  people: Speakers[],
  newInput: boolean,
  members: ChatParticipant[],
  draftPreset?: Preset,
) {
  const options = chat ? store.options(chat) : undefined
  const selected = draftPreset
    ? { preset: draftPreset, id: 'preview', revision: 0, builtin: false }
    : store.prompts.get(options?.promptPreset ?? store.prompts.worldPreset(worldId))
  const shared = !worldRules(worldId).isDefault
  const policy = promptPolicy(model, shared, selected.preset)
  const counter = store.hooks.counters.resolve(model)
  // Start WASM in parallel with the first book read. Custom counters stay with their calling workspace.
  const bias = model.provider === 'compatible' && selected.preset.completion?.biasTerms?.length
  yield (policy.structured && !counter) || bias ? completionCounter(model.id).encoding : undefined
  const world = shared ? store.worlds.get(worldId) : undefined
  const actors = members.filter((p) => p.controller === 'ai').map((p) => (shared ? publicView(p) : p))
  const group = actors.length > 1 ? options?.groupGeneration : undefined
  // Profile defaults are copied to a chat; never mutate the shared preset.
  if (group && group.cards !== 'preset') {
    selected.preset = {
      ...selected.preset,
      groupMode: group.cards === 'swap' ? 'swap' : 'join',
      includeMuted: group.cards === 'joinMuted',
    }
  }
  // Share only public location details. Keep the player's private discoveries on the map.
  const place = chat && shared ? store.atlas.get(worldId, chat.id) : undefined
  const location = place ? { name: place.name, description: place.description, revision: place.revision } : undefined
  const common = chat
    ? yield* store.lore.promptSteps(
        worldId,
        chat,
        people.flatMap(({ assistant }) => (assistant ? [assistant.characterId] : [])),
      )
    : []
  const participants = people.map((pair) => {
    const user = members.find((p) => p.id === pair.user?.id)
    const assistant = members.find((p) => p.id === pair.assistant?.id)
    const books = speakerLore(common, assistant, user?.characterId)
    return {
      speakers: { user: shared && user ? publicView(user) : user, assistant },
      books,
      cooling: [] as string[],
    }
  })
  const { scanDepth, minActivations, minActivationDepth } = selected.preset
  const searchDepth = minActivations
    ? Math.max(scanDepth, minActivationDepth ? Math.min(1000, minActivationDepth + 1) : 1000)
    : scanDepth
  let historyDepth = 0
  let delay = 0
  let duration = 0
  for (const person of participants)
    for (const { entry } of person.books) {
      if (!entry.enabled) continue
      historyDepth = Math.max(historyDepth, entry.scanDepth ?? searchDepth)
      delay = Math.max(delay, entry.delay)
      duration = Math.max(duration, entry.sticky + entry.cooldown)
    }
  const clock = store.prompts.timing(chat, duration, delay)
  const length = clock.length + Number(newInput)
  const previous = new Map<string, number>()
  if (clock.starts.size) {
    for (const [index, person] of participants.entries()) {
      // The current player's message and earlier replies in this turn count even before the database commit.
      const added = Number(newInput) + index
      for (const { key, entry } of person.books) {
        const mark = clock.starts.get(key)
        // A longer scan window for another entry must never restart an expired cooldown.
        if (!mark || mark.age > entry.sticky + entry.cooldown) continue
        let age = mark.age + added
        if (mark.cooling) age += entry.sticky
        else if (entry.sticky && entry.cooldown && age >= entry.sticky) {
          // Scans may skip a message. Start cooldown when a scan first detects the sticky period has ended.
          age = entry.sticky
          person.cooling.push(key)
        }
        if (age > 0 && age < entry.sticky + entry.cooldown) previous.set(key, length + index - age)
      }
    }
  }
  return {
    shared,
    counter,
    policy,
    group,
    historyDepth,
    vectors: store.lore.vectors?.hits.bind(store.lore.vectors),
    world,
    location,
    scene: options?.scene,
    regex: chat ? store.regex.context(chat) : [],
    summary: chat ? store.play.summary(chat) : null,
    authorNote: options?.authorNote,
    selected,
    storyTime: chat?.syncWorldTime === false ? null : world?.worldTime,
    actors,
    participants,
    clock: { turn: clock.turn + Number(newInput), length, previous, latest: clock.latest },
  }
}

export type Round = Result<ReturnType<typeof readRound>>
export function* prepareRound(
  store: ChatStore,
  worldId: number,
  chat: ChatCursor | undefined,
  model: ResolvedModel,
  people: Speakers[],
  newInput: boolean,
  members: ChatParticipant[],
  draftPreset?: Preset,
) {
  const read = (participants: ChatParticipant[]) =>
    readRound(store, worldId, chat, model, people, newInput, participants, draftPreset)
  let stamp = store.prompts.changeStamp()
  const round = yield* read(members)
  function check() {
    const current = store.prompts.changeStamp()
    if (stamp === current) return
    if (chat && store.cursor(chat.id, worldId).revision !== chat.revision) throw new Conflict('CHAT_REOPEN_REQUIRED')
    // Reject a stale result only when its inputs changed. Unrelated writes in other chats are harmless.
    const encode = (data: Round) => JSON.stringify(data, (_, v) => (v instanceof Map ? [...v] : v))
    if (encode(finish(read(chat ? store.participants.list(chat) : []))) !== encode(round))
      throw new Conflict('PROMPT_CONTEXT_CONFLICT')
    stamp = current
  }
  check()
  return { round, check }
}
