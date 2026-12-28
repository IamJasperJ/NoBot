import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { type Chat, chatPath, useData } from '../api.ts'
import { useT } from '../i18n.ts'

export type Variant = { id: number; preview: string; hasContinuation?: boolean }
export const alternatives = (chat: Chat, id: number) => `${chatPath(chat)}/messages/${id}/alternatives`
export const isReply = (line: VisibleMessage) =>
  line.role === 'assistant' && (line.kind === 'dialogue' || line.kind === 'character')
export function useSwipes(chat: Chat, allowed: boolean) {
  const last = chat.messages.at(-1)
  const { data, error } = useData<Variant[]>(allowed && last && isReply(last) ? alternatives(chat, last.id) : null)
  const index = data?.findIndex((v) => v.id === last?.id) ?? -1
  return { data, error, index }
}

export const canRetry = (line: VisibleMessage, allowBranches: boolean) =>
  allowBranches && isReply(line) && line.parentId !== null && !line.excluded

export function useReplyOptions(chat: Chat) {
  const t = useT()
  const { leaf } = chat.cursor
  const last = chat.messages.at(-1)
  const player = chat.members.find((m) => m.controller === 'human')
  const actors = chat.members.filter((m) => m.controller === 'ai')
  const group = actors.length > 1
  const enabled = actors.filter((m) => !m.muted).length
  const canFollow = !!leaf && (!group || enabled > 0)
  const canContinue = !!last && isReply(last) && !last.excluded
  const autoBlocked = !leaf
    ? t('先发送一条消息，再开始自动接话。')
    : chat.options.mode === 'manual'
      ? t('手动点名模式不能自动接话。请在会话设置中更改发言顺序。')
      : enabled < 2
        ? t('自动接话至少需要两位未静音的成员。')
        : undefined
  return { leaf, last, player, actors, group, canFollow, canContinue, autoBlocked, mode: chat.options.mode }
}
export type ReplyOptions = ReturnType<typeof useReplyOptions>
