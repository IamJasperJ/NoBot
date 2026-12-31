import {
  faBook,
  faCircleXmark,
  faFileExport,
  faFloppyDisk,
  faLeftLong,
  faMaximize,
  faMinimize,
  faPlus,
  faTrashCan,
  faUserCheck,
} from '@fortawesome/free-solid-svg-icons'
import { useQuery } from '@tanstack/react-query'
import { type FormEvent, Fragment, type Ref, useId, useImperativeHandle, useRef, useState } from 'react'
import { maxUploadBytes } from '../../../shared/images.ts'
import { defaultPersonaInjection, type PersonaInjection } from '../../../shared/persona.ts'
import type { Character } from '../../../src/characters/character.ts'
import type { ChatParticipant } from '../../../src/chats/participant.ts'
import type { WorldCharacter } from '../../../src/worlds/overrides.ts'
import { sessionURL } from '../accounts/session.ts'
import { chatPath, type PanelProps, request, sendRequest, useAction } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { people } from '../queries/resources.ts'
import { saveFile } from '../settings/controls.tsx'
import { useCardImport } from './CardImport.tsx'
import { ManageCard } from './ManageCard.tsx'
import { CardMetadata, Portrait, Tags } from './ProfileFields.tsx'
import { ReplaceCard } from './ReplaceCard.tsx'

type Props = PanelProps & {
  id: string | null
  persona: boolean
  back: () => void
  created: (person: Character) => Promise<void>
  remove: (card: Character) => void
}
type Source = Character | WorldCharacter | ChatParticipant
const fields = [
  ['description', '描述'],
  ['greeting', '开场白'],
  ['publicDescription', '公开简介'],
  ['personality', '性格'],
  ['scenario', '情景'],
  ['exampleDialogue', '示例对话'],
  ['systemPrompt', '角色主提示词'],
  ['postHistoryInstructions', '历史后指令'],
] as const

function ExportCard({ card, onError }: { card: Character; onError: PanelProps['onError'] }) {
  const t = useT()
  const [version, choose] = useState(card.v3 ? '3' : '2')
  const [pending, wait] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  async function cover(file: File) {
    wait(true)
    try {
      if (!file.size || file.size > maxUploadBytes) throw new Error(t('请选择不超过 12 MB 的 PNG 图片。'))
      const response = await sendRequest(`/characters/${card.id}/png?version=${version}`, 'POST', file)
      if (!response.headers.get('content-type')?.startsWith('image/png')) throw new Error(t('没有收到 PNG 角色卡。'))
      saveFile(`${card.name}.png`, await response.blob())
    } catch (error) {
      onError(error)
    } finally {
      wait(false)
    }
  }
  const url = sessionURL(`/api/characters/${card.id}/export?version=${version}`)
  return (
    <div className="stack">
      <div className="library-bar">
        <label htmlFor="export-card-version">{t('导出原卡')}</label>
        <select id="export-card-version" value={version} onChange={(e) => choose(e.target.value)}>
          <option value="3">V3</option>
          <option value="2">V2</option>
        </select>
        <a href={`${url}&format=json`} download>
          JSON
        </a>
        <a href={`${url}&format=png`} download>
          PNG
        </a>
      </div>
      <small>{t('仅导出已保存的原卡。PNG 仅保留 PNG 头像。')}</small>
      <input
        ref={input}
        type="file"
        accept=".png,image/png"
        hidden
        aria-label={t('选择导出封面')}
        onChange={(e) => {
          const file = e.target.files?.[0]
          e.target.value = ''
          if (file) void cover(file)
        }}
      />
      <button type="button" disabled={pending} onClick={() => input.current?.click()}>
        {t('用其他 PNG 作封面导出')}
      </button>
      {card.v3 && version === '2' && <small>{t('V2 不含昵称、群聊专用开场白、素材等 V3 字段。')}</small>}
    </div>
  )
}

// Keep complete strings in state. Only the selected greeting passes through a textarea.
function Greetings({
  ref,
  initial,
  group = false,
  markEdited,
}: {
  ref: Ref<string[]>
  initial: string[]
  group?: boolean
  markEdited: () => void
}) {
  const t = useT()
  const [lines, setLines] = useState(initial)
  const [index, select] = useState(0)
  useImperativeHandle(ref, () => lines, [lines])
  const title = t(group ? '群聊专用开场白（V3）' : '备选开场白')
  const label = t(group ? '群聊开场白' : '备选开场白')
  return (
    <div className="field card-field">
      <div className="spread">
        <span>
          {title} · {lines.length}
        </span>
        <IconButton
          label={t(group ? '添加群聊开场白' : '添加备选开场白')}
          icon={faPlus}
          disabled={lines.length >= 100}
          onClick={() => {
            markEdited()
            select(lines.length)
            setLines([...lines, ''])
          }}
        />
      </div>
      {lines.length > 0 && (
        <>
          <div className="library-bar">
            <select
              aria-label={t(group ? '选择群聊开场白' : '选择备选开场白')}
              value={index}
              onChange={(e) => select(Number(e.target.value))}
            >
              {lines.map((text, i) => (
                <option key={i} value={i}>
                  {i + 1} · {text.slice(0, 60).trim()}
                </option>
              ))}
            </select>
            <IconButton
              label={`${t(group ? '删除群聊开场白' : '删除备选开场白')} ${index + 1}`}
              icon={faCircleXmark}
              onClick={() => {
                markEdited()
                setLines(lines.toSpliced(index, 1))
                select(Math.min(index, Math.max(0, lines.length - 2)))
              }}
            />
          </div>
          <textarea
            key={index}
            aria-label={`${label} ${index + 1}`}
            rows={6}
            maxLength={40000}
            value={lines[index]}
            onChange={(e) => setLines(lines.with(index, e.target.value))}
          />
        </>
      )}
    </div>
  )
}

function PersonaPlacement({ initial = defaultPersonaInjection }: { initial?: PersonaInjection }) {
  const t = useT()
  const [position, setPosition] = useState(initial.position)
  return (
    <>
      <label className="field">
        {t('人设注入位置')}
        <select
          name="personaPosition"
          value={position}
          onChange={(e) => setPosition(e.target.value as PersonaInjection['position'])}
        >
          <option value="prompt">{t('跟随预设中的人设提示块')}</option>
          <option value="noteBefore">{t('作者注之前')}</option>
          <option value="noteAfter">{t('作者注之后')}</option>
          <option value="depth">{t('指定聊天深度')}</option>
          <option value="none">{t('不自动注入')}</option>
        </select>
      </label>
      <div className="library-bar" hidden={position !== 'depth'}>
        <label className="field">
          {t('注入深度')}
          <input
            type="number"
            required
            min={0}
            max={500}
            name="personaDepth"
            disabled={position !== 'depth'}
            defaultValue={initial.depth}
          />
        </label>
        <label className="field">
          {t('注入身份')}
          <select name="personaRole" disabled={position !== 'depth'} defaultValue={initial.role}>
            {['system', 'user', 'assistant'].map((role) => (
              <option key={role}>{role}</option>
            ))}
          </select>
        </label>
      </div>
      {(position === 'noteBefore' || position === 'noteAfter') && (
        <small>{t('跟随作者注的间隔、身份和深度。未设置作者注时，每轮在深度 4 注入。')}</small>
      )}
      {position === 'none' && <small>{t('显式人设宏和世界书的人设匹配仍然可用。')}</small>}
    </>
  )
}

function Talkativeness({ initial }: { initial: number }) {
  const t = useT()
  const [value, set] = useState(initial)
  return (
    <label className="field">
      <span className="spread">
        {t('群聊健谈度')} <output>{Math.round(value * 100)}%</output>
      </span>
      <input
        aria-label={t('群聊健谈度')}
        type="range"
        min={0}
        max={1}
        step={0.05}
        value={value}
        name={value === initial ? undefined : 'talkativeness'}
        onChange={(e) => set(e.target.valueAsNumber)}
      />
      <small>{t('自然发言时，数值越高越容易主动接话。')}</small>
    </label>
  )
}

function changed(values: string[], original: string[] = []) {
  return values.length !== original.length || values.some((s, i) => s !== original[i])
}

export function Card(props: Props) {
  const { world, chat, id, persona, back, created } = props
  const t = useT()
  const confirm = useConfirm()
  const { run, pending: saving } = useAction(props, ...people)
  const importer = useCardImport(props, back)
  const pending = saving || importer.pending
  const uid = useId()
  const alternates = useRef<string[]>(null)
  const groupGreetings = useRef<string[]>(null)
  const [expanded, expand] = useState<string>()
  const [advanced, setAdvanced] = useState(false)
  const [exporting, setExporting] = useState(false)
  const participant = chat?.members.find((m) => m.characterId === id && m.controller)
  const paths = {
    base: id ? `/characters/${id}` : null,
    world: id && !world.rules.isDefault ? `/worlds/${world.world.id}/cast/${id}` : null,
    chat: participant && chat ? `${chatPath(chat)}/members/${participant.id}` : null,
  }
  const [scope, setScope] = useState<keyof typeof paths>('base')
  const [editingVersion, setEditingVersion] = useState<number>()
  const path = paths[scope]
  const { data, error } = useQuery<Source>({
    queryKey: [path],
    enabled: !!path,
    queryFn: ({ signal, client }) => {
      const cached = client.getQueryData<Source>([path])
      return request<Source>(
        path!,
        'GET',
        undefined,
        signal,
        cached && 'updatedAt' in cached ? { cached: { stamp: cached.updatedAt, value: cached } } : undefined,
      )
    },
  })
  const base = data && 'updatedAt' in data ? data : null
  const stale = base && editingVersion !== undefined && editingVersion !== base.updatedAt
  const scoped = data && 'overrides' in data ? data : null
  const card = base ?? scoped?.data
  const revision = data && 'revision' in data ? data.revision : chat?.cursor.revision
  function markEdited() {
    if (base && editingVersion === undefined) setEditingVersion(base.updatedAt)
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault()
    if (stale || pending || props.busy) return
    const form = new FormData(e.currentTarget)
    const patch: Record<string, unknown> = {}
    // Browsers normalize textarea line breaks. Keep the original bytes of unedited card fields.
    function collect(key: string, original: string | undefined) {
      const value = form.get(key)
      if (value !== original && value !== original?.replace(/\r\n?/g, '\n')) patch[key] = value
    }
    collect('name', card?.name)
    if (persona) {
      const previous = card?.personaInjection ?? defaultPersonaInjection
      const position = form.get('personaPosition')
      const depth = Number(form.get('personaDepth') ?? previous.depth)
      const role = form.get('personaRole') ?? previous.role
      if (position !== previous.position || depth !== previous.depth || role !== previous.role)
        patch.personaInjection = { position, depth, role }
    }
    if (form.has('talkativeness')) patch.talkativeness = Number(form.get('talkativeness'))
    for (const [key] of fields) collect(key, card?.[key])
    const tags = form.getAll('tags')
    if (tags.length !== (card?.tags.length ?? 0) || tags.some((tag, i) => tag !== card?.tags[i])) patch.tags = tags
    if (alternates.current && changed(alternates.current, card?.alternateGreetings))
      patch.alternateGreetings = alternates.current
    if (scope === 'base') {
      for (const key of ['creator', 'characterVersion', 'creatorNotes'] as const) collect(key, base?.[key] ?? '')
      const nickname = form.get('nickname')
      const greetings = groupGreetings.current ?? []
      if (nickname !== (base?.v3?.nickname ?? '') || changed(greetings, base?.v3?.group_only_greetings))
        patch.v3 = { nickname, group_only_greetings: greetings }
    }
    run(
      async () => {
        const file = form.get('avatar')
        if (file instanceof File && file.size)
          patch.avatar = (await request<{ url: string }>('/images', 'POST', file)).url
        else if (form.has('remove')) patch.avatar = null
        if (!id) await created(await request<Character>('/characters', 'POST', patch))
        else if (path && Object.keys(patch).length)
          await request(path, 'PATCH', base ? { patch, updatedAt: base.updatedAt } : { patch, revision })
        back()
      },
      id ? t('已保存修改') : t('创建成功'),
    )
  }
  function field([key, title]: (typeof fields)[number]) {
    const large = expanded === key
    const placeholder =
      key === 'description'
        ? t('描述角色的外貌与性格。')
        : key === 'greeting'
          ? t('每次新对话开始时，角色会说的第一句话。')
          : undefined
    return (
      <div key={key} className="field card-field">
        <div className="library-bar">
          <label htmlFor={uid + key}>{t(title)}</label>
          <IconButton
            icon={large ? faMinimize : faMaximize}
            label={large ? t('缩小编辑区') : t('放大编辑区')}
            size={14}
            aria-controls={uid + key}
            onClick={() => expand(large ? undefined : key)}
          />
          {scoped && Object.hasOwn(scoped.overrides, key) && <small>{t('已覆盖')}</small>}
        </div>
        <textarea
          id={uid + key}
          name={key}
          rows={3}
          data-large={large}
          placeholder={placeholder}
          maxLength={key === 'publicDescription' ? 4000 : 40000}
          defaultValue={card?.[key]}
        />
      </div>
    )
  }
  const save = id ? t('保存修改') : persona ? t('创建人设') : t('创建角色')
  return (
    <section className="stack character-card">
      <header className="library-bar">
        {!data && id && <IconButton disabled={pending} icon={faLeftLong} label={t('返回列表')} onClick={back} />}
        <strong className="library-name muted">
          {card?.name ?? (!id && (persona ? t('新建人设') : t('新建角色')))}
        </strong>
        {id && (
          <select
            aria-label={t('编辑范围')}
            value={scope}
            disabled={pending}
            onChange={(e) => {
              setEditingVersion(undefined)
              setScope(e.target.value as keyof typeof paths)
            }}
          >
            <option value="base">{t('原始角色卡')}</option>
            {paths.world && <option value="world">{t('本世界覆盖')}</option>}
            {paths.chat && <option value="chat">{t('本会话覆盖')}</option>}
          </select>
        )}
      </header>
      {importer.dialog}
      {error ? (
        <p role="alert">{error.message || t('读取失败，请重试。')}</p>
      ) : id && !data ? (
        <small className="muted">{t('加载中…')}</small>
      ) : (
        <Fragment key={editingVersion ?? base?.updatedAt ?? scope}>
          {base && (
            <ManageCard
              card={base}
              props={props}
              disabled={pending || props.busy || !!stale || editingVersion !== undefined}
              added={created}
              back={back}
            />
          )}
          {base && <ReplaceCard card={base} disabled={pending || props.busy || !!stale} submit={importer.submit} />}
          <form className="stack" onSubmit={submit} onChangeCapture={markEdited}>
            {stale && <small role="alert">{t('原卡已在别处修改，请返回列表后重新打开。')}</small>}
            <div className="card-controls">
              <Portrait image={card?.avatar} />
              <div className="stack">
                <div className="library-bar">
                  <IconButton disabled={pending} icon={faLeftLong} label={t('返回列表')} onClick={back} />
                  <IconButton
                    icon={faBook}
                    label={t('高级定义')}
                    aria-expanded={advanced}
                    onClick={() => setAdvanced(!advanced)}
                  />
                  {base && (
                    <IconButton
                      label={t('导出角色卡')}
                      icon={faFileExport}
                      aria-expanded={exporting}
                      onClick={() => setExporting(!exporting)}
                    />
                  )}
                  {base && (
                    <IconButton
                      icon={faTrashCan}
                      className="remove-card"
                      label={t('删除角色卡')}
                      disabled={pending || props.busy || !!stale}
                      onClick={() => props.remove(base)}
                    />
                  )}
                  <IconButton
                    icon={id ? faFloppyDisk : faUserCheck}
                    className="primary"
                    label={save}
                    type="submit"
                    disabled={pending || props.busy || !!stale}
                  />
                </div>
                <input
                  aria-label={t('姓名')}
                  placeholder={t('姓名')}
                  name="name"
                  required
                  maxLength={120}
                  defaultValue={card?.name}
                />
              </div>
            </div>
            {base && exporting && <ExportCard card={base} onError={props.onError} />}
            {base && <small>{t('修改原卡会影响所有继承它的会话。')}</small>}
            {persona && <PersonaPlacement initial={card?.personaInjection} />}
            <Tags initial={card?.tags ?? []} />
            {scope === 'base' && (
              <details>
                <summary className="standout">
                  {t('作者信息')}
                  {base?.creator && ` · ${base.creator}`}
                  {base?.characterVersion && ` · ${base.characterVersion}`}
                </summary>
                <div className="stack">
                  <label className="field">
                    {t('角色卡作者')}
                    <input name="creator" maxLength={120} defaultValue={base?.creator} />
                  </label>
                  <label className="field">
                    {t('角色版本')}
                    <input name="characterVersion" maxLength={120} defaultValue={base?.characterVersion} />
                  </label>
                  <label className="field">
                    {t('作者备注')}
                    <textarea name="creatorNotes" rows={8} maxLength={40000} defaultValue={base?.creatorNotes} />
                  </label>
                </div>
              </details>
            )}
            {base?.v3 && <CardMetadata value={base.v3} />}
            <div className="stack" hidden={!advanced}>
              <h4 className="standout">{t('高级定义')}</h4>
              <Talkativeness initial={card?.talkativeness ?? 0.5} />
              {scope === 'base' && (
                <>
                  <label className="field">
                    {t('角色昵称（V3）')}
                    <input
                      name="nickname"
                      maxLength={120}
                      defaultValue={base?.v3?.nickname}
                      placeholder={t('用于 {{char}}，留空使用姓名')}
                    />
                  </label>
                  <Greetings
                    ref={groupGreetings}
                    initial={base?.v3?.group_only_greetings ?? []}
                    group
                    markEdited={markEdited}
                  />
                </>
              )}
              {fields.slice(3).map(field)}
            </div>
            <details>
              <summary className="standout">{t('公开简介')}</summary>
              {field(fields[2])}
            </details>
            {field(fields[0])}
            {field(fields[1])}
            <Greetings ref={alternates} initial={card?.alternateGreetings ?? []} markEdited={markEdited} />
            {scoped && path && Object.keys(scoped.overrides).length > 0 && (
              <button
                type="button"
                disabled={pending || props.busy}
                onClick={async () => {
                  const label = t('恢复继承')
                  const level = t(scope === 'world' ? '本世界覆盖' : '本会话覆盖')
                  if (
                    await confirm({
                      title: `${label} · ${scoped.data.name}`,
                      message: `${level}\n${t('清除该范围下的全部覆盖？')}`,
                      confirmLabel: label,
                      danger: true,
                    })
                  )
                    run(async () => {
                      if (scope === 'world') await request(`${path}/reset`, 'POST', { revision })
                      else await request(path, 'PATCH', { revision, patch: null })
                      back()
                    })
                }}
              >
                {t('恢复继承')}
              </button>
            )}
          </form>
        </Fragment>
      )}
    </section>
  )
}
