import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { and, desc, eq, gt, lte, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { getOwnerEmail } from '../env.ts';
import { loginRateLimits, userInvitations, users } from '../../../db/schema.ts';
import { rejectIdentityPayload, rejectIdentitySelectors, requireSameOriginMutation } from './access.ts';
import { withAdmin } from './admin.ts';
import { withAuditedAdmin } from './admin-audit.ts';
import { hashOwnerPassword } from './password.ts';
import { createSessionInTransaction } from './session.ts';
import { z } from 'zod';
import { lockAccountEmail } from './account-email-lock.ts';
import { queueAccountAction } from './account-actions.ts';
import { readAccountMailConfig, readM2Features } from './account-config.ts';

import { acceptSyntheticEnrollmentReceipt, evidence, legalEvidenceInput, enrollmentReceipt, legalDocuments, LegalUnavailable } from './legal.ts';
import { acceptSyntheticInviteAllowed, isReservedSyntheticEmail, readAcceptSyntheticScope } from './accept-synthetic-enrollment.ts';
import { enrollmentDisplayNameSchema } from '../../contracts/account.ts';
type Transaction = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
const INVITE_TTL = 24 * 60 * 60 * 1000;
const PUBLIC_WINDOW = 15 * 60 * 1000;
const PUBLIC_LIMIT = 20;
export const invitationCreateSchema = z.object({email:z.string().trim().email().max(320).transform(email=>email.toLowerCase())}).strict();
export const invitationInspectSchema = z.object({token:z.string().regex(/^[A-Za-z0-9_-]{43}$/)}).strict();
export const invitationAcceptSchema = invitationInspectSchema.extend({legal:legalEvidenceInput,password:z.string().min(12).max(128),displayName:enrollmentDisplayNameSchema}).strict();
export class InvitationError extends Error {
  readonly status: number;
  constructor(status:number) { super(status===503?'Регистрация временно недоступна.':status===409?'Этот email уже используется или приглашён.':'Приглашение недействительно.'); this.status=status; }
}
function tokenHash(token:string) { return createHash('sha256').update(token).digest('hex'); }
async function existingEmail(tx:Transaction,email:string) {
  return (await tx.select({id:users.id}).from(users).where(sql`lower(${users.email}) = ${email}`).limit(1)).length>0;
}
export async function createInvitation(request:Request) {
  return withAuditedAdmin(request,randomUUID(),async(tx,userId)=>{
    const fixture=!!legalDocuments(), scope=readAcceptSyntheticScope();
    if (!fixture && scope?.method!=='INVITE') throw new InvitationError(503);
    const body:unknown=await request.json();
    rejectIdentityPayload(body);const {email}=invitationCreateSchema.parse(body);
    const synthetic=isReservedSyntheticEmail(email);
    if (!fixture || synthetic) {
      const [actor]=await tx.select({email:users.email,role:users.role}).from(users).where(eq(users.id,userId)).limit(1);
      if (actor?.role!=='ADMIN' || actor.email!==getOwnerEmail() || !acceptSyntheticInviteAllowed(scope,email,actor.email)) throw new InvitationError(503);
    }
    await lockAccountEmail(tx,email);
    if (synthetic && !acceptSyntheticInviteAllowed(readAcceptSyntheticScope(),email,getOwnerEmail())) throw new InvitationError(503);
    if(email===getOwnerEmail() || await existingEmail(tx,email))throw new InvitationError(409);
    // The pilot may issue exactly one invitation (including revoked/expired).
    if (synthetic && (await tx.select({id:userInvitations.id}).from(userInvitations).where(eq(userInvitations.email,email)).limit(1)).length) throw new InvitationError(409);
    const now=new Date();
    await tx.update(userInvitations).set({status:'EXPIRED'}).where(and(eq(userInvitations.email,email),eq(userInvitations.status,'PENDING'),lte(userInvitations.expiresAt,now)));
    const [pending]=await tx.select({id:userInvitations.id}).from(userInvitations).where(and(eq(userInvitations.email,email),eq(userInvitations.status,'PENDING'))).limit(1);
    if(pending)throw new InvitationError(409);
    const token=randomBytes(32).toString('base64url'),id=randomUUID(),expiresAt=new Date(synthetic
      ? Math.min(now.getTime()+INVITE_TTL,Date.parse(scope!.expiresAt)) : now.getTime()+INVITE_TTL);
    await tx.insert(userInvitations).values({id,email,createdBy:userId,tokenHash:tokenHash(token),expiresAt});
    return {result:{id,email,expiresAt,token},event:{action:'INVITATION_CREATE',subjectId:id,reason:'INVITE_MANAGEMENT',outcome:'DB_COMMITTED'}};
  });
}
export async function listInvitations(request:Request) {
  return withAdmin(request,async tx=>{
    const rows=await tx.select({id:userInvitations.id,email:userInvitations.email,status:userInvitations.status,createdAt:userInvitations.createdAt,expiresAt:userInvitations.expiresAt}).from(userInvitations).orderBy(desc(userInvitations.createdAt)).limit(500);
    return {invitations:rows.map(row=>({...row,status:row.status==='PENDING' && row.expiresAt.getTime()<=Date.now()?'EXPIRED':row.status}))};
  });
}
export async function revokeInvitation(request:Request,id:string) {
  return withAuditedAdmin(request,randomUUID(),async tx=>{
    const [invitation]=await tx.select().from(userInvitations).where(eq(userInvitations.id,id)).for('update');
    if(!invitation)throw new InvitationError(404);
    const changed=invitation.status==='PENDING';
    // The existing revoke action normalizes expired PENDING invitations to
    // EXPIRED. DB_COMMITTED records that change, not a successful link revoke.
    if(changed)await tx.update(userInvitations).set({status:invitation.expiresAt.getTime()<=Date.now()?'EXPIRED':'REVOKED'}).where(eq(userInvitations.id,invitation.id));
    return {result:{ok:true},event:{action:'INVITATION_REVOKE',subjectId:invitation.id,reason:'INVITE_MANAGEMENT',outcome:changed?'DB_COMMITTED':'NO_CHANGE'}};
  });
}
export async function inspectInvitation(token:string) {
  const [invitation]=await getDb().select({email:userInvitations.email,expiresAt:userInvitations.expiresAt}).from(userInvitations).where(and(eq(userInvitations.tokenHash,tokenHash(token)),eq(userInvitations.status,'PENDING'),gt(userInvitations.expiresAt,new Date()))).limit(1);
  if(!invitation)throw new InvitationError(410);
  return invitation;
}
export async function acceptInvitation(token:string,password:string,legal:unknown,displayNameValue?:string) {
  const displayName=enrollmentDisplayNameSchema.parse(displayNameValue);
  const features = readM2Features();
  if (features.kind === 'CONFIG_UNAVAILABLE') throw new InvitationError(503);
  // Validate before the expensive KDF, then revalidate under the consume lock.
  const inspected=await inspectInvitation(token);
  const synthetic=isReservedSyntheticEmail(inspected.email);
  // Before KDF, validate immutable TEST editions and the active exact scope;
  // the owner who created the invitation is rechecked under the consume lock.
  const validateLegal=(ownerEmail:string) => {
    try { return synthetic ? acceptSyntheticEnrollmentReceipt(legal,{source:'invitation',email:inspected.email,ownerEmail}) : enrollmentReceipt(legal,'invitation'); }
    catch (error) { if (error instanceof LegalUnavailable) throw new InvitationError(503); throw error; }
  };
  if (!synthetic) evidence.parse(legal);
  validateLegal(getOwnerEmail());
  const passwordHash=await hashOwnerPassword(password);
  return getDb().transaction(async tx=>{
    // Creation/replacement and acceptance acquire email before invitation.
    // Recheck expiry only after waiting for that admission lock.
    await lockAccountEmail(tx,inspected.email);
    const [invitation]=await tx.select().from(userInvitations).where(eq(userInvitations.tokenHash,tokenHash(token))).for('update');
    if(!invitation || invitation.status!=='PENDING' || invitation.expiresAt.getTime()<=Date.now())throw new InvitationError(410);
    if(invitation.email.trim().toLowerCase()===getOwnerEmail() || await existingEmail(tx,invitation.email))throw new InvitationError(410);
    if (invitation.email!==inspected.email) throw new InvitationError(410);
    let ownerEmail=getOwnerEmail();
    if (synthetic) {
      const [creator]=await tx.select({email:users.email,role:users.role,authInitialized:users.authInitialized,access:users.accessState})
        .from(users).where(eq(users.id,invitation.createdBy)).limit(1);
      const scope=readAcceptSyntheticScope();
      if (!creator || creator.role!=='ADMIN' || creator.email!==ownerEmail || !creator.authInitialized || creator.access!=='ACTIVE' ||
          features.kind!=='ENFORCED' || !scope || !acceptSyntheticInviteAllowed(scope,invitation.email,creator.email) ||
          invitation.createdAt.getTime()<Date.parse(scope.issuedAt) || invitation.expiresAt.getTime()>Date.parse(scope.expiresAt)) throw new InvitationError(503);
      ownerEmail=creator.email;
    }
    const id=randomUUID();
    await tx.insert(users).values({id,legalReceipt:validateLegal(ownerEmail),email:invitation.email,displayName:displayName??invitation.email.split('@')[0],role:'USER',accessState:'ACTIVE',authInitialized:true,passwordHash});
    await tx.update(userInvitations).set({status:'ACCEPTED',acceptedAt:new Date()}).where(eq(userInvitations.id,invitation.id));
    if (features.kind === 'ENFORCED') {
      await queueAccountAction(tx, { id, email: invitation.email }, 'VERIFY_EMAIL', readAccountMailConfig());
      return null;
    }
    return createSessionInTransaction(tx,id);
  });
}
export async function consumeInvitationRateLimit(request:Request) {
  requireSameOriginMutation(request);rejectIdentitySelectors(request);
  const ip=request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() || request.headers.get('x-real-ip') || 'unknown';
  const keyHash=createHash('sha256').update(`invitations:${ip}`).digest('hex');
  return consumePublicAuthBudget(keyHash);
}
export async function consumeInvitationTokenRateLimit(token:string) {
  // Bind the KDF allowance to the bearer capability even if proxy headers vary.
  // Store only a namespaced digest; never retain the raw invitation token.
  const keyHash=createHash('sha256').update(`invitations-token:${tokenHash(token)}`).digest('hex');
  return consumePublicAuthBudget(keyHash);
}
export async function consumePublicAuthBudget(keyHash:string) {
  const now=new Date(),cutoff=new Date(now.getTime()-PUBLIC_WINDOW);
  const [row]=await getDb().insert(loginRateLimits).values({keyHash,failedCount:1,windowStartedAt:now,updatedAt:now}).onConflictDoUpdate({target:loginRateLimits.keyHash,set:{failedCount:sql<number>`case when ${loginRateLimits.windowStartedAt} <= ${cutoff} then 1 else ${loginRateLimits.failedCount}+1 end`,windowStartedAt:sql<Date>`case when ${loginRateLimits.windowStartedAt} <= ${cutoff} then ${now} else ${loginRateLimits.windowStartedAt} end`,updatedAt:now}}).returning();
  return {allowed:row.failedCount<=PUBLIC_LIMIT,retryAfterSeconds:Math.max(1,Math.ceil((row.windowStartedAt.getTime()+PUBLIC_WINDOW-now.getTime())/1000))};
}
