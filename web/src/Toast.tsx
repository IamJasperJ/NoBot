import {
  faChevronDown,
  faChevronUp,
  faCircleCheck,
  faCircleExclamation,
  faTriangleExclamation,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import { Icon, IconButton } from './IconButton.tsx'
import { useT } from './i18n.ts'

export type Notice = { message: string; kind: 'success' | 'warning' | 'error' }
const symbols = { success: faCircleCheck, warning: faTriangleExclamation, error: faCircleExclamation }
const lifetime = { success: 4200, warning: 8000, error: 20000 }

export function Toast({
  notice,
  dismiss,
  details,
  action,
}: {
  notice: Notice
  dismiss: () => void
  details?: ReactNode
  action?: ReactNode
}) {
  const t = useT()
  const id = useId()
  const { kind, message } = notice
  const text = useRef<HTMLDivElement>(null)
  const [expanded, expand] = useState(false)
  const [clipped, clip] = useState(false)
  useLayoutEffect(() => {
    const body = text.current!
    if (expanded || details) return
    const measure = () => clip(body.scrollHeight > body.clientHeight)
    measure()
    const monitor = new ResizeObserver(measure)
    monitor.observe(body)
    return () => monitor.disconnect()
  }, [expanded, message, details])
  // Keep diagnostic notices available until dismissal or the next request.
  useEffect(() => {
    if (expanded || details) return
    const timer = setTimeout(dismiss, lifetime[kind])
    return () => clearTimeout(timer)
  }, [expanded, notice, dismiss, details])
  return (
    <div className="toast" data-kind={kind} data-expanded={expanded}>
      <Icon icon={symbols[kind]} size={16} />
      <div className="toast-message" role={kind === 'error' ? 'alert' : 'status'} id={id} ref={text}>
        {message}
      </div>
      {action}
      {(details || clipped) && (
        <IconButton
          label={t(expanded ? '收起详情' : '展开详情')}
          icon={expanded ? faChevronUp : faChevronDown}
          aria-controls={details ? `${id}-details` : id}
          aria-expanded={expanded}
          onClick={() => expand(!expanded)}
        />
      )}
      <IconButton label={t('关闭提示')} icon={faXmark} onClick={dismiss} />
      {expanded && details && (
        <div id={`${id}-details`} className="toast-details">
          {details}
        </div>
      )}
    </div>
  )
}
