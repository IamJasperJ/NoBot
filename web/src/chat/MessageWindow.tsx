import {
  type ReactNode,
  type Ref,
  type RefObject,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import { chatPageSize } from '../../../shared/generation.ts'
import type { VisibleMessage } from '../../../src/chats/timeline.ts'

export type Reveal = (id: number) => boolean

// Stable boundaries keep the current editor and streaming reply mounted when either end grows.
const bucket = (id: number) => Math.floor((id - 1) / 16)
function blocks(lines: VisibleMessage[]) {
  const pages = new Map<number, VisibleMessage[]>()
  for (const line of lines) {
    const key = bucket(line.id)
    const page = pages.get(key)
    if (page) page.push(line)
    else pages.set(key, [line])
  }
  return pages
}

type Props = {
  lines: VisibleMessage[]
  box: RefObject<HTMLElement | null>
  reveal: Ref<Reveal>
  editing?: number
  row: (line: VisibleMessage) => ReactNode
}

export function MessageWindow({ lines, box, reveal, editing, row }: Props) {
  const pages = useMemo(() => blocks(lines), [lines])
  const [target, focus] = useState<number>()
  useImperativeHandle(
    reveal,
    () => (id) => {
      if (!pages.get(bucket(id))?.some((line) => line.id === id)) return false
      focus(id)
      return true
    },
    [pages],
  )
  useLayoutEffect(() => {
    if (!target) return
    const node = box.current?.querySelector<HTMLElement>(`article[data-id="${target}"]`)
    node?.scrollIntoView({ block: 'center' })
    node?.animate(
      [{ backgroundColor: 'color-mix(in srgb, var(--accent) 25%, transparent)' }, { backgroundColor: 'transparent' }],
      { duration: 600 },
    )
    focus(undefined)
  }, [box, target])
  const last = lines.at(-1)
  return Array.from(pages, ([key, page]) => (
    <Block
      key={key}
      pinned={
        lines.length <= chatPageSize * 2 ||
        last === page.at(-1) ||
        (editing !== undefined && key === bucket(editing)) ||
        (target !== undefined && key === bucket(target))
      }
    >
      {() => page.map(row)}
    </Block>
  ))
}

// Measure real, variable-height Markdown before parking a block. Off-screen blocks keep their
// measured space so prepending pages and loading images above the viewport preserve the passage.
function Block({ pinned, children }: { pinned: boolean; children: () => ReactNode }) {
  const ref = useRef<HTMLDivElement>(null)
  const [height, collapse] = useState<number>()
  const hidden = !pinned && height !== undefined
  const previous = useRef<number>(undefined)
  useLayoutEffect(() => {
    if (pinned) {
      collapse(undefined)
      return
    }
    const node = ref.current!
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry || !node.isConnected) return
        if (entry.isIntersecting) collapse(undefined)
        else if (!node.contains(document.activeElement) && !window.getSelection()?.containsNode(node, true)) {
          const size = node.getBoundingClientRect().height
          if (size > 0) collapse(size)
        }
      },
      { root: node.parentElement, rootMargin: '1200px 0px' },
    )
    observer.observe(node)
    return () => observer.disconnect()
  }, [pinned])
  useLayoutEffect(() => {
    if (hidden) {
      previous.current = height
      return
    }
    const node = ref.current!
    const root = node.parentElement!
    const measure = () => {
      const { height: size, top } = node.getBoundingClientRect()
      const before = previous.current
      if (!size) return
      if (before && size !== before && top + size <= root.getBoundingClientRect().top) root.scrollTop += size - before
      previous.current = size
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(node)
    return () => observer.disconnect()
  }, [hidden, height])
  return (
    <div className="message-block" ref={ref} style={hidden ? { height } : undefined}>
      {!hidden && children()}
    </div>
  )
}
