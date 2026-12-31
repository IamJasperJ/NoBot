import { maxImageBytes, maxImages } from '../../../shared/images.ts'
import { maxTextBytes, maxTextFiles, type TextFile, textFiles } from '../../../shared/text-files.ts'
import { imageType } from '../../characters/media.ts'
import { DomainError } from '../../i18n/index.ts'
import type { ChatResources } from '../../play/exchange.ts'
import type { TavernContext } from './context.ts'

// Only resolve attachment URLs under the corresponding archive directory. Never
// use the network, a host file path or a NoBot image ID supplied by the backup.
function assetPath(value: unknown, folder: 'images' | 'files') {
  if (typeof value !== 'string' || value.length > 4096) return
  let path: string
  try {
    path = decodeURIComponent(value.split(/[?#]/, 1)[0]!).replace(/^\//, '')
  } catch {
    return
  }
  if (!path.startsWith(`user/${folder}/`) && !path.startsWith(`${folder}/`)) return
  if (/[\\\p{Cc}]/u.test(path) || path.split('/').some((p) => !p || p === '.' || p === '..')) return
  return (path.startsWith('user/') ? path : `user/${path}`).normalize('NFC')
}

export function attachmentReader(ctx: TavernContext, warnings: string[]): ChatResources['attachments'] {
  const enabled = ctx.has('attachments')
  const images = new Map<string, string>()
  // Repeated references to a tiny number of files must not amplify a small chat without bound.
  let remaining = 10_000_000
  function skip() {
    const note = enabled
      ? ctx.t('部分附件缺失、超限或格式不受支持。', 'Some attachments are missing, too large or unsupported.')
      : ctx.t('未选择迁移附件。', 'Attachments were not selected.')
    if (!warnings.includes(note)) warnings.push(note)
  }

  function image(url: unknown, user: boolean) {
    const path = assetPath(url, 'images')
    if (!enabled || !path) return
    const key = user ? `attachment/${path}` : `illustration/${path}`
    if (images.has(key)) return images.get(key)
    const bytes = ctx.files.get(path)?.()
    if (!bytes) return
    try {
      if (
        user &&
        (bytes.length > maxImageBytes || !['image/jpeg', 'image/png', 'image/webp'].includes(imageType(bytes)))
      )
        return
      const id = ctx.store.images.add(bytes)
      images.set(key, id)
      return id
    } catch (error) {
      if (!(error instanceof DomainError)) throw error
    }
  }

  return (role, extra, blank, selectedExtra) => {
    if (!extra && !selectedExtra) return {}
    const user = role === 'user'
    const gallery = extra?.media ?? selectedExtra?.media
    const single = extra?.image ?? selectedExtra?.image
    const list = extra?.files ?? selectedExtra?.files
    const singleFile = extra?.file ?? selectedExtra?.file
    const selected = extra?.media_index ?? selectedExtra?.media_index
    const media = Array.isArray(gallery) ? gallery : single ? [{ url: single }] : []
    const files = Array.isArray(list) ? list : singleFile ? [singleFile] : []
    // The active swipe can repeat attachment bodies in a second metadata object.
    // Keep only the native representations, including when media was deselected.
    for (const fields of [extra, selectedExtra]) {
      if (!fields) continue
      for (const key of ['files', 'file', 'fileLength', 'media', 'image', 'media_index']) delete fields[key]
    }
    if (!files.length && !media.length) return {}
    if (blank && !user) {
      const note = ctx.t('已跳过没有正文的角色媒体消息。', 'Skipped media-only character messages.')
      if (!warnings.includes(note)) warnings.push(note)
      return { skip: true }
    }
    const urls: string[] = []
    for (const [index, entry] of media.entries()) {
      if (
        !entry ||
        typeof entry !== 'object' ||
        !('url' in entry) ||
        ('type' in entry && entry.type !== 'image') ||
        urls.length >= (user ? maxImages : 64)
      ) {
        skip()
        continue
      }
      const url = image(entry.url, user)
      if (!url) skip()
      else if (!user && index === selected) urls.unshift(url)
      else urls.push(url)
    }
    const texts: TextFile[] = []
    let available = maxTextBytes
    for (const file of files) {
      if (
        !user ||
        !enabled ||
        !file ||
        typeof file !== 'object' ||
        Array.isArray(file) ||
        texts.length >= maxTextFiles
      ) {
        skip()
        continue
      }
      const path = assetPath(file.url, 'files')
      const name = typeof file.name === 'string' ? file.name : path?.split('/').at(-1)
      const raw = typeof file.text === 'string' && file.text ? Buffer.from(file.text) : path && ctx.files.get(path)?.()
      if (!name || !raw || raw.length > available) {
        skip()
        continue
      }
      const text = raw.toString('utf8')
      const parsed = textFiles.safeParse([{ name, text }])
      if (!parsed.success || !Buffer.from(text).equals(raw)) {
        skip()
        continue
      }
      available -= raw.length
      remaining -= raw.length
      if (remaining < 0) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
      texts.push(parsed.data[0]!)
    }
    if (blank && !texts.length && !urls.length) {
      const note = ctx.t('已跳过附件不可用的空消息。', 'Skipped empty messages with no available attachments.')
      if (!warnings.includes(note)) warnings.push(note)
      return { skip: true }
    }
    return {
      ...(texts.length && { files: texts }),
      ...(urls.length && (user ? { images: urls } : { illustrations: urls })),
    }
  }
}
