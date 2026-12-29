import { faUserGroup } from '@fortawesome/free-solid-svg-icons'
import { Icon } from '../IconButton.tsx'

export function Face({
  name,
  image,
  group,
  className = '',
}: {
  name: string
  image?: string | null
  group?: boolean
  className?: string
}) {
  const seed = Array.from(name).reduce((n, s) => (n * 31 + s.charCodeAt(0)) | 0, 0)
  return (
    <span className={`face ${className}`.trim()} aria-hidden="true" data-shade={Math.abs(seed) % 6}>
      {image ? (
        <img src={image} alt="" loading="lazy" />
      ) : group ? (
        <Icon icon={faUserGroup} size={14} />
      ) : (
        Array.from(name)[0]?.toUpperCase()
      )}
    </span>
  )
}
