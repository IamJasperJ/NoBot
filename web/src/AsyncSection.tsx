import { Component, type ReactNode, Suspense, useEffect } from 'react'
import { useT } from './i18n.ts'

type Props = {
  children: ReactNode
  loading: ReactNode
  message: string
  onFailure?: (message: string) => void
}

function Recovery({ message, onFailure }: Pick<Props, 'message' | 'onFailure'>) {
  const t = useT()
  useEffect(() => onFailure?.(message), [onFailure, message])
  return (
    <section className="section-error stack" role="alert">
      <strong>{message}</strong>
      <small>{t('请先复制未保存的内容，再重新加载。')}</small>
      <button type="button" onClick={() => location.reload()}>
        {t('重新加载')}
      </button>
    </section>
  )
}

// A failed dynamic import must not unmount sibling views or discard their drafts.
export class AsyncSection extends Component<Props> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  render() {
    const { loading, children, message, onFailure } = this.props
    if (this.state.failed) return <Recovery message={message} onFailure={onFailure} />
    return <Suspense fallback={loading}>{children}</Suspense>
  }
}
