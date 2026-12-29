import { z } from 'zod'

export const username = z
  .string()
  .trim()
  .normalize('NFKC')
  .regex(/^[\p{L}\p{N}][\p{L}\p{N}_.-]{0,31}$/u)
export const password = z
  .string()
  .min(12)
  .max(256)
  .refine((value) => !!value.trim())
export const newUser = z.strictObject({ username, password })
export const signIn = z.strictObject({ username, password: z.string().min(1).max(256) })
export const redeem = newUser.extend({ code: z.string().trim().min(1).max(128) })
export const changePassword = z.strictObject({ current: z.string().min(1).max(256), password })
export const account = z.strictObject({ id: z.string().uuid(), username, admin: z.boolean() })
export type Account = z.infer<typeof account>
export type Session = { account: Account; id: string; expiresAt: number }
export type AccessState = { setup: boolean; session?: Session }
export type Member = Account & { disabled: boolean; createdAt: number }
export type Invitation = { id: string; expiresAt: number }
export type Directory = { members: Member[]; invitations: Invitation[] }

export const publication = z.strictObject({
  endpoint: z.string().regex(/^endpoint-[0-9a-f-]{36}$/),
  revision: z.number().int().positive(),
  model: z
    .string()
    .trim()
    .min(1)
    .max(150)
    .regex(/^[^\s\p{Cc}?#]+$/u),
  name: z.string().trim().min(1).max(80),
})
export type Publication = z.infer<typeof publication>
export type PublishedModel = { id: string; name: string }
export type ManagedModel = PublishedModel & { endpoint: string; model: string }
