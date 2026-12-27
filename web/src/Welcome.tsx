import { faAddressCard, faArrowRight, faCubes, faPlug, faPlus } from '@fortawesome/free-solid-svg-icons'
import { type PanelProps, request, useAction } from './api.ts'
import { Icon } from './IconButton.tsx'
import { useT } from './i18n.ts'
import { selection } from './queries/resources.ts'
import { Sessions } from './workspace/Worlds.tsx'

export function Welcome(props: PanelProps) {
  const {
    world: { world },
    open,
    select,
    onError,
    busy,
  } = props
  const t = useT()
  const { run, pending } = useAction(props, ...selection)
  function blank() {
    run(() => request(`/worlds/${world.id}/chats`, 'POST', { options: {}, roster: { actors: [], muted: [] } }))
  }
  return (
    <main className="reading">
      <section className="welcome">
        <div className="welcome-content">
          <h1>{world.name}</h1>
          <p>{world.description || t('选择角色开始对话，或从历史会话继续。')}</p>
          <div className="welcome-start">
            <button type="button" disabled={pending || busy} onClick={() => open('cast')}>
              <Icon icon={faAddressCard} />
              {t('选择或创建角色')}
            </button>
            <button type="button" disabled={pending || busy} onClick={blank}>
              <Icon icon={faPlus} size={13} />
              {t('空白对话')}
            </button>
          </div>
          <header className="spread">
            <h2>{t('最近的聊天')}</h2>
            <button type="button" onClick={() => open('chats')}>
              {t('历史会话')}
              <Icon icon={faArrowRight} size={11} />
            </button>
          </header>
          <Sessions
            id={world.id}
            locked={busy || pending}
            limit={4}
            select={async (...args) => {
              try {
                await select(...args)
              } catch (e) {
                onError(e)
              }
            }}
          />
          <footer className="row">
            <button type="button" onClick={() => open('link')}>
              <Icon icon={faPlug} size={13} />
              {t('API 连接')}
            </button>
            <button type="button" onClick={() => open('plugins')}>
              <Icon icon={faCubes} size={13} />
              {t('打开插件栏')}
            </button>
          </footer>
        </div>
      </section>
    </main>
  )
}
