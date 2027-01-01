import { useEffect, useEffectEvent, useLayoutEffect, useRef, useState } from 'react'
import { z } from 'zod'
import { protectedFields } from '../../../shared/plugin-form.ts'
import { type PluginValues, type PluginView, pluginValues, resolveValues } from '../../../shared/plugins.ts'
import { sessionURL } from '../accounts/session.ts'
import { contentRevision, type PanelProps, type PanelSession } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { observe } from '../frontend-events.ts'
import { useT } from '../i18n.ts'
import { Access, useAccess } from './Access.tsx'
import { panelReady, restartingPanel } from './automatic.ts'

const coordinate = z.number().int().min(-100000).max(100000)
const regions = z.array(z.tuple([coordinate, coordinate, coordinate, coordinate])).max(64)

type Props = {
  session?: PanelSession
  plugin: PluginView
  panel: NonNullable<PluginView['panel']>
  values: PluginValues
  patch?: (values: PluginValues) => void
  props: PanelProps
}

export function Frame(input: Props) {
  const [instance, replace] = useState(0)
  function restart() {
    if (input.session?.preset) restartingPanel(input.session.key)
    replace((n) => n + 1)
  }
  return <PanelInstance key={instance} {...input} restart={restart} />
}

function PanelInstance({ plugin, panel, values, patch, props, session, restart }: Props & { restart: () => void }) {
  const t = useT()
  const frame = useRef<HTMLIFrameElement>(null)
  const [channel, connect] = useState<MessagePort>()
  const [error, setError] = useState('')
  const { language } = props.app.settings
  const hasChat = !!props.chat
  const url = sessionURL(`/api/plugins/${plugin.id}/panel/${plugin.revision}`)
  const { presentation } = panel
  const headless = presentation === 'headless'
  const fail = useEffectEvent((message: string) => {
    if (presentation === 'panel') setError(message)
    else if (message) props.onError(new Error(message))
  })
  const access = useAccess(session, plugin, props, channel, restart)
  const receive = useEffectEvent((data: unknown) => {
    if (
      presentation === 'floating' &&
      frame.current &&
      data &&
      typeof data === 'object' &&
      'type' in data &&
      data.type === 'regions' &&
      'bounds' in data
    ) {
      const areas = regions.safeParse(data.bounds)
      if (!areas.success) return fail(t('插件界面运行出错。'))
      const shape = areas.data.map(([x, y, r, b]) => `M${x} ${y}H${r}V${b}H${x}Z`).join('')
      frame.current.style.clipPath = shape ? `path("${shape}")` : 'inset(100%)'
      return
    }
    if (session && data && typeof data === 'object' && 'type' in data && data.type === 'ready') {
      const message = 'error' in data && typeof data.error === 'string' ? data.error.slice(0, 240) : undefined
      if (session.preset) panelReady(session.key, message)
      if (message) props.onError(new Error(message))
      return
    }
    if (
      channel &&
      data &&
      typeof data === 'object' &&
      'type' in data &&
      (data.type === 'snapshot' || data.type === 'data' || data.type === 'filter' || data.type === 'device')
    ) {
      void access(channel, data)
      return
    }
    if (!data || typeof data !== 'object' || !('type' in data) || data.type !== 'patch' || !('values' in data)) {
      fail(t('插件界面运行出错。'))
      return
    }
    const result = pluginValues.safeParse(data.values)
    const locked = protectedFields(plugin.settings, plugin.actions)
    if (
      !patch ||
      !result.success ||
      Object.keys(result.data).some((key) => !panel.fields.includes(key) || locked.has(key)) ||
      !resolveValues(plugin.settings, { ...values, ...result.data })
    ) {
      fail(t('插件界面请求修改未授权或无效的设置。'))
      return
    }
    fail('')
    if (Object.entries(result.data).some(([key, value]) => value !== values[key])) patch(result.data)
  })
  useEffect(() => {
    const element = frame.current!
    let port: MessagePort | undefined
    const timer = setTimeout(() => fail(t('插件界面未能启动。')), 8000)
    // Only the first handshake from this frame receives a channel. Never accept edits over window messages.
    function handshake(event: MessageEvent) {
      if (
        port ||
        event.source !== element.contentWindow ||
        event.origin !== 'null' ||
        event.data !== 'nobot.panel' ||
        event.ports.length !== 1
      )
        return
      clearTimeout(timer)
      port = event.ports[0]!
      connect(port)
    }
    window.addEventListener('message', handshake)
    element.src = url
    return () => {
      window.removeEventListener('message', handshake)
      clearTimeout(timer)
      port?.close()
    }
  }, [url, t])
  // Start the port after the client is attached, so scripts can register filters at startup.
  useLayoutEffect(() => {
    if (!channel) return
    channel.onmessage = (e) => receive(e.data)
    return () => {
      channel.onmessage = null
    }
  }, [channel])
  useLayoutEffect(() => {
    if (channel && session && panel.events) return observe(channel, panel.events, session)
  }, [channel, session?.key, panel.events])
  const revision = session?.chat && props.chat ? contentRevision(props.chat) : undefined
  const books = session?.permissions.includes('books.read')
    ? `${props.chat?.bookRevision}/${props.changes.books}`
    : undefined
  const regex = session?.permissions.some((p) => ['regex.read', 'globalRegex.read', 'characterRegex.read'].includes(p))
    ? props.changes.regex
    : undefined
  const preset = session?.permissions.some((p) => ['documents.read', 'preset.read', 'regex.read'].includes(p))
    ? `${props.chat?.options.promptPreset ?? props.world.promptPreset}/${props.chat?.scriptPreset?.revision}/${props.changes.presets}`
    : undefined
  useEffect(() => {
    channel?.postMessage({
      presentation,
      pluginId: plugin.id,
      automatic: !!session?.preset,
      contentRevision: revision,
      booksRevision: books,
      regexRevision: regex,
      permissions: session?.permissions ?? [],
      subscriptions: panel.subscriptions,
      revision: session?.chat ? props.chat?.cursor.revision : undefined,
      presetRevision: preset,
      variablesRevision: props.changes.variables,
      mode: session ? 'live' : 'settings',
      language,
      theme: props.colorScheme,
      hasChat,
      busy: props.busy,
      values: Object.fromEntries(panel.fields.map((key) => [key, values[key]])),
    })
  }, [
    channel,
    plugin.id,
    presentation,
    session?.preset,
    revision,
    books,
    regex,
    panel.fields,
    values,
    language,
    props.colorScheme,
    hasChat,
    props.busy,
    session?.key,
    props.chat?.cursor.revision,
    preset,
    props.changes.variables,
  ])
  return (
    <>
      {error && <small role="alert">{error}</small>}
      <iframe
        data-presentation={presentation}
        className={presentation === 'panel' ? undefined : `${presentation}-plugin`}
        hidden={headless}
        inert={headless}
        tabIndex={headless ? -1 : undefined}
        title={panel.title}
        sandbox="allow-scripts"
        ref={frame}
        referrerPolicy="no-referrer"
      />
    </>
  )
}

export function PluginPanel(input: Props) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const ask = useConfirm()
  const launch = input.props.launchPanel
  const [sidebar, dock] = useState(input.panel.sidebar ?? false)
  const permissions = input.panel.permissions ?? []
  const preauthorized = input.panel.direct || input.panel.contextAutomation
  const { presentation } = input.panel
  const docked = presentation === 'panel'
  const canLaunch = !docked || !!input.panel.events?.length || permissions.length > 0 || !!input.panel.sidebar
  const running = input.props.runningPanels?.some(
    (s) => (!docked || !!s.sidebar) && s.id === input.plugin.id && s.chat === input.props.chat?.cursor.id,
  )
  if (running)
    return (
      <button type="button" onClick={() => input.props.stopPanel?.(input.plugin.id)}>
        {t('结束运行')}
      </button>
    )
  return (
    <section className="plugin-surface">
      {docked && (
        <button type="button" aria-expanded={open} onClick={() => setOpen(!open)}>
          {open ? t('关闭插件界面') : input.panel.title}
        </button>
      )}
      {launch && docked && canLaunch && (
        <label>
          <input type="checkbox" checked={sidebar} onChange={(e) => dock(e.target.checked)} />
          {t('在追踪侧栏打开')}
        </label>
      )}
      {launch && canLaunch && (
        <button
          type="button"
          disabled={(!!preauthorized || sidebar || !docked) && !input.props.chat}
          onClick={async () => {
            if (preauthorized) {
              launch(
                input.plugin.id,
                input.plugin.revision,
                permissions,
                presentation,
                sidebar ? input.panel.title : undefined,
              )
              return
            }
            let selected: PanelSession['permissions'] = []
            if (
              await ask({
                title: input.panel.title,
                message: (
                  <>
                    {input.panel.events?.length ? (
                      <>
                        {t('运行时可接收以下交互事件，不含消息和输入正文。')}
                        <p>{input.panel.events.join(', ')}</p>
                      </>
                    ) : null}
                    {!docked && (
                      <p>
                        {t(
                          presentation === 'headless'
                            ? '插件将在后台运行，可在插件页停止。'
                            : '插件将在聊天区悬浮显示，可在插件页停止。',
                        )}
                      </p>
                    )}
                    {!!input.panel.filters?.length && (
                      <small>{t('读取消息还允许此插件处理显示和发送给模型的对话。')}</small>
                    )}
                    {!!permissions.length &&
                      (input.props.chat ? (
                        <Access
                          requested={permissions}
                          choose={(keys) => {
                            selected = keys
                          }}
                        />
                      ) : (
                        <small>{t('打开会话后才可授权数据访问。')}</small>
                      ))}
                  </>
                ),
                confirmLabel: t('运行'),
              })
            )
              launch(
                input.plugin.id,
                input.plugin.revision,
                selected,
                presentation,
                sidebar ? input.panel.title : undefined,
              )
          }}
        >
          {t('在聊天中运行')}
        </button>
      )}
      {input.panel.direct && (
        <small>
          {t(
            input.props.chat
              ? '启动后脚本可直接修改当前对话、共享变量、预设、正则和会话世界书。仅运行可信脚本。'
              : '打开会话后才可授权数据访问。',
          )}
        </small>
      )}
      {input.panel.contextAutomation && (
        <small>{t('运行期间可读取当前分支的公开对话、更新本插件的上下文并调用当前模型，可能产生费用。')}</small>
      )}
      {open && <Frame key={input.plugin.revision} {...input} />}
    </section>
  )
}
