import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { StorageCleanup, StoragePreview, StorageSize } from '../../../shared/storage.ts'
import { ApiError, type PanelProps, request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'

const queryKey = ['storage-preview']

function size(bytes: number) {
  const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB']
  let unit = 0
  while (bytes >= 1024 && unit < units.length - 1) {
    bytes /= 1024
    unit++
  }
  return `${Number(bytes.toFixed(2))} ${units[unit]}`
}

function measure({ bytes, count }: StorageSize) {
  return `${count.toLocaleString()} · ${size(bytes)}`
}

function Breakdown({ title, rows }: { title: string; rows: StoragePreview['snapshots'] }) {
  const t = useT()
  const [limit, more] = useState(12)
  if (!rows.length) return null
  return (
    <details>
      <summary>{title}</summary>
      {rows.slice(0, limit).map((row) => (
        <div key={row.id} className="spread">
          <span className="storage-title" title={row.title}>
            #{row.id} · {row.title}
          </span>
          <small>{size(row.bytes)}</small>
        </div>
      ))}
      {limit < rows.length && (
        <button type="button" onClick={() => more(limit + 12)}>
          {t('显示更多')}
        </button>
      )}
    </details>
  )
}

function combined({ images, clips }: StorageCleanup) {
  return { count: images.count + clips.count, bytes: images.bytes + clips.bytes }
}

export function Storage({ busy, notify, onError }: Pick<PanelProps, 'busy' | 'notify' | 'onError'>) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  // Each preview issues a short-lived ticket. Do not renew it on ordinary chat invalidations.
  const { data, error, refetch, isFetching } = useQuery({
    queryKey,
    queryFn: ({ signal }) => request<StoragePreview>('/storage', 'GET', undefined, signal),
    gcTime: 0,
    retry: false,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  })
  const cleanup = useMutation({
    mutationFn: (ticket: string) => request<StorageCleanup>('/storage', 'DELETE', { ticket }),
    retry: false,
    gcTime: 0,
    onSuccess: (deleted) => notify(`${t('已清理媒体')} · ${measure(combined(deleted))}`),
    onError: (failure) => {
      if (failure instanceof ApiError && failure.status === 409)
        notify(t('清理未执行。请核对最新预览后重新确认。'), 'warning')
      else onError(failure)
    },
    onSettled: () => cache.invalidateQueries({ queryKey }),
  })
  const locked = isFetching || cleanup.isPending
  const preview = error ? undefined : data
  const available = preview && combined(preview.reclaimable)
  const row = (name: string, size: StorageSize) => (
    <div className="spread">
      <span>{name}</span>
      <span>{measure(size)}</span>
    </div>
  )
  const candidates = preview && (
    <>
      {row(t('可清理图片'), preview.reclaimable.images)}
      {row(t('可清理音视频'), preview.reclaimable.clips)}
    </>
  )
  async function remove() {
    if (busy || locked || !preview || !available?.count) return
    const approved = await confirm({
      title: t('永久清理未引用的媒体？'),
      message: (
        <div className="stack">
          {candidates}
          <p>{t('清理后无法撤销。聊天、角色及恢复版本仍引用的媒体会保留。')}</p>
        </div>
      ),
      danger: true,
      confirmLabel: t('永久清理'),
    })
    if (approved) cleanup.mutate(preview.ticket)
  }
  return (
    <>
      <div className="spread">
        <strong>{t('当前账号 · 数量与大小')}</strong>
        <button type="button" disabled={locked} onClick={() => void refetch()}>
          {t('刷新预览')}
        </button>
      </div>
      {error && <small role="alert">{error.message || t('无法读取存储用量。')}</small>}
      {isFetching && <small role="status">{t('正在统计存储用量…')}</small>}
      {preview && available && (
        <>
          {row(t('图片'), preview.images)}
          {row(t('音视频'), preview.clips)}
          {row(t('各分支消息正文'), preview.messages)}
          {row(t('文本附件'), preview.files)}
          {row(t('恢复版本数据'), preview.versions)}
          <Breakdown title={t('各会话正文大小')} rows={preview.chats} />
          <Breakdown title={t('各版本快照与差异大小')} rows={preview.snapshots} />
          <small>{t('按内容大小统计。清理后数据库会复用空间，磁盘占用可能不会立即减少。')}</small>
          <hr />
          {row(t('近 {days} 天受保护的媒体').replace('{days}', String(preview.graceDays)), preview.protectedRecent)}
          {row(t('设备、插件或来源不明的受保护媒体'), preview.protectedUnknown)}
          {candidates}
          {available.count ? (
            <button type="button" disabled={busy || locked} onClick={remove}>
              {t('清理未引用的媒体')} · {measure(available)}
            </button>
          ) : (
            <small>{t('当前没有可清理的媒体。')}</small>
          )}
        </>
      )}
    </>
  )
}
