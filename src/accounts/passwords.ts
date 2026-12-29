import { createHash, randomBytes, scrypt, timingSafeEqual } from 'node:crypto'
import { DomainError } from '../i18n/index.ts'

export const secret = () => randomBytes(32).toString('base64url')
export const digest = (value: string) => createHash('sha256').update(value).digest('hex')
// Use the asynchronous implementation. Bound memory even when many different logins arrive at once.
const cost = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 }
const scheme = 'scrypt-32768-8-3'
let active = 0
async function derive(password: string, salt: string) {
  if (active >= 3) throw new DomainError('AUTH_THROTTLED')
  active++
  try {
    return await new Promise<Buffer>((resolve, reject) => {
      scrypt(password, salt, 32, cost, (error, key) => (error ? reject(error) : resolve(key)))
    })
  } finally {
    active--
  }
}

export async function hashPassword(password: string) {
  const salt = secret()
  const hash = await derive(password, salt)
  return [scheme, salt, hash.toString('base64url')].join('$')
}

export async function verifyPassword(password: string, encoded: string | undefined) {
  // Unknown and disabled users take the same derivation path as active users.
  const [version, salt, key] = encoded?.split('$') ?? []
  const actual = await derive(password, salt || secret())
  const expected = key ? Buffer.from(key, 'base64url') : Buffer.alloc(32)
  return expected.length === actual.length && timingSafeEqual(expected, actual) && version === scheme
}
