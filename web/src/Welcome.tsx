import {
  faAddressCard,
  faClockRotateLeft,
  faCommentDots,
  faCubes,
  faGear,
  faPlug,
} from '@fortawesome/free-solid-svg-icons'
import type { ChatSummary } from '../../src/chats/timeline.ts'
import { type PanelProps, request, useAction, useData } from './api.ts'
import { Icon, IconButton } from './IconButton.tsx'
import { useT } from './i18n.ts'
import { Avatar, ChatPreview } from './library/controls.tsx'
import { selection } from './queries/resources.ts'

export function Welcome(props: PanelProps) {
  const { world, open, select, onError } = props
  const t = useT()
  const { run, pending } = useAction(props, ...selection)
  const id = world.world.id
  const path = `/worlds/${id}/chats`
  const { data, error } = useData<ChatSummary[]>(`${path}?limit=5`)
  return (
    <main className="reading">
      <section className="welcome">
        <header className="spread">
          <h1>
            <img width="30" height="30" src="/favicon.svg" alt="" />
            NoBot
          </h1>
          <IconButton icon={faGear} size={19} label={t('打开设置')} onClick={() => open('prefs')} />
        </header>
        <div className="spread">
          <h2>{t('最近的聊天')}</h2>
          <div className="row">
            <button type="button" onClick={() => open('chats')}>
              <Icon icon={faClockRotateLeft} />
              {t('历史会话')}
            </button>
            <button
              type="button"
              disabled={pending}
              onClick={() => run(() => request(path, 'POST', { options: {}, roster: { actors: [], muted: [] } }))}
            >
              <Icon icon={faCommentDots} />
              {t('空白对话')}
            </button>
          </div>
        </div>
        {error ? (
          <p role="alert">{error.message || t('读取失败，请重试。')}</p>
        ) : !data ? (
          <small>{t('加载中…')}</small>
        ) : data.length === 0 ? (
          <p className="no-chats">
            <Icon icon={faCommentDots} />
            {t('无最近聊天')}
          </p>
        ) : (
          data.map((c) => (
            <button
              key={c.id}
              type="button"
              className="recent list-item"
              onClick={() => void select(id, c.id).catch(onError)}
            >
              <Avatar person={c.actors[0] ?? { name: c.title, avatar: null }} />
              <span>
                <small className="muted">{new Date(c.updatedAt).toLocaleDateString()}</small>
                <strong>{c.title}</strong>
                <ChatPreview chat={c} />
              </span>
            </button>
          ))
        )}
        <section className="intro">
          <img width="50" height="50" src="/favicon.svg" alt="" />
          <div>
            <strong>NoBot</strong>
            <p>{t('选择角色开始对话，或从历史会话继续。')}</p>
            <hr />
            <div className="row">
              <button type="button" onClick={() => open('link')}>
                <Icon icon={faPlug} />
                {t('API 连接')}
              </button>
              <button type="button" onClick={() => open('cast')}>
                <Icon icon={faAddressCard} />
                {t('选择或创建角色')}
              </button>
              <button type="button" onClick={() => open('plugins')}>
                <Icon icon={faCubes} />
                {t('打开插件栏')}
              </button>
            </div>
          </div>
        </section>
      </section>
    </main>
  )
}
