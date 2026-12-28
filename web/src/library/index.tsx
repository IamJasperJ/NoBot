import {
  faCheck,
  faFileImport,
  faFilterCircleXmark,
  faImage,
  faLink,
  faList,
  faListUl,
  faLockOpen,
  faMagnifyingGlass,
  faPencil,
  faPersonCircleQuestion,
  faPlus,
  faStar,
  faTableCellsLarge,
  faTags,
  faTrashCan,
  faUserPlus,
  faUsers,
  faUsersGear,
  faXmark,
} from '@fortawesome/free-solid-svg-icons'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { type Dispatch, type ReactNode, type SetStateAction, useRef, useState } from 'react'
import type { Character } from '../../../src/characters/character.ts'
import type { cardImpact } from '../../../src/characters/removal.ts'
import type { ChatParticipant } from '../../../src/chats/participant.ts'
import type { WorldCharacter } from '../../../src/worlds/overrides.ts'
import { chatPath, type PanelProps, request, useAction, useData } from '../api.ts'
import { ConfirmDialog } from '../Confirm.tsx'
import { drafts } from '../chat/drafts.ts'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { people } from '../queries/resources.ts'
import { Card } from './Card.tsx'
import { cardFiles, useCardImport } from './CardImport.tsx'
import { Avatar, type Face, Listing, Pagination, start } from './controls.tsx'
import { ArchivedCards } from './ManageCard.tsx'
import { type GreetingPreview, type Opening, OpeningDialog } from './OpeningDialog.tsx'

export { Chats } from './Chats.tsx'

type PeopleProps = PanelProps & {
  editor?: string | null
  edit: Dispatch<SetStateAction<string | null | undefined>>
  persona: boolean
}

type RemovalTarget = Pick<Character, 'id' | 'name'> & { updatedAt?: number }
type RemovalPreview = ReturnType<typeof cardImpact>['preview']

function ConfirmRemoval({
  target,
  disabled,
  close,
  remove,
}: {
  target: RemovalTarget
  disabled: boolean
  close: () => void
  remove: (preview: RemovalPreview, deleteDirect: boolean) => void
}) {
  const t = useT()
  const [include, toggle] = useState(false)
  const path = `/characters/${target.id}/removal`
  // Re-fetch the associated scope for each confirmation and bind the submission to the preview the user saw.
  const { data, error, isFetching } = useQuery({
    queryKey: ['card-removal', target.id],
    queryFn: ({ signal }) => request<RemovalPreview>(path, 'GET', undefined, signal),
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    gcTime: 0,
  })
  const stale = data && target.updatedAt !== undefined && data.updatedAt !== target.updatedAt
  return (
    <ConfirmDialog
      title={t('删除角色卡')}
      confirmLabel={t('永久删除')}
      danger
      disabled={disabled || isFetching || !data || !!stale || !!error}
      onDecision={(confirmed) => (confirmed && data ? remove(data, include && data.direct > 0) : close())}
      message={
        <>
          <strong>{data?.name ?? target.name}</strong>
          {error ? (
            <p role="alert">{error.message || t('读取失败，请重试。')}</p>
          ) : stale ? (
            <p role="alert">{t('原卡已在别处修改，请返回列表后重新打开。')}</p>
          ) : data ? (
            <>
              {data.name !== target.name && (
                <small>
                  {t('当前显示名称')} · {target.name}
                </small>
              )}
              <small>
                {t('关联自建世界')} · {data.worlds}　{t('关联会话')} · {data.chats}
              </small>
              <p>
                {t('将永久删除原卡、所有世界和会话中的绑定与覆写，以及角色私有数据。若它是默认人设，该设置也会清除。')}
              </p>
              {data.direct > 0 && (
                <>
                  <label>
                    <input type="checkbox" checked={include} onChange={(e) => toggle(e.target.checked)} />
                    {t('同时删除关联单聊及其全部分支')} · {data.direct}
                  </label>
                  <small>{t('仅包括该角色作为唯一 AI 的单聊。单聊绑定的地点和地标也会删除。')}</small>
                </>
              )}
              {data.chats > 0 && <small>{t('群聊始终保留。保留的会话中，历史消息和原署名不变。')}</small>}
              <strong className="danger">{t('此操作无法撤销。')}</strong>
            </>
          ) : (
            <small>{t('加载中…')}</small>
          )}
        </>
      }
    />
  )
}

export function Characters({ lock, dismiss, ...props }: PanelProps & { lock: ReactNode; dismiss: ReactNode }) {
  const t = useT()
  const [editor, edit] = useState<string | null>()
  const actors = props.chat?.members.filter((m) => m.controller === 'ai') ?? []
  return (
    <>
      <header className="cast-head">
        <div>
          {lock}
          <IconButton icon={faListUl} size={16} label={t('角色列表')} onClick={() => edit(undefined)} />
        </div>
        <div className="quick-cast">
          {actors.length === 0 ? (
            <small>
              <Icon icon={faStar} size={12} /> {t('当前会话的角色会显示在这里')}
            </small>
          ) : (
            actors.map((m) => (
              <button
                type="button"
                className="quick-person"
                key={m.id}
                title={m.data.name}
                aria-label={`${t('查看角色')} · ${m.data.name}`}
                onClick={() => edit(m.characterId)}
              >
                <Avatar person={m.data} />
              </button>
            ))
          )}
        </div>
        {dismiss}
      </header>
      <section className="panel-body">
        <People {...props} persona={false} editor={editor} edit={edit} />
      </section>
    </>
  )
}
export function Personas(props: PanelProps) {
  const [editor, edit] = useState<string | null>()
  return <People {...props} persona editor={editor} edit={edit} />
}

function CurrentPersona({
  world,
  chat,
  app,
  edit,
  clear,
  disabled,
}: Pick<PanelProps, 'world' | 'chat' | 'app'> & {
  edit: (id: string) => void
  clear: () => void
  disabled: boolean
}) {
  const t = useT()
  const human = chat?.members.find((m) => m.controller === 'human')
  const id = chat ? human?.characterId : app.settings.defaultPersona
  const person = world.cast.find((p) => p.id === id)
  const { data, error } = useData<WorldCharacter | ChatParticipant>(
    human && chat
      ? `${chatPath(chat)}/members/${human.id}`
      : person
        ? `/worlds/${world.world.id}/cast/${person.id}`
        : null,
  )
  const profile = data?.data
  return (
    <section className="stack persona-info">
      <h4 className="standout">{t('当前人设')}</h4>
      <div className="library-bar">
        <strong className="library-name muted">
          {profile?.name ?? human?.data.name ?? person?.name ?? t('不使用人设')}
        </strong>
        {id && (profile || person) && <IconButton icon={faPencil} label={t('编辑当前人设')} onClick={() => edit(id)} />}
      </div>
      {error ? (
        <p role="alert">{error.message || t('读取失败，请重试。')}</p>
      ) : (
        <label className="field">
          <strong>{t('人设描述')}</strong>
          <textarea readOnly rows={8} value={profile?.description ?? ''} placeholder={t('暂无描述')} />
        </label>
      )}
      <h4 className="standout">{t('人设选择')}</h4>
      <small>{chat ? t('点选本次人设。星标设为新对话的默认人设。') : t('点选或取消默认人设。')}</small>
      {chat && (
        <button type="button" disabled={!id || disabled} onClick={clear}>
          <Icon icon={faLockOpen} />
          {t('不使用人设')}
        </button>
      )}
    </section>
  )
}

function People(props: PeopleProps) {
  const t = useT()
  const cache = useQueryClient()
  const { world, chat, persona, app } = props
  const { run, pending } = useAction(props, ...people)
  const picker = useRef<HTMLInputElement>(null)
  const [remote, showRemote] = useState(false)
  const { editor, edit } = props
  // A slow import or save must not dismiss a different card opened from the quick-access bar.
  const back = () => edit((current) => (current === editor ? undefined : current))
  const [group, pick] = useState<string[] | null>(null)
  const [choice, ask] = useState<Opening>()
  const [target, confirmRemoval] = useState<RemovalTarget>()
  const [filter, search] = useState('')
  const [searching, showSearch] = useState(persona)
  const [descending, reverse] = useState(false)
  const [scope, setScope] = useState<string>()
  const [tag, setTag] = useState<string>()
  const tags = useData<{ tag: string; ids: string[] }[]>(
    tag === undefined ? null : `/characters/tags?world=${world.world.id}`,
  )
  const matched = tag ? new Set(tags.data?.find((entry) => entry.tag === tag)?.ids) : null
  const [grid, setGrid] = useState(false)
  const [limit, setLimit] = useState(persona ? 5 : 50)
  const [page, turn] = useState(0)
  const [joining, join] = useState(false)
  const active = chat?.members.filter((m) => m.controller === 'ai') ?? []
  const player = chat ? chat.members.find((m) => m.controller === 'human')?.characterId : app.settings.defaultPersona
  const members = joining ? new Set(world.cast.map((c) => c.id)) : null
  const name = filter.trim().toLocaleLowerCase()
  const filters = [
    { label: t('默认人设'), icon: faStar, match: (p: Face) => p.id === app.settings.defaultPersona },
    {
      label: t('当前会话'),
      icon: faUsers,
      match: (p: Face) => chat?.members.some((m) => m.controller && m.characterId === p.id),
    },
    { label: t('有头像'), icon: faImage, match: (p: Face) => !!p.avatar },
  ]
  const selectedFilter = filters.find((f) => f.icon.iconName === scope)
  const cards = world.cast.filter(
    (c) =>
      (!matched || matched.has(c.id)) &&
      c.name.toLocaleLowerCase().includes(name) &&
      (!selectedFilter || selectedFilter.match(c)),
  )
  if (descending) cards.reverse()
  const current = Math.min(page, Math.max(0, Math.ceil(cards.length / limit) - 1))
  const offset = current * limit
  const root = `/worlds/${world.world.id}`
  function filterBy(value: string) {
    search(value)
    turn(0)
  }
  async function add(person: Face) {
    if (!world.rules.isDefault) await request(`${root}/cast/${person.id}`, 'POST')
    join(false)
    setScope(undefined)
    setTag(undefined)
    filterBy(world.cast.length < limit ? '' : person.name)
    if (world.cast.length >= limit) showSearch(true)
  }
  async function created(person: Character) {
    try {
      await add(person)
    } catch (error) {
      back()
      throw new Error(t('原卡已保存，未能加入此世界，请从角色库添加。'), { cause: error })
    }
  }
  function bind(id: string | null) {
    if (!chat) return
    const roster = {
      player: id,
      actors: active.map((m) => m.characterId),
      muted: active.filter((m) => m.muted).map((m) => m.characterId),
    }
    run(
      () => request(chatPath(chat), 'PATCH', { revision: chat.cursor.revision, options: {}, roster }),
      t('已切换人设'),
    )
  }
  function favorite(id: string) {
    run(
      () => request('/app-settings', 'PATCH', { defaultPersona: app.settings.defaultPersona === id ? null : id }),
      t('已更新默认人设'),
    )
  }
  const importer = useCardImport(props, async (person) => {
    showRemote(false)
    await created(person)
    const scripts = person.extensions.regex_scripts
    props.notify(
      Array.isArray(scripts) && scripts.length
        ? `${t('已导入角色卡')} · ${t('内置正则')} × ${scripts.length} · ${t('在「会话菜单 → 正则规则」中启用。')}`
        : t('已导入角色卡'),
    )
  })
  const preview = useMutation({
    mutationFn: (id: string) => request<GreetingPreview>(`${root}/cast/${id}/greetings`),
    gcTime: 0,
    onError: props.onError,
  })
  const disabled = pending || props.busy || importer.pending || preview.isPending
  function choose(id: string) {
    if (group) pick(group.includes(id) ? group.filter((k) => k !== id) : [...group, id])
    else if (!persona)
      preview.mutate(id, {
        onSuccess(result) {
          if (result.selectable) ask({ actor: id, ...result, world })
          else run(() => start(props, [id]))
        },
      })
    else if (chat) bind(id)
    else favorite(id)
  }
  const confirmation = target && (
    <ConfirmRemoval
      target={target}
      disabled={disabled}
      close={() => confirmRemoval(undefined)}
      remove={({ updatedAt, token }, deleteDirect) => {
        confirmRemoval(undefined)
        run(async () => {
          const path = `/characters/${target.id}`
          const { deletedChats } = await request<{ deletedChats: number[] }>(path, 'DELETE', {
            updatedAt,
            token,
            deleteDirect,
          })
          for (const id of deletedChats) drafts.delete(id)
          back()
          pick(null)
          cache.removeQueries({ queryKey: [path] })
          // Deleting the original card may affect multiple worlds. Refresh all open panels; closed panels must not read the old character or chat again.
          cache.removeQueries({
            type: 'inactive',
            predicate: ({ queryKey: [key] }) =>
              typeof key === 'string' && (key.startsWith('/characters?') || key.startsWith('/worlds/')),
          })
        }, t('角色卡已删除'))
      }}
    />
  )
  if (editor !== undefined)
    return (
      <>
        <Card
          key={`${chat?.cursor.id}/${editor}`}
          {...props}
          busy={disabled}
          id={editor}
          back={back}
          created={created}
          remove={confirmRemoval}
        />
        {confirmation}
      </>
    )
  const choiceDialog = choice && (
    <OpeningDialog
      choice={choice}
      disabled={disabled}
      decide={(index, personaId) => {
        if (index === undefined) ask(undefined)
        else
          run(async () => {
            await start(props, [choice.actor], index, personaId)
            ask(undefined)
          })
      }}
    />
  )
  const searchField = (
    <input
      type="search"
      placeholder={t('搜索…')}
      aria-label={t('搜索姓名')}
      value={filter}
      onChange={(e) => filterBy(e.target.value)}
    />
  )
  const view = (
    <IconButton
      icon={grid ? faList : faTableCellsLarge}
      label={grid ? t('列表视图') : t('网格视图')}
      onClick={() => setGrid(!grid)}
    />
  )
  return (
    <section className={persona ? 'persona-layout' : 'character-layout'}>
      {choiceDialog}
      {importer.dialog}
      <section className="stack people">
        <header className="people-tools">
          <div className="library-bar">
            {persona ? (
              <button type="button" disabled={disabled} onClick={() => edit(null)}>
                <Icon icon={faPersonCircleQuestion} />
                {t('新建人设')}
              </button>
            ) : (
              <IconButton disabled={disabled} label={t('新建角色')} icon={faUserPlus} onClick={() => edit(null)} />
            )}
            <IconButton
              label={t('导入角色卡')}
              icon={faFileImport}
              disabled={disabled}
              onClick={() => picker.current?.click()}
            />
            <IconButton
              label={t('从链接导入角色卡')}
              icon={faLink}
              aria-expanded={remote}
              disabled={disabled}
              onClick={() => showRemote(!remote)}
            />
            {persona ? (
              searchField
            ) : (
              <IconButton
                icon={group ? faXmark : faUsersGear}
                label={group ? t('取消多选') : t('发起群聊')}
                aria-pressed={!!group}
                disabled={(!group && world.cast.length < 2) || disabled}
                onClick={() => {
                  pick(group ? null : [])
                  setScope(undefined)
                  setTag(undefined)
                  filterBy('')
                }}
              />
            )}
            <input
              type="file"
              hidden
              ref={picker}
              accept={cardFiles}
              aria-label={t('选择角色卡文件')}
              onChange={(e) => {
                const source = e.target.files?.[0]
                e.target.value = ''
                if (source && !disabled) importer.submit(source)
              }}
            />
            <select
              aria-label={t('姓名排序')}
              value={descending ? 'desc' : 'asc'}
              onChange={(e) => {
                reverse(e.target.value === 'desc')
                turn(0)
              }}
            >
              <option value="asc">A-Z</option>
              <option value="desc">Z-A</option>
            </select>
            {!persona && (
              <IconButton
                icon={faMagnifyingGlass}
                label={t('搜索')}
                aria-expanded={searching}
                onClick={() => {
                  showSearch(!searching)
                  if (searching) filterBy('')
                }}
              />
            )}
          </div>
          {remote && (
            <form
              className="stack"
              onSubmit={(e) => {
                e.preventDefault()
                const value = String(new FormData(e.currentTarget).get('source') ?? '').trim()
                if (value && !disabled) importer.submit(value)
              }}
            >
              <label className="field">
                {t('角色卡链接或 ID')}
                <input
                  name="source"
                  disabled={importer.pending}
                  required
                  maxLength={4096}
                  placeholder="https://chub.ai/characters/…"
                  autoComplete="off"
                />
              </label>
              <small>
                {t(
                  '支持 Chub、CharacterHub、Pygmalion、JanitorAI、AI Character Cards、Risu、Perchance 和允许域名的 HTTPS 直链。',
                )}
              </small>
              <button type="submit" className="primary" disabled={disabled}>
                {t(importer.pending ? '正在下载…' : '下载并导入角色卡')}
              </button>
            </form>
          )}
          {!persona && searching && searchField}
          {tag !== undefined && (
            <label className="field">
              {t('角色标签筛选')}
              <select
                value={tag}
                onChange={(event) => {
                  setTag(event.target.value)
                  turn(0)
                }}
              >
                <option value="">{t('所有标签')}</option>
                {tags.data?.map((entry) => (
                  <option value={entry.tag} key={entry.tag}>
                    {entry.tag} · {entry.ids.length}
                  </option>
                ))}
              </select>
              {tags.error && <small role="alert">{tags.error.message}</small>}
            </label>
          )}
          {!persona && (
            <div className="library-bar people-filters">
              <IconButton
                icon={faTags}
                label={t('按标签筛选')}
                aria-pressed={tag !== undefined}
                onClick={() => {
                  setTag(tag === undefined ? '' : undefined)
                  turn(0)
                }}
              />
              {filters.map(({ label, icon }) => (
                <IconButton
                  key={icon.iconName}
                  icon={icon}
                  label={label}
                  aria-pressed={scope === icon.iconName}
                  onClick={() => {
                    setScope(scope === icon.iconName ? undefined : icon.iconName)
                    turn(0)
                  }}
                />
              ))}
              <IconButton
                icon={faFilterCircleXmark}
                label={t('重置筛选')}
                onClick={() => {
                  setTag(undefined)
                  setScope(undefined)
                  filterBy('')
                }}
              />
            </div>
          )}
          <div className="library-bar people-pages">
            <span>
              {cards.length ? offset + 1 : 0}–{Math.min(offset + limit, cards.length)} / {cards.length}
            </span>
            <Pagination
              full
              first={current > 0 ? () => turn(0) : undefined}
              last={offset + limit < cards.length ? () => turn(Math.ceil(cards.length / limit) - 1) : undefined}
              previous={current > 0 ? () => turn(current - 1) : undefined}
              next={offset + limit < cards.length ? () => turn(current + 1) : undefined}
            >
              <select
                aria-label={t('每页数量')}
                value={limit}
                onChange={(e) => {
                  setLimit(Number(e.target.value))
                  turn(0)
                }}
              >
                {[5, 10, 25, 50, 100, 250, 500, 1000].map((size) => (
                  <option key={size} value={size}>
                    {size} {t('/ 页')}
                  </option>
                ))}
              </select>
            </Pagination>
            {view}
          </div>
        </header>
        {!group && <ArchivedCards props={props} disabled={disabled} />}
        {!world.rules.isDefault && (
          <details open={joining} onToggle={(e) => join(e.currentTarget.open)}>
            <summary>{t('从角色库加入当前世界')}</summary>
            {joining && (
              <Listing<Face & { preview: string }>
                path="/characters?archived=false"
                label={t('搜索角色库')}
                render={(card) => (
                  <button
                    className="list-item"
                    type="button"
                    disabled={disabled || members?.has(card.id)}
                    onClick={() => run(() => add(card), t('已加入世界'))}
                  >
                    <Avatar person={card} />
                    <span className="library-name">
                      {card.name}
                      <small>{card.preview}</small>
                    </span>
                    <Icon icon={members?.has(card.id) ? faCheck : faPlus} size={16} />
                  </button>
                )}
              />
            )}
          </details>
        )}
        {group && (
          <button
            type="button"
            className="primary"
            disabled={disabled || group.length < 2}
            onClick={() =>
              run(async () => {
                await start(props, group)
                pick(null)
              })
            }
          >
            {t('开始群聊')} · {group.length}/12
          </button>
        )}
        {!cards.length && (
          <small className="library-empty">
            {world.cast.length ? t('没有匹配项') : t('新建资料，或导入 JSON、PNG、CHARX、YAML、BYAF 角色卡。')}
          </small>
        )}
        <ul className={grid ? 'library-list people-grid' : 'library-list'}>
          {cards.slice(offset, offset + limit).map((person) => {
            const { id, name } = person
            const actor = active.some((m) => m.characterId === id)
            const selected = group ? group.includes(id) : persona ? id === player : actor
            const action = group ? t('选择成员') : !persona ? t('新对话') : chat ? t('切换人设') : t('默认人设')
            return (
              <li key={id} className="people-row" data-default={persona && app.settings.defaultPersona === id}>
                <button
                  type="button"
                  className="list-item"
                  aria-label={`${action} · ${name}`}
                  title={`${action} · ${name}`}
                  aria-pressed={selected}
                  disabled={
                    disabled || (persona && !!chat && (actor || selected)) || (group?.length === 12 && !selected)
                  }
                  onClick={() => choose(id)}
                >
                  <Avatar person={person} />
                  <span className="library-name">
                    {name}
                    {selected && (
                      <small>{group ? `#${group.indexOf(id) + 1}` : chat ? t('当前会话') : t('默认人设')}</small>
                    )}
                  </span>
                </button>
                {persona && chat && (
                  <IconButton
                    icon={faStar}
                    label={`${t('默认人设')} · ${name}`}
                    disabled={disabled}
                    aria-pressed={app.settings.defaultPersona === id}
                    onClick={() => favorite(id)}
                  />
                )}
                {!group && (
                  <>
                    <IconButton
                      icon={faPencil}
                      label={`${t('编辑资料')} · ${name}`}
                      disabled={disabled}
                      onClick={() => edit(id)}
                    />
                    <IconButton
                      icon={faTrashCan}
                      className="remove-card"
                      label={`${t('删除角色卡')} · ${name}`}
                      disabled={disabled}
                      onClick={() => confirmRemoval({ id, name })}
                    />
                  </>
                )}
              </li>
            )
          })}
        </ul>
      </section>
      {persona && <CurrentPersona {...props} edit={edit} clear={() => bind(null)} disabled={disabled} />}
      {confirmation}
    </section>
  )
}
