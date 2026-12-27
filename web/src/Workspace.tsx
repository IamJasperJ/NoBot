import {
  faAddressCard,
  faAsterisk,
  faBookAtlas,
  faClockRotateLeft,
  faCubes,
  faFaceSmile,
  faFont,
  faHashtag,
  faLock,
  faPanorama,
  faPlug,
  faPlugCircleExclamation,
  faSliders,
  faUnlock,
  faUserGear,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { available, useCatalog } from './connections/catalog.ts'
import { usePageEvents } from './frontend-events.ts'
import { IconButton } from './IconButton.tsx'
import { type Notice, Toast } from './Toast.tsx'
import { Welcome } from './Welcome.tsx'
import './workspace.css'
import { lazy, useCallback, useEffect, useState } from 'react'
import { isImageUrl } from '../../shared/images.ts'
import { AsyncSection } from './AsyncSection.tsx'
import { readDeviceSetting, storageKey } from './accounts/session.ts'
import { ApiError, type Panel, type PanelProps, type PanelSession, request } from './api.ts'
import type { Look } from './appearance.tsx'
import { useT } from './i18n.ts'
import { compact } from './macro-view.ts'
import { panelReady, usePresetPanels } from './plugins/automatic.ts'
import { selection, useRefresh } from './queries/resources.ts'
import { safeMode, useStyleSheet } from './themes/sheet.ts'

const LivePanels = lazy(() => import('./plugins/LivePanels.tsx'))
const ChatView = lazy(() => import('./chat/index.tsx'))
const DrawerContents = lazy(() => import('./DrawerContents.tsx'))
const tools = {
  gen: ['生成设置', faSliders],
  link: ['连接与模型', faPlug],
  format: ['回复格式', faFont],
  lore: ['世界书', faBookAtlas],
  prefs: ['用户设置', faUserGear],
  scene: ['聊天背景', faPanorama],
  plugins: ['插件', faCubes],
  persona: ['我的人设', faFaceSmile],
  cast: ['角色管理', faAddressCard],
} as const
const panels = {
  ...tools,
  regex: ['正则规则', faAsterisk],
  variables: ['会话变量', faHashtag],
  chats: ['历史会话', faClockRotateLeft],
} as const
const toolbar = Object.keys(tools) as (keyof typeof tools)[]

function Toolbar({
  unconfigured,
  shown,
  toggle,
}: {
  unconfigured: boolean
  shown: Panel[]
  toggle: (id: Panel) => void
}) {
  const t = useT()
  return (
    <nav className="toolbar" aria-label={t('工具栏')}>
      {toolbar.map((id) => {
        const [label, icon] = tools[id]
        const disconnected = id === 'link' && unconfigured
        const selected = shown.includes(id)
        return (
          <IconButton
            key={id}
            label={t(label)}
            size={30}
            icon={disconnected ? faPlugCircleExclamation : icon}
            className={disconnected ? 'offline' : ''}
            title={disconnected ? t('当前模型尚未配置连接') : t(label)}
            aria-controls={selected ? id : undefined}
            aria-expanded={selected}
            onClick={() => toggle(id)}
          />
        )
      })}
    </nav>
  )
}

export function Workspace({ world, app, chat, look }: Pick<PanelProps, 'world' | 'app' | 'chat'> & { look: Look }) {
  const t = useT()
  const cache = useQueryClient()
  const { value: v } = look
  const { preview, setPreview } = look
  const fullPreview = !!preview?.full
  const styleError = useStyleSheet(look.css, t) ?? look.theme.error?.message
  const [active, show] = useState<Panel | null>(null)
  const [landing, locate] = useState<{ chat: number; messageId: number; revision: number }>()
  const [pins, pin] = useState<Panel[]>([])
  const [reading, focus] = useState(false)
  const [busy, setBusy] = useState(false)
  const [manual, schedule] = useState<PanelSession[]>([])
  const automatic = usePresetPanels(safeMode ? null : chat)
  const sessions = [...manual, ...automatic]
  usePageEvents(world.world.id, chat, active, pins)
  const launchPanel: PanelProps['launchPanel'] = (id, revision, permissions) => {
    const key = performance.now()
    schedule((old) => [
      ...old.filter((p) => p.id !== id),
      { id, revision, world: world.world.id, chat: permissions.length ? chat?.cursor.id : undefined, permissions, key },
    ])
    show(null)
  }
  const wallpaperKey = `nobot.background.${world.world.id}.${chat?.cursor.id}`
  const [localBackground, setLocal] = useState<{ key: string; url?: string }>()
  const custom = localBackground?.key === wallpaperKey ? localBackground.url : readBackground()
  function readBackground() {
    if (!chat) return
    try {
      const url = readDeviceSetting(wallpaperKey)
      return url && isImageUrl(url) ? url : undefined
    } catch {
      return
    }
  }
  function background(url?: string) {
    if (!chat || (url && !isImageUrl(url))) return
    try {
      if (url) localStorage.setItem(storageKey(wallpaperKey), url)
      else localStorage.removeItem(storageKey(wallpaperKey))
      setLocal({ key: wallpaperKey, url })
      notify(t(url ? '已设置当前会话背景' : '已恢复默认背景'))
    } catch {
      notify(t('无法读写此设备的阅读设置。'), 'warning')
    }
  }
  const [toast, setToast] = useState<Notice>()
  const dismissToast = useCallback(() => setToast(undefined), [])
  const notify: PanelProps['notify'] = (message, kind = 'success') => setToast({ message, kind })
  useEffect(() => {
    if (look.error) setToast({ message: t('无法读写此设备的阅读设置。'), kind: 'warning' })
  }, [look.error, t])
  useEffect(() => {
    function collapse() {
      if (compact.matches) pin([])
    }
    function handleEscape(e: KeyboardEvent) {
      if (e.key === 'Escape' && !document.querySelector('dialog[open]')) {
        if (fullPreview) {
          setPreview(null)
          return
        }
        show(null)
        focus(false)
      }
    }
    compact.addEventListener('change', collapse)
    document.addEventListener('keydown', handleEscape)
    return () => {
      compact.removeEventListener('change', collapse)
      document.removeEventListener('keydown', handleEscape)
    }
  }, [fullPreview, setPreview])
  function open(id: Panel | null) {
    if (id) focus(false)
    show(id && pins.includes(id) ? null : id)
  }
  function close(id: Panel) {
    if (active === id) show(null)
    if (pins.includes(id)) pin(pins.filter((p) => p !== id))
  }
  function togglePin(id: Panel) {
    if (pins.includes(id)) {
      close(id)
      show(id)
    } else {
      pin([...pins, id])
      show(null)
    }
  }

  const { refresh, changes } = useRefresh()
  async function refreshChat() {
    if (!chat) return
    await refresh(['chat', 'messages', 'history'])
    // A fork changes the selected chat. An ordinary edit leaves the workspace alone.
    if (cache.getQueryData<{ chat: PanelProps['chat'] }>(['/resume'])?.chat?.cursor.id !== chat.cursor.id)
      await refresh(['app', 'world'])
  }
  function onError(error: unknown) {
    if (error instanceof ApiError) {
      if (error.status === 401) location.reload()
      if (error.status === 409) void refresh()
    }
    setToast({
      kind: 'error',
      message: error instanceof Error && error.message ? error.message : t('无法连接到 NoBot。'),
    })
  }
  async function select(id: number, chat?: number | null, hit?: { messageId: number; revision: number }) {
    await request(`/worlds/${id}/select`, 'POST', { chat })
    dismissToast()
    show(null)
    await refresh(selection)
    locate(chat && hit ? { chat, ...hit } : undefined)
  }
  const props: PanelProps = { launchPanel, app, chat, world, busy, open, select, changes, refresh, onError, notify }
  const { data: catalog } = useCatalog()
  const effectiveModel = chat?.options.model ?? app.settings.model ?? catalog?.defaultModel
  const disconnected = !!catalog && !!effectiveModel && !available(catalog, effectiveModel)
  const docked = active === 'format' ? pins.filter((id) => id !== 'gen') : pins
  const shown = active ? [...docked, active] : docked
  return (
    <div
      className="workspace"
      style={
        custom
          ? { ...look.style, backgroundImage: `linear-gradient(rgb(0 0 0 / ${v.shade}%) 0 100%), url("${custom}")` }
          : look.style
      }
      data-avatars={v.avatars}
      data-time={v.time}
      data-actions={v.actions}
      data-ids={v.ids}
      data-tokens={v.tokens}
      data-focus={reading && !!chat}
      data-panel={!!active && !fullPreview}
      onPointerDown={(e) => {
        if (!fullPreview && active && e.target instanceof Element && !e.target.closest('nav,aside,.toast,dialog'))
          show(null)
      }}
    >
      {fullPreview && (
        <button type="button" className="return-editor" onClick={() => setPreview(null)}>
          {t('返回主题编辑')}
        </button>
      )}
      <Toolbar unconfigured={disconnected} shown={shown} toggle={(id) => (shown.includes(id) ? close(id) : open(id))} />
      {shown.map((id) => {
        const [label] = panels[id]
        const pinned = pins.includes(id)
        const dock = id === 'cast' || id === 'gen'
        const lock = (
          <IconButton
            className="desktop"
            icon={pinned ? faLock : faUnlock}
            size={24}
            label={t(pinned ? '取消固定' : '固定面板')}
            onClick={() => togglePin(id)}
          />
        )
        const dismiss = <IconButton icon={faXmark} label={t('关闭面板')} onClick={() => close(id)} />
        return (
          <aside
            hidden={fullPreview && id === 'prefs'}
            key={id}
            id={id}
            className={[
              'panel',
              ['cast', 'chats', 'persona', 'plugins'].includes(id) ? 'right' : 'left',
              dock ? 'dock' : 'sheet',
            ].join(' ')}
            aria-label={t(label)}
          >
            <AsyncSection message={t('设置面板加载失败。')} loading={<small>{t('加载中…')}</small>}>
              <DrawerContents id={id} label={t(label)} look={look} props={props} lock={lock} dismiss={dismiss} />
            </AsyncSection>
          </aside>
        )
      })}
      {chat ? (
        <AsyncSection
          key={chat.cursor.id}
          message={t('聊天界面加载失败。')}
          loading={<progress className="gate" aria-label={t('加载中…')} />}
        >
          <ChatView
            {...props}
            chat={chat}
            landing={landing?.chat === chat.cursor.id ? landing : undefined}
            consumed={() => locate(undefined)}
            setBusy={setBusy}
            background={background}
            hasBackground={!!custom}
            refreshChat={refreshChat}
            preferences={v}
            catalog={catalog}
            effectiveModel={effectiveModel}
            disconnected={disconnected}
            reading={reading}
            focus={() => {
              show(null)
              focus(!reading)
            }}
          />
        </AsyncSection>
      ) : (
        <Welcome {...props} />
      )}
      {(styleError || safeMode) && (
        <div className="theme-recovery" role="alert">
          {styleError || t('安全模式下已暂停自定义 CSS。')}
          {v.themeId && (
            <button type="button" onClick={() => look.change({ themeId: null })}>
              {t('停用此设备的主题')}
            </button>
          )}
          {safeMode && <a href="/"> {t('退出安全模式')}</a>}
        </div>
      )}
      {!!sessions.length && (
        <AsyncSection
          message={t('插件面板加载失败。')}
          loading={null}
          onFailure={(message) => {
            for (const session of automatic) panelReady(session.key, message)
          }}
        >
          <LivePanels
            sessions={sessions}
            props={props}
            close={(id) => schedule((old) => old.filter((p) => p.id !== id))}
          />
        </AsyncSection>
      )}
      {toast && <Toast key={toast.message} notice={toast} dismiss={dismissToast} />}
    </div>
  )
}
