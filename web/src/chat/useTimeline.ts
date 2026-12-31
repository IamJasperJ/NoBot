import { useState } from 'react'
import { clipRef } from '../../../shared/clips.ts'
import type { FileChange } from '../../../shared/text-files.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { ApiError, type Chat, chatPath, type PanelProps, request } from '../api.ts'
import { useT } from '../i18n.ts'
import type { Draft, DraftBuffer } from './drafts.ts'
import { beginEdit, type EditSource, type MessageEdit } from './MessageEdit.tsx'
import { type MessageRemoval, useRemoval } from './removal.ts'
import type { SwipeTarget } from './replies.ts'

export type TimelineWrite = () => Promise<undefined | false>
type Edit = { file: FileChange } | { excluded: boolean } | { starred: boolean }
type Destination = SwipeTarget | { target: string; index: number }

export function useTimeline(
  chat: Chat,
  buffer: DraftBuffer,
  save: (work: TimelineWrite) => Promise<void>,
  notify: PanelProps['notify'],
) {
  const t = useT()
  const { revision, leaf } = chat.cursor
  const path = chatPath(chat)
  const [session, setSession] = useState<MessageEdit>()
  // An older page can be evicted on a display-only refresh, without a new write revision.
  const editing =
    session?.revision === revision &&
    (session.historyEpoch === chat.historyEpoch || chat.messages.some((line) => line.id === session.id))
      ? session
      : undefined
  const conflict = editing ? undefined : session
  const [previous, remember] = useState<{ from: number; to: number } | null>(null)
  const back = previous?.to === leaf ? previous.from : null
  const remove = useRemoval()
  const [selection, selectMessages] = useState<{ revision: number; ids: Set<number> }>()
  const picked = selection?.revision === revision ? selection.ids : undefined
  const [removed, clearMessages] = useState<Set<number>>()
  const [branch, reset] = useState(0)
  const [editedLine, revise] = useState<Pick<VisibleMessage, 'id'>>()

  function invalidateHistory() {
    clearMessages(undefined)
    revise(undefined)
    reset((k) => k + 1)
  }

  // Only messages outside the refreshed page need an explicit projection update.
  function refreshOlder(id: number) {
    if (!chat.messages.some((row) => row.id === id)) revise({ id })
  }

  function change(id: number, patch: Edit) {
    return save(async () => {
      await request(`${path}/messages/${id}`, 'PATCH', 'starred' in patch ? patch : { revision, ...patch })
      refreshOlder(id)
    })
  }

  // A read or write can race a remote change before the next foreground check.
  // Refresh the chat on conflict, retaining the draft without retrying the write.
  function editWork(work: TimelineWrite) {
    void save(async () => {
      try {
        return await work()
      } catch (error) {
        if (!(error instanceof ApiError && error.status === 409)) throw error
        notify(error.message, 'warning')
      }
    })
  }

  function edit(source: EditSource) {
    if (typeof source !== 'function') return setSession(beginEdit(source, chat))
    editWork(async () => {
      setSession(beginEdit(await source(), chat))
      return false
    })
  }

  function submitEdit(line: VisibleMessage) {
    if (!editing || editing.id !== line.id) return
    const { text, reasoning } = editing.draft
    if (!text.trim() && !(line.role === 'user' && (line.images?.length || line.files?.some((f) => !f.excluded))))
      return notify(t('消息不能为空。'), 'warning')
    const noteChanged = reasoning !== undefined && reasoning !== editing.original.reasoning
    const patch = noteChanged
      ? { text: text === editing.original.text ? undefined : text.trim(), reasoning }
      : { text: text.trim() }
    editWork(async () => {
      await request(`${path}/messages/${editing.id}`, 'PATCH', { revision: editing.revision, ...patch })
      refreshOlder(editing.id)
      setSession(undefined)
    })
  }
  function removeMessages(target: MessageRemoval) {
    void save(async () => {
      if (!(await remove(chat.cursor, chat.options.title, target))) return false
      selectMessages(undefined)
      remember(null)
      if (target.mode === 'messages') {
        revise(undefined)
        clearMessages(new Set(target.ids))
      } else invalidateHistory()
      notify(t('消息已删除'))
    })
  }
  function toggleMessage(mid: number) {
    const ids = new Set(picked)
    if (!ids.delete(mid)) ids.add(mid)
    selectMessages({ revision, ids })
  }

  function navigate(endpoint: string, data: object, returnTo: number | null) {
    void save(async () => {
      const next = await request<Chat['cursor']>(`${path}/${endpoint}`, 'POST', { revision, ...data })
      if (next.leaf !== leaf)
        remember(returnTo && next.leaf && next.leaf !== returnTo ? { from: returnTo, to: next.leaf } : null)
      invalidateHistory()
    })
  }
  function choose(target: Destination) {
    if (typeof target === 'number') {
      if (target !== leaf) navigate('branches', { id: target }, back ?? leaf)
    } else if ('anchor' in target) {
      const { anchor, ...choice } = target
      navigate(`messages/${anchor}/opening`, choice, back ?? leaf)
    } else navigate('greetings', target, back ?? leaf)
  }
  function writeLine(draft: Draft) {
    const { text, mode, images, files } = draft
    void save(async () => {
      await request(`${path}/messages`, 'POST', {
        revision,
        line: { kind: mode === 'ask' ? 'player' : mode, text, images, files },
      })
      buffer.clear(draft)
    })
  }

  function illustration(
    message: number,
    payload: { images: string[] } | { select: string } | { remove: string },
    expected = revision,
  ) {
    return save(async () => {
      await request(`${path}/messages/${message}/illustrations`, 'POST', { revision: expected, ...payload })
      refreshOlder(message)
      if ('remove' in payload) notify(t(clipRef(payload.remove) ? '已移除媒体' : '已移除消息配图'))
    })
  }

  function savePictures(urls: string[], expected: number) {
    void save(async () => {
      await request(`${path}/messages`, 'POST', {
        revision: expected,
        line: { kind: 'comment', text: urls.map((url) => `![](${url})`).join('\n') },
      })
    })
  }

  return {
    editing,
    conflict,
    edit,
    cancelEdit: () => setSession(undefined),
    resumeEdit: (line: VisibleMessage) => {
      if (line.id === conflict?.id) setSession(beginEdit(line, chat, conflict))
    },
    submitEdit,
    picked,
    toggleMessage,
    startSelection: () => selectMessages({ revision, ids: new Set() }),
    cancelSelection: () => selectMessages(undefined),
    back,
    branch,
    editedLine,
    removed,
    invalidateHistory,
    choose,
    restoreCheckpoint: (checkpoint: string) => navigate(`checkpoints/${checkpoint}/open`, {}, leaf),
    change,
    removeMessages,
    writeLine,
    illustration,
    savePictures,
  }
}
