import './styles.css'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import type { AccessState } from '../../shared/accounts.ts'
import { SignIn } from './accounts/SignIn.tsx'
import { bindSession } from './accounts/session.ts'
import { type Bootstrap, type Chat, request, useData, type World } from './api.ts'
import { useAppearance } from './appearance.tsx'
import { ConfirmProvider } from './Confirm.tsx'
import { bindDrafts } from './chat/drafts.ts'
import { Language, useT } from './i18n.ts'
import { invalidate } from './queries/resources.ts'
import { Workspace } from './Workspace.tsx'

const cache = new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } })
function LoadError({ error }: { error: unknown }) {
  const t = useT()
  return (
    <main className="gate stack">
      <p role="alert">{error instanceof Error ? error.message : t('无法连接到 NoBot。')}</p>
      <button type="button" onClick={() => location.reload()}>
        {t('重新加载')}
      </button>
    </main>
  )
}

function App() {
  const app = useData<Bootstrap>('/bootstrap')
  const resume = useData<{ worldId: number; chat: Chat | null }>('/resume')
  const world = useData<World>(resume.data ? `/worlds/${resume.data.worldId}` : null, 30_000)
  const look = useAppearance(!!app.data && !app.error)
  const language = app.data?.settings.language
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = look.value.colorScheme
    document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN'
  }, [language, look.value.colorScheme])
  const error = app.error || resume.error || world.error
  return (
    <Language.Provider value={language ?? (navigator.language.startsWith('zh') ? 'zh' : 'en')}>
      {error ? (
        <LoadError error={error} />
      ) : app.data && world.data && resume.data ? (
        <ConfirmProvider>
          <Workspace look={look} app={app.data} world={world.data} chat={resume.data.chat} />
        </ConfirmProvider>
      ) : (
        <progress className="gate" aria-label="NoBot" />
      )}
    </Language.Provider>
  )
}
const root = createRoot(document.getElementById('app')!)
const initial = navigator.language.startsWith('zh') ? 'zh' : 'en'
root.render(<progress className="gate" aria-label="NoBot" />)
request<AccessState>('/access').then(
  (access) => {
    bindDrafts(access.session)
    bindSession(access.session, () => {
      void invalidate(cache, ['connections'])
    })
    root.render(
      access.session ? (
        <QueryClientProvider client={cache}>
          <App />
        </QueryClientProvider>
      ) : (
        <Language.Provider value={initial}>
          <SignIn access={access} />
        </Language.Provider>
      ),
    )
  },
  (error) =>
    root.render(
      <Language.Provider value={initial}>
        <LoadError error={error} />
      </Language.Provider>,
    ),
)
