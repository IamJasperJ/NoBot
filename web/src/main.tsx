import './styles.css'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { type ReactNode, useLayoutEffect } from 'react'
import { createRoot } from 'react-dom/client'
import type { AccessState } from '../../shared/accounts.ts'
import { AsyncSection } from './AsyncSection.tsx'
import { SignIn } from './accounts/SignIn.tsx'
import { bindSession } from './accounts/session.ts'
import { type Bootstrap, request, useData, type World } from './api.ts'
import { useAppearance } from './appearance.ts'
import { ConfirmProvider } from './Confirm.tsx'
import { bindDrafts } from './chat/drafts.ts'
import { Language, useT } from './i18n.ts'
import { invalidate } from './queries/resources.ts'
import { useResume } from './queries/resume.ts'
import { Workspace } from './workspace/index.tsx'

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

const initial = navigator.language.startsWith('zh') ? 'zh' : 'en'
const loading = <progress className="gate" aria-label="NoBot" />
function Localized({ language = initial, children }: { language?: 'zh' | 'en'; children: ReactNode }) {
  return (
    <AsyncSection message={language === 'en' ? 'Unable to load NoBot.' : '无法加载 NoBot。'} loading={loading}>
      <Language.Provider value={language}>{children}</Language.Provider>
    </AsyncSection>
  )
}

function SyncWarning() {
  const t = useT()
  return (
    <div className="theme-recovery" role="alert">
      {t('同步失败，已保留当前页面。')}{' '}
      <button type="button" onClick={() => void invalidate(cache, ['app', 'world', 'chat'])}>
        {t('重新同步')}
      </button>
    </div>
  )
}

function App() {
  const app = useData<Bootstrap>('/bootstrap')
  const resume = useResume()
  const world = useData<World>(resume.data ? `/worlds/${resume.data.worldId}` : null, 30_000)
  const look = useAppearance(!!app.data)
  const language = app.data?.settings.language
  useLayoutEffect(() => {
    document.documentElement.dataset.theme = look.value.colorScheme
    document.documentElement.lang = language === 'en' ? 'en' : 'zh-CN'
  }, [language, look.value.colorScheme])
  const error = app.error || resume.error || world.error
  return (
    <Localized language={language}>
      {error && (!app.data || !resume.data || !world.data) ? (
        <LoadError error={error} />
      ) : app.data && world.data && resume.data ? (
        <ConfirmProvider>
          {error && <SyncWarning />}
          <Workspace look={look} app={app.data} world={world.data} chat={resume.data.chat} />
        </ConfirmProvider>
      ) : (
        loading
      )}
    </Localized>
  )
}
const root = createRoot(document.getElementById('app')!)
document.documentElement.dataset.theme = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
document.documentElement.lang = initial === 'en' ? 'en' : 'zh-CN'
root.render(loading)
request<AccessState>('/access').then(
  (access) => {
    bindDrafts(access.session)
    bindSession(access.session, (resource) => {
      void invalidate(cache, [resource === 'models' ? 'connections' : resource])
    })
    root.render(
      access.session ? (
        <QueryClientProvider client={cache}>
          <App />
        </QueryClientProvider>
      ) : (
        <Localized>
          <SignIn access={access} />
        </Localized>
      ),
    )
  },
  (error) =>
    root.render(
      <Localized>
        <LoadError error={error} />
      </Localized>,
    ),
)
