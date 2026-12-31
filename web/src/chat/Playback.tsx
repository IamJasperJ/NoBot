import { faChevronLeft, faChevronRight, faTrashCan } from '@fortawesome/free-solid-svg-icons'
import { useState } from 'react'
import { clipRef } from '../../../shared/clips.ts'
import type { ImportedGallery } from '../../../src/chats/illustrations.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { MessageImages } from './Images.tsx'
import './playback.css'

type Props = {
  gallery: ImportedGallery
  disabled: boolean
  select?: (url: string) => void
  remove?: (url: string) => void
  background: (url: string) => void
}

// Excluded messages can be browsed privately, without publishing a gallery change.
export function Playback({ gallery, disabled, select, remove, background }: Props) {
  const t = useT()
  const [local, show] = useState<number>()
  const { urls } = gallery
  const index = select || local === undefined || !urls[local] ? gallery.index : local
  const url = urls[index]!
  const Player = clipRef(url)?.kind
  const move = (target: number) => (select ? select(urls[target]!) : show(target))
  return (
    <div className="stack message-playback">
      {Player ? <Player key={url} controls preload="none" src={url} /> : <MessageImages images={[url]} />}
      <div className="row">
        {urls.length > 1 && (
          <>
            <IconButton
              icon={faChevronLeft}
              label={t(Player ? '上一个媒体文件' : '上一张配图')}
              disabled={disabled || !index}
              onClick={() => move(index - 1)}
            />
            <small>
              {index + 1} / {urls.length}
            </small>
            <IconButton
              icon={faChevronRight}
              label={t(Player ? '下一个媒体文件' : '下一张配图')}
              disabled={disabled || index + 1 >= urls.length}
              onClick={() => move(index + 1)}
            />
          </>
        )}
        {!Player && (
          <button type="button" onClick={() => background(url)}>
            {t('设为会话背景')}
          </button>
        )}
        <a href={url} download>
          {t(Player ? '下载媒体' : '下载图片')}
        </a>
        {remove && (
          <IconButton
            icon={faTrashCan}
            size={14}
            label={t(Player ? '移除媒体' : '移除此配图')}
            disabled={disabled}
            onClick={() => remove(url)}
          />
        )}
      </div>
    </div>
  )
}
