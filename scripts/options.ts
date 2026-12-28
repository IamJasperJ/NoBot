import { parseArgs } from 'node:util'
import { DomainError } from '../src/i18n/index.ts'
import { localHost } from '../src/server/access.ts'

export const usage = `Usage: npm start -- [options]

  --host HOST             Listen on this host (default: 127.0.0.1)
  --port PORT             Listen on this port (default: 3210, 0 for a free port)
  --data-dir PATH         Store chats and credentials here (default: project data/)
  --plugin-dir PATH       Load trusted server plugins here (default: project plugins/)
  --origin URL            Public HTTP(S) origin, repeat for each allowed host
  --import-domains LIST   Comma-separated hosts for direct HTTPS imports (empty disables)
  --import-fake-ip-cidr CIDR
                          Trusted local DNS pool within 198.18.0.0/15
  -h, --help              Show this help

Remote listening requires --origin. Register the first administrator before exposing this server.`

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
        origin: { ...option, multiple: true },
        'import-domains': option,
        'import-fake-ip-cidr': option,
      },
    }).values
  } catch {
    // Node's parse errors can quote untrusted arguments, including accidentally pasted secrets.
    throw new DomainError('INVALID_SERVER_OPTIONS')
  }
}

export function serverOptions(args: string[]) {
  const flags = parse(args)
  if (flags.help) return
  const { dev, host, 'data-dir': dataDir, 'plugin-dir': pluginDir } = flags
  if ([host, dataDir, pluginDir, flags['import-fake-ip-cidr']].some((v) => v !== undefined && !v.trim()))
    throw new DomainError('INVALID_SERVER_OPTIONS')
  const port = Number(flags.port)
  if (!/^\d+$/.test(flags.port) || port > 65535) throw new DomainError('INVALID_SERVER_PORT')
  const allowed = new Map<string, string>()
  for (const value of flags.origin ?? []) {
    const url = URL.parse(value)
    if (
      !url ||
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      url.hostname.includes('*') ||
      url.pathname !== '/' ||
      url.search ||
      url.hash ||
      (allowed.has(url.host) && allowed.get(url.host) !== url.origin)
    )
      throw new DomainError('INVALID_SERVER_ORIGIN')
    allowed.set(url.host, url.origin)
  }
  if (!localHost(host) && (dev || !allowed.size)) throw new DomainError('REMOTE_ACCESS_CONFIG_REQUIRED')
  return {
    dev,
    host: host === '[::1]' ? '::1' : host,
    port,
    dataDir,
    pluginDir,
    origins: [...allowed.values()],
    imports: { domains: flags['import-domains'], fakeIpCidr: flags['import-fake-ip-cidr'] },
  }
}
