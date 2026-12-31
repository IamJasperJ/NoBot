import { z } from 'zod'
import { imageUrl } from './images.ts'

export type ClipKind = 'audio' | 'video'
export const maxClipBytes = 32 * 1024 * 1024
export const clipPrefix = '/api/clips/'
const clipPattern = /^\/api\/clips\/(audio|video)\/([a-f0-9]{64})$/
export const galleryUrl = z.union([imageUrl, z.string().regex(clipPattern)])

export function clipRef(url: string) {
  const match = clipPattern.exec(url)
  if (match) return { kind: match[1] as ClipKind, id: match[2]! }
}
