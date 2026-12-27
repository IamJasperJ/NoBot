import type { ReactNode } from 'react'
import { type Panel, type PanelProps, request, useAction } from './api.ts'
import { Backgrounds, type Look, Preferences } from './appearance.tsx'
import { Connections } from './connections/index.tsx'
import { useT } from './i18n.ts'
import { ImportChat } from './library/ImportChat.tsx'
import { Characters, Chats, Personas } from './library/index.tsx'
import { Plugins } from './plugins/index.tsx'
import { RegexRules } from './regex/index.tsx'
import { Formatting, Generation, Lore } from './settings/index.tsx'
import { Variables } from './variables/index.tsx'
import { AtlasPanel } from './world/AtlasPanel.tsx'
import { WorldSettings } from './world/WorldSettings.tsx'

const content = {
  world: WorldSettings,
  atlas: AtlasPanel,
  importChat: ImportChat,
  regex: RegexRules,
  variables: Variables,
  plugins: Plugins,
  format: Formatting,
  link: Connections,
  lore: Lore,
  chats: Chats,
  persona: Personas,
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
          run(() => request('/app-settings', 'PATCH', { language }))
        }}
      >
        <option value="zh">简体中文</option>
        <option value="en">English</option>
      </select>
    </label>
  )
}

export default function DrawerContents({ id, label, look, props, lock, dismiss }: Props) {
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
