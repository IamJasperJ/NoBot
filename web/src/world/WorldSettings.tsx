import { faMap, faUserMinus } from '@fortawesome/free-solid-svg-icons'
import { useQueryClient } from '@tanstack/react-query'
import { type FormEvent, useState } from 'react'
import type { WorldSettings as Settings } from '../../../src/worlds/world.ts'
import { type PanelProps, request, useAction } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { Avatar, type Face, Listing } from '../library/controls.tsx'
import { people, selection } from '../queries/resources.ts'
import { loadDestination } from '../queries/resume.ts'
import { flip } from '../settings/controls.tsx'

function Fields({ value }: { value?: Settings }) {
  const t = useT()
  return (
    <>
      <label className="field">
        {t('世界名称')}
        <input name="name" maxLength={120} defaultValue={value?.name} required />
      </label>
      <label className="field">
        {t('剧情时间')}
        <input name="time" placeholder={t('第三年初秋，傍晚')} maxLength={160} defaultValue={value?.worldTime ?? ''} />
      </label>
      <label className="field">
        {t('世界描述')}
        <textarea name="description" rows={3} maxLength={40000} defaultValue={value?.description} />
      </label>
    </>
  )
}
function values(form: HTMLFormElement): Settings {
  const data = new FormData(form)
  const text = (name: string) => String(data.get(name) ?? '').trim()
  return { name: text('name'), description: text('description'), worldTime: text('time') || null }
}

export function WorldForm({ created, ...props }: PanelProps & { created: () => void }) {
  const t = useT()
  const cache = useQueryClient()
  const { pending, run } = useAction(props, ...selection, 'roster')
  const [actors, choose] = useState<string[]>([])
  const [picking, toggle] = useState(false)
  function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const settings = values(event.currentTarget)
    run(async () => {
      const world = await request<{ id: number }>('/worlds', 'POST', { ...settings, actors })
      await loadDestination(cache, world.id)
      created()
    })
  }
  return (
    <fieldset disabled={props.busy || pending} className="stack">
      <details onToggle={(e) => toggle(e.currentTarget.open)}>
        <summary>
          {t('加入已有角色')} · {actors.length}
        </summary>
        {picking && (
          <Listing<Face>
            path="/characters?archived=false"
            label={t('查找角色卡')}
            render={(actor) => (
              <label className="row">
                <input
                  type="checkbox"
                  checked={actors.includes(actor.id)}
                  disabled={actors.length >= 500 && !actors.includes(actor.id)}
                  onChange={() => choose(flip(actors, actor.id))}
                />
                {actor.name}
              </label>
            )}
          />
        )}
      </details>
      <form className="stack" onSubmit={create}>
        <Fields />
        <small>{t('自建世界按单线推进，不能切换分支或备选。')}</small>
        <button type="submit" className="primary">
          {t('创建世界')}
        </button>
      </form>
    </fieldset>
  )
}

export function WorldSettings(props: PanelProps) {
  const { world, app, open, busy } = props
  const t = useT()
  const confirm = useConfirm()
  const cache = useQueryClient()
  const { pending, run } = useAction(props, 'app', 'world', 'chat')
  const [base, setBase] = useState(world.world)
  const [filter, search] = useState('')
  const stale = base.updatedAt !== world.world.updatedAt
  if (world.rules.isDefault) return <p>{t('默认世界中的会话相互独立。')}</p>
  const path = `/worlds/${base.id}`
  const count = app.worlds.find((w) => w.id === base.id)?.chats
  const members = world.cast.filter((actor) =>
    actor.name.toLocaleLowerCase().includes(filter.trim().toLocaleLowerCase()),
  )
  async function removeMember(actor: Face) {
    if (
      !(await confirm({
        title: `${t('移出世界')} · ${actor.name}`,
        message: t('原卡会保留。移出后将清除这个世界的角色覆写与人设绑定，参与会话的角色无法移出。'),
        confirmLabel: t('移出世界'),
        danger: true,
      }))
    )
      return
    run(() => request(`${path}/cast/${actor.id}`, 'DELETE'), t('角色已移出世界'), people)
  }
  async function remove() {
    if (
      !(await confirm({
        title: `${t('删除世界')} · ${base.name}`,
        message: t(
          '这个世界的设定、世界书、地图、变量、群组资料及全部会话版本将永久删除，无法撤销。角色库中的原卡会保留。',
        ),
        confirmLabel: t('永久删除'),
        danger: true,
      }))
    )
      return
    run(
      async () => {
        await request(path, 'DELETE', { updatedAt: base.updatedAt })
        await loadDestination(cache, 1)
        open(null)
      },
      t('世界已删除'),
      people,
    )
  }
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const settings = values(e.currentTarget)
    run(
      () => request<typeof base>(path, 'PATCH', { updatedAt: base.updatedAt, settings }),
      (saved) => {
        setBase(saved)
        props.notify(t('世界设置已保存'))
      },
    )
  }
  return (
    <fieldset className="stack" disabled={pending || busy}>
      <div className="spread">
        <small>{t('剧情时间由你填写，仅同步给已开启时间同步的会话。')}</small>
        <button type="button" onClick={() => open('atlas')}>
          <Icon icon={faMap} />
          {t('世界地图')}
        </button>
      </div>
      <form className="stack" onSubmit={save} key={base.updatedAt}>
        <Fields value={base} />
        {stale && <small role="alert">{t('世界已在其他页面修改，请重新打开后再保存。')}</small>}
        <button type="submit" className="primary" disabled={stale}>
          {t('保存世界设置')}
        </button>
      </form>
      <details>
        <summary>
          {t('世界成员')} · {world.cast.length}
        </summary>
        <div className="stack">
          <button type="button" onClick={() => open('cast')}>
            {t('从角色库加入当前世界')}
          </button>
          <input
            type="search"
            value={filter}
            aria-label={t('搜索世界成员')}
            placeholder={t('搜索世界成员')}
            onChange={(e) => search(e.target.value)}
          />
          <ul className="library-list">
            {members.map((actor) => (
              <li key={actor.id} className="people-row">
                <Avatar person={actor} />
                <span className="library-name">{actor.name}</span>
                <IconButton
                  icon={faUserMinus}
                  label={`${t('移出世界')} · ${actor.name}`}
                  onClick={() => void removeMember(actor)}
                />
              </li>
            ))}
          </ul>
        </div>
      </details>
      <div className="spread">
        <small>{count !== 0 && t('清空会话后才能删除世界。')}</small>
        <button type="button" className="danger" disabled={count !== 0 || stale} onClick={() => void remove()}>
          {t('删除世界')}
        </button>
      </div>
    </fieldset>
  )
}
