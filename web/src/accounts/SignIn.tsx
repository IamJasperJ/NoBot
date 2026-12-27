import { faLock, faUser, faUserPlus } from '@fortawesome/free-solid-svg-icons'
import { useState } from 'react'
import { type AccessState, password, username } from '../../../shared/accounts.ts'
import { ApiError, request } from '../api.ts'
import { Icon } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { replaceSession } from './session.ts'
import './accounts.css'

export function CredentialsFields({ create = false }: { create?: boolean }) {
  const t = useT()
  return (
    <>
      <label className="field">
        {t('用户名')}
        <input
          name="username"
          autoCapitalize="off"
          autoCorrect="off"
          spellCheck={false}
          autoComplete="username"
          maxLength={32}
          required
        />
      </label>
      <label className="field">
        {t('密码')}
        <input
          type="password"
          name="password"
          autoComplete={create ? 'new-password' : 'current-password'}
          minLength={create ? 12 : 1}
          maxLength={256}
          required
        />
      </label>
      {create && <small>{t('用户名可用中英文、数字、点、短横线和下划线。密码至少 12 位。')}</small>}
    </>
  )
}

export function SignIn({ access }: { access: AccessState }) {
  const t = useT()
  const [invite, setInvite] = useState(false)
  const [error, fail] = useState('')
  const [pending, wait] = useState(false)
  const setup = access.setup
  const create = setup || invite
  const label = setup ? t('创建管理员') : invite ? t('使用邀请加入') : t('登录')
  return (
    <main className="signin">
      <section className="signin-sheet">
        <header>
          <span className="signin-brand">
            <Icon icon={create ? faUserPlus : faLock} size={15} /> NoBot
          </span>
          <h1>{label}</h1>
          {setup && <p>{t('第一个账号将管理此实例，并接管原有的聊天、角色和连接。')}</p>}
        </header>
        <form
          className="stack"
          key={label}
          onSubmit={async (event) => {
            event.preventDefault()
            if (pending) return
            const fields = Object.fromEntries(new FormData(event.currentTarget))
            if (
              !username.safeParse(fields.username).success ||
              (create && !password.safeParse(fields.password).success)
            ) {
              fail(t('请检查用户名和密码格式。'))
              return
            }
            wait(true)
            fail('')
            try {
              await request(setup ? '/access/setup' : invite ? '/access/redeem' : '/access', 'POST', fields)
              replaceSession()
            } catch (e) {
              if (setup && e instanceof ApiError && e.status === 409) return location.reload()
              fail(e instanceof Error ? e.message : t('无法连接到 NoBot。'))
              wait(false)
            }
          }}
        >
          <fieldset className="stack" disabled={pending}>
            {invite && (
              <label className="field">
                {t('邀请码')}
                <input name="code" autoComplete="one-time-code" type="password" required />
              </label>
            )}
            <CredentialsFields create={create} />
            {error && <p role="alert">{error}</p>}
            <button className="primary" type="submit" disabled={pending}>
              {pending ? t('请稍候…') : label}
            </button>
          </fieldset>
        </form>
        {!setup && (
          <button
            type="button"
            className="signin-switch"
            onClick={() => {
              setInvite(!invite)
              fail('')
            }}
            disabled={pending}
          >
            <Icon icon={invite ? faUser : faUserPlus} size={13} />
            {t(invite ? '返回登录' : '使用邀请码')}
          </button>
        )}
      </section>
    </main>
  )
}
