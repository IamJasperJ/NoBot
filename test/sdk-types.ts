import type { NativeApi } from '../src/plugins/sdk/index.js'
import type { InjectionApi } from '../src/plugins/sdk/injections.js'
import type { ChatMessage, ChatMessageSwiped, MessageApi } from '../src/plugins/sdk/messages.js'
import type { VariableApi, VariableOption } from '../src/plugins/sdk/variables.js'

// Compile-only TavernHelper 4.13.2 call sites. Check the inferred result itself because
// a Promise is assignable to Record<string, any> and a void callback may still be async.
type Equal<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false
declare function expectType<T extends true>(): void

export function checkInjectionApi(api: InjectionApi) {
  const note = { id: 'note', role: 'system', position: 'in_chat', depth: 1, content: 'Example' } as const
  const temporary = api.injectPrompts([{ ...note, filter: async () => true }], { once: true })
  const permanent = api.injectPrompts([{ ...note, position: 'none', should_scan: true, filter: () => true }])
  const removed = api.uninjectPrompts(['note'])
  expectType<Equal<typeof temporary, { uninject: () => void }>>()
  expectType<Equal<typeof permanent, { uninject: () => void }>>()
  expectType<Equal<typeof removed, void>>()
  // @ts-expect-error A UI callback must not submit a forged tool reply.
  api.injectPrompts([{ ...note, role: 'tool' }])
  // @ts-expect-error A filter resolves to a boolean.
  api.injectPrompts([{ ...note, filter: async () => 'active' }])
}

export function checkMessageApi(api: MessageApi, include: boolean) {
  const last = api.getLastMessageId()
  const latest = api.getChatMessages(-1)
  const selected = api.getChatMessages('0-{{lastMessageId}}', {
    include_swipes: false,
    role: 'assistant',
    hide_state: 'unhidden',
  })
  const alternatives = api.getChatMessages(last, { include_swipes: true, role: 'all', hide_state: 'hidden' })
  const dynamic = api.getChatMessages('0-9', { include_swipes: include })
  expectType<Equal<typeof last, number>>()
  expectType<Equal<typeof latest, ChatMessage[]>>()
  expectType<Equal<typeof selected, ChatMessage[]>>()
  expectType<Equal<typeof alternatives, ChatMessageSwiped[]>>()
  expectType<Equal<typeof dynamic, (ChatMessage | ChatMessageSwiped)[]>>()

  const edited = api.setChatMessages([{ message_id: last, message: 'New line', data: { scene: 2 } }])
  const chosen = api.setChatMessages([{ message_id: 0, swipe_id: 1 }], { refresh: 'affected' })
  const created = api.createChatMessages([{ role: 'user', message: 'Next' }], { insert_before: 'end', refresh: 'none' })
  const removed = api.deleteChatMessages([0, -2, last], { refresh: 'all' })
  expectType<Equal<typeof edited, Promise<void>>>()
  expectType<Equal<typeof chosen, Promise<void>>>()
  expectType<Equal<typeof created, Promise<void>>>()
  expectType<Equal<typeof removed, Promise<void>>>()

  // @ts-expect-error Only the swipe overload exposes the alternate texts.
  void latest[0]?.swipes
  // @ts-expect-error A swipe result does not expose a selected-text field.
  void alternatives[0]?.message
  // @ts-expect-error A write must identify a message.
  api.setChatMessages([{ message: 'No target' }])
  // @ts-expect-error Reject invalid refresh policies.
  api.deleteChatMessages([1], { refresh: 'silent' })
}

export function checkVariableApi(api: VariableApi, option: VariableOption) {
  type Table = Record<string, any>
  const local = api.getVariables()
  const scoped = api.getVariables(option)
  const result = api.replaceVariables({ inventory: ['key'] }, { type: 'message', message_id: -1 })
  const insert = api.insertVariables({ hp: 5 }, { type: 'message', message_id: 'latest' })
  const merge = api.insertOrAssignVariables({ hero: { xp: 4 } }, { type: 'character' })
  const remove = api.deleteVariable('hero.xp', { type: 'chat' })
  const sync = api.updateVariablesWith((values) => ({ ...values, score: 1 }), { type: 'preset' })
  const asyncUpdate = api.updateVariablesWith(async (values) => ({ ...values, score: 2 }), { type: 'global' })
  expectType<Equal<typeof local, Table>>()
  expectType<Equal<typeof scoped, Table>>()
  expectType<Equal<typeof result, void>>()
  expectType<Equal<typeof insert, Table>>()
  expectType<Equal<typeof merge, Table>>()
  expectType<Equal<typeof remove, { variables: Table; delete_occurred: boolean }>>()
  expectType<Equal<typeof sync, Table>>()
  expectType<Equal<typeof asyncUpdate, Promise<Table>>>()

  api.getVariables({ type: 'world' })
  api.getVariables({ type: 'message' })
  api.getVariables({ type: 'script' })
  api.getVariables({ type: 'script', script_id: 'local' })
  api.getVariables({ type: 'extension', extension_id: 'local' })
  // @ts-expect-error An extension scope requires its owner.
  api.getVariables({ type: 'extension' })
  // @ts-expect-error Message addresses are not valid for a chat variable.
  api.getVariables({ type: 'chat', message_id: 0 })
  // @ts-expect-error An updater must return the complete variable table.
  api.updateVariablesWith(() => 1)
}

export async function checkBrowserScopes(api: NativeApi) {
  const active = getLoadedPresetName()
  const preset = TavernHelper.getPreset(active)
  await NoBot.prefetchMessages(0)
  const messages = getChatMessages('0-{{lastMessageId}}', { include_swipes: true })
  const result = await api.replacePreset(active, preset)
  expectType<Equal<typeof result, void>>()
  await NoBot.flush()
  return messages.map((m) => m.swipes[m.swipe_id])
}
