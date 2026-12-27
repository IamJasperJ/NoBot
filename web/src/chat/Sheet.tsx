import { faXmark } from '@fortawesome/free-solid-svg-icons'
import { type ReactNode, useLayoutEffect, useRef } from 'react'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'

export function Sheet({
  title,
  close,
  wide,
  locked,
  children,
}: {
  title: string
  close: () => void
  wide?: boolean
  locked?: boolean
  children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const t = useT()
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  return (
    <dialog
      className={wide ? 'chat-sheet chat-sheet-wide' : 'chat-sheet'}
      aria-label={title}
      ref={dialog}
      onCancel={(e) => {
        if (locked) e.preventDefault()
        else close()
      }}
      closedby={locked ? 'none' : 'any'}
    >
      <header className="spread chat-sheet-head">
        <strong>{title}</strong>
        <IconButton icon={faXmark} label={t('关闭')} disabled={locked} onClick={close} />
      </header>
      <div className="stack chat-sheet-body">{children}</div>
    </dialog>
  )
}
