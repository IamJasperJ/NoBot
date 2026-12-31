import { useQueryClient } from '@tanstack/react-query'
import type { Removal, RemovalPreview } from '../../../shared/removal.ts'
import { request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { discardDraft } from './drafts.ts'

type ChatRef = { worldId: number; id: number; revision: number }

export type MessageRemoval = Exclude<Removal, { mode: 'chat' }> | { mode: 'turn'; id: number; question: number }

async function impact(url: string, revision: number, target: Removal | MessageRemoval) {
  const preview = (value: Removal) => request<RemovalPreview>(url, 'POST', { ...value, revision })
  if (target.mode !== 'turn') return { ...(await preview(target)), keepQuestion: false }
  // The server removes the question only if this is its last reply. Compare both
  // subtrees at the same revision, including replies by different group members.
  const [answer, question] = await Promise.all([
    preview({ mode: 'subtree', id: target.id }),
    preview({ mode: 'subtree', id: target.question }),
  ])
  const keepQuestion = question.count > answer.count + 1
  return { ...(keepQuestion ? answer : question), keepQuestion }
}

export function useRemoval() {
  const t = useT()
  const cache = useQueryClient()
  const confirm = useConfirm()
  return async (chat: ChatRef, title: string, target: Removal | MessageRemoval) => {
    const base = `/worlds/${chat.worldId}/chats`
    const path = `${base}/${chat.id}`
    const url = `${path}/removal`
    const { revision, count, offPath, keepQuestion } = await impact(url, chat.revision, target)
    const action = {
      chat: t('删除整个会话，包括所有分支和会话设置。'),
      turn: keepQuestion
        ? t('删除当前回复及其后续，保留提问并选中另一条备选。')
        : t('这是唯一的回复，将连同上一条提问和本轮后续一起删除。'),
      messages: t('只删除选中的消息，保留后续内容。共享这些消息的分支也会受影响。'),
      subtree: t('删除这条消息及其所有后续剧情，包括从这里分出的备选。'),
    }
    const info = [
      title,
      action[target.mode],
      `${t('将删除的消息数')} · ${count}`,
      offPath > 0 && `${t('其中其他分支的消息')} · ${offPath}`,
      count > offPath
        ? t('删除前会自动保存版本。可在「历史会话 → 会话版本」中恢复为新会话。')
        : t('空白会话不会新增版本。'),
    ]
    const label =
      target.mode === 'turn'
        ? t('撤回本轮问答')
        : target.mode === 'chat'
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
        confirmLabel: t(target.mode === 'turn' ? '确认撤回' : '确认删除'),
        danger: true,
      }))
    )
      return false
    if (target.mode === 'turn') await request(`${path}/messages/${target.id}`, 'DELETE', { revision })
    else await request(url, 'DELETE', { ...target, revision })
    if (target.mode === 'chat') discardDraft(chat.id)
    // Clear unopened history pages and fallbacks to prevent deleted messages from briefly reappearing when reopened.
    cache.removeQueries({
      type: 'inactive',
      predicate: ({ queryKey: [key] }) =>
        typeof key === 'string' && (key === path || key.startsWith(`${path}/`) || key.startsWith(`${base}?`)),
    })
    return true
  }
}
