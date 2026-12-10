import { and, count, desc, eq, inArray, sql } from 'drizzle-orm';
import { z, ZodError } from 'zod';
import { users, accountDeletionTasks, accountEmailVerifications, billingEntitlements, billingInvoices } from '../../../db/schema.ts';
import { readM2Features } from './account-config.ts';
import { getOwnerEmail } from '../env.ts';
import { ForbiddenError, rejectIdentityPayload, setUserAccessStateInTransaction } from './access.ts';
import { withAdmin } from './admin.ts';
import { UnauthorizedError } from './owner.ts';
import { issuePasswordReset } from './password-reset.ts';
import { AccountDeletionConflictError, prepareAccountDeletion } from './account-deletion.ts';

export const managedUserActionSchema = z.discriminatedUnion('action', [
  z.object({ action: z.enum(['block', 'restore', 'unlimited', 'reset-password']) }).strict(),
  z.object({ action: z.literal('expire'), expiresAt: z.string().datetime({ offset: true }) }).strict(),
  z.object({ action: z.literal('delete'), confirmedEmail: z.string().trim().email().max(320).transform(email => email.toLowerCase()) }).strict(),
]);
const identityColumns = { id: users.id, email: users.email, displayName: users.displayName, accessState: users.accessState, accessExpiresAt: users.accessExpiresAt, createdAt: users.createdAt };
function manageableUser(id?: string) {
  return and(id === undefined ? undefined : eq(users.id, id), eq(users.role, 'USER'), eq(users.authInitialized, true), sql`lower(trim(${users.email})) <> ${getOwnerEmail()}`);
}
class UserNotFoundError extends Error {}

export async function listManagedUsers(request: Request) {
  return withAdmin(request, async tx => {
    const managed = await tx.select(identityColumns).from(users).where(manageableUser()).orderBy(desc(users.createdAt), users.id);
    const [deletions] = await tx.select({ count: count() }).from(accountDeletionTasks);
    const mode = process.env.LENTARO_BILLING_MODE;
    if (readM2Features().kind !== 'ENFORCED' || (mode !== 'TEST' && mode !== 'LIVE') || !managed.length) {
      return { users: managed, pendingDeletionCount: deletions.count };
    }

    const ids = managed.map(user => user.id);
    const eligibility = await tx.select({
      userId: users.id, verifiedAt: accountEmailVerifications.verifiedAt, paidThrough: billingEntitlements.paidThrough,
    }).from(users)
      .leftJoin(accountEmailVerifications, eq(accountEmailVerifications.userId, users.id))
      .leftJoin(billingEntitlements, and(eq(billingEntitlements.userId, users.id), eq(billingEntitlements.mode, mode)))
      .where(inArray(users.id, ids));
    const totals = await tx.select({ userId: billingInvoices.userId, status: billingInvoices.status, count: count() })
      .from(billingInvoices).where(and(eq(billingInvoices.mode, mode), inArray(billingInvoices.userId, ids)))
      .groupBy(billingInvoices.userId, billingInvoices.status);
    const statuses = new Map(eligibility.map(row => [row.userId, row]));
    const counts = new Map(totals.map(row => [JSON.stringify([row.userId, row.status]), row.count]));
    return { pendingDeletionCount: deletions.count, users: managed.map(user => {
      const status = statuses.get(user.id);
      return { ...user, billing: { mode, emailVerified: Boolean(status?.verifiedAt),
        paidThrough: status?.paidThrough?.toISOString() ?? null,
        pending: counts.get(JSON.stringify([user.id, 'PENDING'])) ?? 0,
        confirmed: counts.get(JSON.stringify([user.id, 'CONFIRMED'])) ?? 0 } };
    }) };
  });
}

export async function changeManagedUserAccess(request: Request, id: string) {
  return withAdmin(request, async (tx, actorId) => {
    const body: unknown = await request.json();
    rejectIdentityPayload(body);
    const input = managedUserActionSchema.parse(body);
    const { action } = input;
    if (id === actorId) throw new ForbiddenError();
    // Only USER rows are eligible for the second lock. Two ADMINs targeting
    // one another never acquire each other's actor locks in reverse order.
    const [target] = await tx.select(identityColumns).from(users).where(manageableUser(id)).for('update');
    if (!target) {
      const [existing] = await tx.select({ role: users.role, email: users.email }).from(users).where(eq(users.id, id)).limit(1);
      if (existing && (existing.role === 'ADMIN' || existing.email.trim().toLowerCase() === getOwnerEmail())) throw new ForbiddenError();
      throw new UserNotFoundError();
    }
    if (action === 'delete') {
      if (input.confirmedEmail !== target.email.trim().toLowerCase()) throw new ForbiddenError();
      return prepareAccountDeletion(tx, target.id, target.email);
    }
    if (action === 'reset-password') return { user: target, ...await issuePasswordReset(tx, target.id) };
    if (action === 'expire' || action === 'unlimited') {
      await tx.update(users).set({ accessExpiresAt: action === 'expire' ? new Date(input.expiresAt) : null, updatedAt: new Date() }).where(eq(users.id, target.id));
    } else {
      await setUserAccessStateInTransaction(tx, target.id, action === 'block' ? 'BLOCKED' : 'ACTIVE');
    }
    const [user] = await tx.select(identityColumns).from(users).where(eq(users.id, target.id));
    return { user };
  });
}

export function managedUserJson(data: unknown, status = 200) {
  return Response.json(data, { status, headers: { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' } });
}
export function managedUserError(error: unknown) {
  if (error instanceof UnauthorizedError) return managedUserJson({ error: 'Unauthorized' }, 401);
  if (error instanceof ForbiddenError) return managedUserJson({ error: 'Forbidden' }, 403);
  if (error instanceof UserNotFoundError) return managedUserJson({ error: 'Пользователь не найден.' }, 404);
  if (error instanceof AccountDeletionConflictError) return managedUserJson({ error: error.message }, 409);
  if (error instanceof ZodError) return managedUserJson({ error: 'Проверьте действие.' }, 422);
  if (error instanceof SyntaxError) return managedUserJson({ error: 'Некорректный запрос.' }, 400);
  // Database errors may contain authentication data; never log or echo them.
  return managedUserJson({ error: 'Не удалось изменить доступ пользователя.' }, 500);
}
