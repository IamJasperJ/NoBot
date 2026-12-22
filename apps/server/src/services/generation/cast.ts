import { castKey } from '@nobot/core/stage'
import { and, asc, eq, isNull } from 'drizzle-orm'
import { db } from '../../db/client'
import { type CharacterRow, characters, groupMembers } from '../../db/schema'
import { getChatRow } from '../chat-reader'
import { readSheet } from '../trpg/trpg-sheet'
import { resolvePersona } from './sources'

export function stageMembers(chatId: string) {
  const chat = getChatRow(chatId)
  if (chat.characterId) {
    const row = db.select().from(characters).where(eq(characters.id, chat.characterId)).get()
    return row ? [row] : []
  }
  if (!chat.groupId) return []
  return (
    db
      .select({ character: characters })
      .from(groupMembers)
      .innerJoin(characters, eq(characters.id, groupMembers.characterId))
      // 回收站里的角色不参与群聊的演员映射（恢复后自动回来）
      .where(and(eq(groupMembers.groupId, chat.groupId), isNull(characters.deletedAt)))
      .orderBy(asc(groupMembers.position))
      .all()
      .map((row) => row.character)
  )
}
/** 完整名字优先，再匹配名字的第一个词，与演员映射保持一致。 */
export function matchStageMember(chatId: string, who: string) {
  return findMember(stageMembers(chatId), who)
}

export function findMember(members: readonly CharacterRow[], who: string) {
  const key = castKey(who)
  return (
    members.find((member) => castKey(member.name) === key) ??
    members.find((member) => castKey(member.name.trim().split(/\s+/)[0]!) === key)
  )
}

/** 与舞台演员共用 castKey；玩家永远使用 player 前缀，不受显示名变化影响。 */
export function createActorResolver(chatId: string, members = stageMembers(chatId)) {
  const persona = resolvePersona(getChatRow(chatId))
  return (who = 'player') => {
    const key = castKey(who)
    if (['player', 'me', 'myself', 'user', '我', '玩家', castKey(persona.name)].includes(key)) {
      return { name: persona.name, prefix: 'player', sheet: persona.sheet, characterId: null }
    }
    const member = findMember(members, who)
    return member
      ? { name: member.name, prefix: member.name, sheet: readSheet(member.extensions), characterId: member.id }
      : { name: who.trim(), prefix: who.trim(), sheet: null, characterId: null }
  }
}

export function resolveWho(chatId: string, who = 'player') {
  return createActorResolver(chatId)(who)
}
