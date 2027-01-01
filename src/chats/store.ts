import type { DatabaseSync } from 'node:sqlite'
import { contentText, type Message } from '@earendil-works/pi-ai'
import { groupGeneration } from '../../shared/group.ts'
import type { Removal } from '../../shared/removal.ts'
import type { FileChange } from '../../shared/text-files.ts'
import { ImageStore } from '../characters/cards.ts'
import { type NewRoster, PersonaStore } from '../characters/persona.ts'
import { CharacterStore } from '../characters/store.ts'
import { type ChatChange, changesMediaPath, HookBus, isNavigation, type Navigation } from '../hooks/bus.ts'
import { Conflict, DomainError } from '../i18n/index.ts'
import { initializeBookIds } from '../lore/book-identity.ts'
import { BookLibrary } from '../lore/books.ts'
import { CardBooks } from '../lore/card-books.ts'
import { LoreStore } from '../lore/store.ts'
import { chatMacros } from '../macros/chat.ts'
import { hasMacros } from '../macros/engine.ts'
import { type ImportedMessage, importMessages } from '../play/exchange.ts'
import { ChatFiles } from '../play/files.ts'
import { QuickReplyStore } from '../play/quick-replies.ts'
import { quickReplies } from '../play/schema.ts'
import { PlayStore } from '../play/store.ts'
import { TokenCalibration } from '../prompt/calibration.ts'
import { restoreDialogue, saveDialogue } from '../prompt/dialogue-view.ts'
import { noteSchema } from '../prompt/preset.ts'
import { readReports, saveReports } from '../prompt/receipts.ts'
import { PromptStore } from '../prompt/store.ts'
import { localCatalog, type ModelCatalog } from '../providers/models.ts'
import { RegexStore } from '../regex/store.ts'
import { openLocalDatabase, transaction } from '../storage/database.ts'
import { StorageInventory } from '../storage/inventory.ts'
import { MediaHolds } from '../storage/media.ts'
import { ModelLibrary } from '../storage/model-library.ts'
import { PluginSettingsStore } from '../storage/plugin-settings.ts'
import { PreferenceStore } from '../storage/preferences.ts'
import { initializeChatDatabase } from '../storage/schema.ts'
import { saveSnapshot } from '../storage/snapshot.ts'
import { ThemeStore } from '../storage/themes.ts'
import { VariableStore } from '../variables/store.ts'
import { AtlasStore } from '../worlds/atlas.ts'
import { WorldCharacterStore } from '../worlds/cast.ts'
import { WorldStore } from '../worlds/store.ts'
import { worldRules } from '../worlds/world.ts'
import { listAlternatives, requireAlternative, sameSpeaker } from './alternatives.ts'
import { ancestors } from './branch-path.ts'
import { ClipStore } from './clips.ts'
import { ContextRecords } from './context-records.ts'
import { GeneratedImages } from './generated-images.ts'
import { type GreetingChoice, type GreetingMember, greetingsFor } from './greetings.ts'
import type { ChatOptions, Roster } from './group.ts'
import { GroupProfiles } from './group-profiles.ts'
import { invalidateHistory } from './history-effects.ts'
import { attachments, imageColumn, imageRefs, type PlayerMessage } from './images.ts'
import { type Reply, readSteps } from './message.ts'
import { MessageWriter } from './message-writer.ts'
import { ChatMetadata, type Fields } from './metadata.ts'
import { openingAt, replaceOpening, savedOpenings, saveOpening } from './openings.ts'
import type { ChatParticipant, ParticipantChange } from './participant.ts'
import { ParticipantStore } from './participant-store.ts'
import { applyRemoval, publishRemoval, type RemovalTarget, removalPreview } from './removal.ts'
import { advanceChat, selectChat, selectWorld } from './selection.ts'
import { Timeline } from './timeline.ts'
import { finish, type HistoryWindow, transcriptPages } from './transcript.ts'
import { forgetVersions, listVersions, previewVersion, saveVersion } from './versions.ts'

export interface ChatCursor {
  id: number
  worldId: number
  syncWorldTime: boolean
  leaf: number | null
  revision: number
}

type InitialHistory = {
  variables?: Fields
  injections?: Fields
  profile?: string
  select?: boolean
  check?: () => void
}

export class ChatStore {
  private db: DatabaseSync
  readonly hooks: HookBus
  readonly files: ChatFiles
  private readonly mediaVersions = new Map<number, number>()
  mediaVersion(chat: ChatCursor) {
    return this.mediaVersions.get(chat.id) ?? 0
  }
  private readonly selections = new Map<number, Navigation>()
  navigation(chat: ChatCursor) {
    return this.selections.get(chat.id)
  }
  private readonly writer: MessageWriter
  readonly characters: CharacterStore
  readonly worlds: WorldStore
  readonly cast: WorldCharacterStore
  readonly participants: ParticipantStore
  readonly groups: GroupProfiles
  readonly books: BookLibrary
  readonly cardBooks: CardBooks
  readonly lore: LoreStore
  readonly regex: RegexStore
  readonly timeline: Timeline
  readonly contextRecords: ContextRecords
  readonly generatedImages: GeneratedImages
  readonly storage: StorageInventory
  readonly mediaHolds: MediaHolds
  readonly images: ImageStore
  readonly clips: ClipStore
  readonly atlas: AtlasStore
  readonly preferences: PreferenceStore
  readonly pluginSettings: PluginSettingsStore
  readonly themes: ThemeStore
  readonly quickReplies: QuickReplyStore
  readonly personas: PersonaStore
  readonly prompts: PromptStore
  readonly play: PlayStore
  readonly variables: VariableStore
  readonly metadata: ChatMetadata

  readonly calibration = new TokenCalibration()
  readonly catalog: ModelCatalog
  readonly modelLibrary: ModelLibrary
  constructor(db = openLocalDatabase('nobot'), catalog: ModelCatalog = localCatalog) {
    this.catalog = catalog
    this.db = db
    // Long branch copies run on a second connection. WAL lets readers keep their previous snapshot.
    if (db.location()) db.exec('PRAGMA journal_mode=WAL')
    initializeChatDatabase(db)
    initializeBookIds(db)
    this.modelLibrary = new ModelLibrary(db)
    this.hooks = new HookBus(db)
    // Preserve the navigation cause across plugin grant renewals. Only committed moves advance this marker.
    this.hooks.on('chat.changed', ({ chatId, revision, change }) => {
      if (change === 'deleted') {
        this.mediaVersions.delete(chatId)
        this.selections.delete(chatId)
      } else if (isNavigation(change)) this.selections.set(chatId, { revision, kind: change })
      if (changesMediaPath(change)) this.mediaVersions.set(chatId, revision)
    })
    this.files = new ChatFiles(this, db)
    this.lore = new LoreStore(db, this.hooks)
    this.books = new BookLibrary(db, this.lore)
    this.cardBooks = new CardBooks(db, this.books, this.lore)
    this.cardBooks.initialize()
    this.characters = new CharacterStore(db, this.cardBooks, this.hooks)
    this.worlds = new WorldStore(db, this.hooks)
    this.cast = new WorldCharacterStore(db, this.characters, this.cardBooks, this.hooks)
    this.participants = new ParticipantStore(db, this.cast)
    this.groups = new GroupProfiles(db)
    this.regex = new RegexStore(db)
    this.timeline = new Timeline(db, this.hooks)
    this.contextRecords = new ContextRecords(db, this.timeline, (chat) => this.advance(chat, chat.leaf, 'configured'))
    this.generatedImages = new GeneratedImages(db)
    this.storage = new StorageInventory(db)
    this.mediaHolds = new MediaHolds(db)
    this.images = new ImageStore(db)
    this.clips = new ClipStore(db)
    this.atlas = new AtlasStore(db, this.hooks)
    this.preferences = new PreferenceStore(db, this.hooks)
    this.pluginSettings = new PluginSettingsStore(db, catalog.vault)
    this.themes = new ThemeStore(db)
    this.quickReplies = new QuickReplyStore(db)
    this.personas = new PersonaStore(db, this.hooks)
    this.prompts = new PromptStore(db, this.hooks)
    this.metadata = new ChatMetadata(db, (chat) => this.advance(chat, chat.leaf, 'configured'))
    this.variables = new VariableStore(db, (chat) => this.advance(chat, chat.leaf, 'configured'))
    this.writer = new MessageWriter(db, this.hooks, this.prompts)
    this.play = new PlayStore(db, this.participants, this.writer, this.advance.bind(this), this.hooks)
  }

  get databaseFile() {
    return this.db.location()
  }

  usesConnection(id: string) {
    const prefix = `${id}/`
    return (
      this.preferences.read().model?.startsWith(prefix) ||
      !!this.db.prepare('SELECT 1 FROM chats WHERE instr(model, ?) = 1 LIMIT 1').get(prefix)
    )
  }

  versions(world: number, chat?: number) {
    return listVersions(this.db, world, chat)
  }

  previewVersion(world: number, version: number) {
    return previewVersion(this.db, world, version)
  }

  beforeEdit(chat: ChatCursor, id: number) {
    return saveVersion(this.db, chat, 'edit', id)
  }

  saveVersion(chat: ChatCursor) {
    return saveVersion(this.db, chat, 'manual')
  }

  forgetVersions(world: number, chat: number, through: number) {
    return forgetVersions(this.db, world, chat, through)
  }

  saveSnapshot(destination: string) {
    return saveSnapshot(this.db, destination)
  }

  close() {
    this.hooks.clear()
    if (this.db.isOpen) this.db.close()
  }

  resume(worldId = this.worlds.selectedId(), limit = -1) {
    const id = this.selectedChatId(worldId)
    if (id === null) return
    const cursor = this.cursor(id, worldId)
    return { cursor, messages: this.transcript(cursor, cursor.leaf, limit) }
  }

  selectWorld(worldId: number) {
    this.activate(worldId)
  }

  selectedChatId(worldId: number) {
    const row = this.db.prepare('SELECT id FROM chats WHERE world_id = ? AND selected = 1').get(worldId)
    return row ? Number(row.id) : null
  }

  // Omit the chat ID to restore the world's selection. Pass null to clear it.
  activate(worldId: number, id?: number | null) {
    this.transaction(() => {
      this.worlds.get(worldId)
      if (id != null) this.cursor(id, worldId)
      const changed = selectWorld(this.db, worldId)
      if (id !== undefined) this.select(worldId, id, changed)
      else if (changed && this.hooks.has('chat.selected'))
        this.hooks.emit('chat.selected', { worldId, chatId: this.selectedChatId(worldId) })
    })
  }

  private select(worldId: number, id: number | null, worldChanged = false) {
    const changed = selectChat(this.db, worldId, id)
    if ((changed || worldChanged) && this.hooks.has('chat.selected'))
      this.hooks.emit('chat.selected', { worldId, chatId: id })
  }

  newChat(worldId = this.worlds.selectedId()) {
    this.transaction(() => this.select(worldId, null))
  }

  private createChat(worldId: number, title: string, select = true): ChatCursor {
    const { syncWorldTime } = worldRules(worldId)
    const row = this.db
      .prepare('INSERT INTO chats(title,updated_at,world_id,sync_world_time) VALUES(?,?,?,?)')
      .run(title, Date.now(), worldId, Number(syncWorldTime))
    const id = Number(row.lastInsertRowid)
    if (select) this.select(worldId, id)
    return { id, worldId, syncWorldTime, revision: 0, leaf: null }
  }

  private playerFor(worldId: number, actors: string[], player?: string | null) {
    return player === undefined
      ? this.personas.resolve(worldId, actors, this.preferences.read().defaultPersona)
      : player
  }

  private greetingContext<T extends GreetingMember>(worldId: number, members: T[], scene = '') {
    return greetingsFor(members, !worldRules(worldId).isDefault, scene, { flow: this.hooks.snapshot(), worldId })
  }

  // Preview an uncommitted roster using world overrides. No chat or participant IDs exist yet.
  previewGreetings(worldId: number, actor: string, selected?: string | null) {
    const opening = this.personas.opening(worldId, actor, this.preferences.read().defaultPersona)
    const player = selected === undefined ? opening.player : selected
    const choices: { candidates?: string[] } = opening.candidates.length ? { candidates: opening.candidates } : {}
    if (player === actor) throw new DomainError('DUPLICATE_CHAT_ROLE')
    const member = (id: string, controller: 'human' | 'ai') => ({
      data: this.cast.get(worldId, id).data,
      characterId: id,
      id,
      controller,
      muted: false,
      chatId: null,
    })
    const assistant = member(actor, 'ai')
    const members = player ? [member(player, 'human'), assistant] : [assistant]
    const { greeting, alternateGreetings } = assistant.data
    const selectable = opening.candidates.length > 0 || alternateGreetings.length > 0 || hasMacros(greeting)
    if (!selectable) return { player, selectable, ...choices, lines: [] }
    const { forSpeaker } = this.greetingContext(worldId, members)
    return { player, selectable, ...choices, lines: forSpeaker(assistant).preview() }
  }

  start(
    worldId: number,
    roster: NewRoster,
    options: Partial<ChatOptions> = {},
    greeting?: GreetingChoice,
    history?: ImportedMessage[],
    state?: InitialHistory,
  ) {
    return this.transaction(() => this.openingChat(worldId, roster, options, { greeting, history, ...state }))
  }

  // Profiles provide defaults only. Existing conversations never share mutable participant settings.
  startGroup(worldId: number, id: string, revision: number, title?: string, selected?: string | null) {
    return this.transaction(() => {
      const group = this.groups.get(worldId, id, revision)
      if (group.unavailable.length || (selected === undefined && group.playerUnavailable))
        throw new DomainError('GROUP_ACTOR_UNAVAILABLE')
      if (selected && selected !== group.player && !group.candidates.includes(selected))
        throw new DomainError('INVALID_PERSONA_BINDING')
      const player = selected === undefined ? group.player : selected
      if (group.actors.length < 2) throw new DomainError('GROUP_TOO_SMALL')
      const { actors, muted, mode, allowSelfReplies } = group
      const chat = this.openingChat(
        worldId,
        { actors, muted, player },
        { title: title ?? group.name, mode, allowSelfReplies, scene: group.scene, groupGeneration: group.generation },
        { profile: id },
      )
      this.activate(worldId, chat.id)
      return chat
    })
  }

  saveGroup(chat: ChatCursor) {
    return this.transaction(() => {
      if (this.groups.current(chat)) throw new Conflict('GROUP_ALREADY_SAVED')
      this.captureGroup(chat, this.options(chat).title)
      return this.advance(chat, chat.leaf, 'configured')
    })
  }

  private captureGroup(chat: ChatCursor, title?: string, source?: NewRoster, roster = this.participants.summary(chat)) {
    const members = roster.filter((m) => m.controller === 'ai')
    const { mode, allowSelfReplies, scene, groupGeneration: generation } = this.options(chat)
    const group = this.groups.save(chat.worldId, {
      name:
        title ??
        members
          .map((m) => m.data.name)
          .join('、')
          .slice(0, 120),
      mode,
      allowSelfReplies,
      scene,
      generation,
      player: source ? source.player : (roster.find((m) => m.controller === 'human')?.characterId ?? null),
      actors: members.map((m) => m.characterId),
      muted: members.filter((m) => m.muted).map((m) => m.characterId),
    })
    this.groups.attach(chat, group.id)
  }

  private openingChat(
    worldId: number,
    roster: NewRoster,
    options: Partial<ChatOptions>,
    {
      greeting,
      history,
      profile,
      select,
      variables,
      injections,
      check,
    }: InitialHistory & {
      greeting?: GreetingChoice
      history?: ImportedMessage[]
    },
  ) {
    let chat = this.createChat(worldId, '新会话', select)
    const player = this.playerFor(worldId, roster.actors, roster.player)
    this.participants.setRoster(chat, { ...roster, player })
    const members = this.participants.list(chat, true)
    const { actors, opening } = this.greetingContext(worldId, members, options.scene)
    const names = actors.map((actor) => actor.data.name)
    const title = options.title?.trim() || names.join('、').slice(0, 80) || '新会话'
    this.writeOptions(chat, { ...options, title })
    if (profile) this.groups.attach(chat, profile)
    else if (actors.length > 1) this.captureGroup(chat, title, roster, members)
    let leaf = null
    if (history) {
      if (variables) chat = this.variables.replace(chat, null, variables)
      if (injections) chat = this.metadata.replaceInjections(chat, injections)
      leaf = importMessages(this.writer, chat, members, history, check)
    } else {
      const lines = opening(greeting)
      for (const line of lines) leaf = saveOpening(this.db, this.writer, chat, leaf, line, lines.length > 1)
    }
    if (!options.title?.trim() && !actors.length)
      this.db.prepare('UPDATE chats SET custom_title=0 WHERE id=?').run(chat.id)
    return this.advance(
      { ...chat, syncWorldTime: options.syncWorldTime ?? chat.syncWorldTime },
      leaf,
      history ? 'imported' : 'created',
    )
  }

  // Reuse each speaker's greeting root so switching greetings preserves the story under each one.
  private opening(chat: ChatCursor, target?: string) {
    const members = this.participants.list(chat, true)
    const { actors, forSpeaker } = this.greetingContext(chat.worldId, members, this.options(chat).scene)
    const assistant = target ? actors.find((p) => p.id === target) : actors[0]
    if (!assistant) throw new DomainError('INVALID_ACTOR')
    return { assistant, ...forSpeaker(assistant) }
  }

  greetings(chat: ChatCursor, target?: string) {
    this.requireBranches(chat)
    const { assistant, preview } = this.opening(chat, target)
    return { speakerId: assistant.id, lines: preview() }
  }

  greetingOptions(chat: ChatCursor, anchor: number) {
    const current = openingAt(this.db, chat, anchor)
    if (!current) return null
    const { navigation } = this.opening(chat, current.speaker)
    const saved = current.replace ? undefined : savedOpenings(this.db, chat, current.speaker)
    return navigation(current.source, saved) ?? null
  }

  chooseGreeting(chat: ChatCursor, index: number, target?: string, from?: { anchor: number; source: string }) {
    return this.transaction(() => {
      if (!from) this.requireBranches(chat)
      const current = from && openingAt(this.db, chat, from.anchor)
      if (from && !current) throw new DomainError('INVALID_GREETING')
      const { assistant, select, sourceAt, includes } = this.opening(chat, current?.speaker ?? target)
      const source = sourceAt(index)
      if (!source || (from && source !== from.source) || (current && !includes(current.source)))
        throw new DomainError('INVALID_GREETING')
      if (current?.source === source) return chat
      if (current?.replace && from) {
        replaceOpening(this.db, from.anchor, source, select(index).text)
        return this.advance(chat, chat.leaf, 'greeting', from.anchor)
      }
      const leaf =
        savedOpenings(this.db, chat, assistant.id).get(source) ??
        saveOpening(this.db, this.writer, chat, null, { speaker: assistant, ...select(index) })
      return this.advance(chat, leaf, 'greeting')
    })
  }

  options(chat: ChatCursor): ChatOptions {
    const row = this.db
      .prepare(
        'SELECT title, pinned, model, mode, scene, prompt_preset,author_note,sync_world_time,self_replies,quick_replies,(SELECT generation FROM chat_group_settings WHERE chat_id=chats.id) AS group_generation FROM chats WHERE id = ? AND world_id = ?',
      )
      .get(chat.id, chat.worldId)
    if (!row) throw new DomainError('CHAT_NOT_FOUND')
    return {
      title: String(row.title),
      pinned: Boolean(row.pinned),
      model: row.model ? String(row.model) : null,
      mode:
        row.mode === 'all' || row.mode === 'manual' || row.mode === 'natural' || row.mode === 'pooled'
          ? row.mode
          : 'round',
      allowSelfReplies: Boolean(row.self_replies),
      ...(row.group_generation !== null && {
        groupGeneration: groupGeneration.parse(JSON.parse(String(row.group_generation))),
      }),
      quickReplies: quickReplies.parse(JSON.parse(String(row.quick_replies))),
      scene: String(row.scene),
      promptPreset: row.prompt_preset === null ? null : String(row.prompt_preset),
      authorNote: row.author_note === null ? null : noteSchema.parse(JSON.parse(String(row.author_note))),
      syncWorldTime: Boolean(row.sync_world_time),
    }
  }

  private writeOptions(chat: ChatCursor, patch: Partial<ChatOptions>) {
    const next = { ...this.options(chat), ...patch }
    if (next.promptPreset !== null) this.prompts.get(next.promptPreset)
    if (!next.title.trim() || next.title.length > 120) throw new DomainError('INVALID_CHAT_TITLE')
    if (next.syncWorldTime && worldRules(chat.worldId).isDefault) throw new DomainError('DEFAULT_WORLD_TIME_FORBIDDEN')
    this.db
      .prepare(`UPDATE chats SET title=?, model=?, pinned=?, mode=?, scene=?, prompt_preset=?, author_note=?,sync_world_time=?, self_replies=?,quick_replies=?,
      custom_title=max(custom_title,?) WHERE id=? AND world_id=?`)
      .run(
        next.title.trim(),
        next.model,
        Number(next.pinned),
        next.mode,
        next.scene,
        next.promptPreset,
        next.authorNote ? JSON.stringify(noteSchema.parse(next.authorNote)) : null,
        Number(next.syncWorldTime),
        Number(next.allowSelfReplies),
        JSON.stringify(quickReplies.parse(next.quickReplies)),
        Number(patch.title !== undefined),
        chat.id,
        chat.worldId,
      )
    if (patch.groupGeneration !== undefined) {
      const generation = groupGeneration.parse(patch.groupGeneration)
      this.db
        .prepare(`INSERT INTO chat_group_settings(chat_id,generation) VALUES (?,?)
      ON CONFLICT(chat_id) DO UPDATE SET generation=excluded.generation`)
        .run(chat.id, JSON.stringify(generation))
    }
    if (patch.promptPreset !== undefined)
      this.hooks.emit('preset.bound', { worldId: chat.worldId, chatId: chat.id, presetId: next.promptPreset })
  }

  configure(chat: ChatCursor, options: Partial<ChatOptions>, roster?: Roster) {
    return this.transaction(() => {
      this.writeOptions(chat, options)
      if (options.model) this.modelLibrary.use(options.model)
      if (roster && this.participants.setRoster(chat, roster).becameGroup) this.captureGroup(chat)
      return this.advance(
        { ...chat, syncWorldTime: options.syncWorldTime ?? chat.syncWorldTime },
        chat.leaf,
        roster ? 'participants' : 'configured',
      )
    })
  }

  changeParticipant(chat: ChatCursor | undefined, worldId: number, change: ParticipantChange) {
    if (chat && chat.worldId !== worldId) throw new DomainError('CHAT_EDIT_WORLD_MISMATCH')
    if (!chat && (change.type !== 'select' || !change.characterId)) throw new DomainError('CHAT_NO_PARTICIPANTS')
    return this.transaction(() => {
      const cursor = chat ?? this.createChat(worldId, '新会话')
      this.participants.change(cursor, change)
      return this.advance(cursor, cursor.leaf, chat ? 'participants' : 'created')
    })
  }

  open(id: number, worldId = this.worlds.selectedId(), limit = -1) {
    return this.transaction(() => {
      const cursor = this.cursor(id, worldId)
      const messages = this.transcript(cursor, cursor.leaf, limit)
      this.select(worldId, id)
      return { cursor, messages }
    })
  }

  // Keep transactions short and release database locks before waiting for models or tools.
  transaction<T>(operation: () => T) {
    return transaction(this.db, operation)
  }

  cursor(id: number, worldId = this.worlds.selectedId()): ChatCursor {
    const row = this.db
      .prepare('SELECT active_leaf_id AS leaf, revision, sync_world_time FROM chats WHERE id = ? AND world_id = ?')
      .get(id, worldId)
    if (!row) throw new DomainError('CHAT_NOT_FOUND')
    return {
      id,
      worldId,
      syncWorldTime: Boolean(row.sync_world_time),
      leaf: row.leaf === null ? null : Number(row.leaf),
      revision: Number(row.revision),
    }
  }

  macros(chat?: ChatCursor, settings?: Parameters<typeof chatMacros>[2]) {
    return chatMacros(this.db, chat, settings)
  }

  validateImages(images: string[]) {
    this.writer.images.validate(images)
  }

  history(chat: ChatCursor) {
    return this.db
      .prepare(`${ancestors()}
      SELECT m.id, m.role, m.kind,m.excluded,m.content, ${imageColumn}, m.speaker_id AS speakerId, m.speaker_name AS speakerName
      FROM path CROSS JOIN messages m ON m.id = path.id
      WHERE m.chat_id = $chat ORDER BY m.id
    `)
      .all({ chat: chat.id, world: chat.worldId, leaf: chat.leaf })
      .map(({ image_ids, ...row }) => Object.assign(row, attachments(image_ids)))
  }

  compareBranch(chat: ChatCursor, leaf: number) {
    this.requireBranches(chat)
    if (!this.db.prepare('SELECT 1 FROM messages WHERE chat_id=? AND id=?').get(chat.id, leaf))
      throw new DomainError('INVALID_CHAT_REPLY')
    const target = { ...chat, leaf }
    const current = this.variables.values(chat, null)
    const next = this.variables.values(target, null)
    const variables = []
    for (const key of new Set([...Object.keys(current), ...Object.keys(next)])) {
      const from = JSON.stringify(current[key])
      const to = JSON.stringify(next[key])
      if (from !== to) variables.push({ key, from: from?.slice(0, 240), to: to?.slice(0, 240) })
    }
    const summary = this.play.summary(target)
    return {
      variables,
      summary: summary && {
        through: summary.messageId,
        text: summary.text.slice(0, 600),
        pending: !!summary.needsReview,
      },
    }
  }

  branches(chat: ChatCursor) {
    this.requireBranches(chat)
    // Only segment ends can be leaves. Also show the current selection when paused at an earlier reply.
    return this.db
      .prepare(`
      WITH boundaries AS (
        SELECT first_id,lead(first_id,1,9223372036854775807) OVER (ORDER BY first_id) AS next_id
        FROM story_segments WHERE chat_id=$chat
      ), candidates(id) AS (
        SELECT (SELECT max(id) FROM messages WHERE chat_id=$chat AND id>=first_id AND id<next_id)
        FROM boundaries UNION SELECT $leaf
      )
      SELECT m.id,m.parent_id AS parent,substr(m.content,1,60) AS preview
      FROM candidates CROSS JOIN messages m ON m.id=candidates.id JOIN chats c ON c.id=m.chat_id
      WHERE c.world_id=$world AND m.chat_id=$chat AND
       (m.id=$leaf OR NOT EXISTS(SELECT 1 FROM messages child WHERE child.chat_id=m.chat_id AND child.parent_id=m.id))
      ORDER BY m.id
    `)
      .all({ world: chat.worldId, chat: chat.id, leaf: chat.leaf })
  }

  // Alternatives share a parent and speaker. Let switchTo check the revision when selecting one.
  alternatives(chat: ChatCursor, id: number) {
    this.requireBranches(chat)
    return listAlternatives(this.db, chat, id)
  }

  alternative(chat: ChatCursor, anchor: number, choice: number) {
    this.requireBranches(chat)
    const row = requireAlternative(this.db, chat, anchor, choice, true)
    return { content: String(row.content), excluded: Boolean(row.excluded) }
  }

  // Restore only the selected path. The agent supplies current instructions and tools.
  // Read previous tool results from storage without repeating the calls.
  transcript(chat: ChatCursor, leaf = chat.leaf, limit = -1, mode: 'full' | 'visible' = 'full'): Message[] {
    return finish(transcriptPages(this.db, { ...chat, leaf }, limit, mode)).messages
  }

  promptHistory(chat: ChatCursor, limit: number | null, mode: 'full' | 'visible', window: HistoryWindow) {
    return transcriptPages(this.db, chat, limit, mode, window)
  }

  // Reject stale requests so one client cannot overwrite another client's branch selection.
  private advance(chat: ChatCursor, leaf: number | null, change: ChatChange, messageId?: number): ChatCursor {
    const next = advanceChat(this.db, chat, leaf)
    const { revision } = next
    if (this.hooks.has('chat.changed'))
      this.hooks.emit('chat.changed', { worldId: chat.worldId, chatId: chat.id, revision, leaf, change, messageId })
    return next
  }

  private requireBranches(chat: ChatCursor) {
    if (!worldRules(chat.worldId).allowBranches) throw new DomainError('BRANCHING_DISABLED')
  }

  // Regeneration adds a sibling reply under the original question.
  questionFor(chat: ChatCursor, replyId: number) {
    this.requireBranches(chat)
    const row = this.db
      .prepare(`
      SELECT q.id FROM messages a JOIN messages q ON q.id = a.parent_id JOIN chats c ON c.id = a.chat_id
      WHERE c.world_id = ? AND a.chat_id = ? AND a.id = ? AND a.role = 'assistant' AND a.kind IN ('dialogue','character') AND a.excluded=0 AND q.chat_id = a.chat_id
    `)
      .get(chat.worldId, chat.id, replyId)
    if (!row) throw new DomainError('INVALID_CHAT_REPLY')
    return Number(row.id)
  }

  // Commit the player's message, all replies, and tool records together once every speaker succeeds.
  saveRound(
    chat: ChatCursor | undefined,
    question: (PlayerMessage & { commandInput?: true }) | undefined,
    replies: Reply[],
    worldId: number,
    user?: ChatParticipant,
    retryParent?: number,
    originalQuestion?: string,
  ) {
    if (!replies.length) throw new DomainError('CHARACTER_REPLY_REQUIRED')
    if (chat && chat.worldId !== worldId) throw new DomainError('CHAT_SAVE_WORLD_MISMATCH')
    if (retryParent !== undefined) {
      if (!chat || question) throw new DomainError('INVALID_RETRY')
      this.requireBranches(chat)
    }
    return this.transaction(() => {
      const creating = !chat
      let parent = retryParent ?? chat?.leaf
      if (question) {
        const text = contentText(question.content)
        if (!chat) chat = this.createChat(worldId, text.slice(0, 40) || '🖼️')
        else if (chat.leaf === null)
          this.db
            .prepare('UPDATE chats SET title = ? WHERE id = ? AND custom_title=0')
            .run(text.slice(0, 40) || '🖼️', chat.id)
        parent = this.writer.save(chat, chat.leaf, {
          role: 'user',
          text,
          time: question.timestamp,
          speaker: user,
          images: imageRefs(question),
          metadata: question.files && { nobot_files: question.files },
          original: originalQuestion,
        })
        if (question.commandInput) this.db.prepare('INSERT INTO command_inputs(message_id) VALUES(?)').run(parent)
      }
      if (!chat || !parent) throw new DomainError('USER_MESSAGE_REQUIRED')
      for (const reply of replies) {
        const from = parent
        const save = (choice: Pick<Reply, 'steps' | 'original'>) => {
          const leaf = this.writer.save(chat!, from, {
            role: 'assistant',
            speaker: reply.speaker,
            loreEffects: reply.loreEffects,
            steps: choice.steps,
            original: choice.original,
          })
          this.recordReports(chat!, leaf, reply)
          if (reply.promptState) saveDialogue(this.db, chat!, leaf, reply.promptState)
          if (reply.variableWrites?.length) this.variables.record({ ...chat!, leaf }, reply.variableWrites)
          return leaf
        }
        parent = save(reply)
        if (reply.siblings?.length) {
          this.requireBranches(chat)
          for (const sibling of reply.siblings) save(sibling)
        }
      }
      return this.advance(chat, parent, creating ? 'created' : retryParent !== undefined ? 'regenerated' : 'turn')
    })
  }

  restoreDialogue(rows: Parameters<typeof restoreDialogue>[1], state: Parameters<typeof restoreDialogue>[2]) {
    return restoreDialogue(this.db, rows, state)
  }

  reports(chat: ChatCursor, id: number, previous = false, request = 1) {
    return readReports(this.db, chat, id, previous, request)
  }

  recordReports(chat: ChatCursor, id: number, reply: Reply) {
    saveReports(this.db, chat.id, id, reply.reports)
  }

  removalPreview(chat: ChatCursor, target: Removal) {
    return removalPreview(this.db, chat, target)
  }

  remove(chat: ChatCursor, target: RemovalTarget = { mode: 'chat' }) {
    const result = applyRemoval(this.db, chat, target)
    publishRemoval(this.hooks, target, result)
    return result.cursor
  }

  truncate(chat: ChatCursor, id: number) {
    return this.remove(chat, { mode: 'turn', id })
  }

  switchTo(chat: ChatCursor, id: number, load = true, limit = -1) {
    return this.transaction(() => {
      this.requireBranches(chat)
      const target = this.db
        .prepare(`SELECT EXISTS(SELECT 1 FROM messages s WHERE s.id=? AND ${sameSpeaker}
          AND m.role='assistant' AND m.kind IN ('dialogue','character') AND m.id<>s.id) AS alternative
          FROM messages m WHERE m.chat_id=? AND m.id=?`)
        .get(chat.leaf, chat.id, id)
      if (!target) throw new DomainError('INVALID_CHAT_REPLY')
      const messages = load ? this.transcript(chat, id, limit) : []
      return { cursor: this.advance(chat, id, target.alternative ? 'alternative' : 'branch'), messages }
    })
  }

  private editText(chat: ChatCursor, id: number, value: string) {
    const row = this.db
      .prepare(`
      SELECT m.role,m.kind,m.content,m.parent_id,m.excluded,m.speaker_id,s.transcript,p.character_id FROM messages m
      JOIN chats c ON c.id=m.chat_id
      LEFT JOIN chat_participants p ON p.chat_id=m.chat_id AND p.id=m.speaker_id
      LEFT JOIN reply_steps s ON s.message_id = m.id
      WHERE m.chat_id = ? AND m.id = ? AND c.world_id=?
    `)
      .get(chat.id, id, chat.worldId)
    if (!row) throw new DomainError('MESSAGE_NOT_FOUND')
    const source = row.excluded
      ? value
      : this.hooks.snapshot().message({
          worldId: chat.worldId,
          chatId: chat.id,
          characterId: row.character_id ? String(row.character_id) : null,
          kind: 'edit',
          text: value,
          preview: false,
        })
    const text =
      row.kind === 'comment'
        ? source
        : this.macros({ ...chat, leaf: row.parent_id === null ? null : Number(row.parent_id) }).message(
            source,
            row.role === 'user' ? 'user' : 'assistant',
            typeof row.speaker_id === 'string' ? row.speaker_id : null,
          )
    if (
      !text.trim() &&
      !this.db
        .prepare(`SELECT 1 FROM message_images WHERE message_id=?
      UNION ALL SELECT 1 FROM message_metadata x CROSS JOIN json_each(x.data,'$.nobot_files') f
      WHERE x.message_id=? AND coalesce(f.value->>'excluded',0)=0 LIMIT 1`)
        .get(id, id)
    )
      throw new DomainError('MISSING_MESSAGE_TEXT')
    this.db.prepare('UPDATE messages SET content = ?, edited_at = ? WHERE id = ?').run(text, Date.now(), id)
    if (!row.excluded && row.content !== text) invalidateHistory(this.db, chat.id, { kind: 'edit', id })
    this.writer.updateSource(id, source === text ? undefined : source)
    if (row.parent_id === null)
      this.db
        .prepare('UPDATE chats SET title = ? WHERE id = ? AND custom_title=0')
        .run(text.slice(0, 40) || '🖼️', chat.id)
    if (row.role === 'assistant') {
      const steps = readSteps(row.transcript)
      const last = steps.at(-1)
      if (last?.role !== 'assistant') throw new DomainError('CHARACTER_REPLY_REQUIRED')
      // Editing invalidates the text signature. Keep earlier tool calls paired with their results.
      last.content = [{ type: 'text', text }]
      delete last.responseId
      this.db.prepare('UPDATE reply_steps SET transcript = ? WHERE message_id = ?').run(JSON.stringify(steps), id)
    }
  }

  editFile(chat: ChatCursor, id: number, change: FileChange) {
    return this.transaction(() => {
      this.beforeEdit(chat, id)
      if (this.metadata.editFile(chat, id, change)) invalidateHistory(this.db, chat.id, { kind: 'edit', id })
      return this.advance(chat, chat.leaf, 'edited', id)
    })
  }

  edit(chat: ChatCursor, id: number, change: string | { text?: string; reasoning: string }, load = true, limit = -1) {
    if (!chat.leaf) throw new DomainError('MISSING_MESSAGE_TEXT')
    const leaf = chat.leaf
    return this.transaction(() => {
      this.beforeEdit(chat, id)
      const text = typeof change === 'string' ? change : change.text
      if (text !== undefined) this.editText(chat, id, text)
      if (typeof change !== 'string') this.metadata.editReasoning(chat, id, change.reasoning)
      return {
        cursor: this.advance(chat, leaf, 'edited', id),
        messages: load ? this.transcript(chat, chat.leaf, limit) : [],
      }
    })
  }
}
