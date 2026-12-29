import { useRef, useState } from 'react'
import { activeOrderId, type ImportReport, type PresetFormat, presetArchive } from '../../../shared/prompt-exchange.ts'
import type { Preset } from '../../../src/prompt/preset.ts'
import type { PresetRecord } from '../../../src/prompt/store.ts'
import { type PanelProps, request, type useAction } from '../api.ts'
import { useT } from '../i18n.ts'
import { presetPath as path } from '../queries/presets.ts'
import { jsonFileLimit, readJSON, saveFile, Toggle } from './controls.tsx'

type FileActions = {
  props: PanelProps
  record: PresetRecord
  draft?: PresetRecord
  stale: boolean
  payload: () => Preset
  run: ReturnType<typeof useAction>['run']
  activate: (record: PresetRecord) => Promise<void>
  setReport: (report: ImportReport) => void
}

export function usePresetFiles({ props, record, draft, stale, payload, run, activate, setReport }: FileActions) {
  const t = useT()
  const { busy, notify } = props
  const { id, preset, revision } = draft ?? record
  const files = useRef<HTMLDetailsElement>(null)
  const [includeScripts, shareScripts] = useState(false)
  function download(format: PresetFormat | 'draft') {
    const withScripts = includeScripts && record.scripts > 0
    run(
      async () => {
        const exported =
          format === 'draft'
            ? payload()
            : await request<unknown>(`${path}/${id}/export`, 'POST', {
                revision,
                format,
                includeScripts: withScripts,
                ...(draft && { draft: payload() }),
              })
        const file = new Blob([JSON.stringify(exported)], { type: 'application/json' })
        if (file.size > jsonFileLimit) throw new Error(t('文件过大。'))
        saveFile(`${preset.name}${format === 'draft' ? '-draft' : ''}.json`, file)
        shareScripts(false)
      },
      undefined,
      [],
    )
  }
  const [incoming, chooseOrder] = useState<{ source: unknown; name?: string; ids: string[] }>()
  function importData(source: unknown, name?: string, orderId?: string) {
    run(
      async () => {
        const saved = await request<PresetRecord & ImportReport>(`${path}/import`, 'POST', { source, name, orderId })
        await activate(saved)
        chooseOrder(undefined)
        setReport(saved)
        return [...saved.unsupported, ...saved.blocked]
      },
      (skipped) =>
        notify(
          skipped.length ? `${t('部分字段未导入')} · ${skipped.join(', ').slice(0, 200)}` : t('预设已导入并启用'),
          skipped.length ? 'warning' : 'success',
        ),
    )
  }
  async function importFile(file: File) {
    chooseOrder(undefined)
    const source = await readJSON(file, t)
    const data = source && typeof source === 'object' ? source : null
    const name =
      data &&
      (('spec' in data && data.spec === presetArchive) ||
        ('name' in data && typeof data.name === 'string' && data.name.trim()))
        ? undefined
        : file.name
            .replace(/\.json$/i, '')
            .trim()
            .slice(0, 120) || undefined
    const orders = data && 'prompt_order' in data && Array.isArray(data.prompt_order) ? data.prompt_order : []
    const ids = orders.flatMap((o) => (o?.character_id != null ? [String(o.character_id)] : []))
    const selected = data && 'extensions' in data ? activeOrderId(data.extensions) : undefined
    if (ids.length > 1 && selected === undefined) chooseOrder({ source, name, ids })
    else importData(source, name)
  }

  return {
    files,
    download,
    controls: (
      <details ref={files}>
        <summary>{t('导入与导出')}</summary>
        <div className="stack">
          <small>{t('自动导入预设中的采样参数。未指定的参数沿用默认值。')}</small>
          <input
            type="file"
            accept=".json"
            aria-label={t('导入预设文件')}
            disabled={busy}
            onChange={(e) => {
              const file = e.target.files?.[0]
              if (file) void importFile(file).catch(props.onError)
              e.target.value = ''
            }}
          />
          {incoming && (
            <label className="field">
              {t('选择提示词顺序')}
              <select
                value=""
                onChange={(e) => {
                  if (e.target.value) importData(incoming.source, incoming.name, e.target.value)
                }}
              >
                <option disabled value="">
                  {t('选择后导入')}
                </option>
                {incoming.ids.map((k) => (
                  <option key={k} value={k}>
                    {k}
                  </option>
                ))}
              </select>
            </label>
          )}
          {draft && (
            <button type="button" onClick={() => download('draft')}>
              {t('下载本地草稿（不含脚本和备用顺序）')}
            </button>
          )}
          {!stale && (
            <>
              {record.scripts > 0 && (
                <>
                  <Toggle
                    label={`${t('导出时包含助手脚本')} · ${record.scripts}`}
                    value={includeScripts}
                    change={shareScripts}
                  />
                  <small>{t('脚本默认不导出。勾选后，文件会包含可执行代码，分享前请检查。')}</small>
                </>
              )}
              <small>
                {t('兼容格式导出采样参数和提示词顺序。世界书扫描设置可在 NoBot 恢复，SillyTavern 仍使用全局设置。')}
              </small>
              <button type="button" onClick={() => download('completion')}>
                {t('导出兼容聊天补全预设')}
              </button>
              <small>{t('下载 JSON 可保留 NoBot 专属设置和备用顺序。')}</small>
              <button type="button" onClick={() => download('native')}>
                {t('下载 JSON')}
              </button>
            </>
          )}
        </div>
      </details>
    ),
  }
}
