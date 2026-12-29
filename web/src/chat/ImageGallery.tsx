import { useInfiniteQuery } from '@tanstack/react-query'
import { useState } from 'react'
import type { GeneratedRound } from '../../../shared/generated-images.ts'
import { type Chat, sendRequest } from '../api.ts'
import { useT } from '../i18n.ts'
import type { ActionPanel } from '../plugins/Action.tsx'
import { MessageImages } from './Images.tsx'

export function ImageGallery({
  actors,
  path,
  panel,
  background,
  use,
}: {
  actors: Chat['members']
  path: string
  panel: ActionPanel
  background: (url: string) => void
  use: (preset: GeneratedRound) => void
}) {
  const t = useT()
  const [selected, select] = useState(panel.speaker)
  const actor = actors.find((a) => a.id === selected) ?? actors[0]!
  const url = `${path}/generated-images/gallery/${actor.characterId}`
  const gallery = useInfiniteQuery({
    queryKey: [url, panel.plugin.id],
    initialPageParam: '',
    queryFn: async ({ signal, pageParam }) => {
      const params = new URLSearchParams({ plugin: panel.plugin.id, limit: '12' })
      if (pageParam) params.set('after', pageParam)
      const response = await sendRequest(`${url}?${params}`, 'GET', undefined, signal)
      const groups: { id: number; rounds: GeneratedRound[] }[] = await response.json()
      return { groups, next: response.headers.get('X-NoBot-Next') }
    },
    getNextPageParam: (page) => page.next,
    gcTime: 0,
  })
  const pictures = gallery.data?.pages.flatMap((page) => page.groups)
  return (
    <>
      {actors.length > 1 && (
        <select aria-label={t('使用角色')} value={actor.id} onChange={(event) => select(event.target.value)}>
          {actors.map((a) => (
            <option key={a.id} value={a.id}>
              {a.data.name}
            </option>
          ))}
        </select>
      )}
      {gallery.error ? (
        <small role="alert">{t('读取图库失败。')}</small>
      ) : !pictures ? (
        <small>{t('加载中…')}</small>
      ) : !pictures.length ? (
        <small>{t('当前世界还没有这个角色的图片。')}</small>
      ) : (
        <div className="picture-library">
          {pictures.flatMap(({ id, rounds }) =>
            rounds.flatMap((round, i) =>
              round.result.images.map((url, j) => (
                <div className="stack" key={`${id}-${i}-${j}`}>
                  <MessageImages images={[url]} />
                  <small title={round.value}>{round.value}</small>
                  <button
                    type="button"
                    onClick={() =>
                      use({ ...round, options: { ...round.options, actor: actor.id, avatars: undefined } })
                    }
                  >
                    {t('复用提示词')}
                  </button>
                  <div className="row">
                    <a href={url} download>
                      {t('下载图片')}
                    </a>
                    <button type="button" onClick={() => background(url)}>
                      {t('设为会话背景')}
                    </button>
                  </div>
                </div>
              )),
            ),
          )}
        </div>
      )}
      {gallery.hasNextPage && (
        <button type="button" disabled={gallery.isFetching} onClick={() => void gallery.fetchNextPage()}>
          {t('加载更多')}
        </button>
      )}
    </>
  )
}
