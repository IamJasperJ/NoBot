import { ChatStore } from './chats/store.ts'
import { ChatSession } from './runtime/session.ts'

export type { ProfileSummary, SavedProfile } from '../shared/plugin-form.ts'
export type { PluginAction, PluginManifest, PluginSetting } from '../shared/plugins.ts'
export type { Character, CharacterData, NewCharacter } from './characters/character.ts'
export type { NewRoster } from './characters/persona.ts'
export type { ChatOptions, ReplyMode, Roster } from './chats/group.ts'
export type { ChatParticipant, Controller, ParticipantChange } from './chats/participant.ts'
export type { ChatMatch, ChatSearch } from './chats/search.ts'
export type { ChatCursor } from './chats/store.ts'
export type {
  ChatChange,
  GenerationOutcome,
  HookEvents,
  HookScope,
  Hooks,
  InputContext,
  PromptContext,
  PromptContribution,
  ReplyContext,
  SpeakerContext,
} from './hooks/bus.ts'
export type { CustomAction, HookBlock, HookLore, SpeakerOption, Stages } from './hooks/stages.ts'
export type { HookTool } from './hooks/tools.ts'
export { LoreVectorIndex } from './lore/vectors.ts'
export type { NewChat } from './play/files.ts'
export type { ManualLine, MessageKind, QuickReply } from './play/schema.ts'
export type { ActionContext, ActionHandler } from './plugins/actions.ts'
export type { PluginContext, PluginLoader, PluginModule } from './plugins/instance.ts'
export type { GenerationSettings } from './prompt/generation.ts'
export { importPreset } from './prompt/import.ts'
export { type AuthorNote, type Preset, presetSchema } from './prompt/preset.ts'
export type { TokenCounter } from './prompt/token-counter.ts'
export { listModels, listProviders } from './providers/models.ts'
export { login, logout } from './providers/oauth.ts'
export { restoreSnapshot } from './storage/snapshot.ts'
export type { Landmark, Location, LocationData } from './worlds/atlas.ts'
export type { WorldCharacter } from './worlds/overrides.ts'
export type { World } from './worlds/world.ts'
export { ChatSession, ChatStore }

// Server and desktop hosts call this explicitly so importing the module has no startup side effects.
export function openNoBot() {
  const store = new ChatStore()
  return {
    hooks: store.hooks.api,
    themes: store.themes,
    regex: store.regex,
    variables: store.variables,
    characters: store.characters,
    worlds: store.worlds,
    cast: store.cast,
    chats: store,
    images: store.images,
    files: store.files,
    atlas: store.atlas,
    lore: store.lore,
    books: store.books,
    preferences: store.preferences,
    personas: store.personas,
    prompts: store.prompts,
    play: store.play,
    createSession: (at?: { worldId: number; chatId: number }) =>
      at ? new ChatSession(store, store.cursor(at.chatId, at.worldId)) : new ChatSession(store),
    close: () => store.close(),
  }
}
