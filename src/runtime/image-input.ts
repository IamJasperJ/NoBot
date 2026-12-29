import type { ImageContent, Message, TextContent } from '@earendil-works/pi-ai'
import { imagePrefix } from '../../shared/images.ts'
import type { ImageStore } from '../characters/cards.ts'
import type { PlayerMessage } from '../chats/images.ts'

// Cache encoded images across speakers and tool rounds in one generation. Previews and branch changes skip BLOB reads.
export function imageInput(store: ImageStore) {
  const cache = new Map<string, ImageContent>()
  function load(url: string) {
    const existing = cache.get(url)
    if (existing) return existing
    const { type, body } = store.get(url.slice(imagePrefix.length))
    const block: ImageContent = { type: 'image', mimeType: type, data: body.toString('base64') }
    cache.set(url, block)
    return block
  }
  return (messages: Message[]) =>
    messages.map((message): Message => {
      if (message.role !== 'user') return message
      const { images, content, ordered, ...meta } = message as PlayerMessage
      if (!images?.length) return message
      if (ordered) return { ...meta, content: ordered.map((p) => (p.type === 'text' ? p : load(p.url))) }
      const blocks: (TextContent | ImageContent)[] =
        typeof content === 'string' ? (content ? [{ type: 'text', text: content }] : []) : content
      return { ...meta, content: [...blocks, ...images.map(load)] }
    })
}
