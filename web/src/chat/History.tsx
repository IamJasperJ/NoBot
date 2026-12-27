import { faArrowDown } from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, type RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Draft } from '../../../shared/generation.ts'
import type { ImageFeed } from '../../../shared/image-tasks.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { ApiError, type Chat, chatPath, request } from '../api.ts'
import { Icon } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { trackHistory } from '../macro-view.ts'
import { MessageRow } from './Message.tsx'
import { MessageWindow, type Reveal } from './MessageWindow.tsx'
import type { LiveText } from './stream.ts'

interface Props {
  reveal: RefObject<Reveal | null>
  editing?: number
  chat: Chat
  media?: ImageFeed
  before?: ReactNode
  editedLine?: Pick<VisibleMessage, 'id'>
  removed?: ReadonlySet<number>
  follow: boolean
  box: RefObject<HTMLElement | null>
  row: (line: VisibleMessage, replacement?: string, stream?: LiveText) => ReactNode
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
  before,
  editedLine,
  removed,
  box,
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
  const [lines, replace] = useState(chat.messages)
  const [reading, setReading] = useState(false)
  const [pending, loading] = useState(false)
  const first = lines[0]
  const displayed = lines.find((line) => !line.excluded)?.id
  useLayoutEffect(() => trackHistory(chat, displayed), [chat, displayed])
  const hasOutgoing = !!outgoing
  const replacement = retryId !== undefined ? drafts?.[0]?.text || drafts?.[0]?.tool || status : undefined
  const atEnd = useRef(true)
  const display = chat.messages[0]?.displayRevision
  const current = `${chat.cursor.revision}/${display ?? 0}`
  const version = useRef(current)
  const anchor = useRef<{ element: Element; top: number }>(null)
  function bottom() {
    const node = box.current!
    node.scrollTop = node.scrollHeight
    atEnd.current = true
    setReading(false)
  }
  function track() {
    const node = box.current!
    atEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
    setReading(!atEnd.current)
  }
  // 新页带来的行高差只影响滚动偏移，阅读中的用户不应跳到最新一条。
  async function older() {
    if (!first?.parentId || pending) return
    loading(true)
    try {
      const result = await request<VisibleMessage[]>(`${chatPath(chat)}/messages?before=${first.id}`)
      if (!box.current || version.current !== current) return
      const element = box.current.querySelector('article[data-id]')
      if (element) anchor.current = { element, top: element.getBoundingClientRect().top }
      atEnd.current = false
      replace((list) => [...result, ...list])
    } catch (error) {
      onError(error)
    } finally {
      loading(false)
    }
  }
  useLayoutEffect(() => {
    version.current = current
    // 首屏是滚动窗口，提交新消息后沿用已加载的更早记录。
    replace((list) => {
      const overlap = list.findIndex((m) => m.id === chat.messages[0]?.id)
      return overlap > 0 ? [...list.slice(0, overlap), ...chat.messages] : chat.messages
    })
  }, [chat.messages, current])
  const appliedEdit = useRef<Pick<VisibleMessage, 'id'>>(undefined)
  // 删除旧页的消息时保留阅读位置，并将连续删除后的第一条消息接回保留的上文。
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
  // 已加载的旧页不在会话刷新结果内。仅在显示规则或旧正文改变后，按原分页重新取得投影。
  useEffect(() => {
    const overlap = lines.findIndex((line) => line.id === chat.messages[0]?.id)
    if (overlap <= 0) return
    const changed = editedLine !== appliedEdit.current ? editedLine?.id : undefined
    const stale = lines.findLastIndex(
      (line, i) => i < overlap && (line.id === changed || line.displayRevision !== display),
    )
    if (stale < 0) return
    const controller = new AbortController()
    const path = `${chatPath(chat)}/messages?before=${lines[stale + 1]!.id}`
    request<VisibleMessage[]>(path, 'GET', undefined, controller.signal)
      .then((page) => {
        if (controller.signal.aborted) return
        if (page.at(-1)?.id !== lines[stale]!.id || page[0]?.displayRevision !== display)
          throw new ApiError(409, t('规则已在别处修改，请取消后重新打开。'))
        const updated = new Map(page.map((line) => [line.id, line]))
        if (changed !== undefined && updated.has(changed)) appliedEdit.current = editedLine
        replace((list) => list.map((line) => updated.get(line.id) ?? line))
      })
      .catch((error) => {
        if (!controller.signal.aborted) onError(error)
      })
    return () => controller.abort()
  }, [lines, chat.messages, display, editedLine])
  useLayoutEffect(() => {
    bottom()
  }, [])
  // 备选按钮、输入框和屏幕尺寸都会改变可视范围。只在原本跟随末尾时滚动。
  useLayoutEffect(() => {
    if (!follow) return
    const node = box.current!
    const observer = new ResizeObserver(() => {
      if (atEnd.current && node.clientHeight) bottom()
    })
    observer.observe(node)
    if (node.lastElementChild) observer.observe(node.lastElementChild)
    return () => observer.disconnect()
  }, [lines, follow, media, hasOutgoing, drafts, retryId])
  useLayoutEffect(() => {
    const saved = anchor.current
    if (saved?.element.isConnected) box.current!.scrollTop += saved.element.getBoundingClientRect().top - saved.top
    anchor.current = null
    if (follow && atEnd.current) bottom()
    else track()
  }, [lines, drafts, follow, hasOutgoing, media])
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
          row={(line) => (line.id === retryId ? row(line, replacement, stream) : row(line))}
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
                streamChatId={chat.cursor.id}
              />
            )
          })}
      </section>
      {reading && (
        <button type="button" className="latest" onClick={bottom}>
          <Icon icon={faArrowDown} size={14} />
          {t('回到最新')}
        </button>
      )}
    </>
  )
}
