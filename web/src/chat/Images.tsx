import { faChevronLeft, faChevronRight, faUpload, faXmark } from '@fortawesome/free-solid-svg-icons'
import {
  type ClipboardEvent,
  type DragEvent,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from 'react'
import { createPortal } from 'react-dom'
import {
  externalImage,
  isImageUrl,
  maxImageBytes,
  maxImageSide,
  maxImages,
  maxUploadBytes,
} from '../../../shared/images.ts'
import { sessionURL } from '../accounts/session.ts'
import { type PanelProps, request } from '../api.ts'
import { IconButton } from '../IconButton.tsx'
import { useT } from '../i18n.ts'
import { safeMode } from '../themes/sheet.ts'
import { holdDraftImage } from './drafts.ts'
import './images.css'

type GalleryItem = string | { frame: string }

// Only the opaque frame which owns an image may report its intrinsic dimensions.
function ExternalImage({ frame, alt }: { frame: string; alt: string }) {
  const ref = useRef<HTMLIFrameElement>(null)
  useLayoutEffect(() => {
    const iframe = ref.current!
    function measure(event: MessageEvent) {
      if (
        event.origin !== 'null' ||
        !event.source ||
        event.source !== iframe.contentWindow ||
        event.data?.type !== 'nobot:image-size'
      )
        return
      const { width, height } = event.data
      if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 0 || height < 0) return
      if (!width || !height) iframe.dataset.failed = 'true'
      else iframe.style.setProperty('--image-ratio', String(width / height))
      window.removeEventListener('message', measure)
    }
    window.addEventListener('message', measure)
    return () => window.removeEventListener('message', measure)
  }, [])
  return (
    <iframe
      ref={ref}
      loading="lazy"
      sandbox="allow-scripts"
      title={alt}
      tabIndex={-1}
      src={frame}
      referrerPolicy="no-referrer"
    />
  )
}

function ImageContent({ src, alt }: { src: GalleryItem; alt: string }) {
  return typeof src === 'string' ? (
    <img src={src} loading="lazy" decoding="async" alt={alt} />
  ) : (
    <ExternalImage key={src.frame} frame={src.frame} alt={alt} />
  )
}

function Viewer({ images, index, select }: { images: GalleryItem[]; index: number; select: (index?: number) => void }) {
  const t = useT()
  const dialog = useRef<HTMLDialogElement>(null)
  useLayoutEffect(() => {
    const node = dialog.current!
    node.showModal()
    return () => node.close()
  }, [])
  const move = (step: number) => select((index + images.length + step) % images.length)
  return createPortal(
    <dialog
      ref={dialog}
      className="image-viewer"
      aria-label={t('图片预览')}
      closedby="any"
      onCancel={() => select()}
      onKeyDown={(event) => {
        if (event.key === 'ArrowLeft') move(-1)
        else if (event.key === 'ArrowRight') move(1)
      }}
    >
      <ImageContent src={images[index]!} alt={`${t('图片')} ${index + 1}`} />
      <div>
        {images.length > 1 && (
          <>
            <IconButton label={t('上一张图片')} icon={faChevronLeft} onClick={() => move(-1)} />
            <span>
              {index + 1} / {images.length}
            </span>
            <IconButton label={t('下一张图片')} icon={faChevronRight} onClick={() => move(1)} />
          </>
        )}
        <IconButton label={t('关闭图片预览')} icon={faXmark} onClick={() => select()} />
      </div>
    </dialog>,
    document.body,
  )
}

function Gallery({ images, alt, remove }: { images: GalleryItem[]; alt?: string; remove?: (index: number) => void }) {
  const t = useT()
  const [selected, select] = useState<number>()
  return (
    <span className={typeof images[0] === 'object' ? 'external-picture' : 'chat-images'}>
      {images.map((url, i) => (
        <span key={`${typeof url === 'string' ? url : url.frame}-${i}`}>
          <button
            type="button"
            aria-label={`${t('查看图片')} ${i + 1}`}
            onClick={(event) => {
              event.preventDefault()
              select(i)
            }}
          >
            <ImageContent src={url} alt={alt || `${t('图片')} ${i + 1}`} />
          </button>
          {remove && (
            <IconButton icon={faXmark} size={12} label={`${t('移除图片')} ${i + 1}`} onClick={() => remove(i)} />
          )}
        </span>
      ))}
      {selected !== undefined && images[selected] && <Viewer images={images} index={selected} select={select} />}
    </span>
  )
}

export function MessageImages({ images }: { images?: string[] }) {
  return images?.length ? <Gallery images={images} /> : null
}

export function MarkdownImage({ src, alt }: { src?: string | Blob; alt?: string }) {
  if (typeof src !== 'string') return alt
  if (isImageUrl(src)) return <Gallery key={src} images={[src]} alt={alt} />
  const url = externalImage(src)
  if (!url || safeMode) return alt
  const frame = sessionURL(`/api/images/external?url=${encodeURIComponent(url.href)}`)
  return <Gallery key={src} images={[{ frame }]} alt={alt || url.host} />
}

const formats = ['image/png', 'image/jpeg', 'image/webp']

// Normalize image orientation and remove source metadata. Decode one image at a time to avoid retaining multiple full-size bitmaps simultaneously.
async function prepare(file: File, t: ReturnType<typeof useT>) {
  const invalid = t('无法读取这张图片。')
  const bitmap = await createImageBitmap(file).catch(() => {
    throw new Error(invalid)
  })
  const canvas = document.createElement('canvas')
  try {
    const scale = Math.min(1, maxImageSide / Math.max(bitmap.width, bitmap.height))
    canvas.width = Math.max(1, Math.round(bitmap.width * scale))
    canvas.height = Math.max(1, Math.round(bitmap.height * scale))
    const ctx = canvas.getContext('2d')
    if (!ctx) throw new Error(invalid)
    ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height)
  } finally {
    bitmap.close()
  }
  const encode = (type: string) =>
    new Promise<Blob>((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error(invalid))), type, 0.92)
    })
  const first = await encode(file.type)
  const blob = first.size > maxImageBytes && first.type === 'image/png' ? await encode('image/webp') : first
  if (blob.size > maxImageBytes) throw new Error(t('处理后的图片超过 3 MiB，请选择较小的图片。'))
  return blob
}

type Options = Pick<PanelProps, 'notify' | 'onError'> & {
  images?: string[]
  disabled: boolean
  change: (next: string[]) => void
}

export function useImageUpload({ images = [], disabled, change, notify, onError }: Options) {
  const t = useT()
  const input = useRef<HTMLInputElement>(null)
  const [queue, setQueue] = useState<File[]>([])
  const [failed, fail] = useState(false)
  const [dragging, drag] = useState(false)
  const uploading = !!queue.length && !failed
  const blocked = disabled || !!queue.length
  function add(files: File[]) {
    if (!files.length) return
    if (blocked) return notify(t('当前无法添加图片。'), 'warning')
    if (images.length + files.length > maxImages) return notify(t('每条消息最多添加 4 张图片。'), 'warning')
    if (files.some((f) => !formats.includes(f.type))) return notify(t('请选择 PNG、JPEG 或 WebP 图片。'), 'warning')
    if (files.some((f) => f.size > maxUploadBytes)) return notify(t('每张原图不能超过 12 MiB。'), 'warning')
    setQueue(files)
  }
  function cancel() {
    fail(false)
    setQueue([])
  }
  // Text remains editable during upload; append the image to the latest draft when the upload completes.
  const uploaded = useEffectEvent((url: string) => {
    if (!isImageUrl(url)) throw new Error(t('图片地址无效。'))
    change([...images, url])
    setQueue((files) => files.slice(1))
  })
  const reject = useEffectEvent((err: unknown) => {
    fail(true)
    onError(err)
  })
  useEffect(() => {
    const file = queue[0]
    if (!file || failed) return
    const controller = new AbortController()
    const { signal } = controller
    async function send(file: File) {
      try {
        const body = await prepare(file, t)
        if (signal.aborted) return
        const { url, ticket } = await request<{ url: string; ticket: string }>(
          '/images?purpose=draft',
          'POST',
          body,
          signal,
        )
        if (!signal.aborted) {
          holdDraftImage(url, ticket)
          uploaded(url)
        }
      } catch (error) {
        if (!signal.aborted) reject(error)
      }
    }
    void send(file)
    return () => controller.abort()
  }, [queue, failed, t])
  const events = {
    onPaste(event: ClipboardEvent) {
      if (!event.clipboardData.files.length) return
      event.preventDefault()
      add(Array.from(event.clipboardData.files))
    },
    onDragOver(event: DragEvent) {
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      event.dataTransfer.dropEffect = blocked ? 'none' : 'copy'
      drag(!blocked)
    },
    onDragLeave(event: DragEvent) {
      if (!(event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget))) drag(false)
    },
    onDrop(event: DragEvent) {
      if (!event.dataTransfer.types.includes('Files')) return
      event.preventDefault()
      drag(false)
      add(Array.from(event.dataTransfer.files))
    },
  }
  const uploadAction = {
    label: t('上传图片'),
    icon: faUpload,
    disabled: blocked || images.length >= maxImages,
    run: () => input.current?.click(),
  }
  const picker = (
    <input
      ref={input}
      hidden
      type="file"
      aria-label={t('选择图片')}
      multiple
      accept={formats.join(',')}
      disabled={uploadAction.disabled}
      onChange={(e) => {
        add(Array.from(e.currentTarget.files ?? []))
        e.currentTarget.value = ''
      }}
    />
  )
  const tray = (images.length > 0 || queue.length > 0 || dragging) && (
    <div className="image-tray">
      {images.length > 0 && (
        <Gallery
          images={images}
          remove={disabled ? undefined : (i) => change(images.filter((_, index) => index !== i))}
        />
      )}
      {dragging && <small>{t('松开以添加图片')}</small>}
      {queue.length > 0 && (
        <div role="status">
          {failed ? (
            <button type="button" onClick={() => fail(false)}>
              {t('重试上传')}
            </button>
          ) : (
            <small>{t('正在上传图片…')}</small>
          )}
          <IconButton label={t('取消上传')} icon={faXmark} onClick={cancel} />
        </div>
      )}
    </div>
  )
  return { uploading, failed, picker, uploadAction, tray, events }
}
