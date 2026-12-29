import { useEffect, useRef, useState } from 'react'
import { exportBlocks, type ImportReport } from '../../../shared/prompt-exchange.ts'
import type { PromptReport } from '../../../src/prompt/compile.ts'
import type { Preset } from '../../../src/prompt/preset.ts'
import type { PresetRef } from '../../../src/prompt/removal.ts'
import { chatPath, type PanelProps, request } from '../api.ts'
import { useT } from '../i18n.ts'
import { browserContext } from '../macro-view.ts'
import { readJSON, saveJSON } from './controls.tsx'

export function Report({ data }: { data: ImportReport & { scripts?: number } }) {
  const t = useT()
  return (
    <details
      className="import-report"
      open={
        !!(
          data.scripts ||
          data.scriptsBlocked ||
          data.regex ||
          data.variableMacros ||
          data.unsupported.length ||
          data.blocked.length
        )
      }
    >
      <summary>{t('导入明细')}</summary>
      {data.regex && (
        <div className="stack">
          <strong>
            {t('预设正则')} · {data.regex.count}
          </strong>
          <small>
            {t('可用')} {data.regex.available} · {t('默认勾选')} {data.regex.defaults} · {t('富文本模板')}{' '}
            {data.regex.richText} · {t('不支持的交互脚本')} {data.regex.interactive}
          </small>
          <small>{t('选用预设后自动应用支持的默认规则，可在会话菜单中单独调整。')}</small>
          {data.regex.conflicts.length > 0 && (
            <small>
              {t('两份清单的开关不同，采用标准预设')} · {data.regex.conflicts.map((i) => i + 1).join('、')}
            </small>
          )}
          {data.regex.truncated > 0 && (
            <small>
              {t('超出上限，未加载的规则')} · {data.regex.truncated}
            </small>
          )}
        </div>
      )}
      {!!data.scripts && (
        <small>
          {t('已随预设保存的助手脚本')} · {data.scripts}
        </small>
      )}
      {!!data.scriptsBlocked && (
        <small>
          {t('已跳过的助手脚本')} · {data.scriptsBlocked}
        </small>
      )}
      {!!data.variableMacros && <p>{t('已识别变量写入宏。未授权写入的会话会自动使用临时变量。')}</p>}
      {data.orderId && (
        <small>
          {t('提示词顺序')} · {data.orderId}
        </small>
      )}
      {(
        [
          ['applied', '已识别'],
          ['conflicts', '同名标识'],
          ['unsupported', '不支持或未采用'],
          ['blocked', '安全限制，未导入'],
        ] as const
      ).map(([field, label]) =>
        data[field].length ? (
          <p key={field}>
            <strong>
              {t(label)} · {data[field].length}
            </strong>
            <br />
            {data[field].join(' · ')}
          </p>
        ) : null,
      )}
    </details>
  )
}

type ToolsProps = { preset: Preset; update: (patch: Partial<Preset>) => void; props: PanelProps; selected?: string }
export function BlockExchange({ preset, update, props, selected }: ToolsProps) {
  const t = useT()
  const [replace, setReplace] = useState(false)
  const [useOrder, order] = useState(false)
  const [incoming, load] = useState<ImportReport & { preset: Preset; target: Preset }>()
  const [pending, wait] = useState(false)
  async function read(file: File) {
    wait(true)
    load(undefined)
    try {
      const source = await readJSON(file, t)
      const result = await request<ImportReport & { preset: Preset }>('/prompt-presets/import', 'POST', {
        source,
        merge: { preset, replace, useOrder },
      })
      load({ ...result, target: preset })
    } catch (error) {
      props.onError(error)
    } finally {
      wait(false)
    }
  }
  function download(id?: string) {
    saveJSON(`${preset.name}-prompts`, { type: id ? 'character' : 'full', version: 1, data: exportBlocks(preset, id) })
  }
  return (
    <details>
      <summary>{t('提示块导入与导出')}</summary>
      <div className="stack">
        <button type="button" onClick={() => download()}>
          {t('导出全部兼容提示块')}
        </button>
        {selected && (
          <button
            type="button"
            disabled={!exportBlocks(preset, selected).prompts.length}
            onClick={() => download(selected)}
          >
            {t('仅导出当前块')}
          </button>
        )}
        <label>
          <input
            type="checkbox"
            disabled={pending}
            checked={replace}
            onChange={(e) => {
              setReplace(e.target.checked)
              load(undefined)
            }}
          />
          {t('替换相同标识的块')}
        </label>
        <label>
          <input
            type="checkbox"
            disabled={pending}
            checked={useOrder}
            onChange={(e) => {
              order(e.target.checked)
              load(undefined)
            }}
          />
          {t('采用文件顺序')}
        </label>
        <input
          type="file"
          aria-label={t('导入提示块')}
          accept=".json"
          disabled={pending}
          onChange={(e) => {
            const f = e.target.files?.[0]
            if (f) void read(f)
            e.target.value = ''
          }}
        />
        {incoming && (
          <>
            <Report data={incoming} />
            {incoming.target !== preset ? (
              <small role="alert">{t('草稿已更新，请重新选择文件。')}</small>
            ) : (
              <button
                type="button"
                onClick={() => {
                  update(incoming.preset)
                  load(undefined)
                }}
              >
                {t('合并到当前草稿')}
              </button>
            )}
          </>
        )}
      </div>
    </details>
  )
}

export function BlockBudget({
  props,
  preset,
  source,
  measured,
}: {
  props: PanelProps
  preset: Preset
  source: PresetRef
  measured: (data: PromptReport) => void
}) {
  const t = useT()
  const [draft, setDraft] = useState('')
  const [busy, setBusy] = useState(false)
  const { chat } = props
  const active = useRef<AbortController | null>(null)
  useEffect(() => () => active.current?.abort(), [chat?.cursor.id])
  if (!chat) return <small>{t('打开会话后可计算分块用量。')}</small>
  async function preview() {
    if (!chat || busy) return
    const controller = new AbortController()
    active.current = controller
    const { signal } = controller
    setBusy(true)
    try {
      const result = await request<PromptReport>(
        `${chatPath(chat)}/prompt-preview`,
        'POST',
        {
          browser: browserContext(chat),
          revision: chat.cursor.revision,
          preset: { ...preset, source },
          operation: { type: 'ask', text: draft },
        },
        signal,
      )
      if (!signal.aborted) measured(result)
    } catch (e) {
      if (!signal.aborted) props.onError(e)
    } finally {
      controller.abort()
      active.current = null
      setBusy(false)
    }
  }
  return (
    <div className="stack">
      <label className="field">
        {t('试算输入')}
        <textarea rows={2} value={draft} onChange={(e) => setDraft(e.target.value)} maxLength={40000} />
      </label>
      <button type="button" disabled={busy || props.busy || !draft.trim()} onClick={() => void preview()}>
        {t('计算各块 Token')}
      </button>
      <small>{t('按草稿和当前分支静态试算，不执行预设脚本或浏览器动态注入，不保存、不调用模型。')}</small>
    </div>
  )
}
