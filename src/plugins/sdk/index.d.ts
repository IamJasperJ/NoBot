import type { DraftInput, DraftResult } from '../../../shared/drafts.ts'
import type { DataPermission, snapshotKeys } from '../../../shared/plugins.ts'
import type { InjectionApi } from './injections.js'
import type { MessageApi } from './messages.js'
import type { VariableApi } from './variables.js'

export type { InjectionPrompt } from './injections.js'
export type {
  ChatMessage,
  ChatMessageCreating,
  ChatMessageSwiped,
  CreateChatMessagesOption,
  GetChatMessagesOption,
  SetChatMessagesOption,
} from './messages.js'
export type { VariableOption } from './variables.js'

type Role = 'system' | 'user' | 'assistant'
type Render = { render?: 'none' | 'immediate' | 'debounced' }
type Updater<T> = (value: T) => T | Promise<T>
type Listener = (...args: any[]) => unknown
type Subscribe = (event: string, listener: Listener) => { stop: () => void }
type SystemId = 'main' | 'nsfw' | 'jailbreak' | 'enhanceDefinitions'
type PlaceholderId =
  | 'worldInfoBefore'
  | 'personaDescription'
  | 'charDescription'
  | 'charPersonality'
  | 'scenario'
  | 'worldInfoAfter'
  | 'dialogueExamples'
  | 'chatHistory'
export type PresetPrompt = {
  id: string
  name: string
  role: Role
  content?: string
  enabled: boolean
  position?: { type: 'relative' } | { type: 'in_chat'; depth: number; order: number }
  extra?: Record<string, unknown>
}
type Sampling =
  | 'max_context'
  | 'max_completion_tokens'
  | 'temperature'
  | 'top_p'
  | 'top_k'
  | 'top_a'
  | 'min_p'
  | 'seed'
  | 'frequency_penalty'
  | 'presence_penalty'
  | 'repetition_penalty'
export type Preset = {
  settings: Partial<Record<Sampling, number>> & { should_stream?: boolean; squash_system_messages: boolean }
  prompts: PresetPrompt[]
  prompts_unused: PresetPrompt[]
  extensions: Record<string, unknown>
}
export type WorldbookEntry = {
  uid: number
  readonly bookId?: string
  readonly entryId?: string
  name: string
  enabled: boolean
  content: string
  strategy: {
    type: 'constant' | 'selective' | 'vectorized'
    keys: (string | RegExp)[]
    keys_secondary: { logic: 'and_any' | 'and_all' | 'not_all' | 'not_any'; keys: (string | RegExp)[] }
    scan_depth: number | 'same_as_global'
  }
  position: {
    type:
      | 'before_character_definition'
      | 'after_character_definition'
      | 'before_example_messages'
      | 'after_example_messages'
      | 'before_author_note'
      | 'after_author_note'
      | 'at_depth'
      | 'outlet'
    role: Role
    depth: number
    order: number
  }
  probability: number
  recursion: { prevent_incoming: boolean; prevent_outgoing: boolean; delay_until: number | null }
  effect: Record<'sticky' | 'cooldown' | 'delay', number | null>
}
type WorldbookPatch<T> = T extends (infer V)[] ? V[] : T extends object ? { [K in keyof T]?: WorldbookPatch<T[K]> } : T
export type WorldbookInput = WorldbookPatch<WorldbookEntry>
export type TavernRegex = {
  id: string
  script_name: string
  enabled: boolean
  find_regex: string
  substitute_regex?: 0 | 1 | 2
  scope?: 'global' | 'character' | 'preset'
  characterId?: string
  replace_string: string
  trim_strings: string[]
  source: Record<'user_input' | 'ai_output' | 'slash_command' | 'world_info' | 'reasoning', boolean>
  destination: Record<'display' | 'prompt', boolean>
  run_on_edit: boolean
  min_depth: number | null
  max_depth: number | null
}
type RegexOption = { type: 'preset' | 'character' | 'global'; name?: string }
export interface NativeApi extends MessageApi, VariableApi, InjectionApi {
  getPreset(name: string): Preset
  getLoadedPresetName(): string
  getPresetNames(): string[]
  isPresetSystemPrompt(prompt: PresetPrompt): prompt is PresetPrompt & { id: SystemId; content: string }
  isPresetPlaceholderPrompt(
    prompt: PresetPrompt,
  ): prompt is PresetPrompt & { id: PlaceholderId; position: NonNullable<PresetPrompt['position']> }
  isPresetNormalPrompt(
    prompt: PresetPrompt,
  ): prompt is PresetPrompt & Required<Pick<PresetPrompt, 'position' | 'content'>>
  replacePreset(name: string, preset: Preset, options?: Render): Promise<void>
  updatePresetWith(name: string, updater: Updater<Preset>, options?: Render): Promise<Preset>
  setPreset(
    name: string,
    patch: Partial<Omit<Preset, 'settings'>> & { settings?: Partial<Preset['settings']> },
    options?: Render,
  ): Promise<Preset>
  getTavernRegexes(options?: {
    type?: RegexOption['type'] | 'all'
    name?: string
    scope?: 'global' | 'character' | 'all'
    enable_state?: 'enabled' | 'disabled' | 'all'
  }): TavernRegex[]
  isCharacterTavernRegexesEnabled(): boolean
  replaceTavernRegexes(rules: TavernRegex[], options: RegexOption): Promise<void>
  updateTavernRegexesWith(updater: Updater<TavernRegex[]>, options: RegexOption): Promise<TavernRegex[]>
  getWorldbookNames(): string[]
  getGlobalWorldbookNames(): string[]
  getChatWorldbookNames(chat: 'current'): string[]
  getOrCreateChatWorldbook(chat: 'current', name?: string): Promise<string>
  createWorldbook(name: string, entries?: WorldbookInput[]): Promise<boolean>
  createOrReplaceWorldbook(name: string, entries?: WorldbookInput[], options?: Render): Promise<boolean>
  deleteWorldbook(name: string): Promise<boolean>
  createWorldbookEntries(
    name: string,
    entries: WorldbookInput[],
    options?: Render,
  ): Promise<{ worldbook: WorldbookEntry[]; new_entries: WorldbookEntry[] }>
  deleteWorldbookEntries(
    name: string,
    predicate: (entry: WorldbookEntry) => boolean,
    options?: Render,
  ): Promise<{ worldbook: WorldbookEntry[]; deleted_entries: WorldbookEntry[] }>
  getChatWorldbookName(chat: 'current'): string | null
  getWorldbook(name: string): Promise<WorldbookEntry[]>
  replaceWorldbook(name: string, entries: WorldbookInput[], options?: Render): Promise<void>
  updateWorldbookWith(
    name: string,
    fn: (entries: WorldbookEntry[]) => WorldbookInput[] | Promise<WorldbookInput[]>,
    options?: Render,
  ): Promise<WorldbookEntry[]>
  substitudeMacros(text: string): string
  readonly tavern_events: Readonly<Record<string, string>>
  eventOn: Subscribe
  eventOnce: Subscribe
  eventMakeFirst: Subscribe
  eventMakeLast: Subscribe
  eventEmit(name: string, ...args: unknown[]): Promise<void>
  eventEmitAndWait(name: string, ...args: unknown[]): Promise<void>
  eventRemoveListener(name: string, listener: Listener): void
  eventClearEvent(name: string): void
  eventClearListener(listener: Listener): void
  eventClearAll(): void
}
export interface PanelState {
  readonly mode: 'live' | 'settings'
  readonly presentation: 'panel' | 'floating' | 'headless'
  readonly automatic: boolean
  readonly pluginId: string
  readonly permissions: readonly string[]
  readonly subscriptions?: readonly string[]
  readonly language: string
  readonly theme: string
  readonly hasChat: boolean
  readonly busy: boolean
  readonly values: Readonly<Record<string, boolean | number | string>>
  readonly revision?: number
}
export type ScriptAction = { name: string; visible: boolean }
export interface NoBotSdk extends NativeApi {
  readonly script: {
    readonly id: string
    readonly name: string
    readonly info: string
    readonly source: { kind: 'preset' | 'character'; id: string; name: string }
    readonly data: Record<string, unknown>
    buttonEvent(name: string): string
    buttons(): ScriptAction[]
    replaceButtons(items: ScriptAction[]): void
  }
  onState(listener: (state: PanelState) => void): () => void
  initialize(): Promise<void>
  flush(): Promise<void>
  generateDraft(request: DraftInput): Promise<string>
  generateDraftResult(request: DraftInput): Promise<DraftResult>
  cancelDraft(): Promise<boolean>
  executeProgram(name: string, source: string): Promise<string>
  prefetchMessages(first?: number): Promise<void>
  loadChat(options?: { refresh?: boolean }): Promise<ChatContext>
  getContext(): ChatContext
  on(name: string, listener: Listener): () => void
  ready(error?: string): void
  snapshot(
    keys: readonly (typeof snapshotKeys)[number][],
    revision?: number,
  ): Promise<{ revision: number; values: unknown[] }>
  data(
    op: DataPermission,
    args?: unknown,
    revision?: number,
  ): Promise<{ revision: number; result: unknown; truncated?: boolean }>
}
interface ChatContext {
  chatId: string
  name1: string
  name2: string
  chat: Array<{ name?: string; mes: string; is_user: boolean; is_system: boolean }>
  saveChat(): Promise<void>
  hasChanges(): boolean
}
declare global {
  const getLastMessageId: NativeApi['getLastMessageId']
  const getChatMessages: NativeApi['getChatMessages']
  const setChatMessages: NativeApi['setChatMessages']
  const setChatMessage: NativeApi['setChatMessage']
  const createChatMessages: NativeApi['createChatMessages']
  const deleteChatMessages: NativeApi['deleteChatMessages']
  const getVariables: NativeApi['getVariables']
  const getVariable: NativeApi['getVariable']
  const setVariable: NativeApi['setVariable']
  const replaceVariables: NativeApi['replaceVariables']
  const updateVariablesWith: NativeApi['updateVariablesWith']
  const insertOrAssignVariables: NativeApi['insertOrAssignVariables']
  const insertVariables: NativeApi['insertVariables']
  const deleteVariable: NativeApi['deleteVariable']
  const injectPrompts: NativeApi['injectPrompts']
  const uninjectPrompts: NativeApi['uninjectPrompts']
  const listPromptInjections: NativeApi['listPromptInjections']
  const getPresetNames: NativeApi['getPresetNames']
  const getLoadedPresetName: NativeApi['getLoadedPresetName']
  const getPreset: NativeApi['getPreset']
  const replacePreset: NativeApi['replacePreset']
  const updatePresetWith: NativeApi['updatePresetWith']
  const setPreset: NativeApi['setPreset']
  const isPresetNormalPrompt: NativeApi['isPresetNormalPrompt']
  const isPresetSystemPrompt: NativeApi['isPresetSystemPrompt']
  const isPresetPlaceholderPrompt: NativeApi['isPresetPlaceholderPrompt']
  const getTavernRegexes: NativeApi['getTavernRegexes']
  const isCharacterTavernRegexesEnabled: NativeApi['isCharacterTavernRegexesEnabled']
  const replaceTavernRegexes: NativeApi['replaceTavernRegexes']
  const updateTavernRegexesWith: NativeApi['updateTavernRegexesWith']
  const getWorldbookNames: NativeApi['getWorldbookNames']
  const getGlobalWorldbookNames: NativeApi['getGlobalWorldbookNames']
  const getChatWorldbookNames: NativeApi['getChatWorldbookNames']
  const getOrCreateChatWorldbook: NativeApi['getOrCreateChatWorldbook']
  const createWorldbook: NativeApi['createWorldbook']
  const createOrReplaceWorldbook: NativeApi['createOrReplaceWorldbook']
  const deleteWorldbook: NativeApi['deleteWorldbook']
  const createWorldbookEntries: NativeApi['createWorldbookEntries']
  const deleteWorldbookEntries: NativeApi['deleteWorldbookEntries']
  const getChatWorldbookName: NativeApi['getChatWorldbookName']
  const getWorldbook: NativeApi['getWorldbook']
  const replaceWorldbook: NativeApi['replaceWorldbook']
  const updateWorldbookWith: NativeApi['updateWorldbookWith']
  const substitudeMacros: NativeApi['substitudeMacros']
  const tavern_events: NativeApi['tavern_events']
  const eventOn: NativeApi['eventOn']
  const eventOnce: NativeApi['eventOnce']
  const eventMakeFirst: NativeApi['eventMakeFirst']
  const eventMakeLast: NativeApi['eventMakeLast']
  const eventEmit: NativeApi['eventEmit']
  const eventEmitAndWait: NativeApi['eventEmitAndWait']
  const eventRemoveListener: NativeApi['eventRemoveListener']
  const eventClearEvent: NativeApi['eventClearEvent']
  const eventClearListener: NativeApi['eventClearListener']
  const eventClearAll: NativeApi['eventClearAll']
  const NoBot: NoBotSdk
  const TavernHelper: NativeApi
  interface Window extends NativeApi {
    NoBot: NoBotSdk
    TavernHelper: NativeApi
  }
}
