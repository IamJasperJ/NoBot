import { faCircleQuestion, faTriangleExclamation } from '@fortawesome/free-solid-svg-icons'
import { createContext, type ReactNode, useCallback, useContext, useId, useLayoutEffect, useRef, useState } from 'react'
import { Icon } from './IconButton.tsx'
import { useT } from './i18n.ts'

type Options = {
  title: string
  message: ReactNode
  confirmLabel?: string
  danger?: boolean
}
type Confirm = (options: Options) => Promise<boolean>
const Context = createContext<Confirm | null>(null)

export function useConfirm() {
  const confirm = useContext(Context)
  if (!confirm) throw new Error('A confirmation requires ConfirmProvider.')
  return confirm
}

// Data-preview confirmations share a dialog with regular confirmations, preserving native focus constraints and Escape-key behavior.
export function ConfirmDialog({
  title,
  message,
  confirmLabel,
  danger,
  disabled,
  onDecision,
}: Options & {
  disabled?: boolean
  onDecision: (confirmed: boolean) => void
}) {
  const t = useT()
  const dialog = useRef<HTMLDialogElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const id = useId()
  useLayoutEffect(() => {
    const element = dialog.current!
    element.showModal()
    cancel.current!.focus({ preventScroll: true })
    return () => element.close()
  }, [])
  return (
    <dialog
      ref={dialog}
      className="confirm-dialog"
      aria-labelledby={id}
      aria-describedby={`${id}-body`}
      data-danger={danger}
      onCancel={(event) => {
        event.preventDefault()
        onDecision(false)
      }}
    >
      <h2 id={id}>
        <Icon icon={danger ? faTriangleExclamation : faCircleQuestion} size={17} />
        {title}
      </h2>
      <div className="confirm-body" id={`${id}-body`}>
        {message}
      </div>
      <footer className="confirm-actions">
        <button type="button" ref={cancel} onClick={() => onDecision(false)}>
          {t('取消')}
        </button>
        <button type="button" className="primary" disabled={disabled} onClick={() => onDecision(true)}>
          {confirmLabel ?? t('确认')}
        </button>
      </footer>
    </dialog>
  )
}

export function ConfirmProvider({ children }: { children: ReactNode }) {
  const [options, show] = useState<Options>()
  const pending = useRef<(answer: boolean) => void>(undefined)
  const confirm = useCallback<Confirm>(
    (options) =>
      new Promise((resolve) => {
        // Allow only one pending confirmation at a time; repeated clicks must not replace the operation already shown.
        if (pending.current) return resolve(false)
        pending.current = resolve
        show(options)
      }),
    [],
  )
  useLayoutEffect(() => () => pending.current?.(false), [])
  function decide(answer: boolean) {
    pending.current?.(answer)
    pending.current = undefined
    show(undefined)
  }
  return (
    <Context.Provider value={confirm}>
      {children}
      {options && <ConfirmDialog {...options} onDecision={decide} />}
    </Context.Provider>
  )
}
