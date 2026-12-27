import type { IconDefinition } from '@fortawesome/free-solid-svg-icons'
import type { ComponentProps } from 'react'

type SymbolProps = { icon: IconDefinition; size?: number }
export function Icon({ icon, size = 15, ...props }: SymbolProps & ComponentProps<'svg'>) {
  const [width, height, , , path] = icon.icon
  return (
    <svg
      width={(size * width) / height}
      height={size}
      viewBox={`0 0 ${width} ${height}`}
      fill="currentColor"
      role={props['aria-label'] ? 'img' : 'presentation'}
      aria-label={props['aria-label']}
      aria-hidden={props['aria-label'] ? undefined : true}
      {...props}
    >
      <path d={typeof path === 'string' ? path : path.join(' ')} />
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
