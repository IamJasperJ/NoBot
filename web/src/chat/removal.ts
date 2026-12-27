import { useQueryClient } from '@tanstack/react-query'
import type { Removal, RemovalPreview } from '../../../shared/removal.ts'
import { request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { drafts } from './drafts.ts'

type ChatRef = { worldId: number; id: number; revision: number }

export function useRemoval() {
  const t = useT()
  const cache = useQueryClient()
  const confirm = useConfirm()
  return async (chat: ChatRef, title: string, target: Removal) => {
    const base = `/worlds/${chat.worldId}/chats`
    const path = `${base}/${chat.id}`
    const url = `${path}/removal`
    const { revision, count, offPath } = await request<RemovalPreview>(url, 'POST', {
      ...target,
      revision: chat.revision,
    })
    const action = {
      chat: t('删除整个会话，包括所有分支和会话设置。'),
      messages: t('只删除选中的消息，保留后续内容。共享这些消息的分支也会受影响。'),
      subtree: t('删除这条消息及其所有后续剧情，包括从这里分出的备选。'),
    }
    const info = [
      title,
      action[target.mode],
      `${t('将删除的消息数')} · ${count}`,
      offPath > 0 && `${t('其中其他分支的消息')} · ${offPath}`,
      t('此操作无法撤销。'),
    ]
    const label =
      target.mode === 'chat'
        ? t('删除会话')
        : target.mode === 'subtree'
          ? t('从此处删除后续剧情')
          : count === 1
            ? t('删除此消息')
            : t('删除所选')
    if (
      !(await confirm({
        title: label,
        message: info.filter(Boolean).join('\n'),
        confirmLabel: t('永久删除'),
        danger: true,
      }))
    )
      return false
    await request(url, 'DELETE', { ...target, revision })
    if (target.mode === 'chat') drafts.delete(chat.id)
    // 清除未打开的历史页和备选，防止再次打开时短暂显示已删除的消息。
    cache.removeQueries({
      type: 'inactive',
      predicate: ({ queryKey: [key] }) =>
        typeof key === 'string' && (key === path || key.startsWith(`${path}/`) || key.startsWith(`${base}?`)),
    })
    return true
  }
}
