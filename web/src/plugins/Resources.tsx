import { useQuery, useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import type { PluginValues, PluginView, ResourceRequest, ResourceResult } from '../../../shared/plugins.ts'
import { request } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { useDraft } from '../settings/controls.tsx'

type Props = {
  plugin: PluginView
  fieldValue: string
  draftValues: PluginValues
  pick: (name: string) => void
}

type Draft = { original?: string; version?: string; name: string; text: string; dirty: boolean }

const files = new Map<string, Draft>()

export function useResource(pluginId: string) {
  const t = useT()
  const pending = useRef<AbortController | null>(null)
  const [busy, wait] = useState(false)
  const [status, message] = useState('')
  const [error, fail] = useState('')
  useEffect(() => () => pending.current?.abort(), [])

  async function send(value: ResourceRequest, accept: (result: ResourceResult) => void) {
    if (pending.current) return
    const controller = new AbortController()
    pending.current = controller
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
      pending.current = null
      wait(false)
    }
  }

  return { busy, status, error, setError: fail, setStatus: message, send }
}

export function Resources({ plugin, fieldValue, draftValues, pick }: Props) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const file = useRef<HTMLInputElement>(null)
  const [report, setReport] = useState('')
  const [draft, edit] = useDraft(files, plugin.id)
  const { busy, status, error, setError, setStatus, send } = useResource(plugin.id)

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

  const names = listQuery.data ?? []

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
    if (input.size > 8 * 1024 * 1024) return setError(t('文件不能超过 8 MB。'))
    try {
      edit({ name: input.name.trim(), text: await input.text(), dirty: true })
      setError('')
      setStatus('')
    } catch {
      setError(t('无法读取所选文件。'))
    }
  }

  const trimmed = fieldValue.trim()
  const name = draft?.name.trim() ?? ''
  const previous = draft?.original
  const rename = !!previous && name !== previous

  return (
    <div className="stack plugin-resources">
      {names.length > 0 && (
        <label className="field">
          {t('切换工作流')}
          <select
            disabled={busy}
            value={names.includes(trimmed) ? trimmed : ''}
            onChange={(event) => pick(event.target.value)}
          >
            <option value="" disabled>
              {t('请选择')}
            </option>
            {names.map((n) => (
              <option value={n} key={n}>
                {n}
              </option>
            ))}
          </select>
        </label>
      )}
      {listQuery.isSuccess && names.length === 0 && (
        <small>{t('当前目录还没有工作流文件，可点击下方「导入 JSON」或「新建文件」。')}</small>
      )}
      {listQuery.isSuccess && names.length > 0 && trimmed && !names.includes(trimmed) && (
        <small role="alert">
          {t('目录中未找到')} {trimmed}
        </small>
      )}
      <div className="plugin-choices">
        <button type="button" disabled={busy || listQuery.isFetching} onClick={() => void listQuery.refetch()}>
          {t('列出工作流')}
        </button>
        <button type="button" disabled={busy} onClick={() => file.current?.click()}>
          {t('导入 JSON')}
        </button>
        {controls.inspect && (
          <button
            type="button"
            disabled={busy}
            onClick={() => void send({ op: 'inspect', values: draftValues }, (res) => setReport(res.text ?? ''))}
          >
            {controls.inspect}
          </button>
        )}
        <button
          type="button"
          disabled={busy || !trimmed}
          onClick={async () => {
            if (await replace())
              void send({ op: 'read', name: trimmed }, (result) =>
                edit({
                  original: trimmed,
                  name: trimmed,
                  version: result.version,
                  text: result.text ?? '',
                  dirty: false,
                }),
              )
          }}
        >
          {t('编辑当前文件')}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            if (await replace()) edit({ name: '', text: '', dirty: true })
          }}
        >
          {t('新建文件')}
        </button>
        <input
          ref={file}
          type="file"
          accept=".json,application/json"
          hidden
          aria-label={t('选择工作流文件')}
          onChange={(event) => {
            const f = event.target.files?.[0]
            event.target.value = ''
            if (f) void upload(f)
          }}
        />
      </div>
      <small>{t('保存文件后请保存插件配置以应用选择。')}</small>
      {report && (
        <div className="stack plugin-report">
          <div className="spread">
            <strong>{t('检查结果')}</strong>
            <button type="button" onClick={() => setReport('')}>
              {t('收起')}
            </button>
          </div>
          <pre>{report}</pre>
        </div>
      )}
      {draft && (
        <fieldset className="stack" disabled={busy}>
          <label className="field">
            {t('JSON 文件名')}
            <input
              maxLength={240}
              value={draft.name}
              placeholder="workflow.json"
              onChange={(e) => edit({ ...draft, name: e.target.value })}
            />
          </label>
          <label className="field">
            {t('文件内容')}
            <textarea
              rows={11}
              spellCheck={false}
              value={draft.text}
              onChange={(e) => edit({ ...draft, text: e.target.value, dirty: true })}
            />
          </label>
          {controls.hint && <small className="plugin-hint">{controls.hint}</small>}
          <div className="plugin-choices">
            <button
              type="button"
              disabled={!name || !draft.text.trim()}
              onClick={() =>
                void send({ op: 'write', name, text: draft.text, version: rename ? undefined : draft.version }, () =>
                  saved(name),
                )
              }
            >
              {t(rename ? '另存为新文件' : '保存文件')}
            </button>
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
            {previous && draft.version && (
              <>
                <button
                  type="button"
                  disabled={!rename || !name || draft.dirty}
                  onClick={() =>
                    void send({ op: 'rename', name, previous, version: draft.version! }, () => saved(name, previous))
                  }
                >
                  {t('仅重命名')}
                </button>
                <button
                  type="button"
                  disabled={previous === plugin.values[controls.document]}
                  onClick={async () => {
                    if (await confirm({ title: t('删除文件'), message: previous, danger: true }))
                      void send({ op: 'remove', name: previous, version: draft.version! }, () => {
                        cache.setQueryData<string[]>(listKey, (items = []) => items.filter((n) => n !== previous))
                        pick(String(plugin.values[controls.document!] ?? ''))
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
          {previous === plugin.values[controls.document] && (
            <small>{t('删除使用中的文件前，请先切换工作流并保存配置。')}</small>
          )}
        </fieldset>
      )}
      {busy && <small role="status">{t('正在读取…')}</small>}
      {error && <small role="alert">{error}</small>}
      {status && <small role="status">{status}</small>}
    </div>
  )
}
