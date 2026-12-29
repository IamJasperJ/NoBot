import type { ChatStore } from '../../../src/chats/store.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { type Chat, chatPath, useData } from '../api.ts'
import { useT } from '../i18n.ts'

export type Variant = { id: number; preview: string; hasContinuation?: boolean }
export const alternatives = (chat: Chat, id: number) => `${chatPath(chat)}/messages/${id}/alternatives`
export const isReply = (line: VisibleMessage) =>
  line.role === 'assistant' && (line.kind === 'dialogue' || line.kind === 'character')
type OpeningOptions = ReturnType<ChatStore['greetingOptions']>
export type SwipeTarget = number | { anchor: number; index: number; source: string }
export function useSwipes(chat: Chat, allowed: boolean, line = chat.messages.at(-1)) {
  const greeting = line?.greeting && !line.excluded
  const path =
    line && greeting
      ? `${chatPath(chat)}/messages/${line.id}/opening`
      : allowed && line && isReply(line)
        ? alternatives(chat, line.id)
        : null
  const { data, error } = useData<Variant[] | OpeningOptions>(path)
  const items: SwipeTarget[] = Array.isArray(data)
    ? data.map((v) => v.id)
    : data && line
      ? data.items.map((item) => ({ anchor: line.id, ...item }))
      : []
  const index = Array.isArray(data)
    ? data.findIndex((v) => v.id === line?.id)
    : (data?.items.findIndex((item) => item.index === data.current) ?? -1)
  return { items, error, index, greeting }
}

export const canRetry = (line: VisibleMessage, allowBranches: boolean) =>
  allowBranches && isReply(line) && line.parentId !== null && !line.excluded && !line.greeting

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
