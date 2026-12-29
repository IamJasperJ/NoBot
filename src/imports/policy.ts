import type { LookupAddress } from 'node:dns'
import { BlockList, isIP, isIPv4 } from 'node:net'
import os from 'node:os'
import { DomainError } from '../i18n/index.ts'

// Provider metadata may choose a resource, never a new trusted destination.
export const providerHosts = {
  chub: ['api.chub.ai'],
  chubImages: ['avatars.charhub.io', 'avatars.chub.ai', 'avatars.characterhub.org', 'cdn.chub.ai'],
  pygmalion: ['server.pygmalion.chat'],
  pygmalionImages: ['cdn.pygmalion.chat', 'server.pygmalion.chat', 'avatars.pygmalion.chat', 'pygmalion.chat'],
  jannyai: ['api.jannyai.com'],
  jannyaiImages: [
    'api.jannyai.com',
    'cdn.jannyai.com',
    'storage.jannyai.com',
    'cdn.jannyai.me',
    'cdn.janitorai.com',
    'images.janitorai.com',
  ],
  aicc: ['aicharactercards.com', 'www.aicharactercards.com'],
  risu: ['realm.risuai.net'],
  perchance: ['user.uploads.dev', 'user-uploads.dev', 'user-uploads.perchance.org'],
} as const
export type Destination = keyof typeof providerHosts
const defaults = ['cdn.discordapp.com', 'files.catbox.moe', 'raw.githubusercontent.com']

function validHost(host: string) {
  return (
    host.length <= 253 &&
    !isIP(host) &&
    /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(host) &&
    !/\.(local|localhost)$/.test(host)
  )
}

export function isAllowedHost(hostname: string, hosts: readonly string[]) {
  const host = hostname.toLowerCase()
  return (
    validHost(host) &&
    hosts.some((value) => {
      const rule = value.trim().toLowerCase()
      return rule.startsWith('*.') ? validHost(rule.slice(2)) && host.endsWith(rule.slice(1)) : host === rule
    })
  )
}

// Only global unicast IPv6 is eligible. This excludes IPv4-mapped and NAT64 destinations as well.
const globalV6 = new BlockList()
globalV6.addSubnet('2000::', 3, 'ipv6')
const reserved = new BlockList()
for (const [address, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.88.99.0', 24],
  ['192.168.0.0', 16],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 3],
  ['2001::', 23],
  ['2001:db8::', 32],
  ['2002::', 16],
  ['3fff::', 20],
] as const)
  reserved.addSubnet(address, prefix, address.includes(':') ? 'ipv6' : 'ipv4')
reserved.addAddress('168.63.129.16') // Azure platform virtual address.

const fakeRange = new BlockList()
fakeRange.addSubnet('198.18.0.0', 15)

// A TUN interface and its synthetic DNS pool need not have the same subnet mask.
// Only explicitly configured, network-aligned subnets of the IPv4 benchmarking range are eligible.
function addressPool(value: string | undefined) {
  if (!value) return
  const [, address = '', bits] = /^([0-9.]+)\/(1[5-9]|2[0-9]|3[0-2])$/.exec(value) ?? []
  const prefix = Number(bits)
  if (
    !isIPv4(address) ||
    !fakeRange.check(address) ||
    address.split('.').reduce((n, b) => n * 256 + Number(b), 0) % 2 ** (32 - prefix) !== 0
  )
    throw new DomainError('INVALID_IMPORT_CONFIG')
  const pool = new BlockList()
  pool.addSubnet(address, prefix)
  return pool
}

function isPublic({ address, family }: LookupAddress) {
  if (family === 4) return isIPv4(address) && !reserved.check(address) && !fakeRange.check(address)
  return family === 6 && globalV6.check(address, 'ipv6') && !reserved.check(address, 'ipv6')
}

function directHosts(value: string | undefined) {
  if (value === undefined) return defaults
  if (!value.trim()) return []
  const hosts = value
    .toLowerCase()
    .split(',')
    .map((host) => host.trim())
  if (hosts.some((host) => !validHost(host.replace(/^\*\./, '')))) throw new DomainError('INVALID_IMPORT_CONFIG')
  return hosts
}

export interface ImportOptions {
  domains?: string
  fakeIpCidr?: string
}

export function importPolicy(options: ImportOptions) {
  return {
    direct: directHosts(options.domains),
    pool: addressPool(options.fakeIpCidr?.trim()),
  }
}
export type ImportPolicy = ReturnType<typeof importPolicy>

// Refresh once per download. Adapters can change between imports, and DNS callbacks must never
// read host interfaces or throw on a missing interface after a network switch.
export function addressSelector({ pool }: ImportPolicy) {
  const local = new BlockList()
  let tunnel = false
  try {
    for (const addresses of Object.values(os.networkInterfaces())) {
      for (const item of addresses ?? []) {
        local.addAddress(item.address, item.family === 'IPv4' ? 'ipv4' : 'ipv6')
        if (!item.internal && item.family === 'IPv4' && fakeRange.check(item.address)) tunnel = true
      }
    }
  } catch {
    throw new DomainError('REMOTE_FETCH_FAILED')
  }
  return (host: string, hosts: readonly string[], answers: LookupAddress[]) => {
    const remote = answers.filter((a) => !local.check(a.address, a.family === 4 ? 'ipv4' : 'ipv6'))
    const publicRoutes = remote.filter(isPublic)
    if (publicRoutes.length || !pool || !tunnel || !hosts.includes(host)) return publicRoutes
    return remote.filter((a) => a.family === 4 && pool.check(a.address))
  }
}
