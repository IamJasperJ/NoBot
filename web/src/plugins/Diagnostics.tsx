import { useState } from 'react'
import type { PluginTiming } from '../../../shared/activity.ts'
import { useData } from '../api.ts'
import { useT } from '../i18n.ts'

export function Diagnostics({ id, revision }: { id: string; revision: number }) {
  const t = useT()
  const [open, setOpen] = useState(false)
  const result = useData<{ revision: number; stages: PluginTiming[] }>(open ? `/plugins/${id}/diagnostics` : null)
  const rows = result.data?.revision === revision ? result.data.stages : undefined
  return (
    <details onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t('运行诊断')}</summary>
      <div className="stack">
        <div className="spread">
          <small>{t('本次启用以来的调用记录')}</small>
          <button type="button" disabled={result.isFetching} onClick={() => void result.refetch()}>
            {t('刷新')}
          </button>
        </div>
        {result.error && <small role="alert">{result.error.message}</small>}
        {rows && !rows.length && <small>{t('暂无调用记录')}</small>}
        {rows?.map((row) => (
          <div key={row.stage}>
            <div className="spread">
              <strong>{row.stage}</strong>
              <small>
                {row.count} {t('次调用')} · {row.failures} {t('次失败')}
              </small>
            </div>
            <small>
              {t('最近耗时')} {row.lastMs.toFixed(1)} ms · {t('最长耗时')} {row.maxMs.toFixed(1)} ms ·{' '}
              {t('最长同步执行')} {row.maxSyncMs.toFixed(1)} ms
            </small>
            {row.lastFailure && (
              <div>
                <small>
                  {t('上次失败')} {new Date(row.lastFailure).toLocaleString()}
                </small>
              </div>
            )}
          </div>
        ))}
      </div>
    </details>
  )
}
