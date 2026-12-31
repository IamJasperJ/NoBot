import { faDownload, faPen, faPlus, faRotate, faUpload } from '@fortawesome/free-solid-svg-icons'
import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { mutatesDocument, referencesDocument } from '../../../shared/plugin-form.ts'
import type { PluginValues, PluginView, ResourceRequest, ResourceResult } from '../../../shared/plugins.ts'
import { storageKey } from '../accounts/session.ts'
import { request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { saveFile, useDraft } from '../settings/controls.tsx'
import { Combo } from './Choices.tsx'

type Props = {
  plugin: PluginView
  fieldValue: string
  draftValues?: PluginValues
  pick: (name: string) => void
  setWriting: (writing: boolean) => void
}

type Draft = { original?: string; version?: string; name: string; text: string; dirty: boolean }

const files = new Map<string, Draft>()

function useResource(pluginId: string, setWriting: Props['setWriting']) {
  const t = useT()
  const pending = useRef<AbortController | null>(null)
  const [busy, wait] = useState(false)
  const [status, message] = useState('')
  const [error, fail] = useState('')
  useEffect(() => {
    return () => {
      pending.current?.abort()
      setWriting(false)
    }
  }, [setWriting])

  async function send(value: ResourceRequest, accept: (result: ResourceResult) => void) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
    const writing = mutatesDocument(value)
    if (writing) setWriting(true)
    wait(true)
    fail('')
    message('')
    try {
      const result = await request<ResourceResult>(`/plugins/${pluginId}/resources`, 'POST', value, controller.signal)
      if (controller.signal.aborted) return
      if (result.error) fail(result.error)
      else {
        accept(result)
        message(result.message ?? '')
      }
    } catch (e) {
      if (!controller.signal.aborted) fail(e instanceof Error && e.message ? e.message : t('读取失败，请重试。'))
    } finally {
      if (pending.current === controller) {
        pending.current = null
        wait(false)
        if (writing) setWriting(false)
      }
    }
  }

  return { busy, status, error, setError: fail, setStatus: message, send }
}

export function Resources({ plugin, fieldValue, draftValues, pick, setWriting }: Props) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const file = useRef<HTMLInputElement>(null)
  const [large, enlarge] = useState(false)
  const [report, setReport] = useState('')
  const [draft, edit] = useDraft(files, storageKey(plugin.id))
  const { busy, status, error, setError, setStatus, send } = useResource(plugin.id, setWriting)

  const controls = plugin.resources
  const listKey = ['plugin-files', plugin.id, plugin.revision]
  const listQuery = useQuery({
    queryKey: listKey,
    enabled: plugin.active && !!controls?.document,
    retry: false,
    queryFn: async ({ signal }) => {
      const res = await request<ResourceResult>(`/plugins/${plugin.id}/resources`, 'POST', { op: 'list' }, signal)
      if (res.error) throw new Error(res.error)
      return res.names ?? []
    },
  })

  if (!controls?.document) return null
  if (!plugin.active) return <small>{t('启用插件并保存后，可管理资源和读取服务选项。')}</small>

  const label =
    controls.file?.label ?? plugin.settings.find((f) => f.key === controls.document)?.label ?? controls.document
  const extension = controls.file?.extension ?? '.json'
  const accepts = (name: string) => !!name && (!controls.file || name.toLowerCase().endsWith(extension.toLowerCase()))

  async function replace() {
    return (
      !draft?.dirty ||
      (await confirm({ title: t('放弃草稿'), message: t('此操作将放弃未保存的文件修改。'), danger: true }))
    )
  }

  function saved(name: string, previous?: string) {
    cache.setQueryData<string[]>(listKey, (values = []) =>
      [...new Set([...values.filter((s) => s !== previous), name])].sort(),
    )
    pick(name)
    edit(undefined)
  }

  async function upload(input: File) {
    if (!(await replace())) return
    if (!accepts(input.name)) return setError(t('文件类型不匹配。'))
    if (input.size > 8 * 1024 * 1024) return setError(t('文件不能超过 8 MB。'))
    try {
      edit({
        name: input.name.trim(),
        text: new TextDecoder('utf-8', { fatal: true }).decode(await input.arrayBuffer()),
        dirty: true,
      })
      setError('')
      setStatus('')
    } catch {
      setError(t('无法读取所选文件。'))
    }
  }

  const trimmed = fieldValue.trim()
  const name = draft?.name.trim() ?? ''
  const previous = draft?.original
  const inUse = !!previous && referencesDocument(plugin.values[controls.document], previous)
  const rename = !!previous && name !== previous

  return (
    <div className="stack plugin-resources">
      <div className="plugin-field-line">
        <Combo label={label} items={listQuery.data} value={fieldValue} change={pick} />
        <IconButton
          icon={faRotate}
          label={t('刷新文件')}
          disabled={busy || listQuery.isFetching}
          onClick={() => void listQuery.refetch()}
        />
        <IconButton
          icon={faPlus}
          label={t('新建文件')}
          disabled={busy}
          onClick={async () => {
            if (await replace()) edit({ name: '', text: '', dirty: true })
          }}
        />
        <IconButton
          icon={faPen}
          label={t('编辑当前文件')}
          disabled={busy || !accepts(trimmed)}
          onClick={async () => {
            if (await replace())
              void send({ op: 'read', name: trimmed }, (r) => {
                if (r.text === undefined || !r.version) return setError(t('缺少文件内容或版本。'))
                edit({ original: trimmed, name: trimmed, version: r.version, text: r.text, dirty: false })
              })
          }}
        />
        <IconButton icon={faUpload} label={t('导入文件')} disabled={busy} onClick={() => file.current?.click()} />
        <IconButton
          icon={faDownload}
          label={t('导出文件')}
          disabled={busy || !accepts(trimmed)}
          onClick={() =>
            void send({ op: 'read', name: trimmed }, (r) => {
              if (r.text === undefined) return setError(t('缺少文件内容或版本。'))
              saveFile(trimmed, new Blob([r.text], { type: 'text/plain;charset=utf-8' }))
            })
          }
        />
        <input
          ref={file}
          type="file"
          accept={extension}
          hidden
          aria-label={t('选择文件')}
          onChange={(event) => {
            const f = event.target.files?.[0]
            event.target.value = ''
            if (f) void upload(f)
          }}
        />
      </div>
      {listQuery.error && <small role="alert">{listQuery.error.message}</small>}
      {controls.inspect && (
        <button
          type="button"
          disabled={busy || !draftValues}
          onClick={() => void send({ op: 'inspect', values: draftValues }, (r) => setReport(r.text ?? ''))}
        >
          {controls.inspect}
        </button>
      )}
      <small>{t('保存文件后请保存插件配置以应用选择。')}</small>
      {report && (
        <details className="plugin-report">
          <summary>{t('检查结果')}</summary>
          <pre>{report}</pre>
        </details>
      )}
      {draft && (
        <fieldset className="stack" disabled={busy}>
          <label className="field">
            {t('文件名')}
            <input
              maxLength={240}
              value={draft.name}
              placeholder={extension}
              onChange={(e) => edit({ ...draft, name: e.target.value })}
            />
          </label>
          <label className="field">
            {t('文件内容')}
            <textarea
              rows={large ? 26 : 11}
              spellCheck={false}
              value={draft.text}
              onChange={(e) => edit({ ...draft, text: e.target.value, dirty: true })}
            />
          </label>
          {controls.hint && <small className="plugin-hint">{controls.hint}</small>}
          <div className="plugin-choices">
            <button type="button" onClick={() => enlarge(!large)}>
              {t(large ? '收起' : '展开编辑')}
            </button>
            <button
              type="button"
              disabled={!accepts(name) || !draft.text.trim()}
              onClick={async () => {
                if (
                  draft.version &&
                  !rename &&
                  !(await confirm({ title: t('覆盖文件'), message: name, confirmLabel: t('保存') }))
                )
                  return
                void send({ op: 'write', name, text: draft.text, version: rename ? undefined : draft.version }, () =>
                  saved(name),
                )
              }}
            >
              {t(rename ? '另存为新文件' : '保存文件')}
            </button>
            {extension === '.json' && (
              <button
                type="button"
                disabled={!draft.text.trim()}
                onClick={() => {
                  try {
                    const formatted = JSON.stringify(JSON.parse(draft.text), null, 2)
                    edit({ ...draft, text: formatted, dirty: formatted !== draft.text || draft.dirty })
                    setError('')
                  } catch {
                    setError(t('当前内容不是有效的 JSON，无法格式化。'))
                  }
                }}
              >
                {t('格式化 JSON')}
              </button>
            )}
            {previous && draft.version && (
              <>
                <button
                  type="button"
                  disabled={inUse || !rename || !accepts(name) || draft.dirty}
                  onClick={() =>
                    void send({ op: 'rename', name, previous, version: draft.version! }, () => saved(name, previous))
                  }
                >
                  {t('仅重命名')}
                </button>
                <button
                  type="button"
                  disabled={inUse}
                  onClick={async () => {
                    if (await confirm({ title: t('删除文件'), message: previous, danger: true }))
                      void send({ op: 'remove', name: previous, version: draft.version! }, () => {
                        cache.setQueryData<string[]>(listKey, (items = []) => items.filter((n) => n !== previous))
                        if (referencesDocument(trimmed, previous)) pick(String(plugin.values[controls.document!] ?? ''))
                        edit(undefined)
                      })
                  }}
                >
                  {t('删除文件')}
                </button>
              </>
            )}
            <button
              type="button"
              onClick={async () => {
                if (await replace()) edit(undefined)
              }}
            >
              {t('关闭编辑')}
            </button>
          </div>
          {inUse && <small>{t('此文件正在使用。可另存为新文件，切换并保存配置后再重命名或删除原文件。')}</small>}
        </fieldset>
      )}
      {busy && <small role="status">{t('正在读取…')}</small>}
      {error && <small role="alert">{error}</small>}
      {status && <small role="status">{status}</small>}
    </div>
  )
}
