import { maxCardBytes } from '../../../shared/imports.ts'
import { maxBackupBytes } from '../../../shared/tavern-import.ts'
import { DomainError } from '../../i18n/index.ts'
import { type ZipSource, zipIndex } from '../zip.ts'

const directories = [
  'characters',
  'chats',
  'worlds',
  'groups',
  'group chats',
  'OpenAI Settings',
  'QuickReplies',
  'User Avatars',
  'user',
]
const supported = new Map(directories.map((name) => [name.toLowerCase(), name]))
const maxInflated = 4 * 1024 ** 3
const mediaFolders = new Set(['images', 'files', 'videos', 'audio'])
const metadata = new Set(['__MACOSX', '.DS_Store'])
const known = (part: string) => supported.has(part.toLowerCase()) || part === 'settings.json'

// SillyTavern archives a single account at the root. Accept a common enclosing folder,
// but never treat another user's nested folders as part of the same account.
export function backupFiles(bytes: ZipSource) {
  if (bytes.length > maxBackupBytes) throw new DomainError('BACKUP_LIMIT')
  const archive = zipIndex(bytes, {
    files: 32768,
    bytes: maxInflated,
    invalid: 'BACKUP_INVALID',
    limit: 'BACKUP_LIMIT',
  })
  const paths = Array.from(archive.keys()).filter((path) => !path.split('/').some((p) => metadata.has(p)))
  const first = paths[0]?.split('/') ?? []
  let prefix = ''
  for (const [i, part] of first.entries()) {
    if (i === 3 || (known(part) && (part !== 'user' || mediaFolders.has(first[i + 1] ?? '')))) break
    const next = `${prefix + part}/`
    if (!paths.every((path) => path.startsWith(next))) break
    prefix = next
  }
  let remaining = maxInflated
  const files = new Map<string, () => Buffer>()
  const ignored = new Set<string>()
  for (const full of paths) {
    const parts = full.slice(prefix.length).split('/')
    const root = parts.shift()!
    const folder = supported.get(root.toLowerCase())
    const file = root === 'settings.json' && !parts.length
    if (!file && (!folder || !parts.length || (folder === 'user' && !mediaFolders.has(parts[0]!)))) {
      if (!['extensions', 'thumbnails', 'backups', 'assets', 'user'].includes(root) && parts.some(known))
        throw new DomainError('BACKUP_MULTIPLE')
      ignored.add(root)
      continue
    }
    const path = file ? root : [folder, ...parts].join('/')
    const member = archive.get(full)!
    files.set(path, () => {
      if (member.size > maxCardBytes) throw new DomainError('BACKUP_MEMBER_LIMIT')
      remaining -= member.size
      if (remaining < 0) throw new DomainError('BACKUP_LIMIT')
      return member.read()
    })
  }
  if (!files.size) throw new DomainError('BACKUP_EMPTY')
  return { files, ignored }
}
