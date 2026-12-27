import { faLock, faUnlock, faXmark } from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { type CSSProperties, useEffectEvent } from 'react'
import { available, useCatalog } from './connections/catalog.ts'
import { usePageEvents } from './frontend-events.ts'
import { IconButton } from './IconButton.tsx'
import { type Notice, Toast } from './Toast.tsx'
import { Welcome } from './Welcome.tsx'
import { useLayout, type View } from './workspace/layout.ts'
import { Divider, names, Toolbar } from './workspace/Toolbar.tsx'
import { Tracker } from './workspace/Tracker.tsx'
import { useWorldTree, Worlds } from './workspace/Worlds.tsx'
import './workspace.css'
import { lazy, useCallback, useEffect, useState } from 'react'
import { isImageUrl } from '../../shared/images.ts'
import { AsyncSection } from './AsyncSection.tsx'
import { readDeviceSetting, storageKey } from './accounts/session.ts'
import { ApiError, type Panel, type PanelProps, type PanelSession, request } from './api.ts'
import type { Look } from './appearance.tsx'
import { useT } from './i18n.ts'
import { panelReady, usePresetPanels } from './plugins/automatic.ts'
import { useRefresh } from './queries/resources.ts'
import { loadDestination } from './queries/resume.ts'
import { safeMode, useStyleSheet } from './themes/sheet.ts'

const LivePanels = lazy(() => import('./plugins/LivePanels.tsx'))
const ChatView = lazy(() => import('./chat/index.tsx'))
const DrawerContents = lazy(() => import('./DrawerContents.tsx'))
export function Workspace({ world, app, chat, look }: Pick<PanelProps, 'world' | 'app' | 'chat'> & { look: Look }) {
  const t = useT()
  const cache = useQueryClient()
  const { value: v } = look
  const { preview, setPreview } = look
  const fullPreview = !!preview?.full
  const styleError = useStyleSheet(look.css, t) ?? look.theme.error?.message
  const layout = useLayout()
  const tree = useWorldTree(world.world.id)
  const { open, reading, sheet, first, second, mode, prefs } = layout
  const immersive = reading && !!chat
  const chatHidden = !!(layout.wide || (mode === 'mobile' && (first || second || (sheet && !fullPreview))))
  const [selecting, transition] = useState(false)
  const [landing, locate] = useState<{ chat: number; messageId: number; revision: number }>()
  const [busy, setBusy] = useState(false)
  const [manual, schedule] = useState<PanelSession[]>([])
  const automatic = usePresetPanels(safeMode ? null : chat)
  const sessions = [...manual, ...automatic]
  usePageEvents(world.world.id, chat, layout.active, prefs.pin ? [prefs.pin] : [])
  const launchPanel: PanelProps['launchPanel'] = (id, revision, permissions) => {
    const key = performance.now()
    schedule((old) => [
      ...old.filter((p) => p.id !== id),
      { id, revision, world: world.world.id, chat: permissions.length ? chat?.cursor.id : undefined, permissions, key },
    ])
    layout.open(null)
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
    if (look.error || layout.error) setToast({ message: t('无法读写此设备的阅读设置。'), kind: 'warning' })
  }, [look.error, layout.error, t])
  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || document.querySelector('dialog[open]'))
      return
    if (fullPreview) setPreview(null)
    else layout.dismiss()
  })
  useEffect(() => {
    document.addEventListener('keydown', handleEscape)
    return () => document.removeEventListener('keydown', handleEscape)
  }, [])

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
    if (selecting || busy) return
    transition(true)
    try {
      await request(`/worlds/${id}/select`, 'POST', { chat })
      dismissToast()
      if (id !== world.world.id) await loadDestination(cache, id)
      await refresh(id === world.world.id ? ['app', 'world', 'chat'] : ['app', 'chat'])
      layout.returnToChat()
      locate(chat && hit ? { chat, ...hit } : undefined)
    } finally {
      transition(false)
    }
  }
  const props: PanelProps = {
    launchPanel,
    app,
    chat,
    world,
    busy: busy || selecting,
    open,
    select,
    changes,
    refresh,
    onError,
    notify,
  }
  const { data: catalog } = useCatalog()
  const effectiveModel = chat?.options.model ?? app.settings.model ?? catalog?.defaultModel
  const disconnected = !!catalog && !!effectiveModel && !available(catalog, effectiveModel)
  const style = {
    ...look.style,
    '--left-width': `${prefs.left}px`,
    '--right-width': `${prefs.right}px`,
    ...(custom && { backgroundImage: `linear-gradient(rgb(0 0 0 / ${v.shade}%) 0 100%), url("${custom}")` }),
  } as CSSProperties
  function panel(id: Panel, side?: 'left' | 'right') {
    const label = t(names[id])
    const pinned = id === prefs.pin
    const lock =
      id === 'gen' || id === 'cast' ? (
        <IconButton
          className="desktop"
          icon={pinned ? faLock : faUnlock}
          size={14}
          label={t(pinned ? '取消固定' : '固定面板')}
          title={t('设为启动时的导航视图')}
          aria-pressed={pinned}
          onClick={() => layout.pin(id)}
        />
      ) : null
    const dismiss = <IconButton icon={faXmark} label={t('关闭面板')} onClick={() => layout.close(id)} />
    const place = side ?? (id === 'chats' ? 'right' : 'left')
    return (
      <aside
        id={id}
        key={id}
        hidden={fullPreview && id === 'prefs'}
        aria-label={label}
        className={`panel ${side ? 'dock' : 'sheet'} ${place}`}
      >
        <AsyncSection message={t('设置面板加载失败。')} loading={<small>{t('加载中…')}</small>}>
          <DrawerContents id={id} label={label} look={look} props={props} lock={lock} dismiss={dismiss} />
        </AsyncSection>
      </aside>
    )
  }
  function rail(side: 'left' | 'right', view: View | null) {
    if (!view) return null
    return (
      <div className={`rail rail-${side}`}>
        {view === 'worlds' ? (
          <Worlds key={world.world.id} {...props} tree={tree} />
        ) : view === 'track' ? (
          <Tracker {...props} />
        ) : (
          panel(view, side)
        )}
        {mode !== 'mobile' && !layout.wide && <Divider layout={layout} side={side} />}
      </div>
    )
  }
  return (
    <div
      className="workspace"
      style={style}
      data-user-right={v.userRight}
      data-avatars={v.avatars}
      data-time={v.time}
      data-actions={v.actions}
      data-ids={v.ids}
      data-tokens={v.tokens}
      data-focus={immersive}
      data-mode={mode}
      data-left={!!first}
      data-right={!!second}
      data-panel={
        !!(sheet || (second && second !== 'track') || (mode === 'mobile' && (first || second))) && !fullPreview
      }
      data-sheet={!!sheet && !fullPreview}
      data-wide={layout.wide ?? undefined}
      onPointerDown={(event) => {
        if (
          !fullPreview &&
          sheet &&
          event.target instanceof Element &&
          !event.target.closest('nav,aside,.toast,dialog')
        )
          layout.close(sheet)
      }}
    >
      {fullPreview && (
        <button type="button" className="return-editor" onClick={() => setPreview(null)}>
          {t('返回主题编辑')}
        </button>
      )}
      <Toolbar layout={layout} chat={chat} world={world} disconnected={disconnected} />
      {rail('left', first)}
      {rail('right', second)}
      {sheet && panel(sheet)}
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
            inactive={selecting || chatHidden}
            background={background}
            hasBackground={!!custom}
            refreshChat={refreshChat}
            preferences={v}
            catalog={catalog}
            effectiveModel={effectiveModel}
            disconnected={disconnected}
            reading={reading}
            focus={layout.toggleReading}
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
          {safeMode && <a href={location.pathname}> {t('退出安全模式')}</a>}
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
