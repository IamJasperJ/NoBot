import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { maxUploadBytes } from '../../shared/images.ts'
import { bookData } from '../../shared/lorebook.ts'
import { DomainError } from '../i18n/index.ts'
import { type Destination, isAllowedHost, providerHosts } from './policy.ts'
import type { RemoteFetch } from './transport.ts'

type Provider = 'chub' | 'pygmalion' | 'jannyai' | 'aicc' | 'risu' | 'perchance' | 'generic'
export type Source =
  { kind: 'character'; provider: Provider; id: string } | { kind: 'lorebook'; provider: 'chub'; id: string }
export type Download =
  { kind: 'character'; bytes: Buffer; avatar?: Buffer } | { kind: 'lorebook'; book: unknown; name: string }

const uuid = /[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}/i
const slug = /^(?:[^/?#~]+~)?([a-f0-9]{32}\.gz)$/i
const project = /^[1-9]\d{0,15}$/
const unzip = promisify(gunzip)

function invalid(): never {
  throw new DomainError('INVALID_IMPORT_SOURCE')
}

function segment(part: string) {
  let decoded: string
  try {
    decoded = decodeURIComponent(part)
  } catch {
    return invalid()
  }
  if (!decoded.trim() || decoded === '.' || decoded === '..' || /[\\/?#%\p{Cc}]/u.test(decoded)) invalid()
  return decoded
}

function chub(parts: string[]): Source {
  const book = parts[0]?.toLowerCase() === 'lorebooks'
  if (book || parts[0]?.toLowerCase() === 'characters') parts = parts.slice(1)
  if (parts.length !== 2 && !(book && parts.length === 1 && project.test(parts[0]!))) invalid()
  const id = parts.map(segment).join('/')
  return { provider: 'chub', kind: book ? 'lorebook' : 'character', id }
}

// Resolve identifiers before contacting a provider. A bare UUID means Pygmalion; Janitor adds "_character".
export function resolveSource(value: string, allowedHosts: readonly string[] = []): Source {
  const raw = value.trim()
  if (!raw || raw.length > 4096 || /[\\\p{Cc}]/u.test(raw)) invalid()
  const card = (provider: Provider, id?: string): Source => (id ? { provider, kind: 'character', id } : invalid())
  if (!/^[a-z][\w+.-]*:/i.test(raw)) {
    const key = raw.match(uuid)?.[0]
    if (key === raw) return card('pygmalion', key)
    if (key && raw.startsWith(`${key}_character`)) return card('jannyai', key)
    if (slug.test(raw)) return card('perchance', raw.match(slug)?.[1])
    const parts = raw.replace(/\/$/, '').split('/')
    if (parts[0] === 'AICC') {
      if (parts.length !== 3) invalid()
      return card('aicc', parts.slice(1).map(segment).join('/'))
    }
    return chub(parts)
  }

  const url = URL.parse(raw)
  if (url?.protocol !== 'https:' || url.port || url.username || url.password) invalid()
  const host = url.hostname.replace(/^www\./, '')
  const parts = url.pathname.split('/').filter(Boolean)
  const key = raw.match(uuid)?.[0]
  switch (host) {
    case 'chub.ai':
    case 'venus.chub.ai':
    case 'characterhub.org':
      return chub(parts)
    case 'pygmalion.chat':
    case 'server.pygmalion.chat':
      return card('pygmalion', key)
    case 'janitorai.com':
    case 'beta.janitorai.com':
    case 'jannyai.com':
    case 'jannyai.me':
      return card('jannyai', key)
    case 'aicharactercards.com':
      if (parts.length < 2) invalid()
      return card('aicc', parts.slice(-2).map(segment).join('/'))
    case 'realm.risuai.net':
      if (parts.length !== 2 || parts[0] !== 'character' || !/^[\da-f-]{32,64}$/i.test(parts[1]!)) invalid()
      return card('risu', parts[1])
    case 'perchance.org':
      return card('perchance', url.searchParams.get('data')?.match(slug)?.[1])
    default:
      if (!isAllowedHost(url.hostname, allowedHosts)) throw new DomainError('IMPORT_HOST_DENIED')
      url.hash = ''
      return card('generic', url.href)
  }
}

function malformed(): never {
  throw new DomainError('INVALID_IMPORT_PAYLOAD')
}

function object(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) malformed()
  return raw as Record<string, unknown>
}

function json(bytes: Buffer) {
  try {
    return object(JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')))
  } catch {
    return malformed()
  }
}

function path(id: string) {
  return id.split('/').map(encodeURIComponent).join('/')
}

function cardBytes(bytes: Buffer, avatar?: Buffer): Download {
  if (bytes.length + (avatar?.length ?? 0) > maxUploadBytes) throw new DomainError('IMAGE_TOO_LARGE')
  return { kind: 'character', bytes, avatar }
}

// Host policy is fixed by the provider. Never let a metadata field authorize a follow-up download.
async function media(fetch: RemoteFetch, value: unknown, destination: Destination) {
  if (typeof value !== 'string') malformed()
  const url = URL.parse(value)
  if (url?.protocol !== 'https:' || url.port || url.username || url.password) malformed()
  if (!isAllowedHost(url.hostname, providerHosts[destination])) throw new DomainError('IMPORT_HOST_DENIED')
  return (await fetch(url, { destination })).bytes
}

async function portrait(fetch: RemoteFetch, value: unknown, destination: Destination) {
  if (value == null || value === '' || value === 'none') return
  if (typeof value === 'string' && value.startsWith('data:')) {
    const prefix = /^data:image\/(?:png|gif|jpeg|webp);base64,/i.exec(value)
    if (!prefix) malformed()
    return Buffer.from(value.slice(prefix[0].length), 'base64')
  }
  return media(fetch, value, destination)
}

function v2(data: Record<string, unknown>) {
  return Buffer.from(JSON.stringify({ spec: 'chara_card_v2', spec_version: '2.0', data }))
}

async function chubBook(id: string, fetch: RemoteFetch): Promise<Download> {
  const request = async (route: string) =>
    json(
      (
        await fetch(new URL(`https://api.chub.ai/api/${route}`), {
          destination: 'chub',
          headers: { Accept: 'application/json' },
        })
      ).bytes,
    )
  const metadata = project.test(id) ? { id } : object((await request(`lorebooks/${path(id)}`)).node)
  const key = metadata.id
  if ((typeof key !== 'number' && typeof key !== 'string') || !project.test(String(key))) malformed()
  const book = await request(`v4/projects/${key}/repository/files/raw%252Fsillytavern_raw.json/raw`)
  if (!bookData(book)) malformed()
  const name = [book.name, metadata.name, id.split('/').at(-1)].find(
    (v): v is string => typeof v === 'string' && !!v.trim(),
  )
  return { kind: 'lorebook', book, name: name!.trim().slice(0, 120) }
}

async function chubCharacter(id: string, fetch: RemoteFetch) {
  const url = new URL(`https://api.chub.ai/api/characters/${path(id)}?full=true`)
  const node = object(
    json((await fetch(url, { destination: 'chub', headers: { Accept: 'application/json' } })).bytes).node,
  )
  const fields = object(node.definition)
  const extensions = object(fields.extensions ?? {})
  const linked = [node.related_lorebooks, fields.related_lorebooks].find(
    (value) => Array.isArray(value) && value.length,
  )
  if (Array.isArray(linked)) {
    const chub = object(extensions.chub ?? {})
    const stored = Array.isArray(chub.related_lorebooks) ? chub.related_lorebooks : []
    extensions.chub = { ...chub, related_lorebooks: stored.length ? stored : linked }
  }
  // API definitions can be newer than the metadata inside their portrait PNG.
  const bytes = v2({
    name: fields.name,
    description: fields.personality ?? '',
    personality: fields.tavern_personality ?? '',
    scenario: fields.scenario ?? '',
    first_mes: fields.first_message ?? '',
    mes_example: fields.example_dialogs ?? '',
    creator_notes: fields.description ?? '',
    system_prompt: fields.system_prompt ?? '',
    post_history_instructions: fields.post_history_instructions ?? '',
    alternate_greetings: fields.alternate_greetings ?? [],
    tags: node.topics ?? [],
    creator: id.split('/')[0],
    character_version: fields.character_version ?? '',
    character_book: fields.embedded_lorebook,
    extensions,
  })
  const avatar = await portrait(fetch, node.max_res_url, 'chubImages')
  return cardBytes(bytes, avatar)
}

async function perchance(id: string, fetch: RemoteFetch) {
  const url = new URL(`https://user.uploads.dev/file/${id}`)
  const { bytes } = await fetch(url, { destination: 'perchance' })
  let raw: Buffer
  try {
    raw = await unzip(bytes, { maxOutputLength: maxUploadBytes })
  } catch {
    return malformed()
  }
  const fields = object(json(raw).addCharacter)
  const image = fields.avatar == null ? null : object(fields.avatar).url
  const avatar = await portrait(fetch, image, 'perchance')
  return cardBytes(
    v2({
      name: fields.name,
      description: fields.roleInstruction ?? '',
      personality: fields.reminderMessage ?? '',
      creator: fields.metaTitle ?? '',
      creator_notes: fields.metaDescription ?? '',
      extensions: {
        perchance_data: {
          slug: id,
          char_url: url.href,
          uuid: fields.uuid ?? null,
          avatar_url: typeof image === 'string' && !image.startsWith('data:') ? image : null,
          folder_path: fields.folderPath ?? null,
          folder_name: fields.folderName ?? null,
          custom_data: fields.customData ?? {},
        },
      },
    }),
    avatar,
  )
}

export async function downloadSource(source: Source, fetch: RemoteFetch): Promise<Download> {
  const { provider, id, kind } = source
  if (kind === 'lorebook') return chubBook(id, fetch)
  switch (provider) {
    case 'chub':
      return chubCharacter(id, fetch)
    case 'pygmalion': {
      const url = new URL(`https://server.pygmalion.chat/api/export/character/${id}/v2`)
      const { bytes } = await fetch(url, { destination: 'pygmalion' })
      const card = object(json(bytes).character)
      const avatar = await portrait(fetch, object(card.data).avatar, 'pygmalionImages')
      return cardBytes(Buffer.from(JSON.stringify(card)), avatar)
    }
    case 'jannyai': {
      const url = new URL('https://api.jannyai.com/api/v1/download')
      const { bytes } = await fetch(url, {
        destination: 'jannyai',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ characterId: id }),
      })
      const result = json(bytes)
      if (result.status !== 'ok') malformed()
      return cardBytes(await media(fetch, result.downloadUrl, 'jannyaiImages'))
    }
    case 'aicc':
      return cardBytes(await media(fetch, `https://aicharactercards.com/wp-json/pngapi/v1/image/${path(id)}`, 'aicc'))
    case 'risu':
      return cardBytes(
        await media(fetch, `https://realm.risuai.net/api/v1/download/png-v3/${id}?non_commercial=true`, 'risu'),
      )
    case 'perchance':
      return perchance(id, fetch)
    case 'generic':
      return cardBytes((await fetch(new URL(id))).bytes)
  }
}
