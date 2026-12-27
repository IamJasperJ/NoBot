import { faImage, faPencil, faPlus, faTrashCan } from '@fortawesome/free-solid-svg-icons'
import { type FormEvent, useRef, useState } from 'react'
import { maxUploadBytes } from '../../../shared/images.ts'
import type { Atlas, Landmark, Location } from '../../../src/worlds/atlas.ts'
import { type Chat, chatPath, type PanelProps, request, useAction } from '../api.ts'
import { useConfirm } from '../Confirm.tsx'
import { Icon, IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { SessionCast, useNewSession } from '../library/NewSession.tsx'
import { selection } from '../queries/resources.ts'
import { type Coords, type Marker, openPosition, PinMap } from './PinMap.tsx'
import './atlas.css'

type Mode = 'places' | 'points'
type Edit = { kind: 'places'; location?: Location } | { kind: 'points'; object?: Landmark }
type State = { atlas: Atlas; props: PanelProps }
const center = { x: 50, y: 50 }

function MapImage({ atlas, props }: State) {
  const t = useT()
  const confirm = useConfirm()
  const file = useRef<HTMLInputElement>(null)
  const { run, pending } = useAction(props, 'world')
  const url = `/worlds/${props.world.world.id}/atlas`
  async function change(selected?: File) {
    if (
      !selected &&
      !(await confirm({
        title: t('移除地图底图？'),
        message: t('地点和坐标会保留。'),
        confirmLabel: t('移除'),
        danger: true,
      }))
    )
      return
    run(async () => {
      if (selected && selected.size > maxUploadBytes) throw new Error(t('文件过大。'))
      const image = selected ? (await request<{ url: string }>('/images', 'POST', selected)).url : null
      await request(url, 'PUT', { image })
    }, t('地图底图已更新'))
  }
  return (
    <div className="row">
      <input
        ref={file}
        hidden
        type="file"
        aria-label={t('选择地图底图')}
        accept="image/png,image/jpeg,image/webp,image/gif"
        onChange={(e) => {
          const selected = e.target.files?.[0]
          e.target.value = ''
          if (selected) void change(selected)
        }}
      />
      <button type="button" disabled={pending || props.busy} onClick={() => file.current?.click()}>
        <Icon icon={faImage} size={13} />
        {t(atlas.image ? '替换底图' : '上传底图')}
      </button>
      {atlas.image && (
        <IconButton
          disabled={pending || props.busy}
          icon={faTrashCan}
          label={t('移除底图')}
          onClick={() => void change()}
        />
      )}
    </div>
  )
}

export function AtlasPanel(props: PanelProps) {
  const { atlas } = props.world
  const t = useT()
  if (!atlas) return <small>{t('默认世界中的会话相互独立。')}</small>
  return <AtlasView key={props.chat?.cursor.id ?? 'empty'} atlas={atlas} props={props} />
}

function AtlasView({ atlas, props }: State) {
  const { world, chat, select, open, notify, onError, busy } = props
  const t = useT()
  const confirm = useConfirm()
  const id = world.world.id
  const [mode, view] = useState<Mode>('places')
  const [edit, setEdit] = useState<Edit>()
  const [location, position] = useState<Coords>(center)
  const [observed, observe] = useState<number>()
  const session = useNewSession()
  const { pending, run } = useAction(props, 'world', 'chat')
  const locked = pending || busy
  const path = chat ? `${chatPath(chat)}/location` : null
  const points = chat?.objects ?? []
  const discovered = atlas.items.find((item) => item.id === observed)
  const places = mode === 'places'
  const markers: Marker[] = places
    ? atlas.locations.map((item) => ({ ...item, id: item.chatId, selected: item.chatId === atlas.current }))
    : points.map((item) => ({ ...item, selected: item.id === observed, disabled: item.remaining > 0 }))
  function start(next: Edit) {
    const current = next.kind === 'places' ? next.location : next.object
    position(current ? { x: current.x, y: current.y } : openPosition(markers))
    setEdit(next)
  }
  function visit(key: number) {
    if (locked) return
    if (places) {
      if (key === atlas.current) return open(null)
      void select(id, key).catch(onError)
    } else if (atlas.items.some((item) => item.id === key)) observe(key)
    else
      run(
        () => request(`${path}/observe`, 'POST', { id: key }),
        () => observe(key),
      )
  }
  function editPoint(item: Chat['objects'][number]) {
    // Only an explicit edit loads unpublished descriptions.
    run(
      async () => {
        const data = await request<{ points: Landmark[] }>(path!)
        const point = data.points.find((p) => p.id === item.id)
        if (!point || point.revision !== item.revision) throw new Error(t('地标已变化，请重新打开地图。'))
        return point
      },
      (object) => start({ kind: 'points', object }),
      [],
    )
  }
  async function remove(item: Chat['objects'][number]) {
    if (
      !(await confirm({
        title: `${t('删除地标')} · ${item.name}`,
        message: t('地标和它的发现记录都会被删除。'),
        confirmLabel: t('删除'),
        danger: true,
      }))
    )
      return
    run(() => request(`${path}/objects`, 'DELETE', { id: item.id, revision: item.revision }), t('地标已删除'))
  }
  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    if (!edit || locked) return
    const form = new FormData(event.currentTarget)
    const data = { ...location, name: String(form.get('name')).trim() }
    const text = String(form.get('description')).trim()
    if (edit.kind === 'places') {
      const next = { ...data, description: text }
      const original = edit.location
      if (!original) {
        run(() =>
          request(`/worlds/${id}/chats`, 'POST', {
            roster: session.roster,
            options: { ...session.options, title: data.name },
            location: next,
          }), () => {
          open(null)
          notify(t('已创建地点与会话'))
        }, [...selection, 'roster'])
      } else
        run(
          () =>
            request(`/worlds/${id}/chats/${original.chatId}/location`, 'PUT', {
              location: next,
              revision: original.revision,
            }),
          () => setEdit(undefined),
        )
    } else {
      const point = { ...data, detail: text, required: Number(form.get('required')) }
      const previous = edit.object && { id: edit.object.id, revision: edit.object.revision }
      run(
        () => request(`${path}/objects`, 'POST', { point, previous }),
        () => {
          setEdit(undefined)
          observe(undefined)
        },
      )
    }
  }
  const current = edit?.kind === 'places' ? edit.location : edit?.object
  const creating = edit?.kind === 'places' && !edit.location
  const action = t(places ? '进入地点' : '观察地标')
  return (
    <div className="stack world-map">
      <div className="spread">
        <div className="row">
          <button type="button" aria-pressed={places} disabled={!!edit} onClick={() => view('places')}>
            {t('世界地点')} · {atlas.locations.length}
          </button>
          {chat && (
            <button type="button" aria-pressed={!places} disabled={!!edit} onClick={() => view('points')}>
              {t('当前地点地标')} · {points.length}
            </button>
          )}
        </div>
        {!edit && places && <MapImage atlas={atlas} props={props} />}
      </div>
      <small>{places ? t('每个地点对应一场会话，点击编号或名称进入。') : chat?.location?.name}</small>
      <form onSubmit={submit}>
        <fieldset disabled={locked} className="stack">
          <PinMap
            key={mode}
            image={places ? atlas.image : null}
            markers={markers}
            visit={visit}
            placing={action}
            draft={edit ? location : undefined}
            change={position}
          />
          {edit ? (
            <div className="stack">
              <label className="field">
                {t(places ? '地点名称' : '地标名称')}
                <input name="name" required maxLength={places ? 60 : 80} defaultValue={current?.name} />
              </label>
              <label className="field">
                {t(places ? '地点描述' : '观察内容')}
                <textarea
                  name="description"
                  required={!places}
                  maxLength={places ? 2000 : 1600}
                  defaultValue={edit.kind === 'places' ? edit.location?.description : edit.object?.detail}
                />
              </label>
              {edit.kind === 'points' && (
                <>
                  <label className="field">
                    {t('解锁所需的已发现地标数')}
                    <input
                      name="required"
                      type="number"
                      min={0}
                      max={1000}
                      required
                      defaultValue={edit.object?.required ?? 0}
                    />
                  </label>
                  {edit.object?.discoveredAt != null && <small>{t('保存后需要重新观察此地标。')}</small>}
                </>
              )}
              {creating && <SessionCast session={session} world={world} />}
              <div className="row">
                <button type="button" onClick={() => setEdit(undefined)}>
                  {t('取消')}
                </button>
                <button className="primary" type="submit">
                  {t(places ? (creating ? '创建地点与会话' : '保存地点') : '保存地标')}
                </button>
              </div>
            </div>
          ) : (
            <>
              <div className="spread">
                <strong>{world.world.name}</strong>
                <button type="button" onClick={() => start(places ? { kind: 'places' } : { kind: 'points' })}>
                  <Icon icon={faPlus} size={12} />
                  {t(places ? '新建地点' : '新建地标')}
                </button>
              </div>
              {discovered && !places && (
                <div className="map-observation">
                  <strong>{discovered.name}</strong>
                  <p>{discovered.detail}</p>
                </div>
              )}
              <ol className="map-list">
                {markers.map((m, index) => {
                  const point = places ? undefined : points[index]
                  const place = places ? atlas.locations[index] : undefined
                  return (
                    <li key={m.id}>
                      <button
                        type="button"
                        className="list-item"
                        aria-current={m.selected ? 'location' : undefined}
                        disabled={m.disabled}
                        onClick={() => visit(m.id)}
                      >
                        <span>{index + 1}</span>
                        <span>
                          <strong>{m.name}</strong>
                          {point && (
                            <small>
                              {point.remaining
                                ? `${t('还需发现')} ${point.remaining}`
                                : t(point.discoveredAt === null ? '未观察' : '已发现')}
                            </small>
                          )}
                          {place?.description && <small>{place.description}</small>}
                        </span>
                      </button>
                      <IconButton
                        icon={faPencil}
                        label={`${t(places ? '编辑地点' : '编辑地标')} · ${m.name}`}
                        onClick={() => (point ? editPoint(point) : start({ kind: 'places', location: place }))}
                      />
                      {point && (
                        <IconButton
                          icon={faTrashCan}
                          label={`${t('删除地标')} · ${m.name}`}
                          onClick={() => void remove(point)}
                        />
                      )}
                    </li>
                  )
                })}
              </ol>
              {atlas.items.length > 0 && (
                <details>
                  <summary>
                    {t('已发现的地标')} · {atlas.items.length}
                  </summary>
                  <div className="stack">
                    {atlas.items.map((item) => (
                      <div key={item.id} className="map-observation">
                        <strong>{item.name}</strong>
                        <p>{item.detail}</p>
                        {item.chatId !== atlas.current && (
                          <button type="button" onClick={() => void select(id, item.chatId).catch(onError)}>
                            {t('前往所在地点')}
                          </button>
                        )}
                      </div>
                    ))}
                  </div>
                </details>
              )}
            </>
          )}
        </fieldset>
      </form>
    </div>
  )
}
