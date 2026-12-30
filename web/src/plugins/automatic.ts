import { useLayoutEffect } from 'react'
import { cardScriptPermissions, type PluginView } from '../../../shared/plugins.ts'
import { type Chat, type PanelSession, useData } from '../api.ts'
import { useT } from '../i18n.ts'

// A single workspace owns the active chat. Resolve the catalog and all matching panels
// before projecting the first turn, even when the user submits during the initial fetch.
type Ready = PromiseWithResolvers<string | undefined>
type Startup = {
  chat: number
  catalog: Ready
  panels: Map<PanelSession['key'], Ready>
  error?: string
  t: ReturnType<typeof useT>
}
let active: Startup | undefined

export function panelReady(key: PanelSession['key'], error?: string) {
  active?.panels.get(key)?.resolve(error)
}

export function restartingPanel(key: PanelSession['key']) {
  const current = active?.panels.get(key)
  if (!active || !current) return
  current.resolve(active.t('插件已停止，请重新发送。'))
  active.panels.set(key, Promise.withResolvers())
}

export async function waitForPanels(chat: number, signal: AbortSignal) {
  signal.throwIfAborted()
  const state = active
  if (!state || state.chat !== chat) return
  const wait = async () => {
    await state.catalog.promise
    if (state.error) throw new Error(state.error)
    const failures = await Promise.all([...state.panels.values()].map((p) => p.promise))
    if (state !== active) throw new Error(state.t('插件已停止，请重新发送。'))
    const failure = failures.find(Boolean)
    if (failure) throw new Error(failure)
  }
  const pending = Promise.withResolvers<never>()
  const abort = () => pending.reject(signal.reason)
  const timer = setTimeout(() => pending.reject(new Error(state.t('插件界面未能启动。'))), 15000)
  signal.addEventListener('abort', abort, { once: true })
  return Promise.race([wait(), pending.promise]).finally(() => {
    clearTimeout(timer)
    signal.removeEventListener('abort', abort)
  })
}

export function usePresetPanels(chat: Chat | null): PanelSession[] {
  const t = useT()
  const preset = chat?.scriptPreset
  const plugins = useData<PluginView[]>(preset ? '/plugins' : null, 30_000)
  const sessions: PanelSession[] = []
  if (chat && preset) {
    for (const { id, revision, active, panel } of plugins.data ?? []) {
      if (!active || !panel?.direct || panel.start !== 'preset') continue
      const { id: chatId, worldId } = chat.cursor
      sessions.push({
        id,
        revision,
        world: worldId,
        chat: chatId,
        preset: preset.id,
        permissions: preset.restricted
          ? (panel.permissions ?? []).filter((op) => cardScriptPermissions.includes(op))
          : (panel.permissions ?? []),
        key: [worldId, chatId, preset.id, id, revision].join('/'),
      })
    }
  }
  const chatId = chat?.cursor.id
  // A prompt edit updates the existing snapshot. A new binding gets a new frame and grant.
  useLayoutEffect(() => {
    if (!chatId || !preset) return
    const state: Startup = { chat: chatId, catalog: Promise.withResolvers(), panels: new Map(), t }
    active = state
    return () => {
      active = undefined
      state.catalog.resolve(t('插件已停止，请重新发送。'))
      for (const panel of state.panels.values()) panel.resolve(t('插件已停止，请重新发送。'))
    }
  }, [chatId, preset?.id, t])
  useLayoutEffect(() => {
    const state = active
    if (!state || (!plugins.data && !plugins.error)) return
    const next = new Map(
      sessions.map(({ key }) => [key, state.panels.get(key) ?? Promise.withResolvers<string | undefined>()]),
    )
    for (const [key, panel] of state.panels) if (!next.has(key)) panel.resolve(t('插件已停止，请重新发送。'))
    state.panels = next
    state.error = plugins.error?.message
    state.catalog.resolve(undefined)
  }, [plugins.data, plugins.error, chatId, preset?.id, t])
  return sessions
}
