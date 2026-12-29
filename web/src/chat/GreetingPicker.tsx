import { faAngleLeft, faAngleRight } from '@fortawesome/free-solid-svg-icons'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import './greeting.css'

type Props = {
  lines: readonly { index: number; text: string }[]
  value: number
  onChange: (index: number) => void
}

export function GreetingPicker({ lines, value, onChange }: Props) {
  const t = useT()
  const current = lines.findIndex((line) => line.index === value)
  const previous = lines[current - 1]
  const next = lines[current + 1]
  return (
    <>
      <div className="greeting-choices">
        <IconButton
          icon={faAngleLeft}
          label={t('上一条开场白')}
          disabled={!previous}
          onClick={() => previous && onChange(previous.index)}
        />
        <select aria-label={t('选择开场白')} value={value} onChange={(e) => onChange(Number(e.target.value))}>
          {lines.map(({ index, text }, i) => (
            <option key={index} value={index}>
              {i + 1}/{lines.length} · {text.slice(0, 52).replace(/\s+/g, ' ')}
              {text.length > 52 && '…'}
            </option>
          ))}
        </select>
        <IconButton
          icon={faAngleRight}
          label={t('下一条开场白')}
          disabled={!next}
          onClick={() => next && onChange(next.index)}
        />
      </div>
      <p className="greeting-preview" key={value}>
        {lines[current]?.text}
      </p>
    </>
  )
}
