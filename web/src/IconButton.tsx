import type { IconDefinition } from '@fortawesome/free-solid-svg-icons'
import type { ComponentProps } from 'react'
import type { line } from './icons.ts'

export type Glyph = IconDefinition | (typeof line)[keyof typeof line]
type SymbolProps = { icon: Glyph; size?: number }
export function Icon({ icon, size = 15, ...props }: SymbolProps & ComponentProps<'svg'>) {
  const labelled = !!props['aria-label']
  const shape =
    typeof icon === 'string'
      ? { width: size, viewBox: '0 0 24 24', stroke: 'currentColor', fill: 'none', d: icon }
      : {
          width: (size * icon.icon[0]) / icon.icon[1],
          viewBox: `0 0 ${icon.icon[0]} ${icon.icon[1]}`,
          fill: 'currentColor',
          d: icon.icon[4],
        }
  return (
    <svg
      width={shape.width}
      height={size}
      viewBox={shape.viewBox}
      fill={shape.fill}
      stroke={shape.stroke}
      role={labelled ? 'img' : 'presentation'}
      aria-label={props['aria-label']}
      aria-hidden={labelled ? undefined : true}
      {...props}
    >
      <path
        d={typeof shape.d === 'string' ? shape.d : shape.d.join(' ')}
        strokeWidth="1.75"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  )
}
type Props = ComponentProps<'button'> & SymbolProps & { label: string }
export function IconButton({ label, icon, size, className = '', ...props }: Props) {
  return (
    <button type="button" title={label} aria-label={label} className={`icon ${className}`.trim()} {...props}>
      <Icon icon={icon} size={size} />
    </button>
  )
}
