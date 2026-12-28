import { type RefObject, useLayoutEffect, useRef, useState } from 'react'

// The timeline extends behind the composer. Reserve its actual height only at the end of the scroll range.
export function observeDock(dock: HTMLDivElement) {
  const reader = dock.parentElement!
  const observer = new ResizeObserver(([entry]) => {
    if (entry) reader.style.setProperty('--dock-height', `${entry.borderBoxSize[0]!.blockSize}px`)
  })
  observer.observe(dock, { box: 'border-box' })
  return () => observer.disconnect()
}

type Anchor = { element: Element; offset: number; width: number }

// Only mounted rows participate. Locate the first visible paragraph without measuring the whole chat.
function anchorAt(node: HTMLElement): Anchor | null {
  const top = node.getBoundingClientRect().top
  function first(items: NodeListOf<Element>) {
    let lo = 0,
      hi = items.length
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (items[mid]!.getBoundingClientRect().bottom <= top + 1) lo = mid + 1
      else hi = mid
    }
    return items[lo]
  }
  const row = first(node.querySelectorAll('article'))
  if (!row) return null
  const paragraph = row.getBoundingClientRect().top < top - 1 ? first(row.querySelectorAll('.prose > *')) : undefined
  const element = paragraph ?? row
  return { element, offset: element.getBoundingClientRect().top - top, width: node.clientWidth }
}

export function useReadingPosition(box: RefObject<HTMLElement | null>, follow: boolean) {
  const [reading, setReading] = useState(false)
  const hideTimer = useRef<number>(undefined)
  const anchor = useRef<Anchor | null>(null)
  const atEnd = useRef(true)
  function remember() {
    const node = box.current!
    atEnd.current = node.scrollHeight - node.scrollTop - node.clientHeight < 48
    anchor.current = follow && atEnd.current ? null : anchorAt(node)
    if (atEnd.current) setReading(false)
  }
  function bottom() {
    const node = box.current!
    node.scrollTop = node.scrollHeight
    remember()
  }
  function preserve() {
    atEnd.current = false
    anchor.current = anchorAt(box.current!)
  }
  function track() {
    // Browsers can clamp scrollTop before ResizeObserver sees the new column width.
    if (anchor.current && anchor.current.width !== box.current?.clientWidth) return
    remember()
    clearTimeout(hideTimer.current)
    if (!atEnd.current) {
      setReading(true)
      hideTimer.current = window.setTimeout(() => setReading(false), 2500)
    }
  }
  function restore() {
    const node = box.current!
    if (!node.clientWidth || !node.clientHeight) return
    if (follow && atEnd.current) return bottom()
    const saved = anchor.current
    if (saved && node.contains(saved.element)) {
      const offset = saved.element.getBoundingClientRect().top - node.getBoundingClientRect().top
      node.scrollTop += offset - saved.offset
    }
    remember()
  }
  useLayoutEffect(() => {
    bottom()
    return () => clearTimeout(hideTimer.current)
  }, [])
  useLayoutEffect(() => {
    const node = box.current!
    const sizes = new ResizeObserver(restore)
    sizes.observe(node)
    for (const block of node.children) sizes.observe(block)
    const blocks = new MutationObserver((changes) => {
      for (const change of changes) {
        for (const old of change.removedNodes) if (old instanceof Element) sizes.unobserve(old)
        for (const added of change.addedNodes) if (added instanceof Element) sizes.observe(added)
      }
    })
    blocks.observe(node, { childList: true })
    return () => {
      sizes.disconnect()
      blocks.disconnect()
    }
  }, [box, follow])
  return { reading, bottom, preserve, track, restore }
}
