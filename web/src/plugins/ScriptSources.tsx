import { useMutation, useQueryClient } from '@tanstack/react-query'
import { useState } from 'react'
import type { ScriptSource } from '../../../src/prompt/script-sources.ts'
import { type Chat, chatPath, type PanelProps, request, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'

type Sources = { sources: ScriptSource[] }
export function ScriptSources({ chat, props, running }: { chat: Chat; props: PanelProps; running: boolean }) {
  const t = useT()
  const confirm = useConfirm()
  const [open, setOpen] = useState(false)
  const cache = useQueryClient()
  const path = `${chatPath(chat)}/script-sources`
  const sources = useData<Sources>(open ? path : null)
  const save = useMutation({
    mutationFn: async (body: Pick<ScriptSource, 'id' | 'kind' | 'fingerprint' | 'trusted'> & { enabled: string[] }) => {
      const result = await request<Sources>(path, 'PUT', { ...body, revision: chat.cursor.revision })
      cache.setQueryData([path], result)
      await props.refresh(['chat'])
    },
    onError: (error) => {
      props.onError(error)
      void sources.refetch()
    },
  })
  async function update(source: ScriptSource, trusted: boolean, change?: string) {
    const { kind, id, fingerprint, scripts } = source
    if (
      trusted &&
      !source.trusted &&
      !(await confirm({
        title: `${t('信任此来源？')} · ${source.name}`,
        message:
          kind === 'preset'
            ? t('启动后脚本可直接修改当前对话、共享变量、预设、正则和会话世界书。仅运行可信脚本。')
            : t('脚本将在此会话中运行，可读取公开聊天、变量、预设及世界书。只信任你了解的来源。'),
        confirmLabel: t('信任并运行'),
      }))
    )
      return
    const enabled = scripts.filter((s) => (change === s.id ? !s.enabled : s.enabled)).map((s) => s.id)
    save.mutate({ kind, id, fingerprint, trusted, enabled })
  }
  return (
    <details className="script-sources" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>{t('会话脚本')}</summary>
      {open && (
        <div className="stack">
          {!running && <small>{t('请先启用一个脚本执行器。')}</small>}
          {sources.isPending && <small>{t('加载中…')}</small>}
          {sources.error && <small role="alert">{sources.error.message}</small>}
          {sources.data?.sources.length === 0 && <small>{t('当前会话没有附带脚本。')}</small>}
          {!!sources.data?.sources.length && <small>{t('更改仅对此会话生效，会重新加载脚本。')}</small>}
          {sources.data?.sources.some((s) => s.kind === 'character') && (
            <small>{t('有角色脚本运行时，同一页面中的脚本共享受限权限。')}</small>
          )}
          {sources.data?.sources.map((s) => (
            <fieldset disabled={props.busy || save.isPending || sources.isFetching} key={s.kind + s.id}>
              <legend>
                {s.kind === 'character' ? t('角色') : t('预设')} · {s.name}
              </legend>
              {s.skipped > 0 && (
                <small role="alert">
                  {t('无法加载的脚本')} · {s.skipped}
                </small>
              )}
              <label>
                <input type="checkbox" checked={s.trusted} onChange={(e) => update(s, e.currentTarget.checked)} />
                {t('允许运行')}
              </label>
              {s.scripts.map((script) => (
                <div key={script.id}>
                  <label>
                    <input type="checkbox" checked={script.enabled} onChange={() => update(s, s.trusted, script.id)} />
                    {script.name || script.id}
                  </label>
                  {script.info && <small>{script.info}</small>}
                </div>
              ))}
            </fieldset>
          ))}
        </div>
      )}
    </details>
  )
}
