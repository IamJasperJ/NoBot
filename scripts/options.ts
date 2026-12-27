import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { DomainError } from '../src/i18n/index.ts'
import { localHost } from '../src/server/access.ts'

export const usage = `Usage: npm start -- [options]

  --host HOST             Listen on this host (default: 127.0.0.1)
  --port PORT             Listen on this port (default: 3210, 0 for a free port)
  --data-dir PATH         Store chats and credentials here (default: project data/)
  --plugin-dir PATH       Load trusted server plugins here (default: project plugins/)
  --origin URL            Public HTTP(S) origin for remote access
  --password-file PATH    Read the access password from a single-line file
  --import-domains LIST   Comma-separated hosts for direct HTTPS imports (empty disables)
  --import-fake-ip-cidr CIDR
                          Trusted local DNS pool within 198.18.0.0/15
  -h, --help              Show this help

Remote listening requires --origin and --password-file. Use npm run dev for local development.`

const option = { type: 'string' } as const

function parse(args: string[]) {
  try {
    return parseArgs({
      args,
      options: {
        help: { type: 'boolean', short: 'h' },
        dev: { type: 'boolean', default: false },
        host: { ...option, default: '127.0.0.1' },
        port: { ...option, default: '3210' },
        'data-dir': option,
        'plugin-dir': option,
        'password-file': option,
        origin: option,
        'import-domains': option,
        'import-fake-ip-cidr': option,
      },
    }).values
  } catch {
    // Node's parse errors can quote untrusted arguments, including accidentally pasted secrets.
    throw new DomainError('INVALID_SERVER_OPTIONS')
  }
}

function readPassword(file: string) {
  let password: string
  try {
    password = readFileSync(file, 'utf8').replace(/\r?\n$/, '')
  } catch {
    throw new DomainError('INVALID_PASSWORD_FILE')
  }
  if (!password.trim() || password.length > 1024 || /[\r\n\0]/.test(password))
    throw new DomainError('INVALID_PASSWORD_FILE')
  return password
}

export function serverOptions(args: string[]) {
  const flags = parse(args)
  if (flags.help) return
  const { dev, host, 'data-dir': dataDir, 'plugin-dir': pluginDir, 'password-file': file } = flags
  if ([host, dataDir, pluginDir, flags['import-fake-ip-cidr']].some((v) => v !== undefined && !v.trim()))
    throw new DomainError('INVALID_SERVER_OPTIONS')
  const port = Number(flags.port)
  if (!/^\d+$/.test(flags.port) || port > 65535) throw new DomainError('INVALID_SERVER_PORT')
  const origin = flags.origin === undefined ? undefined : URL.parse(flags.origin)
  if (
    origin !== undefined &&
    (!origin ||
      !['http:', 'https:'].includes(origin.protocol) ||
      origin.username ||
      origin.password ||
      origin.pathname !== '/' ||
      origin.search ||
      origin.hash)
  )
    throw new DomainError('INVALID_SERVER_ORIGIN')
  const password = file === undefined ? undefined : readPassword(file)
  if (!localHost(host) && (dev || !password || !origin)) throw new DomainError('REMOTE_ACCESS_CONFIG_REQUIRED')
  if (origin && !localHost(origin.hostname) && !password) throw new DomainError('REMOTE_PASSWORD_REQUIRED')
  return {
    dev,
    host: host === '[::1]' ? '::1' : host,
    port,
    dataDir,
    pluginDir,
    access: { origin: origin?.origin, password },
    imports: { domains: flags['import-domains'], fakeIpCidr: flags['import-fake-ip-cidr'] },
  }
}
