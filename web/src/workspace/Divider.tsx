import { type KeyboardEvent, type PointerEvent, useRef } from 'react'
import { useT } from '../i18n.ts'
import { clampWidth, defaults, type Layout, maxWidth, minWidth, type Side } from './layout.ts'

export function Divider({ side, layout }: { side: Side; layout: Layout }) {
  const t = useT()
  const drag = useRef<{ x: number; width: number; root: HTMLElement } | null>(null)
  const left = side === 'left'
  const initial = layout.prefs[side]
  const sign = left ? 1 : -1
  const prop = `--${side}-width`
  const resize = (event: PointerEvent<HTMLHRElement>) => {
    const start = drag.current
    if (!start) return
    const width = clampWidth(start.width + (event.clientX - start.x) * sign)
    start.root.style.setProperty(prop, `${width}px`)
    return width
  }
  const reset = () => {
    const start = drag.current
    if (!start) return
    start.root.style.setProperty(prop, `${initial}px`)
    drag.current = null
  }
  function step(event: KeyboardEvent) {
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault()
      layout.resize(side, initial + (event.key === 'ArrowRight' ? 1 : -1) * sign * (event.shiftKey ? 40 : 12))
    } else if (event.key === 'Home' || event.key === 'End') {
      event.preventDefault()
      layout.resize(side, event.key === 'Home' ? minWidth : maxWidth)
    } else if (event.key === 'Enter') layout.resize(side, defaults[side])
  }
  return (
    <hr
      className={`divider divider-${side}`}
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={t(left ? '导航栏宽度' : '信息栏宽度')}
      aria-valuemin={minWidth}
      aria-valuemax={maxWidth}
      aria-valuenow={initial}
      title={t('拖动调整宽度，双击复原')}
      onDoubleClick={() => layout.resize(side, defaults[side])}
      onKeyDown={step}
      onPointerDown={(e) => {
        if (e.button !== 0) return
        const root = e.currentTarget.closest<HTMLElement>('.workspace')
        if (!root) return
        e.currentTarget.setPointerCapture(e.pointerId)
        drag.current = { x: e.clientX, width: e.currentTarget.parentElement!.getBoundingClientRect().width, root }
      }}
      onPointerMove={resize}
      onLostPointerCapture={reset}
      onPointerUp={(e) => {
        const width = resize(e)
        if (width !== undefined) {
          drag.current = null
          layout.resize(side, width)
        }
      }}
    />
  )
}
