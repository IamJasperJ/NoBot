import { faLock, faUnlock, faXmark } from '@fortawesome/free-solid-svg-icons'
import { lazy, type ReactNode } from 'react'
import { AsyncSection } from '../AsyncSection.tsx'
import { type Panel, type PanelProps, request, useAction } from '../api.ts'
import type { Look } from '../appearance.ts'
import { IconButton } from '../IconButton.tsx'
import { loadEnglish, useT } from '../i18n.ts'
import { type Layout, names, type Side } from './layout.ts'

const Backgrounds = lazy(async () => ({ default: (await import('../Preferences.tsx')).Backgrounds }))
const Preferences = lazy(async () => ({ default: (await import('../Preferences.tsx')).Preferences }))
const Characters = lazy(async () => ({ default: (await import('../library/index.tsx')).Characters }))
const Generation = lazy(async () => ({ default: (await import('../settings/Generation.tsx')).Generation }))
const content = {
  world: lazy(async () => ({ default: (await import('../world/WorldSettings.tsx')).WorldSettings })),
  atlas: lazy(async () => ({ default: (await import('../world/AtlasPanel.tsx')).AtlasPanel })),
  importChat: lazy(async () => ({ default: (await import('../library/ImportChat.tsx')).ImportChat })),
  regex: lazy(async () => ({ default: (await import('../regex/index.tsx')).RegexRules })),
  variables: lazy(async () => ({ default: (await import('../variables/index.tsx')).Variables })),
  plugins: lazy(async () => ({ default: (await import('../plugins/index.tsx')).Plugins })),
  format: lazy(async () => ({ default: (await import('../settings/Generation.tsx')).Formatting })),
  link: lazy(async () => ({ default: (await import('../connections/index.tsx')).Connections })),
  lore: lazy(async () => ({ default: (await import('../settings/Lore.tsx')).Lore })),
  chats: lazy(async () => ({ default: (await import('../library/index.tsx')).Chats })),
  persona: lazy(async () => ({ default: (await import('../library/index.tsx')).Personas })),
}
const titles: Partial<Record<Panel, string>> = { link: 'API 连接配置', format: '高级格式化设置' }
interface Props {
  id: Panel
  label: string
  look: Look
  props: PanelProps
  lock: ReactNode
  dismiss: ReactNode
}

function LanguageSelect(props: PanelProps) {
  const t = useT()
  const { run, pending } = useAction(props, 'app')
  return (
    <label className="locale">
      {t('界面语言')}
      <select
        value={props.app.settings.language}
        disabled={pending}
        onChange={(e) => {
          const language = e.target.value
          run(async () => {
            // Keep the current workspace mounted until the new language is ready.
            if (language === 'en') {
              try {
                await loadEnglish()
              } catch {
                throw new Error(t('英文界面加载失败，请保留草稿并重新加载。'))
              }
            }
            await request('/app-settings', 'PATCH', { language })
          })
        }}
      >
        <option value="zh">简体中文</option>
        <option value="en">English</option>
      </select>
    </label>
  )
}

function PanelContents({ id, label, look, props, lock, dismiss }: Props) {
  const t = useT()
  if (id === 'cast') return <Characters key={props.world.world.id} lock={lock} dismiss={dismiss} {...props} />
  function panel(id: Exclude<Panel, 'cast'>) {
    if (id === 'gen') return <Generation {...props} look={look} />
    if (id === 'scene') return <Backgrounds look={look} onError={props.onError} />
    if (id === 'prefs') return <Preferences look={look} {...props} />
    const Content = content[id]
    return <Content key={props.world.world.id} {...props} />
  }
  return (
    <>
      {id === 'gen' ? (
        <header className="generation-head">
          {lock}
          <small>{t('单击数值可手动输入。')}</small>
          {dismiss}
        </header>
      ) : (
        <header>
          <h2>{titles[id] ? t(titles[id]) : label}</h2>
          {id === 'prefs' && <LanguageSelect {...props} />}
          {dismiss}
        </header>
      )}
      <section className="panel-body">{panel(id)}</section>
    </>
  )
}

export function PanelView({
  id,
  side,
  layout,
  look,
  props,
}: Pick<Props, 'id' | 'look' | 'props'> & { side?: Side; layout: Layout }) {
  const t = useT()
  const label = t(names[id])
  const pinned = id === layout.prefs.pin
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
      hidden={look.preview?.full && id === 'prefs'}
      aria-label={label}
      className={`panel ${side ? 'dock' : 'sheet'} ${place}`}
    >
      <AsyncSection message={t('设置面板加载失败。')} loading={<small>{t('加载中…')}</small>}>
        <PanelContents id={id} label={label} look={look} props={props} lock={lock} dismiss={dismiss} />
      </AsyncSection>
    </aside>
  )
}
