import { faStar } from '@fortawesome/free-solid-svg-icons'
import { type FormEvent, useMemo, useState } from 'react'
import { groupGeneration } from '../../../shared/group.ts'
import type { GroupProfiles } from '../../../src/chats/group-profiles.ts'
import type { ChatSummary } from '../../../src/chats/timeline.ts'
import { chatPath, type PanelProps, request, useAction, useData } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { selection } from '../queries/resources.ts'
import { AvatarImage } from '../workspace/face.tsx'
import { Avatar, ChatPreview, type Face, Listing } from './controls.tsx'
import { GroupMembers, type GroupPlan } from './GroupMembers.tsx'
import { PersonaCandidates } from './PersonaCandidates.tsx'
import { Portrait, Tags } from './ProfileFields.tsx'

type Summary = ReturnType<GroupProfiles['list']>[number]
type Profile = ReturnType<GroupProfiles['get']>
type Page = 'new' | 'list' | { id: string; edit: boolean }
type Props = { props: PanelProps; path: string; show: (next: Page) => void }

function facesFor(ids: string[], cast: Map<string, Face>) {
  return ids.flatMap((id) => {
    const face = cast.get(id)
    return face ? [face] : []
  })
}

function Collage({ faces }: { faces: Face[] }) {
  const photos = faces.filter((f) => f.avatar)
  const tiles = (photos.length ? photos : faces).slice(0, 4)
  return (
    <span className="group-collage" data-size={tiles.length} aria-hidden="true">
      {tiles.length ? (
        tiles.map((f) => <span key={f.id}>{f.avatar ? <AvatarImage image={f.avatar} /> : Array.from(f.name)[0]}</span>)
      ) : (
        <span>+</span>
      )}
    </span>
  )
}

export function GroupPortrait({ faces, avatar }: { faces: Face[]; avatar?: string | null }) {
  return (
    <span className="avatar group-picture" aria-hidden="true">
      {avatar ? <AvatarImage image={avatar} /> : <Collage faces={faces} />}
    </span>
  )
}

function GroupEditor({ props, path, show, profile }: Props & { profile?: Profile }) {
  const t = useT()
  const { run, pending } = useAction(props, ...selection, 'roster')
  const [plan, setPlan] = useState<GroupPlan>(() => ({
    actors: profile?.actors ?? [],
    muted: profile?.muted ?? [],
    generation: profile?.generation ?? groupGeneration.parse({}),
    mode: profile?.mode ?? 'natural',
    allowSelfReplies: profile?.allowSelfReplies ?? false,
  }))
  const [player, bind] = useState(profile?.player)
  const [choices, setChoices] = useState(profile?.candidates ?? [])
  const available = props.world.cast.filter((p) => !plan.actors.includes(p.id) && p.id !== player)
  const candidates = choices.filter((id) => !plan.actors.includes(id) && id !== player)
  const cast = useMemo(() => new Map(props.world.cast.map((p) => [p.id, p])), [props.world.cast])
  const missing = !!player && !cast.has(player)
  const unavailable = profile?.unavailable.filter((item) => plan.actors.includes(item.id)) ?? []
  function save(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    const form = new FormData(e.currentTarget)
    run(async () => {
      const file = form.get('avatar')
      const avatar =
        file instanceof File && file.size
          ? (await request<{ url: string }>('/images', 'POST', file)).url
          : form.has('remove')
            ? null
            : (profile?.avatar ?? null)
      const input = {
        ...plan,
        name: form.get('name'),
        description: form.get('description'),
        player,
        candidates,
        avatar,
        tags: form.getAll('tags'),
        scene: form.get('scene'),
        favorite: form.has('favorite'),
      }
      const result = profile
        ? await request<Profile>(`${path}/${profile.id}`, 'PUT', { revision: profile.revision, profile: input })
        : await request<Profile>(path, 'POST', input)
      show({ id: result.id, edit: false })
    }, t('群组资料已保存'))
  }
  return (
    <form className="stack" onSubmit={save}>
      <div className="card-controls">
        <Portrait image={profile?.avatar}>
          <Collage faces={facesFor(plan.actors, cast)} />
        </Portrait>
        <div className="stack">
          <label className="field">
            {t('群组名称')}
            <input type="text" name="name" required maxLength={120} defaultValue={profile?.name} />
          </label>
          <label className="row">
            <input type="checkbox" name="favorite" defaultChecked={profile?.favorite} />
            {t('收藏群组')}
          </label>
        </div>
      </div>
      <Tags initial={profile?.tags ?? []} group />
      <label className="field">
        {t('群组简介')}
        <textarea name="description" rows={2} maxLength={4000} defaultValue={profile?.description} />
      </label>
      <small>{t('简介仅用于群组管理。默认成员和发言设置只用于新会话。')}</small>
      <details>
        <summary>{t('默认场景')}</summary>
        <textarea name="scene" rows={3} maxLength={40000} aria-label={t('默认场景')} defaultValue={profile?.scene} />
      </details>
      <label className="field">
        {t('群组默认人设')}
        <select
          value={player === undefined ? 'auto' : (player ?? 'none')}
          onChange={(e) =>
            bind(e.target.value === 'auto' ? undefined : e.target.value === 'none' ? null : e.target.value)
          }
        >
          <option value="auto">{t('跟随默认人设')}</option>
          <option value="none">{t('不使用人设')}</option>
          {missing && (
            <option disabled value={player!}>
              {t('人设不可用')}
            </option>
          )}
          {props.world.cast
            .filter((c) => !plan.actors.includes(c.id))
            .map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
        </select>
      </label>
      <PersonaCandidates
        available={available}
        value={candidates}
        change={setChoices}
        disabled={props.busy || pending}
      />
      <GroupMembers
        value={plan}
        change={setPlan}
        world={props.world}
        playerId={player}
        unavailable={profile?.unavailable}
      />
      {unavailable.length > 0 && <small role="alert">{t('请先移除或恢复已归档的成员。')}</small>}
      {plan.actors.length < 2 && <small>{t('请至少选择两位角色。')}</small>}
      <div className="library-bar">
        <button
          type="button"
          disabled={pending}
          onClick={() => show(profile ? { id: profile.id, edit: false } : 'list')}
        >
          {t('取消')}
        </button>
        <button
          type="submit"
          className="primary"
          disabled={pending || props.busy || plan.actors.length < 2 || !!unavailable.length || missing}
        >
          {t('保存群组')}
        </button>
      </div>
    </form>
  )
}

function GroupDetail({ props, path, show, page }: Props & { page: Extract<Page, object> }) {
  const t = useT()
  const confirm = useConfirm()
  const { pending, run } = useAction(props, ...selection, 'roster')
  const root = `${path}/${page.id}`
  const { data: group, error } = useData<Profile>(root)
  const locked = props.busy || pending
  const world = props.world.world.id
  if (group && page.edit)
    return <GroupEditor props={props} path={path} show={show} key={group.revision} profile={group} />
  const cast = new Map(props.world.cast.map((m) => [m.id, m]))
  const ready = group && group.actors.length >= 2 && !group.unavailable.length && !group.playerUnavailable
  return (
    <>
      <button type="button" disabled={pending} onClick={() => show('list')}>
        {t('返回群组列表')}
      </button>
      {error ? (
        <small role="alert">{error.message || t('读取失败，请重试。')}</small>
      ) : !group ? (
        <small>{t('加载中…')}</small>
      ) : (
        <>
          <div className="group-heading library-bar">
            <GroupPortrait faces={facesFor(group.actors, cast)} avatar={group.avatar} />
            <div className="stack">
              <strong className="library-name">{group.name}</strong>
              {group.tags.length > 0 && <small>{group.tags.join(' · ')}</small>}
            </div>
            <IconButton
              icon={faStar}
              aria-pressed={group.favorite}
              label={t(group.favorite ? '取消收藏群组' : '收藏群组')}
              disabled={locked || !ready}
              onClick={() => {
                const { id: _id, revision, unavailable: _missing, playerUnavailable: _player, ...profile } = group
                run(() => request(root, 'PUT', { revision, profile: { ...profile, favorite: !group.favorite } }))
              }}
            />
          </div>
          {group.description && <span className="group-description">{group.description}</span>}
          <small>
            {t('群组默认人设')} ·{' '}
            {group.player === undefined
              ? t('跟随默认人设')
              : group.player === null
                ? t('不使用人设')
                : (cast.get(group.player)?.name ?? t('人设不可用'))}
          </small>
          <div className="group-roster">
            {group.actors.map((id) => {
              const actor = cast.get(id)
              return (
                <span key={id} data-muted={group.muted.includes(id)}>
                  {actor && <Avatar person={actor} />}
                  {actor?.name ?? t('不可用的成员')}
                  {group.muted.includes(id) && <small>{t('静音')}</small>}
                </span>
              )
            })}
          </div>
          <div className="library-bar">
            <button type="button" disabled={locked} onClick={() => show({ id: group.id, edit: true })}>
              {t('编辑群组')}
            </button>
            <button
              type="button"
              disabled={locked}
              onClick={async () => {
                if (
                  await confirm({
                    title: t('删除群组'),
                    message: t('删除群组资料并解除关联，所有会话和剧情都会保留。'),
                    confirmLabel: t('删除群组'),
                    danger: true,
                  })
                )
                  run(async () => {
                    await request(root, 'DELETE', { revision: group.revision })
                    show('list')
                  }, t('群组已删除'))
              }}
            >
              {t('删除群组')}
            </button>
          </div>
          {ready ? (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault()
                const form = new FormData(e.currentTarget)
                const title = String(form.get('title')).trim() || undefined
                const choice = form.get('player')
                const player = choice === 'none' ? null : choice || undefined
                run(async () => {
                  await request(`${root}/chats`, 'POST', { title, player, revision: group.revision })
                  props.open(null)
                })
              }}
            >
              {group.candidates.length > 0 && (
                <label className="field">
                  {t('本次对话的人设')}
                  <select key={group.revision} name="player" defaultValue="">
                    <option value="">{t('群组默认人设')}</option>
                    {group.candidates.map((id) => (
                      <option key={id} value={id}>
                        {cast.get(id)?.name ?? t('人设不可用')}
                      </option>
                    ))}
                    <option value="none">{t('不使用人设')}</option>
                  </select>
                </label>
              )}
              <input name="title" aria-label={t('新会话标题')} placeholder={t('新会话标题')} maxLength={120} />
              <button type="submit" className="primary" disabled={locked}>
                {t('在此群组新开会话')}
              </button>
            </form>
          ) : (
            <small role="alert">{t('群组成员不足或已归档，请先编辑群组。')}</small>
          )}
          <Listing<ChatSummary>
            path={`/worlds/${world}/chats?group=${page.id}`}
            label={t('搜索群内会话')}
            render={(row) => (
              <button
                type="button"
                className="list-item recent-chat"
                disabled={locked}
                aria-pressed={row.id === props.chat?.cursor.id}
                onClick={() => void props.select(world, row.id).catch(props.onError)}
              >
                <span className="stack chat-summary">
                  <span className="library-name">{row.title}</span>
                  <small>{new Date(row.updatedAt).toLocaleString()}</small>
                  <ChatPreview chat={row} />
                </span>
              </button>
            )}
          />
        </>
      )}
    </>
  )
}

export function Groups(props: PanelProps) {
  const t = useT()
  const { chat, world } = props
  const { run, pending } = useAction(props, ...selection, 'roster')
  const root = `/worlds/${world.world.id}/groups`
  const [page, show] = useState<Page>()
  const [favorites, starred] = useState(false)
  const cast = useMemo(() => new Map(world.cast.map((p) => [p.id, p])), [world.cast])
  const locked = pending || props.busy
  const shared = { props, path: root, show }
  return (
    <section className="stack group-library">
      <div className="library-bar">
        <button type="button" aria-expanded={!!page} onClick={() => show(page ? undefined : 'list')}>
          {t('群组管理')}
        </button>
        {chat?.group ? (
          <button type="button" className="library-name" onClick={() => show({ id: chat.group!.id, edit: false })}>
            {t('当前群组')} · {chat.group.name}
          </button>
        ) : (
          chat &&
          chat.members.filter((m) => m.controller === 'ai').length > 1 && (
            <button
              type="button"
              disabled={locked}
              onClick={() =>
                run(
                  () => request(`${chatPath(chat)}/group`, 'POST', { revision: chat.cursor.revision }),
                  t('群组资料已保存'),
                )
              }
            >
              {t('保存为群组')}
            </button>
          )
        )}
      </div>
      {page === 'list' ? (
        <Listing<Summary>
          key={String(favorites)}
          path={favorites ? `${root}?favorite=true` : root}
          label={t('搜索群组')}
          actions={
            <>
              <IconButton
                icon={faStar}
                label={t('仅看收藏群组')}
                aria-pressed={favorites}
                onClick={() => starred(!favorites)}
              />
              <button type="button" disabled={locked} onClick={() => show('new')}>
                {t('新建群组')}
              </button>
            </>
          }
          render={(group) => (
            <button type="button" className="list-item" onClick={() => show({ id: group.id, edit: false })}>
              <GroupPortrait faces={facesFor(group.actors, cast)} avatar={group.avatar} />
              <span className="stack group-summary">
                <span className="library-name">{group.name}</span>
                <small>
                  {t('成员')} {group.members} · {t('会话')} {group.chats}
                </small>
                {group.tags.length > 0 && <small className="library-name">{group.tags.join(' · ')}</small>}
              </span>
              {group.favorite && <Icon icon={faStar} className="group-favorite" size={13} />}
            </button>
          )}
        />
      ) : page === 'new' ? (
        <GroupEditor {...shared} />
      ) : (
        page && <GroupDetail key={page.id} {...shared} page={page} />
      )}
    </section>
  )
}
