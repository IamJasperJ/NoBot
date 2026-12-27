import { faFileExport, faFileImport, faPlus, faTrashCan } from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { useEffect, useRef, useState } from 'react'
import { cssLimit, type ThemeInput, type ThemeRecord, type ThemeSummary, themeInput } from '../../../shared/themes.ts'
import { ApiError, request, useData } from '../api.ts'
import type { Look } from '../appearance.tsx'
import { useConfirm } from '../Confirm.tsx'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { readJSON, saveJSON } from '../settings/controls.tsx'
import { parseStyle, safeMode } from './sheet.ts'
import './themes.css'

interface Props {
  look: Look
  notify: (text: string) => void
}
interface Edit {
  base?: ThemeRecord
  value: ThemeInput
}
const path = '/themes'
const example = `.workspace { --quote: #e0a361; }
#chat [data-author="user"] .prose {
  font-style: italic;
}`

export function ThemePicker({ look, notify }: Props) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const list = useData<ThemeSummary[]>(path)
  const { value, theme, change, setPreview } = look
  const current = theme.data
  const [edit, setEdit] = useState<Edit>()
  const [pending, wait] = useState(false)
  const [failure, report] = useState('')
  const file = useRef<HTMLInputElement>(null)
  useEffect(() => () => setPreview(null), [setPreview])

  function show(next?: Edit) {
    report('')
    setPreview(null)
    setEdit(next)
  }
  function update(patch: Partial<ThemeInput>) {
    if (edit) show({ ...edit, value: { ...edit.value, ...patch } })
  }
  async function action(work: () => Promise<void>) {
    if (pending) return
    report('')
    wait(true)
    try {
      await work()
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        await list.refetch()
        if (current) await theme.refetch()
      }
      report(error instanceof Error && error.message ? error.message : t('主题操作失败。'))
    } finally {
      wait(false)
    }
  }
  function choose(choice: string) {
    show()
    if (choice === 'dark' || choice === 'light') change({ themeId: null, colorScheme: choice })
    else change({ themeId: choice })
  }
  function save() {
    if (!edit) return
    void action(async () => {
      const { base } = edit
      const input = themeInput.safeParse(edit.value)
      if (!input.success) throw new Error(t('请检查主题名称和 CSS 长度。'))
      parseStyle(input.data.css, t)
      const saved = base
        ? await request<ThemeRecord>(`${path}/${base.id}`, 'PUT', { ...input.data, revision: base.revision })
        : await request<ThemeRecord>(path, 'POST', input.data)
      cache.setQueryData([`${path}/${saved.id}`], saved)
      change({ themeId: saved.id, colorScheme: saved.colorScheme })
      show()
      await list.refetch()
      notify(t('主题已保存'))
    })
  }
  async function remove() {
    if (
      !current ||
      !(await confirm({
        title: `${t('删除主题')} · ${current.name}`,
        message: t('从服务端删除此主题？所有设备都将无法再选择它。'),
        confirmLabel: t('永久删除'),
        danger: true,
      }))
    )
      return
    void action(async () => {
      await request(`${path}/${current.id}`, 'DELETE', { revision: current.revision })
      change({ themeId: null })
      show()
      await list.refetch()
      notify(t('主题已删除'))
    })
  }
  function load(source: File) {
    void action(async () => {
      if (source.size > 4 * cssLimit) throw new Error(t('文件过大。'))
      const data = source.name.toLowerCase().endsWith('.css')
        ? { name: source.name.slice(0, -4), colorScheme: value.colorScheme, css: await source.text() }
        : await readJSON(source, t)
      const parsed = themeInput.safeParse(data)
      if (!parsed.success) throw new Error(t('主题文件格式无效。'))
      show({ value: parsed.data })
    })
  }
  const saved = current && { name: current.name, css: current.css, colorScheme: current.colorScheme }
  return (
    <fieldset className="stack custom-themes" disabled={pending}>
      <div className="theme-tools">
        <select
          aria-label={t('主题')}
          disabled={!!edit}
          value={value.themeId ?? value.colorScheme}
          onChange={(e) => choose(e.target.value)}
        >
          <option value="dark">Dark</option>
          <option value="light">Light</option>
          {list.data?.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
          {value.themeId && !list.data?.some((item) => item.id === value.themeId) && (
            <option value={value.themeId}>{current?.name ?? (theme.isLoading ? t('加载中…') : t('主题不可用'))}</option>
          )}
        </select>
        <IconButton
          label={t('新建主题')}
          icon={faPlus}
          disabled={!!edit}
          onClick={() => show({ value: { name: '', colorScheme: value.colorScheme, css: '' } })}
        />
        <IconButton label={t('导入主题')} icon={faFileImport} disabled={!!edit} onClick={() => file.current?.click()} />
        <input
          hidden
          ref={file}
          type="file"
          aria-label={t('选择主题文件')}
          accept=".json,.css"
          onChange={(e) => {
            const source = e.target.files?.[0]
            e.target.value = ''
            if (source) load(source)
          }}
        />
      </div>
      {current && saved && !edit && (
        <div className="theme-tools">
          <button type="button" onClick={() => show({ base: current, value: saved })}>
            {t('编辑主题')}
          </button>
          <IconButton label={t('导出主题')} icon={faFileExport} onClick={() => saveJSON(saved.name, saved)} />
          <IconButton label={t('删除主题')} icon={faTrashCan} onClick={remove} />
        </div>
      )}
      {list.error && <small role="alert">{list.error.message || t('无法读取主题列表。')}</small>}
      {edit && (
        <div className="stack theme-editor">
          <label>
            {t('主题名称')}
            <input maxLength={80} value={edit.value.name} onChange={(e) => update({ name: e.target.value })} />
          </label>
          <label>
            {t('基础配色')}
            <select
              value={edit.value.colorScheme}
              onChange={(e) => update({ colorScheme: e.target.value === 'light' ? 'light' : 'dark' })}
            >
              <option value="dark">Dark</option>
              <option value="light">Light</option>
            </select>
          </label>
          <label>
            {t('自定义 CSS')}
            <textarea
              dir="ltr"
              rows={10}
              spellCheck={false}
              placeholder={example}
              maxLength={cssLimit}
              value={edit.value.css}
              onChange={(e) => update({ css: e.target.value })}
            />
          </label>
          <details>
            <summary>{t('常用选择器')}</summary>
            <code>.toolbar · .panel · #chat · .composer · .avatar · .spoken</code>
            <pre>{example}</pre>
          </details>
          <small>{t('只预览或启用可信样式。若界面无法操作，请用 ?safe=1 打开。')}</small>
          <small>{t('主题保存在服务端，选择只影响当前设备。')}</small>
          <div className="row">
            <button
              type="button"
              disabled={safeMode}
              onClick={() =>
                void action(async () => {
                  if (look.preview) setPreview(null)
                  else {
                    parseStyle(edit.value.css, t)
                    setPreview(edit.value)
                  }
                })
              }
            >
              {look.preview ? t('取消预览') : t('预览样式')}
            </button>
            <button
              type="button"
              disabled={safeMode}
              onClick={() =>
                void action(async () => {
                  parseStyle(edit.value.css, t)
                  setPreview({ ...edit.value, full: true })
                })
              }
            >
              {t('查看整页效果')}
            </button>
            <button type="button" className="primary" disabled={!edit.value.name.trim()} onClick={save}>
              {t('保存并使用')}
            </button>
            <button type="button" onClick={() => show()}>
              {t('取消')}
            </button>
          </div>
        </div>
      )}
      {failure && <small role="alert">{failure}</small>}
    </fieldset>
  )
}
