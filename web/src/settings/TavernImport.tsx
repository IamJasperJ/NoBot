import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react'
import {
  maxBackupBytes,
  type TavernItem,
  type TavernKind,
  type TavernReport,
  tavernKinds,
  uploadChunkBytes,
} from '../../../shared/tavern-import.ts'
import { DEFAULT_WORLD_ID } from '../../../src/worlds/world.ts'
import { ApiError, type PanelProps } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { commitBackup, releaseBackup, scanBackup, type TransferProgress } from './backup-transfer.ts'
import { Drawer, flip, Toggle } from './controls.tsx'
import './tavern-import.css'

const labels = {
  characters: '角色卡',
  personas: '玩家人设',
  books: '世界书',
  presets: '聊天补全预设',
  regex: '账号全局正则',
  quickReplies: '快捷回复',
  groups: '群聊资料',
  chats: '聊天记录',
  attachments: '包含聊天引用的图片与附件',
} satisfies Record<TavernKind, string>
const status = {
  ready: '可迁移',
  duplicate: '已存在',
  conflict: '冲突',
  invalid: '无效',
  imported: '已迁移',
  skipped: '已跳过',
} satisfies Record<TavernItem['status'], string>

const pageSize = 30
function Items({ items, visit }: { items: TavernItem[]; visit: (id: number) => void }) {
  const t = useT()
  const [page, go] = useState(0)
  const pages = Math.ceil(items.length / pageSize)
  return (
    <div className="stack">
      {items.slice(page * pageSize, (page + 1) * pageSize).map(({ path, title, status: state, warnings, chatId }) => (
        <div className="migration-record" key={path}>
          <div>
            <strong>{title}</strong>
            <small>{path}</small>
            {warnings.length > 0 && <p>{warnings.join(' · ')}</p>}
          </div>
          {chatId && state === 'imported' ? (
            <button type="button" onClick={() => visit(chatId)}>
              {t('打开会话')}
            </button>
          ) : (
            <span>{t(status[state])}</span>
          )}
        </div>
      ))}
      {pages > 1 && (
        <div className="spread">
          <button type="button" disabled={!page} onClick={() => go(page - 1)}>
            {t('上一页')}
          </button>
          {page + 1} / {pages}
          <button type="button" disabled={page + 1 >= pages} onClick={() => go(page + 1)}>
            {t('下一页')}
          </button>
        </div>
      )}
    </div>
  )
}

type Batch = { file: string; report: TavernReport; done: boolean }
function Progress({ value, size }: { value: TransferProgress; size: number }) {
  const t = useT()
  return (
    <div role="status" className="migration-progress">
      {'bytes' in value ? (
        <>
          <small>
            {t('正在上传备份')} · {Math.floor((value.bytes / size) * 100)}%
          </small>
          <progress value={value.bytes} max={size} />
        </>
      ) : (
        <>
          <small>
            {t('已处理')} {value.processed} {value.kind && ` · ${t(labels[value.kind])}`}
          </small>
          <progress />
        </>
      )}
    </div>
  )
}

function categories({ report, done }: Batch) {
  const groups = Object.groupBy(report.items, (item) => item.kind)
  return tavernKinds.flatMap((kind) => {
    const rows = groups[kind]
    if (!rows?.length) return []
    const count = rows.filter((row) => row.status === (done ? 'imported' : 'ready')).length
    const issues = rows.filter((row) => row.warnings.length || row.status === 'invalid' || row.status === 'conflict')
    return [{ kind, rows, count, issues: issues.length }]
  })
}

export function TavernImport({ busy, refresh, notify, onError, select }: PanelProps) {
  const t = useT()
  const confirm = useConfirm()
  const [batch, show] = useState<Batch>()
  const groups = useMemo(() => (batch ? categories(batch) : []), [batch])
  const [selected, choose] = useState<TavernKind[]>([])
  const [copyConflicts, copy] = useState(false)
  const [progress, update] = useState<TransferProgress>()
  const [size, setSize] = useState(0)
  const [pending, lock] = useState(false)
  const scan = useRef<AbortController>(null)
  const discard = useRef<() => void>(null)
  useEffect(() => {
    return () => {
      scan.current?.abort()
      discard.current?.()
    }
  }, [])

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const file = new FormData(event.currentTarget).get('backup')
    if (pending || !(file instanceof File)) return
    if (file.size > maxBackupBytes) return onError(new Error(t('文件过大。')))
    const controller = new AbortController()
    scan.current = controller
    setSize(file.size)
    update(file.size > uploadChunkBytes ? { bytes: 0 } : undefined)
    lock(true)
    try {
      const release = (ticket: string) => void releaseBackup(ticket).catch(onError)
      const report = await scanBackup(file, copyConflicts, controller.signal, update, release)
      if (controller.signal.aborted) return release(report.ticket)
      discard.current = () => release(report.ticket)
      choose(tavernKinds.filter((k) => k !== 'regex' && k !== 'quickReplies'))
      show({ file: file.name, report, done: false })
    } catch (error) {
      if (!controller.signal.aborted) onError(error)
    } finally {
      scan.current = null
      lock(false)
    }
  }

  if (!batch)
    return (
      <form className="stack" onSubmit={upload}>
        <small>{t('选择单个用户的备份。整个 ZIP 会上传到此服务器，建议先移除 secrets.json 等密钥文件。')}</small>
        <label className="field">
          {t('备份 ZIP')} · ≤ {maxBackupBytes / 1024 / 1024} MiB
          <input name="backup" type="file" accept=".zip,application/zip" required disabled={pending} />
        </label>
        <Toggle label={t('同名资料另存为副本')} disabled={pending} value={copyConflicts} change={copy} />
        {pending && progress && <Progress value={progress} size={size} />}
        <div className="row">
          <button type="submit" className="primary" disabled={pending || busy}>
            {t(pending ? '正在扫描…' : '扫描备份')}
          </button>
          {pending ? (
            <button type="button" onClick={() => scan.current?.abort()}>
              {t('取消')}
            </button>
          ) : (
            <small>{t('扫描只生成预览。确认后写入默认世界，不覆盖已有数据。')}</small>
          )}
        </div>
      </form>
    )

  const { done, report, file } = batch
  const enabled = groups.filter(({ kind, count }) => count && (done || selected.includes(kind)))
  const kinds = enabled.map(({ kind }) => kind)
  if (kinds.includes('chats') && selected.includes('attachments')) kinds.push('attachments')
  const total = enabled.reduce((n, group) => n + group.count, 0)
  async function commit() {
    const approved = await confirm({
      title: t('确认迁移到默认世界？'),
      message: (
        <div className="stack">
          <strong>{file}</strong>
          <span>{kinds.map((kind) => t(labels[kind])).join(' · ')}</span>
          <small>{t('已有、冲突及无效项目将跳过。')}</small>
        </div>
      ),
      confirmLabel: t('确认迁移'),
    })
    if (!approved || !discard.current) return
    lock(true)
    // The server owns the ticket until the write resolves, even if this panel closes.
    const release = discard.current
    discard.current = null
    try {
      update(undefined)
      const result = await commitBackup(report.ticket, kinds, size > uploadChunkBytes, update)
      show({ file, report: result, done: true })
      notify(t('迁移完成'))
      await refresh().catch(onError)
    } catch (error) {
      if (error instanceof ApiError && error.status === 410) show(undefined)
      else discard.current = release
      onError(error)
    } finally {
      lock(false)
    }
  }

  return (
    <fieldset className="stack" disabled={pending || busy}>
      <div className="spread">
        <output>
          {t(done ? '已迁移' : '已选项目')} · {total}
        </output>
        <small>{file}</small>
      </div>
      {pending && progress && <Progress value={progress} size={size} />}
      {report.warnings.length > 0 && <p>{report.warnings.join(' · ')}</p>}
      {groups.map(({ kind, count, issues, rows }) => (
        <div key={kind} className="migration-category">
          {done ? (
            <strong>{t(labels[kind])}</strong>
          ) : (
            <Toggle
              label={t(labels[kind])}
              value={count > 0 && selected.includes(kind)}
              disabled={!count}
              change={() => choose(flip(selected, kind))}
            />
          )}
          <Drawer
            title={`${t(done ? '已迁移' : '可迁移')} ${count} / ${rows.length}${issues ? ` · ${t('需检查')} ${issues}` : ''}`}
          >
            <Items items={rows} visit={(id) => void select(DEFAULT_WORLD_ID, id).catch(onError)} />
          </Drawer>
        </div>
      ))}
      {!done && (
        <>
          {kinds.includes('chats') && (
            <Toggle
              label={t(labels.attachments)}
              value={kinds.includes('attachments')}
              change={() => choose(flip(selected, 'attachments'))}
            />
          )}
          <small>{t('重复导入同一聊天不会补齐本次未选的角色或附件。请只迁移可信来源的预设和脚本。')}</small>
        </>
      )}
      <div className="row">
        {!done && (
          <button type="button" className="primary" disabled={!total} onClick={commit}>
            {t(pending ? '正在迁移…' : '迁移所选内容')}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            discard.current?.()
            discard.current = null
            show(undefined)
          }}
        >
          {t(done ? '选择其他备份' : '取消迁移')}
        </button>
      </div>
    </fieldset>
  )
}
