import { and, eq, gt, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { sessions, users } from '../../../db/schema.ts';
import { getOwnerEmail } from '../env.ts';
import { ForbiddenError, rejectIdentitySelectors } from './access.ts';
import { requestCookie, UnauthorizedError } from './owner.ts';
import { SESSION_COOKIE_NAME, sessionTokenHash } from './session.ts';
import type { AuthTransaction } from './admin.ts';

// Reuse the dashboard's side-effect-free owner-session boundary. Do not use
// requireApiOwner/withAdmin in a GET: legacy owner bootstrap can UPDATE users.
// Session expiry, revocation generation, active state and exact configured
// owner e-mail all have to pass in one repeatable, strictly read-only snapshot.
export async function withAdminOperationsRead<T>(request:Request,work:(tx:AuthTransaction,ownerEmail:string,clock:Date)=>Promise<T>):Promise<T> {
  rejectIdentitySelectors(request);
  if(request.method!=='GET')throw new ForbiddenError();
  const raw=requestCookie(request,SESSION_COOKIE_NAME);
  if(!raw)throw new UnauthorizedError();
  const ownerEmail=getOwnerEmail(),tokenHash=sessionTokenHash(raw);
  return getDb().transaction(async tx=>{
    await tx.execute(sql`set local statement_timeout = '3000ms'`);
    const [actor]=await tx.select({
      role:users.role,exactOwner:sql<boolean>`${users.email} = ${ownerEmail}`,
      clock:sql<Date>`transaction_timestamp()`.mapWith(users.createdAt),
    }).from(sessions).innerJoin(users,eq(sessions.userId,users.id)).where(and(
      eq(sessions.tokenHash,tokenHash),gt(sessions.expiresAt,sql<Date>`transaction_timestamp()`),
      eq(sessions.sessionVersion,users.sessionVersion),eq(users.authInitialized,true),eq(users.accessState,'ACTIVE'),
    )).limit(1);
    if(!actor)throw new UnauthorizedError();
    if(actor.role!=='ADMIN'||actor.exactOwner!==true)throw new ForbiddenError();
    if(!(actor.clock instanceof Date)||!Number.isFinite(actor.clock.getTime()))throw new Error('ADMIN_OPERATIONS_INVALID_CLOCK');
    return work(tx,ownerEmail,actor.clock);
  },{isolationLevel:'repeatable read',accessMode:'read only'});
}
