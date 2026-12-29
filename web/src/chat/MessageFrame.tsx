import { useEffect, useRef, useState } from 'react'
import { useT } from '../i18n.ts'

export function MessageFrame({ html, insert, busy }: { html: string; insert: (text: string) => void; busy: boolean }) {
  const t = useT()
  const frame = useRef<HTMLIFrameElement>(null)
  const [suggestion, suggest] = useState('')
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
        if (data?.type === 'suggest' && typeof data.text === 'string' && data.text.trim() && data.text.length <= 2000)
          suggest(data.text)
      }
      port.postMessage(html)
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
  }, [html])
  return (
    <div className="message-frame">
      <iframe ref={frame} title={t('交互消息')} sandbox="allow-scripts" referrerPolicy="no-referrer" loading="lazy" />
      {failed && <small role="alert">{t('交互消息运行失败，可编辑消息查看源码。')}</small>}
      {suggestion && (
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            insert(suggestion)
            suggest('')
          }}
        >
          {t('加入草稿')} · {suggestion}
        </button>
      )}
    </div>
  )
}
