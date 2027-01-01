import { faCode, faCompress, faExpand, faXmark } from '@fortawesome/free-solid-svg-icons'
import { useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import type { PluginView } from '../../../shared/plugins.ts'
import { type PanelProps, type PanelSession, useData } from '../api.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Frame } from './Panel.tsx'
import './plugin.css'

function DockedPanel({
  plugin,
  props,
  close,
  session,
}: {
  session: PanelSession
  plugin: PluginView
  props: PanelProps
  close: () => void
}) {
  const t = useT()
  const automatic = !!session.preset
  const [expanded, expand] = useState(!automatic)
  const [large, resize] = useState(automatic)
  const panel = plugin.panel!
  return (
    <section
      data-entry={panel.entry && expanded ? true : undefined}
      data-automatic={automatic || undefined}
      className={`plugin-surface ${large && expanded ? 'plugin-expanded' : ''} ${automatic && !expanded ? 'plugin-minimized' : ''}`}
    >
      {automatic && !expanded && (
        <IconButton icon={faCode} label={t('预设脚本')} aria-expanded={false} onClick={() => expand(true)} />
      )}
      {(!automatic || expanded) && (
        <div className="spread">
          <button type="button" aria-expanded={expanded} onClick={() => expand(!expanded)}>
            {panel.title}
          </button>
          <IconButton
            label={t(large ? '缩小插件界面' : '放大插件界面')}
            icon={large ? faCompress : faExpand}
            onClick={() => {
              expand(true)
              resize(!large)
            }}
          />
          <IconButton
            label={t(automatic ? '收起脚本界面' : '结束运行')}
            icon={faXmark}
            onClick={automatic ? () => expand(false) : close}
          />
        </div>
      )}
      <div className="plugin-content" hidden={!expanded && !automatic} inert={!expanded}>
        <Frame session={session} plugin={plugin} props={props} panel={panel} values={plugin.values} />
      </div>
    </section>
  )
}
export default function LivePanels({
  slot,
  selected,
  sessions,
  props,
  close,
  readingArea,
}: {
  slot: HTMLDivElement | null
  selected?: string
  readingArea: HTMLDivElement | null
  sessions: PanelSession[]
  props: PanelProps
  close: (id: string) => void
}) {
  const { data } = useData<PluginView[]>('/plugins', 30_000)
  const active = sessions.map((s) => ({
    ...s,
    plugin: data?.find(
      (p) =>
        p.id === s.id &&
        p.active &&
        p.revision === s.revision &&
        s.world === props.world.world.id &&
        (!s.chat || s.chat === props.chat?.cursor.id) &&
        !!p.panel,
    ),
  }))
  useEffect(() => {
    if (data) for (const { plugin, id, preset } of active) if (!plugin && !preset) close(id)
  }, [data, active, close])
  const views = active.flatMap((session) => {
    const { plugin } = session
    return plugin ? [{ session, plugin }] : []
  })
  const grouped = Object.groupBy(views, ({ plugin, session }) =>
    session.sidebar ? 'sidebar' : plugin.panel!.presentation,
  )
  function renderFrame({ plugin, session }: (typeof views)[number]) {
    return (
      <Frame
        key={session.key}
        session={session}
        plugin={plugin}
        props={props}
        panel={plugin.panel!}
        values={plugin.values}
      />
    )
  }
  return (
    <>
      {grouped.headless?.map(renderFrame)}
      {slot &&
        grouped.sidebar &&
        createPortal(
          grouped.sidebar.map((item) => (
            <section key={item.session.key} hidden={item.session.id !== selected}>
              {renderFrame(item)}
            </section>
          )),
          slot,
        )}
      {readingArea &&
        grouped.floating &&
        createPortal(<div className="floating-layer">{grouped.floating.map(renderFrame)}</div>, readingArea)}
      {grouped.panel && (
        <aside className="live-plugins">
          {grouped.panel.map(({ plugin, session }) => (
            <DockedPanel
              key={session.key}
              plugin={plugin}
              session={session}
              props={props}
              close={() => close(session.id)}
            />
          ))}
        </aside>
      )}
    </>
  )
}
