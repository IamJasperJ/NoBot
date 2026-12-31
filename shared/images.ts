import { z } from 'zod'
import { type TextFile, textFiles } from './text-files.ts'

export type MessagePart = { type: 'text'; text: string } | { type: 'image'; url: string }
export const maxImages = 4
export const maxImageBytes = 3 * 1024 * 1024
export const maxUploadBytes = 12 * 1024 * 1024
export const maxImageSide = 1600
export const imagePrefix = '/api/images/'
const localImage = /^\/api\/images\/[a-f0-9]{64}$/
export const isImageUrl = (url: string) => localImage.test(url)
export const imageUrl = z.string().regex(localImage)
export const messageImages = z.array(imageUrl).min(1).max(maxImages)
export const playerContent = {
  text: z.string().max(40000),
  images: messageImages.optional(),
  files: textFiles.optional(),
}
export const hasContent = ({ text, images, files }: { text: string; images?: string[]; files?: TextFile[] }) =>
  !!text.trim() || !!images?.length || !!files?.some((file) => !file.excluded)

// Use the same canonical HTTPS origin for rendering and the isolated frame policy.
export function externalImage(value?: string) {
  if (!value || value.length > 4096 || !/^https:\/\//i.test(value) || !URL.canParse(value)) return
  const url = new URL(value)
  if (url.username || url.password || url.port || !/^[a-z0-9.-]+$/i.test(url.hostname)) return
  const host = url.hostname.replace(/\.$/, '')
  if (!host.includes('.') || /^[0-9.]+$/.test(host) || /\.(localhost|local|internal|lan)$/.test(host)) return
  return url
}
