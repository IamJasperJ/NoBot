import { and, eq, or } from 'drizzle-orm'
import { systemDatabase as db } from '../../db/system-client'
import { userBlocks as b, friendships as f, users } from '../../db/system-schema'

export function blocked(a: string, c: string) {
  return !!db()
    .select()
    .from(b)
    .where(or(and(eq(b.blockerId, a), eq(b.blockedId, c)), and(eq(b.blockerId, c), eq(b.blockedId, a))))
    .get()
}
export function friendIds(id: string) {
  if (db().select().from(users).where(eq(users.id, id)).get()?.kind === 'external') return []
  return db()
    .select()
    .from(f)
    .where(and(eq(f.status, 'accepted'), or(eq(f.userA, id), eq(f.userB, id))))
    .all()
    .map((r) => (r.userA === id ? r.userB : r.userA))
    .filter(
      (other) =>
        !blocked(id, other) &&
        !!db()
          .select()
          .from(users)
          .where(and(eq(users.id, other), eq(users.disabled, false), eq(users.kind, 'normal')))
          .get(),
    )
}
