import { eq } from 'drizzle-orm'
import { db, getSetting, setSetting } from '../../db/client'
import { chats, messages } from '../../db/schema'
import { getChatRow, loadPath } from '../chat-reader'
import { asHost, type Room, roomRow } from './access'

export interface TurnState {
  timer?: ReturnType<typeof setTimeout>
  firstAt: number
  pending: string[]
  queued: string[]
  actorId: string
  running: boolean
  cooldownUntil: number
  typingUntil: number
  replyTo?: string
  speakerId?: string
  inputPlayers?: string[]
  deciding?: AbortController
  /** 定时器预计触发的时间，给前端显示「等待中」 */
  dueAt?: number
}
const states = new Map<string, TurnState>()
export function turnState(id: string) {
  let state = states.get(id)
  if (!state) {
    state = {
      firstAt: 0,
      pending: [],
      queued: [],
      actorId: '',
      running: false,
      cooldownUntil: 0,
      typingUntil: 0,
    }
    const room = roomRow(id)
    const saved = asHost(room, () => getSetting<Omit<TurnState, 'timer' | 'deciding'>>(`room-turn:${id}`))
    if (saved) {
      Object.assign(state, saved, {
        running: false,
        deciding: undefined,
        dueAt: undefined,
        replyTo: undefined,
        speakerId: undefined,
        inputPlayers: undefined,
      })
      // 进程重启时旧生成已被标记中止；把生成期间已确认接收的玩家消息接回可见分支。
      const restored = state
      if (restored.queued.length)
        asHost(room, () =>
          db.transaction(() => {
            reconnectQueued(room, restored)
            persistTurn(id, restored)
          }),
        )
    }
    states.set(id, state)
  }
  return state
}
export function persistTurn(id: string, state: TurnState) {
  const { timer: _, deciding: _decision, ...saved } = state
  setSetting(`room-turn:${id}`, saved)
}

/** 调用方在同一事务里保存新叶子和清空后的队列，重启可安全重复恢复。 */
export function reconnectQueued(room: Room, state: TurnState) {
  if (!state.queued.length) return
  const queued = state.queued.filter((id) => loadPath(id, 1)[0]?.chatId === room.chatId)
  const first = queued[0]
  if (first) {
    const leaf = getChatRow(room.chatId).activeLeafId
    const last = queued.at(-1)!
    // 兼容在旧版本中已经换过叶子、尚未来得及清队列的存档。
    if (!leaf || !queued.includes(leaf)) db.update(messages).set({ parentId: leaf }).where(eq(messages.id, first)).run()
    if (leaf !== last)
      db.update(chats).set({ activeLeafId: last, updatedAt: Date.now() }).where(eq(chats.id, room.chatId)).run()
  }
  state.queued = []
}

/** 宿主切换后必须丢弃持有旧库上下文的唤醒器与内存状态。 */
export function resetTurnState(id: string) {
  const state = states.get(id)
  clearTimeout(state?.timer)
  state?.deciding?.abort()
  states.delete(id)
}

export function isCurrentTurn(id: string, state: TurnState) {
  return states.get(id) === state
}
