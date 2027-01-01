import { randomUUID } from 'node:crypto'
import type { Activity, WorkspaceChange } from '../../shared/activity.ts'
import type { ChatCursor } from '../chats/store.ts'

type Entry = { info: Activity; cancel: () => void; visible?: () => boolean }

// Account-local public metadata only. Task owners retain their private payloads and cancellation policy.
export class Activities {
  private readonly entries = new Map<string, Entry>()
  notify: (resource: WorkspaceChange) => void = () => {}
  start(
    chat: ChatCursor,
    id: string,
    kind: Activity['kind'],
    cancel: () => void,
    plugin?: string,
    visible?: () => boolean,
  ) {
    const info: Activity = {
      id,
      kind,
      worldId: chat.worldId,
      chatId: chat.id,
      plugin,
      started: Date.now(),
      phase: 'running',
    }
    this.entries.set(id, { info, cancel, visible })
    this.notify('tasks')
    return (phase?: Activity['phase']) => {
      if (this.entries.get(id)?.info !== info) return
      if (phase) info.phase = phase
      else this.entries.delete(id)
      this.notify('tasks')
    }
  }
  async action<T>(chat: ChatCursor, plugin: string, parent: AbortSignal, work: (signal: AbortSignal) => Promise<T>) {
    const control = new AbortController()
    const signal = AbortSignal.any([parent, control.signal])
    signal.throwIfAborted()
    const finish = this.start(chat, randomUUID(), 'action', () => control.abort(), plugin)
    try {
      return await work(signal)
    } finally {
      finish()
    }
  }
  list() {
    return Array.from(this.entries.values())
      .filter((e) => !e.visible || e.visible())
      .map((e) => e.info)
  }
  cancel(id: string) {
    const entry = this.entries.get(id)
    if (entry && (!entry.visible || entry.visible())) entry.cancel()
  }
  cancelChat(id: number) {
    for (const { info, cancel } of this.entries.values()) if (info.chatId === id) cancel()
  }
  running(kind: Activity['kind']) {
    for (const { info } of this.entries.values()) if (info.kind === kind && info.phase === 'running') return true
    return false
  }
}
