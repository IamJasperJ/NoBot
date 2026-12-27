import { z } from 'zod'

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
export const playerContent = { text: z.string().max(40000), images: messageImages.optional() }
export const hasContent = ({ text, images }: { text: string; images?: string[] }) => !!text.trim() || !!images?.length
