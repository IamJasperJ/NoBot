import { faDownload, faFloppyDisk, faPen, faPlus, faRotate, faTrash, faUpload } from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { useLayoutEffect, useRef, useState } from 'react'
import {
  matchesProfile,
  type ProfileSummary,
  type ProfileWrite,
  profileData,
  type SavedProfile,
} from '../../../shared/plugin-form.ts'
import type { PluginValues, PluginView } from '../../../shared/plugins.ts'
import { request, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { readJSON, saveJSON } from '../settings/controls.tsx'

type Entry = SavedProfile & { incompatible?: boolean }
export function ProfileManager({
  plugin,
  values,
  patch,
  readOnly = false,
}: {
  plugin: PluginView
  values: PluginValues
  patch: (next: PluginValues) => boolean
  readOnly?: boolean
}) {
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const file = useRef<HTMLInputElement>(null)
  const { keys, label } = plugin.resources!.profileSet!
  const path = `/plugins/${plugin.id}/profiles`
  const { data: list = [], error, refetch } = useData<ProfileSummary[]>(path)
  const [selected, select] = useState<Entry>()
  const [name, rename] = useState('')
  const [failure, fail] = useState('')
  const [busy, wait] = useState(false)
  const current = Object.fromEntries(keys.map((k) => [k, values[k]!]))
  const changed = selected && !selected.incompatible && keys.some((k) => selected.values[k] !== values[k])
  const stale = selected && !list.some((row) => row.id === selected.id && row.revision === selected.revision)
  const valid = matchesProfile(plugin.settings, keys, current)
  const pending = useRef<AbortController | null>(null)
  const latest = useRef(values)
  useLayoutEffect(() => {
    latest.current = values
  }, [values])
  useLayoutEffect(() => () => pending.current?.abort(), [plugin.id, plugin.revision])
  const conflict = t('预设已变更或不兼容，请刷新检查。')
  async function apply(source: File | ProfileSummary | undefined) {
    fail('')
    if (!source) {
      select(undefined)
      rename('')
      return
    }
    const controller = new AbortController()
    pending.current = controller
    wait(true)
    try {
      let saved: Entry | undefined
      let data: Pick<Entry, 'name' | 'values'>
      if (source instanceof File) {
        data = profileData.parse(await readJSON(source, t))
      } else {
        const detail = await request<Entry | null>(`${path}/${source.id}`, 'GET', undefined, controller.signal)
        if (!detail || detail.revision !== source.revision) return fail(conflict)
        saved = detail
        data = detail
      }
      if (controller.signal.aborted) return
      if (!saved?.incompatible) {
        if (!matchesProfile(plugin.settings, keys, data.values))
          return fail(source instanceof File ? t('预设格式或字段无效。') : conflict)
        if (keys.some((k) => latest.current[k] !== values[k]) || !patch(data.values)) return fail(conflict)
      }
      select(saved)
      rename(data.name)
    } catch (error) {
      if (!controller.signal.aborted)
        fail(source instanceof File ? t('预设格式或字段无效。') : (error as Error).message)
    } finally {
      if (pending.current === controller) {
        pending.current = null
        wait(false)
      }
    }
  }

  async function save(write: ProfileWrite) {
    if (
      write.op !== 'create' &&
      !(await confirm({
        title: write.op === 'remove' ? t('删除预设') : t('更新预设'),
        message: selected!.name,
        danger: write.op === 'remove',
      }))
    )
      return
    wait(true)
    fail('')
    try {
      const result = await request<ProfileSummary | null>(path, 'POST', write)
      await cache.cancelQueries({ queryKey: [path], exact: true })
      const id = write.op === 'remove' ? write.id : result!.id
      cache.setQueryData<ProfileSummary[]>([path], (rows = []) => {
        const remaining = rows.filter((item) => item.id !== id)
        return result ? [...remaining, result].sort((a, b) => a.name.localeCompare(b.name)) : remaining
      })
      select(result && write.op !== 'remove' ? { ...result, values: write.values } : undefined)
      rename(result?.name ?? '')
    } catch (e) {
      fail((e as Error).message)
    } finally {
      wait(false)
    }
  }
  return (
    <fieldset disabled={busy} className="stack plugin-profiles">
      <div className="row">
        <label className="field">
          {label}
          {changed && ` · ${t('已修改')}`}
          <select
            value={selected?.id ?? ''}
            onChange={(e) => void apply(list.find((row) => row.id === e.target.value))}
          >
            <option value="">{t('请选择')}</option>
            {list.map((row) => (
              <option value={row.id} key={row.id}>
                {row.name}
                {selected?.id === row.id && selected.incompatible && ` (${t('不兼容')})`}
              </option>
            ))}
          </select>
        </label>
        <IconButton
          icon={faRotate}
          label={t('刷新预设')}
          onClick={() => {
            select(undefined)
            rename('')
            void refetch()
          }}
        />
      </div>
      {!readOnly && (
        <>
          <div className="row">
            <input
              aria-label={t('预设名称')}
              placeholder={t('预设名称')}
              maxLength={80}
              value={name}
              onChange={(e) => rename(e.target.value)}
            />
            <IconButton
              icon={faPlus}
              label={t('另存预设')}
              disabled={!valid || !name.trim()}
              onClick={() => void save({ op: 'create', name: name.trim(), values: current })}
            />
            <IconButton
              icon={faFloppyDisk}
              label={t('更新预设')}
              disabled={!valid || !selected || stale}
              onClick={() =>
                selected &&
                void save({
                  op: 'update',
                  id: selected.id,
                  revision: selected.revision,
                  name: selected.name,
                  values: current,
                })
              }
            />
            <IconButton
              icon={faPen}
              label={t('重命名预设')}
              disabled={!selected || selected.incompatible || stale || !name.trim() || name.trim() === selected.name}
              onClick={() =>
                selected &&
                void save({
                  op: 'update',
                  id: selected.id,
                  revision: selected.revision,
                  name: name.trim(),
                  values: selected.values,
                })
              }
            />
            <IconButton
              icon={faTrash}
              label={t('删除预设')}
              disabled={!selected || stale}
              onClick={() => selected && void save({ op: 'remove', id: selected.id, revision: selected.revision })}
            />
            <IconButton icon={faUpload} label={t('导入预设')} onClick={() => file.current?.click()} />
            <input
              ref={file}
              type="file"
              hidden
              accept=".json"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ''
                if (f) void apply(f)
              }}
            />
            <IconButton
              icon={faDownload}
              label={t('导出预设')}
              disabled={!valid || !name.trim()}
              onClick={() => saveJSON(name.trim(), { name: name.trim(), values: current })}
            />
          </div>
          <small>{t('选择或导入只修改草稿。预设管理操作独立保存。')}</small>
        </>
      )}
      {(failure || error || stale || selected?.incompatible) && (
        <small role="alert">{failure || error?.message || conflict}</small>
      )}
    </fieldset>
  )
}
