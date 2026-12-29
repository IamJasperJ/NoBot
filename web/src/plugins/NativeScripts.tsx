import { useMutation } from '@tanstack/react-query'
import type { PluginValues, PluginView } from '../../../shared/plugins.ts'
import { type PanelProps, request } from '../api.ts'
import { useT } from '../i18n.ts'

export function NativeScripts({
  runner,
  active,
  props,
}: {
  runner: PluginView
  active?: PluginView
  props: PanelProps
}) {
  const t = useT()
  const toggle = useMutation({
    mutationFn: async (change: { enabled: boolean; values: PluginValues }) => {
      await request(`/plugins/${runner.id}`, 'PUT', { ...change, revision: runner.revision })
      await props.refresh(['plugins'])
    },
    onError: props.onError,
  })
  if (active)
    return (
      <small>
        {t('预设脚本由以下插件运行')} · {active.name}
      </small>
    )
  const { enabled, values } = toggle.isPending ? toggle.variables : runner
  const pending = props.busy || toggle.isPending
  return (
    <div className="stack">
      <label className="row">
        <input
          type="checkbox"
          disabled={pending}
          checked={enabled}
          onChange={(event) => toggle.mutate({ enabled: event.currentTarget.checked, values })}
        />
        {t('原生预设脚本')}
      </label>
      <small>{t('自动运行所选预设的脚本，可修改当前对话、共享变量、预设和会话世界书。仅使用可信预设。')}</small>
      <details>
        <summary>{t('附加权限')}</summary>
        {runner.settings.map(({ key, label }) => (
          <label className="row" key={key}>
            <input
              type="checkbox"
              disabled={pending}
              checked={values[key] === true}
              onChange={(event) =>
                toggle.mutate({ enabled, values: { ...values, [key]: event.currentTarget.checked } })
              }
            />
            {t(label)}
          </label>
        ))}
      </details>
      {runner.error && <small role="alert">{runner.error}</small>}
    </div>
  )
}
