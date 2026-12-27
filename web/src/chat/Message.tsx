import {
  faBookmark,
  faCheck,
  faChevronLeft,
  faChevronRight,
  faGhost,
  faPencil,
  faTrashCan,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import {
  Children,
  memo,
  type ReactNode,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
} from 'react'
import Markdown, { type Components } from 'react-markdown'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import { type Chat, chatPath, useData } from '../api.ts'
import { editorEvents, editorSubmit, messageRendered } from '../frontend-events.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { Language, useT } from '../i18n.ts'
import { type Tag, useDisplay } from '../plugins/filters.ts'
import { segments } from '../plugins/markup.ts'
import { Face } from '../workspace/face.tsx'
import { MarkdownImage, MessageImages } from './Images.tsx'
import { type LiveText, liveText } from './stream.ts'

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

// 引语只在 Markdown 正文中着色。用户提供的 HTML 和远程图片不会执行或加载。
const markdown: Components = {
  p: ({ children }) => (
    <p>
      {Children.map(children, (child) =>
        typeof child === 'string'
          ? child.split(/(「[^「」\n]+」|“[^“”\n]+”|"[^"\n]+")/g).map((part, i) =>
              i % 2 ? (
                <span className="spoken" key={i}>
                  {part}
                </span>
              ) : (
                part
              ),
            )
          : child,
      )}
    </p>
  ),
  img: ({ src, alt }) => <MarkdownImage src={src} alt={alt} />,
  a: ({ href, children }) =>
    href && /^https?:\/\//i.test(href) ? (
      <a href={href} target="_blank" rel="noopener noreferrer">
        {children}
      </a>
    ) : (
      children
    ),
}
const time = {
  zh: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' }),
  en: new Intl.DateTimeFormat('en', { dateStyle: 'long', timeStyle: 'short' }),
}
const sameDayTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
const Prose = memo(({ text }: { text: string }) => (
  <Markdown components={markdown} skipHtml>
    {text}
  </Markdown>
))

type RowProps = {
  name: string
  image?: string | null
  images?: string[]
  createdAt?: number
  content: string
  body?: ReactNode
  line?: VisibleMessage
  model?: string
  streamChatId?: number
  stream?: LiveText
  outgoing?: boolean
  actions?: ReactNode
  editor?: ReactNode
  children?: ReactNode
}

export function MessageRow({
  name,
  image,
  images,
  createdAt,
  content,
  body,
  line,
  model,
  streamChatId,
  stream,
  outgoing,
  actions,
  editor,
  children,
}: RowProps) {
  const language = useContext(Language)
  const date = createdAt !== undefined ? new Date(createdAt) : null
  const stamp = date && time[language].format(date)
  const t = useT()
  return (
    <article
      data-id={line?.id}
      data-author={line?.role ?? (outgoing ? 'user' : 'assistant')}
      data-kind={line?.kind ?? 'dialogue'}
      data-excluded={line?.excluded}
      className={streamChatId ? 'stream' : undefined}
    >
      <div className="message-meta">
        <Face className="avatar" name={name} image={image} />
        {line && <small className="message-id">#{line.id}</small>}
        {!streamChatId && line?.info && (
          <small className="message-usage" title={`${t('输入')} ${line.info.input} · ${t('输出')} ${line.info.output}`}>
            {line.info.output}t
          </small>
        )}
      </div>
      <div className="message-body">
        <header>
          <div className="byline">
            <strong>{name}</strong>
            {!streamChatId && line?.starred && (
              <Icon icon={faBookmark} size={14} className="starred" role="img" aria-label={t('已收藏')} />
            )}
            {line?.excluded && <Icon icon={faGhost} size={14} role="img" aria-label={t('不发给模型')} />}
            {date && (
              <time dateTime={date.toISOString()} title={model ? `${stamp} · ${model}` : (stamp ?? undefined)}>
                {date.toDateString() === new Date().toDateString() ? sameDayTime.format(date) : stamp}
              </time>
            )}
          </div>
          {actions}
        </header>
        {editor || (
          <div className="prose">
            {streamChatId ? (
              <StreamingText chat={streamChatId} fallback={content} stream={stream} />
            ) : (
              (body ?? <Prose text={content} />)
            )}
          </div>
        )}
        {!streamChatId && !editor && line?.info?.truncated && (
          <small className="muted">{t('回复已达输出上限，可使用续写。')}</small>
        )}
        <MessageImages images={images} />
        {children}
      </div>
    </article>
  )
}

function Editor({
  id,
  text,
  allowEmpty,
  save,
  close,
  busy,
}: {
  id: string
  text: string
  allowEmpty: boolean
  save: (value: string) => void
  close: () => void
  busy: boolean
}) {
  const t = useT()
  const editor = useRef<HTMLTextAreaElement>(null)
  useLayoutEffect(() => {
    editor.current!.focus()
  }, [])
  return (
    <form
      id={id}
      className="editing"
      onSubmit={(e) => {
        e.preventDefault()
        if (!busy) {
          editorSubmit('message')
          save(editor.current!.value)
        }
      }}
    >
      <textarea
        {...editorEvents('message')}
        ref={editor}
        aria-label={t('编辑消息')}
        defaultValue={text}
        maxLength={80000}
        rows={4}
        required={!allowEmpty}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return
          if (e.key === 'Escape') {
            e.preventDefault()
            close()
          }
          if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
            e.preventDefault()
            e.currentTarget.form!.requestSubmit()
          }
        }}
      />
    </form>
  )
}

type Swipes = ReturnType<typeof useSwipes>
interface Props {
  insert: (text: string) => void
  chat: Chat
  line: VisibleMessage
  model?: string
  replacement?: string
  stream?: LiveText
  busy: boolean
  editing: boolean
  selection?: { checked: boolean; disabled: boolean; toggle: () => void }
  edit: (active: boolean) => void
  save: (text: string) => void
  generated?: ReactNode
  more: ReactNode
  illustrate: (url: string) => void
  removeIllustration?: (url: string) => void
  background: (url: string) => void
  swipes?: Swipes
  choose: (id: number) => void
  versions: () => void
  retry?: () => void
}

export function Message({
  insert,
  chat,
  line,
  model,
  replacement,
  stream,
  busy,
  selection,
  editing,
  edit,
  save,
  more,
  generated,
  illustrate,
  removeIllustration,
  background,
  swipes,
  choose,
  versions,
  retry,
}: Props) {
  const t = useT()
  const member = chat.members.find((m) => m.id === line.speakerId)
  const name =
    line.kind === 'narrator'
      ? t('旁白')
      : line.kind === 'comment'
        ? t('私密批注')
        : (line.speakerName ?? member?.data.name ?? (line.role === 'user' ? t('我') : 'NoBot'))
  const editorId = useId()
  const rendered = !editing && replacement === undefined && line.kind !== 'comment' && !line.excluded
  const shown = line.displayContent ?? line.content
  const tags = useDisplay(chat.cursor.id)
  useLayoutEffect(() => {
    if (rendered) messageRendered({ chatId: chat.cursor.id, id: line.id, role: line.role })
  }, [rendered, chat.cursor.id, line.id, line.role, shown])
  if (replacement !== undefined)
    return (
      <MessageRow
        line={line}
        name={name}
        image={member?.data.avatar}
        streamChatId={chat.cursor.id}
        content={replacement}
        stream={stream}
      />
    )
  const { data, index = -1 } = swipes ?? {}
  const list = data && index >= 0 && !editing && !selection ? data : null
  const gallery = !line.excluded && !editing && !selection ? line.illustrations : undefined
  const prev = list?.[index - 1]
  const next = list?.[index + 1]
  return (
    <MessageRow
      line={line}
      name={name}
      image={member?.data.avatar}
      images={line.images}
      createdAt={line.createdAt}
      model={model}
      content={shown}
      body={
        rendered && tags && line.role === 'assistant' ? (
          <TaggedText
            tags={tags}
            text={shown}
            source={line.content}
            recent={chat.messages}
            line={line}
            insert={insert}
            busy={busy || !!selection}
          />
        ) : undefined
      }
      editor={
        editing && (
          <Editor
            id={editorId}
            text={line.content}
            allowEmpty={line.role === 'user' && !!line.images?.length}
            busy={busy}
            close={() => edit(false)}
            save={save}
          />
        )
      }
      actions={
        selection ? (
          <label className="pick-message">
            <input
              type="checkbox"
              aria-label={`${t('选择消息')} #${line.id}`}
              checked={selection.checked}
              disabled={selection.disabled}
              onChange={selection.toggle}
            />
          </label>
        ) : editing ? (
          <div className="edit-actions">
            <IconButton icon={faCheck} label={t('保存')} type="submit" form={editorId} disabled={busy} />
            <IconButton icon={faXmark} label={t('取消')} onClick={() => edit(false)} />
          </div>
        ) : (
          <div className="reply-actions">
            {more}
            <IconButton label={t('编辑消息')} icon={faPencil} size={15} disabled={busy} onClick={() => edit(true)} />
          </div>
        )
      }
    >
      {!editing && !selection && generated}
      {gallery && (
        <div className="stack">
          <MessageImages images={[gallery.urls[gallery.index]!]} />
          <div className="row">
            {gallery.urls.length > 1 && (
              <>
                <IconButton
                  icon={faChevronLeft}
                  label={t('上一张配图')}
                  disabled={busy || !gallery.index}
                  onClick={() => illustrate(gallery.urls[gallery.index - 1]!)}
                />
                <small>
                  {gallery.index + 1} / {gallery.urls.length}
                </small>
                <IconButton
                  icon={faChevronRight}
                  label={t('下一张配图')}
                  disabled={busy || gallery.index + 1 >= gallery.urls.length}
                  onClick={() => illustrate(gallery.urls[gallery.index + 1]!)}
                />
              </>
            )}
            <button type="button" onClick={() => background(gallery.urls[gallery.index]!)}>
              {t('设为会话背景')}
            </button>
            <a href={gallery.urls[gallery.index]} download>
              {t('下载图片')}
            </a>
            {removeIllustration && (
              <IconButton
                icon={faTrashCan}
                size={14}
                label={t('移除此配图')}
                disabled={busy}
                onClick={() => removeIllustration(gallery.urls[gallery.index]!)}
              />
            )}
          </div>
        </div>
      )}
      {line.displayError && (
        <small role="alert">
          {t(line.displayError)} {t('本页显示原文。')}
        </small>
      )}
      {swipes?.error && <small role="alert">{t('无法加载备选')}</small>}
      {list && (
        <footer className="swipes">
          {(list.length > 1 || !retry) && (
            <IconButton
              className="previous"
              icon={faChevronLeft}
              size={20}
              label={t('上一版')}
              disabled={busy || !prev}
              onClick={() => prev && choose(prev.id)}
            />
          )}
          {next || !retry || swipes?.error ? (
            <IconButton
              icon={faChevronRight}
              size={20}
              label={t('下一版')}
              disabled={busy || !next}
              onClick={() => next && choose(next.id)}
            />
          ) : (
            <IconButton
              className="generate-variant"
              icon={faChevronRight}
              size={20}
              label={t('生成新备选')}
              title={t('调用模型生成新备选，可能产生费用。')}
              disabled={busy}
              onClick={retry}
            />
          )}
          <button type="button" className="swipe-counter" aria-label={t('查看备选')} disabled={busy} onClick={versions}>
            {index + 1}/{list.length}
          </button>
        </footer>
      )}
    </MessageRow>
  )
}

function TaggedText({
  tags,
  text,
  source,
  line,
  recent,
  insert,
  busy,
}: {
  tags: NonNullable<ReturnType<typeof useDisplay>>
  text: string
  source: string
  line: VisibleMessage
  recent: VisibleMessage[]
  insert: (text: string) => void
  busy: boolean
}) {
  const parts = useMemo(() => {
    const visible = tags.filter(
      (tag) =>
        tag.depth === undefined ||
        (line.kind === 'dialogue' && recent.slice(-tag.depth - 1).some((m) => m.id === line.id)),
    )
    return segments(text, source, visible)
  }, [text, source, tags, recent, line.id, line.kind])
  return parts.map(({ text: body, tag }, i) => {
    if (!tag) return <Prose key={i} text={body} />
    const options = tag.kind === 'choices' ? choices(body) : null
    if (options)
      return (
        <fieldset key={i} className="message-choices" aria-label={tag.title}>
          <strong>{tag.title}</strong>
          {options.map((option, j) => (
            <button type="button" key={j} disabled={busy} onClick={() => insert(option)}>
              {option}
            </button>
          ))}
        </fieldset>
      )
    return (
      <Fold key={i} tag={tag}>
        <Prose text={body} />
      </Fold>
    )
  })
}

const idle = liveText()
function StreamingText({ chat, fallback, stream = idle }: { chat: number; fallback: string; stream?: LiveText }) {
  const text = useSyncExternalStore(stream.subscribe, stream.read) || fallback
  const tags = useDisplay(chat)
  if (!tags || !text.includes('<')) return text
  const rules = tags.filter((t) => t.stream && t.kind === 'fold')
  return segments(text, text, rules, true).map(({ text, tag }, i) =>
    tag ? (
      <Fold key={i} tag={tag}>
        {text}
      </Fold>
    ) : (
      text
    ),
  )
}

function Fold({ tag, children }: { tag: Tag; children: ReactNode }) {
  const t = useT()
  return (
    <details className="message-fold" data-tone={tag.tone}>
      <summary>
        {tag.title}
        {tag.tone && (
          <span aria-hidden="true">
            <span>{t('展开详情')}</span>
            <span>{t('收起详情')}</span>
          </span>
        )}
      </summary>
      <div>{children}</div>
    </details>
  )
}
function choices(text: string) {
  const parts = text.split(/^[ \t]*>[ \t]*选项[ \t]*[0-9０-９零〇一二三四五六七八九十百千万亿两]+[ \t]*[:：][ \t]*/gm)
  if (parts.length < 2 || parts.length > 33 || parts.shift()!.trim()) return
  const options = parts.map((part) => part.trim())
  if (options.every(Boolean)) return options
}
