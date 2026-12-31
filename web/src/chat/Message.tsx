import {
  faBookmark,
  faCheck,
  faChevronLeft,
  faChevronRight,
  faGhost,
  faTrashCan,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useContext, useId, useLayoutEffect, useRef } from 'react'
import { ruleSources } from '../../../shared/regex.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'
import type { Chat } from '../api.ts'
import { editorEvents, editorSubmit, messageRendered } from '../frontend-events.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { Language, useT } from '../i18n.ts'
import { line as glyph } from '../icons.ts'
import type { Tag } from '../plugins/filters.ts'
import { Face } from '../workspace/face.tsx'
import { MessageImages } from './Images.tsx'
import { Prose, StreamingText, TaggedText } from './Prose.tsx'
import { type SwipeTarget, useSwipes } from './replies.ts'
import type { LiveText } from './stream.ts'

const time = {
  zh: new Intl.DateTimeFormat('zh-CN', { dateStyle: 'long', timeStyle: 'short' }),
  en: new Intl.DateTimeFormat('en', { dateStyle: 'long', timeStyle: 'short' }),
}
const sameDayTime = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
type RowProps = {
  name: string
  image?: string | null
  images?: string[]
  createdAt?: number
  content: string
  body?: ReactNode
  line?: VisibleMessage
  model?: string
  streaming?: { chat: Chat; speaker?: string | null }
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
  streaming,
  stream,
  outgoing,
  actions,
  editor,
  children,
}: RowProps) {
  const language = useContext(Language)
  const date = createdAt !== undefined ? new Date(createdAt) : null
  const stamp = date && time[language].format(date)
  const reasoning = line?.reasoning?.display ?? line?.reasoning?.text
  const t = useT()
  return (
    <article
      data-id={line?.id}
      data-author={line?.role ?? (outgoing ? 'user' : 'assistant')}
      data-kind={line?.kind ?? 'dialogue'}
      data-excluded={line?.excluded}
      className={streaming ? 'stream' : undefined}
    >
      <div className="message-meta">
        <Face className="avatar" name={name} image={image} />
        {line && <small className="message-id">#{line.id}</small>}
        {!streaming && line?.info && (
          <small className="message-usage" title={`${t('输入')} ${line.info.input} · ${t('输出')} ${line.info.output}`}>
            {line.info.output}t
          </small>
        )}
      </div>
      <div className="message-body">
        <header>
          <div className="byline">
            <strong>{name}</strong>
            {!streaming && line?.starred && (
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
        {!editor && reasoning && (
          <details className="public-reasoning">
            <summary>{t('公开推理片段')}</summary>
            <div>{reasoning}</div>
          </details>
        )}
        {editor || (
          <div className="prose">
            {streaming ? (
              <StreamingText {...streaming} fallback={content} stream={stream} />
            ) : (
              (body ?? <Prose text={content} />)
            )}
          </div>
        )}
        {!streaming && !editor && line?.info?.truncated && (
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
  reasoning,
  allowEmpty,
  save,
  close,
  busy,
}: {
  id: string
  text: string
  reasoning?: string
  allowEmpty: boolean
  save: (value: string, reasoning?: string) => void
  close: () => void
  busy: boolean
}) {
  const t = useT()
  const editor = useRef<HTMLTextAreaElement>(null)
  const note = useRef<HTMLTextAreaElement>(null)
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
          save(editor.current!.value, note.current?.value)
        }
      }}
    >
      {reasoning !== undefined && (
        <details className="public-reasoning">
          <summary>{t('公开推理片段')}</summary>
          <textarea ref={note} aria-label={t('公开推理片段')} defaultValue={reasoning} maxLength={80000} rows={3} />
        </details>
      )}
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
  tags?: Tag[]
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
  save: (text: string, reasoning?: string) => void
  generated?: ReactNode
  more: ReactNode
  illustrate: (url: string) => void
  removeIllustration?: (url: string) => void
  background: (url: string) => void
  swipes?: Swipes
  earlierGreeting: boolean
  choose: (target: SwipeTarget) => void
  versions: () => void
  retry?: () => void
}

export function Message({
  insert,
  tags,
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
  earlierGreeting,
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
  useLayoutEffect(() => {
    if (rendered) messageRendered({ chatId: chat.cursor.id, id: line.id, role: line.role })
  }, [rendered, chat.cursor.id, line.id, line.role, shown])
  if (replacement !== undefined)
    return (
      <MessageRow
        line={line}
        name={name}
        image={member?.data.avatar}
        streaming={{ chat, speaker: line.speakerId }}
        content={replacement}
        stream={stream}
      />
    )
  const gallery = !line.excluded && !editing && !selection ? line.illustrations : undefined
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
        rendered && line.role === 'assistant' ? (
          <TaggedText tags={tags} line={line} insert={insert} busy={busy || !!selection} />
        ) : undefined
      }
      editor={
        editing && (
          <Editor
            id={editorId}
            text={line.content}
            reasoning={line.role === 'assistant' && !line.excluded ? (line.reasoning?.text ?? '') : undefined}
            allowEmpty={line.role === 'user' && (!!line.images?.length || !!line.files?.some((f) => !f.excluded))}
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
            <IconButton label={t('编辑消息')} icon={glyph.write} size={15} disabled={busy} onClick={() => edit(true)} />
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
          {t(line.displayError)} {t('此条消息显示原文。')}
          {line.displayRule?.name && ` ${t(ruleSources[line.displayRule.origin])} · ${line.displayRule.name}`}
        </small>
      )}
      {!editing &&
        !selection &&
        (swipes ? (
          <SwipeControls swipes={swipes} choose={choose} versions={versions} retry={retry} busy={busy} />
        ) : (
          earlierGreeting && <EarlierGreeting chat={chat} line={line} choose={choose} busy={busy} />
        ))}
    </MessageRow>
  )
}

function EarlierGreeting({ chat, line, choose, busy }: Pick<Props, 'chat' | 'line' | 'choose' | 'busy'>) {
  const swipes = useSwipes(chat, false, line)
  return <SwipeControls swipes={swipes} choose={choose} busy={busy} />
}

function SwipeControls({
  swipes,
  choose,
  busy,
  versions,
  retry,
}: Pick<Props, 'choose' | 'busy' | 'retry'> & { swipes: Swipes; versions?: () => void }) {
  const t = useT()
  const { items: list, index, error, greeting } = swipes
  const prev = list[index - 1]
  const next = list[index + 1]
  return (
    <>
      {error && <small role="alert">{t('无法加载备选')}</small>}
      {index >= 0 && (list.length > 1 || retry) && (
        <footer className="swipes">
          {list.length > 1 && (
            <div className="variant-pages">
              <IconButton
                icon={faChevronLeft}
                size={13}
                label={t(greeting ? '上一条开场白' : '上一版')}
                disabled={busy || !prev}
                onClick={() => prev && choose(prev)}
              />
              {greeting ? (
                <span className="swipe-counter" aria-live="polite">
                  {index + 1} / {list.length}
                </span>
              ) : (
                <button
                  type="button"
                  className="swipe-counter"
                  aria-label={t('查看备选')}
                  disabled={busy}
                  onClick={versions}
                >
                  {index + 1} / {list.length}
                </button>
              )}
              <IconButton
                icon={faChevronRight}
                size={13}
                label={t(greeting ? '下一条开场白' : '下一版')}
                disabled={busy || !next}
                onClick={() => next && choose(next)}
              />
            </div>
          )}
          {!next && retry && !error && (
            <button
              type="button"
              className="generate-variant"
              title={t('调用模型生成新备选，可能产生费用。')}
              disabled={busy}
              onClick={retry}
            >
              <Icon icon={glyph.plus} size={15} />
              {t('生成新备选')}
            </button>
          )}
        </footer>
      )}
    </>
  )
}
