import { useState } from 'react'
import type { ManagedModel } from '../../../shared/accounts.ts'
import type { Endpoint } from '../../../shared/endpoints.ts'
import { type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'

export function Sharing({ endpoint, model, props }: { endpoint: Endpoint; model: string; props: PanelProps }) {
  const t = useT()
  const ask = useConfirm()
  const { data, error } = useData<ManagedModel[]>('/admin/models')
  const { pending, run } = useAction(props, 'connections')
  const [name, rename] = useState('')
  const list = data?.filter((item) => item.endpoint === endpoint.id) ?? []
  return (
    <details>
      <summary>
        {t('共享模型')} · {list.length}
      </summary>
      <div className="stack">
        <small>{t('成员可以使用此模型，费用由当前连接承担。服务地址和密钥不会显示给成员。')}</small>
        {error && <small role="alert">{error.message}</small>}
        <label className="field">
          {t('共享名称')}
          <input
            maxLength={80}
            value={name}
            placeholder={model || t('选择模型')}
            onChange={(event) => rename(event.target.value)}
          />
        </label>
        <button
          type="button"
          disabled={!data || !model || pending || props.busy || list.some((item) => item.model === model)}
          onClick={() =>
            run(
              () =>
                request('/admin/models', 'POST', {
                  endpoint: endpoint.id,
                  revision: endpoint.revision,
                  model,
                  name: name.trim() || model.slice(0, 80),
                }),
              () => {
                rename('')
                props.notify(t('已发布模型'))
              },
            )
          }
        >
          {t('发布模型')}
          {model && ` · ${model}`}
        </button>
        {list.map((item) => (
          <div key={item.id} className="spread account-line">
            <span>
              {item.name}
              <br />
              <small>{item.model}</small>
            </span>
            <button
              type="button"
              disabled={pending}
              onClick={async () => {
                if (
                  await ask({
                    title: `${t('取消共享')} · ${item.name}`,
                    message: t('取消后，使用此模型的成员需重新选择连接。'),
                    danger: true,
                    confirmLabel: t('取消共享'),
                  })
                )
                  run(() => request(`/admin/models/${item.id}`, 'DELETE'), t('已取消共享'))
              }}
            >
              {t('取消共享')}
            </button>
          </div>
        ))}
      </div>
    </details>
  )
}
