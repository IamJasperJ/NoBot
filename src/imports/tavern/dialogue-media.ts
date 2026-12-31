import type { ClipKind } from '../../../shared/clips.ts'
import { maxImageBytes, maxImages, maxUploadBytes } from '../../../shared/images.ts'
import { maxTextBytes, maxTextFiles, type TextFile, textFiles } from '../../../shared/text-files.ts'
import { imageType, inlineImage, png } from '../../characters/media.ts'
import { DomainError } from '../../i18n/index.ts'
import type { ChatResources } from '../../play/exchange.ts'
import type { TavernContext } from './context.ts'

type Kind = 'image' | ClipKind
type Asset = { url: string; model: boolean }

// SillyTavern also stores uploaded clips under user/images. Resolve references
// only within a known archive directory. Never accept a URL to a NoBot asset.
function assetPath(value: unknown, folder: 'media' | 'files') {
  if (typeof value !== 'string' || value.length > 4096) return
  let path: string
  try {
    path = decodeURIComponent(value.split(/[?#]/, 1)[0]!).replace(/^\//, '')
  } catch {
    return
  }
  const relative = path.replace(/^user\//, '')
  if (folder === 'files' ? !relative.startsWith('files/') : !/^(images|audio|videos)\//.test(relative)) return
  if (/[\\\p{Cc}]/u.test(relative) || relative.split('/').some((p) => !p || p === '.' || p === '..')) return
  return `user/${relative.normalize('NFC')}`
}

function diagnostics(ctx: TavernContext, warnings: string[]) {
  const issues = {
    disabled: ctx.t('未选择迁移附件。', 'Attachments were not selected.'),
    missing: ctx.t('未找到备份内的附件。', 'Referenced attachment missing from the backup.'),
    blocked: ctx.t('忽略外部或不安全的附件地址。', 'External or unsafe media URL ignored.'),
    invalid: ctx.t('附件格式或大小不受支持。', 'Unsupported attachment format or size.'),
    placeholder: ctx.t('已忽略内联占位图。', 'Inline placeholder ignored.'),
    display: ctx.t('超出模型限制的图片仅用于显示。', 'Images outside the model attachment limits are display-only.'),
    selection: ctx.t(
      '原选中媒体不可用，显示首个可用项。',
      'Selected media unavailable. Showing the first available item.',
    ),
  }
  const counts = new Map<keyof typeof issues, { index: number; count: number }>()
  return (reason: keyof typeof issues) => {
    const entry = counts.get(reason) ?? { index: warnings.length, count: 0 }
    warnings[entry.index] = `${issues[reason]} × ${++entry.count}`
    counts.set(reason, entry)
    return undefined
  }
}

export function attachmentReader(ctx: TavernContext, warnings: string[]): ChatResources['attachments'] {
  const enabled = ctx.has('attachments')
  const assets = new Map<string, Asset>()
  const skip = diagnostics(ctx, warnings)
  // Bound text expansion independently of archive size. Repeated references to
  // one small file can otherwise amplify its content across a whole chat.
  let remaining = 10_000_000

  function read(path: string) {
    const load = ctx.files.get(path)
    if (!load) return skip('missing')
    try {
      return load()
    } catch (error) {
      if (error instanceof DomainError && error.code === 'BACKUP_MEMBER_LIMIT') return skip('invalid')
      throw error
    }
  }

  function loadAsset(value: unknown, kind: Kind): Asset | undefined {
    const data = kind === 'image' && typeof value === 'string' && value.startsWith('data:image/') ? value : undefined
    const path = data ? undefined : assetPath(value, 'media')
    if (!path && !data) return skip('blocked')
    const key = path && `${kind}/${path}`
    if (key && assets.has(key)) return assets.get(key)
    if (data && data.length > Math.ceil((maxUploadBytes * 4) / 3) + 128) return skip('invalid')
    const file = path ? read(path) : undefined
    if (!file && !data) return
    try {
      const bytes = file ?? inlineImage(data!)
      let asset: Asset
      if (kind === 'image') {
        // A real archive can contain many generated 1x1 data URI placeholders.
        // Local files, including intentionally tiny images, remain intact.
        if (
          data &&
          bytes.length >= 24 &&
          bytes.subarray(0, 8).equals(png) &&
          bytes.readUInt32BE(16) === 1 &&
          bytes.readUInt32BE(20) === 1
        )
          return skip('placeholder')
        const model =
          bytes.length <= maxImageBytes && ['image/jpeg', 'image/png', 'image/webp'].includes(imageType(bytes))
        asset = { url: ctx.store.images.add(bytes), model }
      } else {
        const url = ctx.store.clips.add(bytes, kind)
        if (!url) return skip('invalid')
        asset = { url, model: false }
      }
      if (key) assets.set(key, asset)
      return asset
    } catch (error) {
      if (error instanceof DomainError) return skip('invalid')
      throw error
    }
  }

  return (role, extra, selectedExtra) => {
    if (!extra && !selectedExtra) return {}
    const user = role === 'user'
    const gallery = extra?.media ?? selectedExtra?.media
    const single = extra?.image ?? selectedExtra?.image
    const list = extra?.files ?? selectedExtra?.files
    const singleFile = extra?.file ?? selectedExtra?.file
    const selected = extra?.media_index ?? selectedExtra?.media_index
    const media = Array.isArray(gallery) ? gallery : single ? [{ url: single }] : []
    const files = Array.isArray(list) ? list : singleFile ? [singleFile] : []
    if (!files.length && !media.length) return {}
    if (!enabled) {
      skip('disabled')
      return {}
    }
    const urls: string[] = []
    const images: string[] = []
    let active: number | undefined
    for (const [index, entry] of media.entries()) {
      if (!entry || typeof entry !== 'object' || !('url' in entry) || urls.length + images.length >= 64) {
        skip('invalid')
        continue
      }
      const kind = 'type' in entry ? entry.type : 'image'
      if (kind !== 'image' && kind !== 'audio' && kind !== 'video') {
        skip('invalid')
        continue
      }
      const asset = loadAsset(entry.url, kind)
      if (!asset) continue
      if (user && asset.model && (images.length < maxImages || images.includes(asset.url))) {
        if (!images.includes(asset.url)) images.push(asset.url)
        continue
      }
      if (user && kind === 'image') skip('display')
      if (!urls.includes(asset.url)) urls.push(asset.url)
      if (index === selected) active = urls.indexOf(asset.url)
    }
    if (!user && selected != null && urls.length && active === undefined) skip('selection')
    const texts: TextFile[] = []
    let available = maxTextBytes
    for (const file of files) {
      if (!user || !file || typeof file !== 'object' || Array.isArray(file) || texts.length >= maxTextFiles) {
        skip('invalid')
        continue
      }
      const path = assetPath(file.url, 'files')
      const name = typeof file.name === 'string' ? file.name : path?.split('/').at(-1)
      const inline = typeof file.text === 'string' && file.text
      if (!inline && !path) {
        skip('blocked')
        continue
      }
      const raw = inline ? Buffer.from(inline) : read(path!)
      if (!raw) continue
      if (!name || raw.length > available) {
        skip('invalid')
        continue
      }
      const text = raw.toString('utf8')
      const parsed = textFiles.safeParse([{ name, text }])
      if (!parsed.success || !Buffer.from(text).equals(raw)) {
        skip('invalid')
        continue
      }
      available -= raw.length
      remaining -= raw.length
      if (remaining < 0) throw new DomainError('CHAT_IMPORT_TOO_LARGE')
      texts.push(parsed.data[0]!)
    }
    return {
      ...(texts.length && { files: texts }),
      ...(images.length && { images }),
      ...(urls.length && { gallery: { urls, index: active ?? 0 } }),
    }
  }
}
