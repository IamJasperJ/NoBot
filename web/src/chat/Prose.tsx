import { Children, isValidElement, lazy, memo, type ReactNode, useMemo, useState, useSyncExternalStore } from 'react'
import Markdown, { type Components } from 'react-markdown'
import { messageDocuments } from '../../../shared/message-markup.ts'
import { AsyncSection } from '../AsyncSection.tsx'
import type { Chat } from '../api.ts'
import { useT } from '../i18n.ts'
import { type Tag, useDisplay } from '../plugins/filters.ts'
import { segments, streamingSegments } from '../plugins/markup.ts'
import { safeMode } from '../themes/sheet.ts'
import { MarkdownImage } from './Images.tsx'
import { MessageFrame } from './MessageFrame.tsx'
import { type LiveText, liveText } from './stream.ts'

const RichText = lazy(() => import('./RichText.tsx'))
const markdown: Components = {
  p: ({ children, style }) => {
    // A Markdown hard break emits both <br> and a newline. Pre-wrapped paragraphs need only one.
    let afterBreak = false
    return (
      <p style={style}>
        {Children.map(children, (child) => {
          if (typeof child !== 'string') {
            afterBreak = isValidElement(child) && child.type === 'br'
            return child
          }
          const text = afterBreak ? child.replace(/^\r?\n/, '') : child
          afterBreak = false
          return text.split(/(「[^「」\n]+」|“[^“”\n]+”|"[^"\n]+")/g).map((part, i) =>
            i % 2 ? (
              <span className="spoken" key={i}>
                {part}
              </span>
            ) : (
              part
            ),
          )
        })}
      </p>
    )
  },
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
export const Prose = memo(({ text }: { text: string }) => {
  const t = useT()
  if (!/<[a-z][^<>]*>/i.test(text))
    return (
      <Markdown components={markdown} skipHtml>
        {text}
      </Markdown>
    )
  return (
    <AsyncSection loading={t('正在加载富文本…')} message={t('无法显示富文本。')}>
      <RichText text={text} components={markdown} />
    </AsyncSection>
  )
})

// Share one subscription per timeline. Depth-limited rules only cover the end of the current branch.
export function useMessageTags(chat: Chat) {
  const tags = useDisplay(chat.cursor.id)
  const recent = chat.messages
  return useMemo(() => {
    if (!tags?.some((tag) => tag.depth !== undefined)) return () => tags
    const unrestricted = tags.filter((tag) => tag.depth === undefined)
    const lastDepth = tags.reduce((max, tag) => Math.max(max, tag.depth ?? 0), 0)
    const byId = new Map<number, Tag[]>()
    for (let depth = 0; depth <= lastDepth && depth < recent.length; depth++) {
      const line = recent[recent.length - 1 - depth]!
      if (line.kind === 'dialogue')
        byId.set(
          line.id,
          tags.filter((tag) => tag.depth === undefined || tag.depth >= depth),
        )
    }
    return (id: number) => byId.get(id) ?? unrestricted
  }, [tags, recent])
}

export function TaggedText({
  chat,
  tags,
  line,
  insert,
  busy,
}: {
  chat: Chat
  tags?: Tag[]
  line: Chat['messages'][number]
  insert: (text: string) => void
  busy: boolean
}) {
  const { content, displayContent, metadataDisplay } = line
  const parts = useMemo(() => {
    const text = displayContent ?? content
    // Metadata supplies presentation text only. Do not execute documents or restore
    // tagged sections from the underlying model transcript into this view.
    if (metadataDisplay) return [{ text, tag: undefined, interactive: false }]
    const fragments = tags?.length ? segments(text, content, tags) : [{ text, tag: undefined }]
    return fragments.flatMap(({ text, tag }) => {
      const docs = safeMode || tag ? [{ text, interactive: false }] : messageDocuments(text)
      return docs.map((doc) => ({ ...doc, tag }))
    })
  }, [displayContent, content, tags, metadataDisplay])
  return parts.map(({ text: body, tag, interactive }, i) => {
    if (interactive)
      return (
        <MessageFrame
          key={`${i}/${body}`}
          identity={`${chat.cursor.worldId}/${chat.cursor.id}/${line.id}/${i}`}
          html={body}
          insert={insert}
          busy={busy}
        />
      )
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

// A draft is plain text. Keep completed lines in stable text nodes so an append
// only mutates the tail and leaves selections in earlier passages intact.
// The saved message still goes through one Markdown parser, including code fences.
function draftText(text: string) {
  const parts: string[] = []
  let start = 0
  for (let end = text.indexOf('\n', 2048); end >= 0; end = text.indexOf('\n', start + 2048)) {
    parts.push(text.slice(start, end + 1))
    start = end + 1
  }
  if (start < text.length) parts.push(text.slice(start))
  return parts
}

const idle = liveText()
export function StreamingText({
  chat,
  speaker,
  fallback,
  stream = idle,
}: {
  chat: Chat
  speaker?: string | null
  fallback: string
  stream?: LiveText
}) {
  const text = useSyncExternalStore(stream.subscribe, stream.read) || fallback
  const tags = useDisplay(chat.cursor.id)
  const rules = useMemo(() => {
    const active = chat.streamSections?.filter((s) => !s.speakerId || s.speakerId === speaker) ?? []
    return [...(tags?.filter((t) => t.stream && t.kind !== 'choices') ?? []), ...active]
  }, [tags, chat.streamSections, speaker])
  if (!rules.length || !text.includes('<')) return draftText(text)
  return streamingSegments(text, rules).map(({ text, tag }, i) =>
    tag ? (
      <Fold key={i} tag={tag}>
        {draftText(text)}
      </Fold>
    ) : (
      draftText(text)
    ),
  )
}

function Fold({ tag, children }: { tag: Tag; children: ReactNode }) {
  const t = useT()
  // Only declarative folds are lazy. Keep the subtree mounted after first use.
  const [loaded, setLoaded] = useState(false)
  return (
    <details
      className="message-fold"
      data-tone={tag.tone}
      onToggle={(event) => {
        if (event.currentTarget.open) setLoaded(true)
      }}
    >
      <summary>
        {tag.title}
        {tag.tone && (
          <span aria-hidden="true">
            <span>{t('展开详情')}</span>
            <span>{t('收起详情')}</span>
          </span>
        )}
      </summary>
      {loaded && <div>{children}</div>}
    </details>
  )
}
function choices(text: string) {
  const parts = text.split(/^[ \t]*>[ \t]*选项[ \t]*[0-9０-９零〇一二三四五六七八九十百千万亿两]+[ \t]*[:：][ \t]*/gm)
  if (parts.length < 2 || parts.length > 33 || parts.shift()!.trim()) return
  const options = parts.map((part) => part.trim())
  if (options.every(Boolean)) return options
}
