import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { z } from 'zod'
import type { Panel } from '../api.ts'
import { compact } from '../macro-view.ts'
import { useDeviceOptions } from './device.ts'

export const leftViews = ['worlds', 'cast', 'persona', 'gen'] as const
export const rightViews = ['track', 'variables', 'lore', 'plugins'] as const
export type Left = (typeof leftViews)[number]
export type Right = (typeof rightViews)[number]
export type Side = 'left' | 'right'
export type View = Panel | 'worlds' | 'track'
export const names: Record<View, string> = {
  worlds: '世界列表',
  cast: '角色管理',
  persona: '我的人设',
  gen: '生成设置',
  track: '信息追踪',
  variables: '会话变量',
  lore: '世界书',
  plugins: '插件',
  format: '回复格式',
  link: '连接与模型',
  scene: '聊天背景',
  prefs: '用户设置',
  chats: '历史会话',
  world: '世界设置',
  atlas: '世界地图',
  importChat: '导入会话',
  regex: '正则规则',
}

type Sheet = Exclude<Panel, Left | Right>
type Mode = 'wide' | 'split' | 'mobile'
const narrow = matchMedia('(max-width: 1039px)')
const getMode = (): Mode => (compact.matches ? 'mobile' : narrow.matches ? 'split' : 'wide')
function listen(fn: () => void) {
  for (const query of [compact, narrow]) query.addEventListener('change', fn)
  return () => {
    for (const query of [compact, narrow]) query.removeEventListener('change', fn)
  }
}

export const minWidth = 244
export const maxWidth = 480
export const clampWidth = (pixels: number) => Math.round(Math.min(maxWidth, Math.max(minWidth, pixels)))
const width = z.number().int().min(minWidth).max(maxWidth)
export const defaults = { left: 268, right: 284 }
const preference = z.object({
  left: width.default(defaults.left),
  right: width.default(defaults.right),
  showLeft: z.boolean().default(true),
  showRight: z.boolean().default(true),
  pin: z.enum(['cast', 'gen']).nullable().default(null),
})
function isLeft(id: View): id is Left {
  return leftViews.some((view) => view === id)
}
function isRight(id: View): id is Right {
  return rightViews.some((view) => view === id)
}

// The navigation and inspector are independent on desktop. A compact screen shows one
// requested pane at a time without changing the user's desktop arrangement.
export function useLayout(hasChat: boolean, fullPreview: boolean) {
  const mode = useSyncExternalStore(listen, getMode)
  const { value: prefs, error, save: update } = useDeviceOptions('nobot.workspace', preference)
  const [left, chooseLeft] = useState<Left>(prefs.pin ?? 'worlds')
  const [right, chooseRight] = useState<Right>('track')
  const [single, chooseSingle] = useState<Side | null>(mode === 'split' && prefs.showLeft ? 'left' : null)
  const [wide, widen] = useState<Side | null>(null)
  const [sheet, show] = useState<Sheet | null>(null)
  const [reading, focus] = useState(false)
  const [recent, remember] = useState<Side>('left')
  const previous = useRef(mode)
  useEffect(() => {
    if (previous.current === mode) return
    previous.current = mode
    widen(null)
    chooseSingle(mode === 'split' && prefs.showLeft ? 'left' : null)
  }, [mode, prefs.showLeft])
  const visible = (side: Side) =>
    mode === 'wide' ? (side === 'left' ? prefs.showLeft : prefs.showRight) : side === single
  const leftView = visible('left') ? (sheet === 'format' && left === 'gen' ? 'worlds' : left) : null
  const rightView = visible('right') ? right : null
  const editorLeft = leftView === 'worlds' ? null : leftView
  const editorRight = rightView === 'track' ? null : rightView
  const active = sheet ?? (recent === 'left' ? (editorLeft ?? editorRight) : (editorRight ?? editorLeft))
  const immersive = reading && hasChat
  const floatingBar = hasChat && !immersive && !leftView && !rightView && !sheet
  const mobileOverlay = mode === 'mobile' && !!(leftView || rightView || (sheet && !fullPreview))
  const chatHidden = !!wide || mobileOverlay
  const panelOpen = !fullPreview && (!!sheet || !!editorRight || mobileOverlay)

  function setSide(side: Side, shown: boolean) {
    show(null)
    widen(null)
    focus(false)
    if (shown) remember(side)
    if (mode !== 'wide') chooseSingle(shown ? side : null)
    else if (shown !== visible(side)) update(side === 'left' ? { showLeft: shown } : { showRight: shown })
  }
  function close(view: View) {
    widen(null)
    if (isLeft(view)) chooseLeft('worlds')
    else if (isRight(view)) chooseRight('track')
    else show(null)
    if (mode === 'mobile') chooseSingle(null)
  }
  function returnToChat() {
    widen(null)
    show(null)
    if (mode === 'mobile') chooseSingle(null)
  }
  function open(view: View | null) {
    if (!view) {
      if (active) close(active)
      else returnToChat()
      return
    }
    if (isLeft(view)) {
      chooseLeft(view)
      setSide('left', true)
    } else if (isRight(view)) {
      chooseRight(view)
      setSide('right', true)
    } else {
      if (mode === 'mobile') chooseSingle(null)
      focus(false)
      widen(null)
      show(view)
    }
  }
  function toggle(view: View) {
    if (view === sheet) close(view)
    else if (!sheet && (view === leftView || view === rightView) && view !== 'worlds' && view !== 'track') close(view)
    else open(view)
  }
  function dismiss() {
    if (reading) focus(false)
    else if (wide) widen(null)
    else if (sheet) show(null)
    else if (mode === 'mobile') chooseSingle(null)
    else if (active && active !== prefs.pin) close(active)
  }
  return {
    mode,
    leftView,
    rightView,
    active,
    reading: immersive,
    floatingBar,
    chatHidden,
    panelOpen,
    sheet,
    prefs,
    error,
    open,
    close,
    toggle,
    returnToChat,
    dismiss,
    wide,
    zoom: (side: Side) => {
      show(null)
      widen(wide === side ? null : side)
    },
    toggleSide: (side: Side) => setSide(side, !visible(side)),
    toggleReading: () => {
      returnToChat()
      focus(!reading)
    },
    pin: (id: 'gen' | 'cast') => update({ pin: prefs.pin === id ? null : id }),
    resize: (side: Side, pixels: number) => update({ [side]: clampWidth(pixels) }),
  }
}
export type Layout = ReturnType<typeof useLayout>
