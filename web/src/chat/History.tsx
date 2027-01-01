import { faArrowDown } from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { Draft } from '../../../shared/generation.ts'
import type { ImagePage } from '../../../shared/image-tasks.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { ApiError, type Chat, chatPath, request } from '../api.ts'
import { historyLoaded } from '../frontend-events.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { trackHistory } from '../macro-view.ts'
import { MessageRow } from './Message.tsx'
import type { EditSource } from './MessageEdit.tsx'
import { MessageWindow, type Reveal } from './MessageWindow.tsx'
import { useReadingPosition } from './reading-position.ts'
import type { LiveText } from './stream.ts'

interface Props {
  reveal: RefObject<Reveal | null>
  editing?: number
  chat: Chat
  media?: ImagePage
  extendMedia: (from: number, before: number) => void
  before?: ReactNode
  editedLine?: Pick<VisibleMessage, 'id'>
  removed?: ReadonlySet<number>
  follow: boolean
  row: (line: VisibleMessage, source: EditSource, replacement?: string, stream?: LiveText) => ReactNode
  stream?: LiveText
  retryId?: number
  outgoing?: ReactNode
  drafts?: Draft[]
  status?: string
  onError: (error: unknown) => void
}

export function History({
  chat,
  reveal,
  editing,
  media,
  extendMedia,
  before,
  editedLine,
  removed,
  follow,
  row,
  outgoing,
  drafts,
  stream,
  retryId,
  status,
  onError,
}: Props) {
  const t = useT()
  const box = useRef<HTMLElement>(null)
  const [lines, replace] = useState(chat.messages)
  const recent = useMemo(() => new Map(chat.messages.map((line) => [line.id, line])), [chat.messages])
  const [origins] = useState(() => new WeakMap<VisibleMessage, number>())
  const { reading, bottom, preserve, track, restore } = useReadingPosition(box, follow)
  const [pending, loading] = useState(false)
  const first = lines[0]
  const displayed = lines.find((line) => line.kind !== 'comment')?.id
  useLayoutEffect(() => trackHistory(chat, displayed), [chat, displayed])
  const hasOutgoing = !!outgoing
  const replacement = retryId !== undefined ? drafts?.[0]?.text || drafts?.[0]?.tool || status : undefined
  const display = chat.messages[0]?.displayRevision
  const epoch = chat.historyEpoch ?? 0
  const historyEpoch = useRef(epoch)
  const current = `${epoch}/${chat.cursor.revision}/${display ?? 0}`
  const version = useRef(current)
  // Retained pages can predate the latest cursor. Only a row read at that revision
  // may seed an editor. The next row anchors the lookup even across nonconsecutive IDs.
  async function readForEdit(line: VisibleMessage) {
    const index = lines.indexOf(line)
    const next = lines[index + 1]
    const stale = () => new ApiError(409, t('消息已变化，请刷新后再编辑。'))
    if (index < 0 || !next) throw stale()
    const url = `${chatPath(chat)}/messages?before=${next.id}&revision=${chat.cursor.revision}&limit=1`
    const [source] = await request<VisibleMessage[]>(url)
    if (source?.id !== line.id || version.current !== current) throw stale()
    origins.set(source, chat.cursor.revision)
    replace((list) => list.map((row) => (row.id === source.id ? source : row)))
    return source
  }
  async function older() {
    if (!first?.parentId || pending) return
    loading(true)
    try {
      const result = await request<VisibleMessage[]>(`${chatPath(chat)}/messages?before=${first.id}`)
      if (!box.current || version.current !== current) return
      preserve()
      if (result.length) extendMedia(result[0]?.parentId ? result[0].id : 0, first.id)
      for (const line of result) origins.set(line, chat.cursor.revision)
      replace((list) => [...result, ...list])
      historyLoaded(chat.cursor.id, result.filter((m) => m.kind !== 'comment' && !m.excluded).length)
    } catch (error) {
      onError(error)
    } finally {
      loading(false)
    }
  }
  useLayoutEffect(() => {
    version.current = current
    if (historyEpoch.current !== epoch) {
      historyEpoch.current = epoch
      replace(chat.messages)
      return
    }
    // The initial view is a scrolling window; keep earlier loaded history when a new message is submitted.
    replace((list) => {
      const overlap = list.findIndex((m) => m.id === chat.messages[0]?.id)
      return overlap > 0 ? [...list.slice(0, overlap), ...chat.messages] : chat.messages
    })
  }, [chat.messages, current, epoch])
  const appliedEdit = useRef<Pick<VisibleMessage, 'id'>>(undefined)
  // Preserve the reading position when deleting messages from an older page, and reconnect the first message after consecutive deletions to the retained context.
  useLayoutEffect(() => {
    if (!removed) return
    replace((list) => {
      const kept: VisibleMessage[] = []
      let parentId = list[0]?.parentId ?? null
      for (const line of list) {
        if (removed.has(line.id)) continue
        kept.push(line.parentId === parentId ? line : { ...line, parentId })
        parentId = line.id
      }
      return kept
    })
  }, [removed])
  // Loaded older pages are not included in session refresh results. Fetch the projection again using the original pagination only when display rules or older message content changes.
  useEffect(() => {
    const overlap = lines.findIndex((line) => line.id === chat.messages[0]?.id)
    if (overlap <= 0) return
    const changed = editedLine !== appliedEdit.current ? editedLine?.id : undefined
    let newer = 0
    const stale = lines.findLastIndex((line, i) => {
      const depth = newer
      if (!line.excluded) newer++
      if (i >= overlap) return false
      return (
        line.id === changed ||
        line.displayRevision !== display ||
        line.displayDepth !== (depth < chat.displayDepth ? depth : undefined)
      )
    })
    if (stale < 0) return
    const controller = new AbortController()
    const path = `${chatPath(chat)}/messages?before=${lines[stale + 1]!.id}`
    request<VisibleMessage[]>(path, 'GET', undefined, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return
        if (page.at(-1)?.id !== lines[stale]!.id || page[0]?.displayRevision !== display)
          throw new ApiError(409, t('规则已在别处修改，请取消后重新打开。'))
        for (const line of page) origins.set(line, chat.cursor.revision)
        const updated = new Map(page.map((line) => [line.id, line]))
        if (changed !== undefined && updated.has(changed)) appliedEdit.current = editedLine
        replace((list) => list.map((line) => updated.get(line.id) ?? line))
      })
      .catch((error) => {
        if (!controller.signal.aborted) onError(error)
      })
    return () => controller.abort()
  }, [lines, chat.messages, display, editedLine, chat.displayDepth])
  useLayoutEffect(restore, [lines, drafts, follow, hasOutgoing, media, retryId])
  return (
    <>
      <section
        id="chat"
        data-loaded={lines.length}
        className="timeline"
        aria-label={chat.options.title}
        ref={box}
        onScroll={track}
      >
        {!first && !status && !before && <p className="muted">{t('写下第一句，开始这段对话。')}</p>}
        {first?.parentId != null && (
          <button type="button" disabled={pending} onClick={older}>
            {pending ? t('加载中…') : t('加载更早的消息')}
          </button>
        )}
        {first?.parentId == null && before}
        <MessageWindow
          lines={lines}
          box={box}
          reveal={reveal}
          editing={editing}
          row={(line) => {
            const source =
              origins.get(line) === chat.cursor.revision ? line : (recent.get(line.id) ?? (() => readForEdit(line)))
            return line.id === retryId ? row(line, source, replacement, stream) : row(line, source)
          }}
        />
        {outgoing}
        {retryId === undefined &&
          drafts?.map((d, i) => {
            const member = chat.members.find((m) => m.id === d.speakerId)
            const name = d.name ?? member?.data.name ?? 'NoBot'
            return (
              <MessageRow
                key={`${d.speakerId}-${i}`}
                name={name}
                image={member?.data.avatar}
                stream={i === drafts.length - 1 ? stream : undefined}
                content={d.text || d.tool || status || ''}
                streaming={{ chat, speaker: d.speakerId }}
              />
            )
          })}
      </section>
      {reading && <IconButton className="latest" icon={faArrowDown} label={t('回到最新')} onClick={bottom} />}
    </>
  )
}
