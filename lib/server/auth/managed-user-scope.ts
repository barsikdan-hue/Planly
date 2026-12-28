import { and, eq, ne, sql } from 'drizzle-orm';
import { users } from '../../../db/schema.ts';
import { getOwnerEmail } from '../env.ts';

/** An administrator manages registered colleagues, not the owner or another administrator. */
export function manageableUser(id?: string, actorId?: string) {
  return and(id === undefined ? undefined : eq(users.id, id), actorId === undefined ? undefined : ne(users.id, actorId),
    eq(users.role, 'USER'), eq(users.authInitialized, true), sql`lower(trim(${users.email})) <> ${getOwnerEmail()}`);
}
