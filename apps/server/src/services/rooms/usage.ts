import { AsyncLocalStorage } from 'node:async_hooks'
import { db, newId } from '../../db/client'
import { roomUsage } from '../../db/schema'
import { currentUser } from '../../user-context'
import { checkWritable, findHostedRoom, findRoom } from './access'
import { event, publish } from './events'
import { reserveUsage } from './quota'

const actors = new AsyncLocalStorage<string>()
/** 生成派生的异步生图沿用真正触发者，不能把 runAsUser 后的房主误认为付费触发人。 */
export function runAsRoomActor<T>(userId: string, fn: () => T) {
  return actors.run(userId, fn)
}
export function reserveChatAsset(chatId: string | undefined, kind: 'image' | 'tts') {
  if (!chatId) return undefined
  const room = findHostedRoom(chatId)
  if (!room) return undefined
  const userId = actors.getStore() ?? currentUser().id
  checkWritable(room, userId)
  const release = reserveUsage(room, userId)
  return {
    release,
    saved: () => {
      if (!findRoom(room.id)) {
        release()
        return
      }
      const saved = db.transaction(() => {
        db.insert(roomUsage).values({ id: newId(), roomId: room.id, userId, kind, createdAt: Date.now() }).run()
        return event(room, 'room.asset', userId, { kind })
      })
      release()
      publish(saved)
    },
  }
}
