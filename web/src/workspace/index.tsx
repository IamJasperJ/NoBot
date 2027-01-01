import './layout.css'
import { useQueryClient } from '@tanstack/react-query'
import { type CSSProperties, lazy, useCallback, useEffect, useEffectEvent, useState } from 'react'
import { AsyncSection } from '../AsyncSection.tsx'
import { ApiError, type PanelProps, type PanelSession, request } from '../api.ts'
import { type Look, readingStyle } from '../appearance.ts'
import { available, useCatalog } from '../connections/catalog.ts'
import { usePageEvents } from '../frontend-events.ts'
import { useT } from '../i18n.ts'
import { panelReady, usePresetPanels } from '../plugins/automatic.ts'
import { useRefresh } from '../queries/resources.ts'
import { loadDestination, useTabSync } from '../queries/resume.ts'
import { type Notice, Toast } from '../Toast.tsx'
import { safeMode, useStyleSheet } from '../themes/sheet.ts'
import { Divider } from './Divider.tsx'
import { useBackground } from './device.ts'
import { useLayout, type View } from './layout.ts'
import { PanelView } from './Panels.tsx'
import { Toolbar } from './Toolbar.tsx'
import { Welcome } from './Welcome.tsx'
import { useWorldTree, Worlds } from './Worlds.tsx'

const Tracker = lazy(async () => ({ default: (await import('./Tracker.tsx')).Tracker }))
const LivePanels = lazy(() => import('../plugins/LivePanels.tsx'))
const ChatView = lazy(() => import('../chat/index.tsx'))

export function Workspace({ world, app, chat, look }: Pick<PanelProps, 'world' | 'app' | 'chat'> & { look: Look }) {
  const t = useT()
  const cache = useQueryClient()
  const { value: v, preview, setPreview } = look
  const fullPreview = !!preview?.full
  const styleError = useStyleSheet(look.css, t) ?? look.theme.error?.message
  const layout = useLayout(!!chat, fullPreview)
  const tree = useWorldTree(world.world.id)
  const { open, reading, sheet, leftView, rightView, mode, prefs } = layout
  const [selecting, transition] = useState(false)
  const [landing, locate] = useState<{ chat: number; messageId: number; revision: number }>()
  const [busy, setBusy] = useState(false)
  const [readingArea, setReadingArea] = useState<HTMLDivElement | null>(null)
  const [slot, setSlot] = useState<HTMLDivElement | null>(null)
  const [inspector, inspect] = useState<string>()
  const [manual, schedule] = useState<PanelSession[]>([])
  const automatic = usePresetPanels(safeMode ? null : chat)
  const sessions = [...manual, ...automatic]
  const docked = manual.filter((s) => s.sidebar && s.chat === chat?.cursor.id && s.world === world.world.id)
  const selected = docked.find((s) => s.id === inspector)
  usePageEvents(world.world.id, chat, layout.active, prefs.pin ? [prefs.pin] : [])
  const stopPanel = (id: string) => schedule((old) => old.filter((p) => p.id !== id))
  const launchPanel: PanelProps['launchPanel'] = (id, revision, permissions, presentation, sidebar) => {
    const key = performance.now()
    schedule((old) => [
      ...old.filter((p) => p.id !== id),
      {
        id,
        revision,
        world: world.world.id,
        chat: sidebar || permissions.length || presentation !== 'panel' ? chat?.cursor.id : undefined,
        sidebar,
        permissions,
        key,
      },
    ])
    if (sidebar) {
      inspect(id)
      layout.open('track')
    } else layout.open(null)
  }
  const [toast, setToast] = useState<Notice>()
  const dismissToast = useCallback(() => setToast(undefined), [])
  const notify: PanelProps['notify'] = (message, kind = 'success') => setToast({ message, kind })
  const { custom, background, error: backgroundError } = useBackground(chat, notify)
  useEffect(() => {
    if (look.error || layout.error || backgroundError)
      setToast({ message: t('无法读写此设备的阅读设置。'), kind: 'warning' })
  }, [look.error, layout.error, backgroundError, t])
  const handleEscape = useEffectEvent((event: KeyboardEvent) => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented || document.querySelector('dialog[open]'))
      return
    if (fullPreview) setPreview(null)
    else layout.dismiss()
  })
  useEffect(() => {
    // Popups and chat commands handle Escape before the workspace dismisses a panel.
    window.addEventListener('keydown', handleEscape)
    return () => window.removeEventListener('keydown', handleEscape)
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
  useTabSync(busy || selecting, onError)
  const props: PanelProps = {
    colorScheme: v.colorScheme,
    launchPanel,
    runningPanels: manual,
    stopPanel,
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
    ...readingStyle(v, custom),
    '--left-width': `${prefs.left}px`,
    '--right-width': `${prefs.right}px`,
  } as CSSProperties
  function rail(side: 'left' | 'right', view: View | null) {
    const hasSlot = side === 'right' && docked.length > 0
    if (!view && !hasSlot) return null
    return (
      <div className={`rail rail-${side}`} hidden={!view}>
        {hasSlot && (
          <>
            {view === 'track' && (
              <div className="tracker-views">
                <button type="button" aria-pressed={!selected} onClick={() => inspect(undefined)}>
                  {t('概览')}
                </button>
                {docked.map((s) => (
                  <button key={s.key} type="button" aria-pressed={s === selected} onClick={() => inspect(s.id)}>
                    {s.sidebar}
                  </button>
                ))}
                {selected && (
                  <button type="button" onClick={() => stopPanel(selected.id)}>
                    {t('结束运行')}
                  </button>
                )}
              </div>
            )}
            <div className="plugin-slot" ref={setSlot} hidden={!selected || view !== 'track'} />
          </>
        )}
        {!view || (view === 'track' && selected) ? null : view === 'worlds' ? (
          <Worlds key={world.world.id} {...props} tree={tree} />
        ) : view === 'track' ? (
          <AsyncSection message={t('信息追踪加载失败。')} loading={null}>
            <Tracker {...props} />
          </AsyncSection>
        ) : (
          <PanelView key={view} id={view} side={side} layout={layout} look={look} props={props} />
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
      data-focus={reading}
      data-floating-bar={layout.floatingBar}
      data-mode={mode}
      data-left={!!leftView}
      data-right={!!rightView}
      data-panel={layout.panelOpen}
      data-chat-hidden={layout.chatHidden}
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
      {rail('left', leftView)}
      {rail('right', rightView)}
      <div className="work-area" ref={setReadingArea}>
        {sheet && <PanelView key={sheet} id={sheet} layout={layout} look={look} props={props} />}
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
              inactive={selecting || layout.chatHidden}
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
      </div>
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
            slot={slot}
            selected={selected?.id}
            readingArea={readingArea}
            sessions={sessions}
            props={props}
            close={stopPanel}
          />
        </AsyncSection>
      )}
      {toast && <Toast key={toast.message} notice={toast} dismiss={dismissToast} />}
    </div>
  )
}
