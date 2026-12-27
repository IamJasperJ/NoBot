import {
  faAddressCard,
  faBookAtlas,
  faChevronRight,
  faCompress,
  faCubes,
  faEllipsis,
  faExpand,
  faFaceSmile,
  faFont,
  faGear,
  faPanorama,
  faPlug,
  faPlugCircleExclamation,
  faSliders,
} from '@fortawesome/free-solid-svg-icons'
import { type KeyboardEvent, type PointerEvent, useRef } from 'react'
import type { Panel, PanelProps } from '../api.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { usePopup } from '../usePopup.ts'
import { defaults, type Layout, leftViews, maxWidth, minWidth, rightViews, type Side, type View } from './layout.ts'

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
const short = {
  worlds: '世界',
  cast: '角色',
  persona: '人设',
  gen: '生成',
  track: '追踪',
  variables: '变量',
  lore: '世界书',
  plugins: '插件',
}
const tools = {
  gen: faSliders,
  link: faPlug,
  format: faFont,
  lore: faBookAtlas,
  scene: faPanorama,
  plugins: faCubes,
  persona: faFaceSmile,
  cast: faAddressCard,
  prefs: faGear,
} satisfies Partial<Record<Panel, typeof faGear>>

function Toggle({ side, layout }: { side: Side; layout: Layout }) {
  const t = useT()
  const left = side === 'left'
  const expanded = !!(left ? layout.first : layout.second)
  const label = t(left ? (expanded ? '收起导航栏' : '展开导航栏') : expanded ? '收起信息栏' : '展开信息栏')
  return (
    <button
      type="button"
      className="icon rail-trigger"
      aria-expanded={expanded}
      aria-label={label}
      title={label}
      onClick={() => layout.toggleSide(side)}
    >
      <svg
        width="19"
        height="19"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth="1.65"
        aria-hidden="true"
      >
        <rect x="2.75" y="4" width="18.5" height="16" rx="3" />
        <path d={left ? 'M9 4v16' : 'M15 4v16'} />
        {expanded && (
          <rect
            x={left ? 4 : 16}
            y="5.2"
            width="4"
            height="13.6"
            rx="1.4"
            fill="currentColor"
            stroke="none"
            opacity=".36"
          />
        )}
      </svg>
    </button>
  )
}

export function Toolbar({
  layout,
  chat,
  world,
  disconnected,
}: Pick<PanelProps, 'chat' | 'world'> & { layout: Layout; disconnected: boolean }) {
  const t = useT()
  const { first, second, sheet, mode, toggle, wide } = layout
  const mobile = mode === 'mobile'
  const menu = usePopup('vertical')
  const more: (keyof typeof tools)[] = ['format', 'scene']
  if (!first) more.push('persona', 'cast')
  if (!second) more.push('lore', 'plugins')
  function tabs(side: Side) {
    const left = side === 'left'
    const active = left ? first : second
    if (!active) return null
    return (
      <fieldset className={`view-switch ${side}-switch`} aria-label={t(left ? '导航视图' : '信息视图')}>
        {(left ? leftViews : rightViews).map((view) => (
          <button
            type="button"
            key={view}
            className="view-tab"
            aria-label={t(view === 'variables' ? '变量' : names[view])}
            aria-pressed={active === view}
            aria-expanded={active === view}
            title={t(names[view])}
            onClick={() => toggle(view)}
          >
            {t(short[view])}
          </button>
        ))}
        {!mobile && active !== 'worlds' && active !== 'track' && (
          <IconButton
            icon={wide === side ? faCompress : faExpand}
            size={12}
            label={t(wide === side ? '还原侧栏' : '展开到工作区')}
            onClick={() => layout.zoom(side)}
          />
        )}
      </fieldset>
    )
  }
  function tool(view: keyof typeof tools) {
    const selected = view === sheet || view === first || view === second
    const offline = view === 'link' && disconnected
    return (
      <IconButton
        key={view}
        label={t(names[view])}
        title={offline ? t('当前模型尚未配置连接') : t(names[view])}
        icon={offline ? faPlugCircleExclamation : tools[view]}
        className={offline ? 'offline' : ''}
        size={16}
        aria-expanded={selected}
        onClick={() => toggle(view)}
      />
    )
  }
  return (
    <nav className="toolbar" aria-label={t('工具栏')}>
      <div className="work-bar">
        <div className="brand">
          <Toggle side="left" layout={layout} />
          {mode !== 'mobile' && (
            <>
              <img src="/favicon.svg" width="22" height="22" alt="" />
              <b>NoBot</b>
            </>
          )}
        </div>
        <button
          type="button"
          className="breadcrumb"
          title={t('管理会话')}
          aria-label={t('管理会话')}
          onClick={() => toggle('chats')}
        >
          {(!mobile || !chat) && <span>{world.world.name}</span>}
          {chat && (
            <>
              {!mobile && <Icon icon={faChevronRight} size={10} />}
              <strong>{chat.options.title}</strong>
            </>
          )}
        </button>
        <div className="bar-tools">
          {!first && tool('gen')}
          {tool('link')}
          {!mobile && more.map(tool)}
          {tool('prefs')}
          {mobile && (
            <div className="extra-tools" ref={menu.root}>
              <IconButton
                ref={menu.trigger}
                label={t('更多工具')}
                icon={faEllipsis}
                size={18}
                aria-expanded={menu.expanded}
                onClick={() => menu.expand(!menu.expanded)}
              />
              {menu.expanded && (
                <ul>
                  {more.map((view) => (
                    <li key={view}>
                      <button
                        type="button"
                        onClick={() => {
                          menu.expand(false)
                          toggle(view)
                        }}
                      >
                        <Icon icon={tools[view]} size={14} />
                        {t(names[view])}
                      </button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
        <Toggle side="right" layout={layout} />
      </div>
      {tabs('left')}
      {tabs('right')}
    </nav>
  )
}

export function Divider({ side, layout }: { side: Side; layout: Layout }) {
  const t = useT()
  const drag = useRef<{ x: number; width: number; root: HTMLElement } | null>(null)
  const left = side === 'left'
  const initial = layout.prefs[side]
  const sign = left ? 1 : -1
  const prop = left ? '--left-width' : '--right-width'
  const resize = (event: PointerEvent<HTMLHRElement>) => {
    const start = drag.current
    if (!start) return
    const width = Math.round(Math.max(minWidth, Math.min(maxWidth, start.width + (event.clientX - start.x) * sign)))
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
      onPointerCancel={reset}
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
