import { useState } from 'react'
import type { Directory, Invitation } from '../../../shared/accounts.ts'
import { type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { useT } from '../i18n.ts'
import { CredentialsFields } from './SignIn.tsx'
import { currentSession, replaceSession } from './session.ts'

function Members({ props }: { props: PanelProps }) {
  const t = useT()
  const { data, error } = useData<Directory>('/admin/accounts')
  const { pending, run } = useAction(props, 'accounts')
  const ask = useConfirm()
  const [invite, show] = useState<Invitation & { code: string }>()
  const [form, create] = useState(false)
  if (error) return <p role="alert">{error.message}</p>
  if (!data) return <small>{t('正在读取…')}</small>
  return (
    <div className="stack">
      <div className="spread">
        <strong>
          {t('成员管理')} · {data.members.length}
        </strong>
        <div className="row">
          <button type="button" disabled={pending} onClick={() => create(!form)}>
            {t(form ? '取消' : '创建成员')}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => run(() => request<Invitation & { code: string }>('/admin/invitations', 'POST'), show)}
          >
            {t('生成邀请码')}
          </button>
        </div>
      </div>
      {form && (
        <form
          className="stack account-box"
          onSubmit={(event) => {
            event.preventDefault()
            const fields = Object.fromEntries(new FormData(event.currentTarget))
            run(
              () => request('/admin/accounts', 'POST', fields),
              () => {
                create(false)
                props.notify(t('成员已创建'))
              },
            )
          }}
        >
          <CredentialsFields create />
          <button type="submit" className="primary" disabled={pending}>
            {t('确认创建')}
          </button>
        </form>
      )}
      {invite && (
        <section className="stack account-box">
          <small>{t('仅显示一次，24 小时内有效，使用后失效。')}</small>
          <input aria-label={t('邀请码')} readOnly value={invite.code} onFocus={(e) => e.target.select()} />
          <div className="row">
            <button
              type="button"
              onClick={async () => {
                try {
                  await navigator.clipboard.writeText(invite.code)
                  props.notify(t('已复制'))
                } catch {
                  props.notify(t('无法访问剪贴板，请手动复制。'), 'warning')
                }
              }}
            >
              {t('复制邀请码')}
            </button>
            <button type="button" onClick={() => show(undefined)}>
              {t('收起')}
            </button>
          </div>
        </section>
      )}
      {data.invitations.map((item) => (
        <div className="spread account-line" key={item.id}>
          <small>
            {t('邀请有效期至')} {new Date(item.expiresAt).toLocaleString()}
          </small>
          <button
            type="button"
            disabled={pending}
            onClick={() =>
              run(
                () => request(`/admin/invitations/${item.id}`, 'DELETE'),
                () => {
                  if (invite?.id === item.id) show(undefined)
                  props.notify(t('邀请已撤销'))
                },
              )
            }
          >
            {t('撤销邀请')}
          </button>
        </div>
      ))}
      {data.members.map((user) => (
        <div key={user.id} className="spread account-line">
          <span>{user.username}</span>
          {user.admin ? (
            <small>{t('管理员')}</small>
          ) : (
            <button
              type="button"
              disabled={pending}
              onClick={async () => {
                if (
                  !user.disabled &&
                  !(await ask({
                    title: `${t('停用账号')} · ${user.username}`,
                    message: t('将注销该成员的所有设备，已保存的数据会保留。'),
                    confirmLabel: t('停用账号'),
                    danger: true,
                  }))
                )
                  return
                run(
                  () => request(`/admin/accounts/${user.id}`, 'PATCH', { disabled: !user.disabled }),
                  t(user.disabled ? '账号已启用' : '账号已停用'),
                )
              }}
            >
              {t(user.disabled ? '启用账号' : '停用账号')}
            </button>
          )}
        </div>
      ))}
    </div>
  )
}

export function AccountSettings({ props }: { props: PanelProps }) {
  const t = useT()
  const user = currentSession()!.account
  const [editing, edit] = useState(false)
  const [pending, setPending] = useState(false)
  return (
    <section className="account stack">
      <div className="spread">
        <strong>
          {user.username} {user.admin && <small> · {t('管理员')}</small>}
        </strong>
        <div className="row">
          <button type="button" onClick={() => edit(!editing)}>
            {t(editing ? '取消' : '修改密码')}
          </button>
          <button
            type="button"
            disabled={pending}
            onClick={() => void request('/access', 'DELETE').then(replaceSession).catch(props.onError)}
          >
            {t('退出登录')}
          </button>
        </div>
      </div>
      {editing && (
        <form
          className="stack account-box"
          onSubmit={(event) => {
            event.preventDefault()
            const fields = Object.fromEntries(new FormData(event.currentTarget))
            if (pending) return
            setPending(true)
            void request('/access/password', 'PUT', fields)
              .then(replaceSession)
              .catch((e) => {
                setPending(false)
                props.notify(e instanceof Error ? e.message : t('无法连接到 NoBot。'), 'warning')
              })
          }}
        >
          <label className="field">
            {t('当前密码')}
            <input name="current" type="password" required autoComplete="current-password" />
          </label>
          <label className="field">
            {t('新密码')}
            <input
              type="password"
              name="password"
              minLength={12}
              maxLength={256}
              required
              autoComplete="new-password"
            />
          </label>
          <small>{t('密码至少 12 位，修改后其他设备将退出登录。')}</small>
          <button type="submit" className="primary" disabled={pending}>
            {t('保存密码')}
          </button>
        </form>
      )}
      {user.admin && <Members props={props} />}
    </section>
  )
}
