import { faUserGroup } from '@fortawesome/free-solid-svg-icons'
import { useState } from 'react'
import { isImageUrl } from '../../../shared/images.ts'
import { sessionURL } from '../accounts/session.ts'
import { Icon } from '../IconButton.tsx'
import { useT } from '../i18n.ts'

export function AvatarImage({ image }: { image: string }) {
  const [error, fail] = useState<string>()
  const t = useT()
  if (!isImageUrl(image) || error === image) return <span title={t('头像加载失败')}>!</span>
  return <img src={sessionURL(`${image}/avatar`)} alt="" loading="lazy" decoding="async" onError={() => fail(image)} />
}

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
        <AvatarImage image={image} />
      ) : group ? (
        <Icon icon={faUserGroup} size={14} />
      ) : (
        Array.from(name)[0]?.toUpperCase()
      )}
    </span>
  )
}
