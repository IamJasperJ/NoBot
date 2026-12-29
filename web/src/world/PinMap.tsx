import { type MouseEvent, useLayoutEffect, useRef, useState } from 'react'
import { useT } from '../i18n.ts'

export type Coords = { x: number; y: number }
export type Marker = Coords & { id: number; name: string; selected?: boolean; disabled?: boolean }

function percent(value: number) {
  return Math.min(100, Math.max(0, Math.round(value * 100) / 100))
}

export function openPosition(markers: Coords[]) {
  for (const y of [50, 25, 75, 12, 88])
    for (const x of [50, 25, 75, 12, 88]) {
      if (!markers.some((p) => Math.abs(p.x - x) < 10 && Math.abs(p.y - y) < 12)) return { x, y }
    }
  return { x: 50, y: 50 }
}

// Hit-testing is in screen pixels. Stored percentages always refer to the original map.
const radius = 16
type Cluster = { left: number; top: number; items: Marker[]; number: number; caption: number }
function layout(markers: Marker[], width: number, height: number) {
  const groups = new Map<string, Cluster>()
  if (!width || !height) return []
  const size = radius * 2
  for (const [index, point] of markers.entries()) {
    const clamp = (percent: number, total: number) =>
      Math.max(radius, Math.min(total - radius, (total * percent) / 100))
    const left = clamp(point.x, width)
    const top = clamp(point.y, height)
    const x = Math.floor(left / size),
      y = Math.floor(top / size)
    let attached = false
    for (let a = x - 1; !attached && a <= x + 1; a++)
      for (let b = y - 1; b <= y + 1; b++) {
        const group = groups.get(`${a}/${b}`)
        if (group && Math.abs(left - group.left) < size && Math.abs(top - group.top) < size) {
          group.items.push(point)
          attached = true
          break
        }
      }
    if (!attached) groups.set(`${x}/${y}`, { left, top, items: [point], number: index + 1, caption: 0 })
  }
  // Reuse the pin grid to keep labels out of neighbouring hit targets, even on narrow screens.
  for (const group of groups.values()) {
    if (group.items.length !== 1) continue
    const start = group.left + radius + 4
    let end = Math.min(start + 100, width - 4)
    const row = Math.floor(group.top / size)
    for (let x = Math.floor(group.left / size) + 1; x * size < end + radius; x++) {
      for (let y = row - 1; y <= row + 1; y++) {
        const other = groups.get(`${x}/${y}`)
        if (other && Math.abs(group.top - other.top) < size) end = Math.min(end, other.left - radius - 4)
      }
    }
    if (end - start >= 46) group.caption = end - start
  }
  return [...groups.values()]
}

export function PinMap({
  image,
  markers,
  visit,
  placing,
  draft,
  change,
}: {
  image?: string | null
  markers: Marker[]
  visit: (id: number) => void
  placing: string
  draft?: Coords
  change: (next: Coords) => void
}) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const [area, setArea] = useState({ width: 0, height: 0 })
  const [opened, show] = useState<number>()
  useLayoutEffect(() => {
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setArea({ width: entry.contentRect.width, height: entry.contentRect.height })
    })
    observer.observe(ref.current!)
    return () => observer.disconnect()
  }, [])
  const groups = layout(markers, area.width, area.height)
  const choices = groups.find((group) => group.items.length > 1 && group.items[0]?.id === opened)
  function pick(event: MouseEvent<HTMLButtonElement>) {
    if (event.detail === 0) return
    const box = event.currentTarget.getBoundingClientRect()
    change({
      x: percent((100 * (event.clientX - box.left)) / box.width),
      y: percent((100 * (event.clientY - box.top)) / box.height),
    })
  }
  return (
    <>
      <div className="map-view">
        <div className="map-canvas" ref={ref}>
          {image && <img src={image} alt={t('世界地图底图')} draggable={false} />}
          {groups.map(({ left, top, number, items, caption }) => {
            const first = items[0]!
            const many = items.length > 1
            const label = many ? `${t('重叠标记')} · ${items.length}` : `${placing} · ${first.name}`
            return (
              <button
                type="button"
                className="map-pin"
                key={first.id}
                style={{ left, top }}
                aria-label={label}
                title={many ? label : first.name}
                aria-pressed={items.some((m) => m.selected)}
                aria-expanded={many ? opened === first.id : undefined}
                disabled={!!draft || (!many && first.disabled)}
                onClick={() => (many ? show(opened === first.id ? undefined : first.id) : visit(first.id))}
              >
                {many ? `×${items.length}` : number}
                {!draft && caption > 0 && <span style={{ maxWidth: caption }}>{first.name}</span>}
              </button>
            )
          })}
          {draft && (
            <>
              <button type="button" className="map-position" aria-label={t('在图上选点')} onClick={pick} />
              {Number.isFinite(draft.x) && Number.isFinite(draft.y) && (
                <span
                  className="map-pin map-preview"
                  aria-hidden="true"
                  style={{
                    left: `clamp(${radius}px, ${draft.x}%, 100% - ${radius}px)`,
                    top: `clamp(${radius}px, ${draft.y}%, 100% - ${radius}px)`,
                  }}
                >
                  +
                </span>
              )}
            </>
          )}
        </div>
      </div>
      {!draft && choices && (
        <div className="row">
          {choices.items.map((item) => (
            <button
              key={item.id}
              type="button"
              disabled={item.disabled}
              onClick={() => {
                show(undefined)
                visit(item.id)
              }}
            >
              {placing} · {item.name}
            </button>
          ))}
        </div>
      )}
      {draft && (
        <div className="map-coords">
          {(['x', 'y'] as const).map((axis) => (
            <label className="field" key={axis}>
              {t(axis === 'x' ? '横坐标（%）' : '纵坐标（%）')}
              <input
                type="number"
                min="0"
                max="100"
                step="any"
                required
                value={Number.isFinite(draft[axis]) ? draft[axis] : ''}
                onChange={(e) => change({ ...draft, [axis]: e.target.valueAsNumber })}
              />
            </label>
          ))}
          <small>{t('在图上点击定位，或填写百分比坐标。')}</small>
        </div>
      )}
    </>
  )
}
