import {
  faAddressCard,
  faCubes,
  faEllipsis,
  faFaceSmile,
  faPlugCircleExclamation,
} from '@fortawesome/free-solid-svg-icons'
import { useEffect, useState } from 'react'
import type { Panel, PanelProps } from '../api.ts'
import { type Glyph, Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { line as glyph } from '../icons.ts'
import { usePopup } from '../usePopup.ts'
import { type Layout, leftViews, names, rightViews, type Side } from './layout.ts'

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
  gen: glyph.sliders,
  link: glyph.plug,
  format: glyph.type,
  lore: glyph.book,
  scene: glyph.photo,
  plugins: faCubes,
  persona: faFaceSmile,
  cast: faAddressCard,
  prefs: glyph.settings,
} satisfies Partial<Record<Panel, Glyph>>

function Toggle({ side, layout }: { side: Side; layout: Layout }) {
  const t = useT()
  const left = side === 'left'
  const expanded = !!(left ? layout.leftView : layout.rightView)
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
  const { leftView, rightView, sheet, mode, toggle, wide } = layout
  const mobile = mode === 'mobile'
  const menu = usePopup('vertical')
  const [revealed, reveal] = useState(true)
  const transient = layout.floatingBar && !menu.expanded
  const tucked = transient && !revealed
  useEffect(() => {
    if (!transient) {
      reveal(true)
      return
    }
    if (!revealed) return
    const timer = window.setTimeout(() => reveal(false), 2500)
    return () => clearTimeout(timer)
  }, [transient, revealed])
  const more: (keyof typeof tools)[] = ['format', 'scene']
  if (!leftView) more.push('persona', 'cast')
  if (!rightView) more.push('lore', 'plugins')
  function tabs(side: Side) {
    const left = side === 'left'
    const active = left ? leftView : rightView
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
            icon={wide === side ? glyph.collapse : glyph.expand}
            size={12}
            label={t(wide === side ? '还原侧栏' : '展开到工作区')}
            onClick={() => layout.zoom(side)}
          />
        )}
      </fieldset>
    )
  }
  function tool(view: keyof typeof tools) {
    const selected = view === sheet || view === leftView || view === rightView
    const offline = view === 'link' && disconnected
    return (
      <IconButton
        key={view}
        label={t(names[view])}
        title={offline ? t('当前模型尚未配置连接') : t(names[view])}
        icon={offline ? faPlugCircleExclamation : tools[view]}
        className={offline ? 'offline' : ''}
        size={18}
        aria-expanded={selected}
        onClick={() => toggle(view)}
      />
    )
  }
  return (
    <nav className="toolbar" aria-label={t('工具栏')} data-tucked={tucked}>
      {tucked && (
        <button
          type="button"
          className="toolbar-edge"
          tabIndex={-1}
          aria-label={t('显示顶部工具栏')}
          onPointerEnter={(event) => {
            if (event.pointerType === 'mouse') reveal(true)
          }}
          onClick={() => reveal(true)}
        />
      )}
      <div className="work-bar">
        <div className="brand">
          {mode !== 'mobile' && (
            <>
              <img src="/favicon.svg" width="23" height="23" alt="" />
              <b>NoBot</b>
            </>
          )}
          <Toggle side="left" layout={layout} />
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
              {!mobile && (
                <span className="path-divider" aria-hidden="true">
                  /
                </span>
              )}
              <strong>{chat.options.title}</strong>
            </>
          )}
        </button>
        <div className="bar-tools">
          {!leftView && tool('gen')}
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
