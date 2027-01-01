import { useEffect, useRef, useState } from 'react'
import { currentSession } from '../accounts/session.ts'
import { useT } from '../i18n.ts'

type ViewState = { data?: string; suggestion?: string }
// Keep a bounded tab-local working set across virtualized unmounts. The frame never chooses its own identity.
const views = new Map<string, ViewState>()
function remember(key: string, patch: ViewState) {
  const value = { ...views.get(key), ...patch }
  views.delete(key)
  if (value.data !== undefined || value.suggestion) views.set(key, value)
  if (views.size > 64) views.delete(views.keys().next().value!)
}
export function MessageFrame({
  html,
  identity,
  insert,
  busy,
}: {
  html: string
  identity: string
  insert: (text: string) => unknown
  busy: boolean
}) {
  const session = currentSession()
  const key = `${session?.account.id}/${session?.id}/${identity}/${html}`
  const t = useT()
  const frame = useRef<HTMLIFrameElement>(null)
  const [suggestion, suggest] = useState(() => views.get(key)?.suggestion ?? '')
  const [failed, fail] = useState(false)
  useEffect(() => {
    const node = frame.current!
    let port: MessagePort | undefined
    let timer: number | undefined
    let ready = false
    function connect(event: MessageEvent) {
      if (
        port ||
        event.source !== node.contentWindow ||
        event.origin !== 'null' ||
        event.data !== 'nobot.message' ||
        event.ports.length !== 1
      )
        return
      window.removeEventListener('message', connect)
      port = event.ports[0]!
      port.onmessage = ({ data }) => {
        if (data?.type === 'ready') {
          ready = true
          clearTimeout(timer)
        }
        if (data?.type === 'error') fail(true)
        if (data?.type === 'height' && Number.isSafeInteger(data.height))
          node.height = String(Math.max(48, Math.min(1200, data.height)))
        if (data?.type === 'suggest' && typeof data.text === 'string' && data.text.trim() && data.text.length <= 2000) {
          remember(key, { suggestion: data.text })
          suggest(data.text)
        }
        if (data?.type === 'state' && typeof data.value === 'string' && data.value.length <= 16384) {
          try {
            JSON.parse(data.value)
            remember(key, { data: data.value })
          } catch {
            fail(true)
          }
        }
      }
      port.postMessage({ html, state: views.get(key)?.data })
    }
    function loaded() {
      if (!ready) timer = window.setTimeout(() => fail(true), 8000)
    }
    window.addEventListener('message', connect)
    node.addEventListener('load', loaded, { once: true })
    node.src = '/api/message-frame'
    return () => {
      clearTimeout(timer)
      window.removeEventListener('message', connect)
      node.removeEventListener('load', loaded)
      port?.close()
    }
  }, [html, key])
  return (
    <div className="message-frame">
      <iframe ref={frame} title={t('交互消息')} sandbox="allow-scripts" referrerPolicy="no-referrer" loading="lazy" />
      {failed && <small role="alert">{t('交互消息运行失败，可编辑消息查看源码。')}</small>}
      {suggestion && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            if (insert(suggestion) === false) return
            remember(key, { suggestion: undefined })
            suggest('')
          }}
        >
          {t('加入草稿')} · {suggestion}
        </button>
      )}
    </div>
  )
}
