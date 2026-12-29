import { randomUUID } from 'node:crypto';
import { and, desc, eq, gt, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import type { AdminAuditMutation } from '../../contracts/admin-audit.ts';
import { accountEmailVerifications, billingEntitlements, billingInvoices, sessions, testPromoCodes, testSubscriptionSettings, testTrialGrants, users } from '../../../db/schema.ts';
import { hasManualAccess } from '../../manual-access.ts';
import { PayloadLimitError, readBoundedJson } from '../analytics/body.ts';
import { ForbiddenError, rejectIdentitySelectors } from '../auth/access.ts';
import { withAdmin, type AuthTransaction } from '../auth/admin.ts';
import { withAuditedAdmin } from '../auth/admin-audit.ts';
import { requestCookie, UnauthorizedError } from '../auth/owner.ts';
import { SESSION_COOKIE_NAME, sessionTokenHash } from '../auth/session.ts';
import { getOwnerEmail } from '../env.ts';
import { monthlyTariff } from './invoices.ts';
import { addUtcDays, parseNewPromo, parsePromoPatch, parseSubscriptionSettings, parseTrialGrant,
  promoStatus, simulatedPromoAmount, subscriptionAcceptOrigin, subscriptionDefaults, subscriptionMode,
  SubscriptionInputError, trialActive, validSubscriptionMutationRequest, type SubscriptionMode } from './subscription-rules.ts';

class SubscriptionUnavailable extends Error {}
class SubscriptionConflict extends Error {}
class TrialSettingsChanged extends Error {}
class SubscriptionNotFound extends Error {}
const promoId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const maxRows = 500;
export const subscriptionJson = (data: unknown, status = 200) => Response.json(data, { status, headers: { 'cache-control':'private, no-store', 'referrer-policy':'no-referrer', 'x-content-type-options':'nosniff' } });
export function subscriptionError(error: unknown): Response {
  if (error instanceof UnauthorizedError) return subscriptionJson({error:'Войди в Lentaro.'},401);
  if (error instanceof ForbiddenError) return subscriptionJson({error:'Действие недоступно.'},403);
  if (error instanceof SubscriptionUnavailable) return subscriptionJson({error:'Настройки доступны на площадке предварительной приёмки. Приём платежей не подключён.'},503);
  if (error instanceof SubscriptionNotFound) return subscriptionJson({error:'Запись не найдена.'},404);
  if (error instanceof TrialSettingsChanged) return subscriptionJson({error:'Пробный срок изменился. Обнови данные и заново подтверди срок.',code:'TRIAL_SETTINGS_CHANGED'},409);
  if (error instanceof SubscriptionConflict) return subscriptionJson({error:'Код уже существует, пробный период уже выдавался или есть платёжная история.'},409);
  if (error instanceof SubscriptionInputError || error instanceof SyntaxError) return subscriptionJson({error:'Проверь данные запроса.'},422);
  if (error instanceof PayloadLimitError) return subscriptionJson({error:'Запрос слишком большой.'},413);
  return subscriptionJson({error:'Не удалось сохранить данные. Обнови страницу перед повтором.'},503);
}
// The new owner controls are intentionally narrower than legacy ADMIN
// operations. Read-only preflight rejects an alternate ADMIN even before
// requireApiOwner's normal legacy-owner bootstrap; recheck exact identity
// again under the existing actor lock before any business read or write.
async function preflightSubscriptionOwner(request:Request) {
  rejectIdentitySelectors(request);
  const rawToken=requestCookie(request,SESSION_COOKIE_NAME);
  if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) throw new UnauthorizedError();
  const tokenHash=sessionTokenHash(rawToken), ownerEmail=getOwnerEmail();
  await getDb().transaction(async tx=>{
    await tx.execute(sql`set local statement_timeout = '3000ms'`);
    const [actor]=await tx.select({role:users.role,exactOwner:sql<boolean>`${users.email} = ${ownerEmail}`})
      .from(sessions).innerJoin(users,eq(sessions.userId,users.id))
      .where(and(eq(sessions.tokenHash,tokenHash),gt(sessions.expiresAt,sql<Date>`transaction_timestamp()`),eq(sessions.sessionVersion,users.sessionVersion),
        eq(users.authInitialized,true),eq(users.accessState,'ACTIVE'))).limit(1);
    if (!actor) throw new UnauthorizedError();
    if (actor.role!=='ADMIN'||actor.exactOwner!==true) throw new ForbiddenError();
  },{isolationLevel:'repeatable read',accessMode:'read only'});
}
async function requireLockedSubscriptionOwner(tx:AuthTransaction,actorId:string) {
  // withAdmin / withAuditedAdmin has already locked this authorized actor row.
  const [owner]=await tx.select({id:users.id}).from(users).where(and(eq(users.id,actorId),eq(users.email,getOwnerEmail()))).limit(1);
  if (!owner) throw new ForbiddenError();
}
async function withSubscriptionOwner<T>(request:Request,work:(tx:AuthTransaction,actor:string)=>Promise<T>):Promise<T> {
  await preflightSubscriptionOwner(request);
  return withAdmin(request,async (tx,actor) => {
    await requireLockedSubscriptionOwner(tx,actor);
    return work(tx,actor);
  });
}
async function withAuditedSubscriptionOwner<T>(request:Request,work:(tx:AuthTransaction,actor:string)=>Promise<{result:T;event:AdminAuditMutation}>):Promise<T> {
  await preflightSubscriptionOwner(request);
  return withAuditedAdmin(request,randomUUID(),async (tx,actor) => {
    await requireLockedSubscriptionOwner(tx,actor);
    return work(tx,actor);
  });
}
function requireTestMutation(request: Request) {
  if (subscriptionMode() !== 'TEST') throw new SubscriptionUnavailable();
  if (!validSubscriptionMutationRequest(request, subscriptionAcceptOrigin)) throw new ForbiddenError();
}
async function input(request: Request) {
  try { return await readBoundedJson(request.body,2048); }
  catch (error) { if (error instanceof TypeError) throw new SubscriptionInputError(); throw error; }
}
function requireGet(request: Request) {
  if (request.method !== 'GET' || new URL(request.url).search) throw new SubscriptionInputError();
}
async function currentTime(tx: AuthTransaction, actor: string): Promise<Date> {
  const [clock] = await tx.select({at:sql<Date>`clock_timestamp()`.mapWith(users.createdAt)}).from(users).where(eq(users.id,actor));
  if (!clock || !Number.isFinite(+clock.at)) throw new SubscriptionUnavailable();
  return clock.at;
}
function settingsDto(row?: typeof testSubscriptionSettings.$inferSelect) {
  return row ? {trialDays:row.trialDays,discountPercent:row.discountPercent,usesPerUser:row.usesPerUser,validDays:row.validDays,updatedAt:row.updatedAt.toISOString()} : {...subscriptionDefaults,updatedAt:null};
}
async function readSettings(tx: AuthTransaction) {
  const [row] = await tx.select().from(testSubscriptionSettings).where(eq(testSubscriptionSettings.id,1));
  return settingsDto(row);
}
export async function listSubscriptionSettings(request: Request) {
  return withSubscriptionOwner(request,async tx => { requireGet(request); const mode=subscriptionMode(); return {mode,settings:mode==='TEST' ? await readSettings(tx) : settingsDto()}; });
}
export async function updateSubscriptionSettings(request: Request) {
  return withAuditedSubscriptionOwner(request,async (tx,actor) => {
    requireTestMutation(request);
    const next=parseSubscriptionSettings(await input(request));
    const [existing]=await tx.select().from(testSubscriptionSettings).where(eq(testSubscriptionSettings.id,1)).for('update');
    const same=!!existing && Object.entries(next).every(([key,value])=>existing[key as keyof typeof next]===value);
    const updatedAt=await currentTime(tx,actor);
    const [row]=same ? [existing] : await tx.insert(testSubscriptionSettings).values({id:1,...next,updatedAt})
      .onConflictDoUpdate({target:testSubscriptionSettings.id,set:{...next,updatedAt}}).returning();
    if (!row) throw new SubscriptionUnavailable();
    return {result:{mode:'TEST' as const,settings:settingsDto(row)},event:{action:'SUBSCRIPTION_SETTINGS_UPDATE',subjectId:'test-subscription-settings',reason:'OWNER_REQUEST',outcome:same?'NO_CHANGE':'DB_COMMITTED'}};
  });
}
function promoDto(row: typeof testPromoCodes.$inferSelect, now: Date, mode: SubscriptionMode) {
  const status=promoStatus(row.active,row.expiresAt,now);
  return {id:row.id,code:row.code,discountPercent:row.discountPercent,usesPerUser:row.usesPerUser,validDays:row.validDays,active:row.active,
    createdAt:row.createdAt.toISOString(),expiresAt:row.expiresAt.toISOString(),status,simulatedAmountKopeks:simulatedPromoAmount(monthlyTariff.amountKopeks,row.discountPercent,status,mode)};
}
export async function listPromoCodes(request: Request) {
  return withSubscriptionOwner(request,async (tx,actor) => {
    requireGet(request); const mode=subscriptionMode();
    if (mode!=='TEST') return {mode,promos:[]};
    const now=await currentTime(tx,actor);
    const rows=await tx.select().from(testPromoCodes).orderBy(desc(testPromoCodes.createdAt),testPromoCodes.id).limit(maxRows);
    return {mode,promos:rows.map(row=>promoDto(row,now,mode))};
  });
}
export async function createPromoCode(request: Request) {
  return withAuditedSubscriptionOwner(request,async (tx,actor) => {
    requireTestMutation(request);
    const body=await input(request), settings=await readSettings(tx), next=parseNewPromo(body,settings), now=await currentTime(tx,actor);
    const [row]=await tx.insert(testPromoCodes).values({...next,createdAt:now,expiresAt:addUtcDays(now,next.validDays)})
      .onConflictDoNothing({target:testPromoCodes.code}).returning();
    if (!row) throw new SubscriptionConflict();
    return {result:{promo:promoDto(row,now,'TEST')},event:{action:'PROMO_CREATE',subjectId:row.id,reason:'OWNER_REQUEST',outcome:'DB_COMMITTED'}};
  });
}
export async function updatePromoCode(request: Request, id: string) {
  return withAuditedSubscriptionOwner(request,async (tx,actor) => {
    requireTestMutation(request);
    if (!promoId.test(id)) throw new SubscriptionInputError();
    const patch=parsePromoPatch(await input(request));
    const [existing]=await tx.select().from(testPromoCodes).where(eq(testPromoCodes.id,id)).for('update');
    if (!existing) throw new SubscriptionNotFound();
    const same=Object.entries(patch).every(([key,value])=>existing[key as keyof typeof patch]===value);
    // Expiry remains anchored to the code's creation, not to the edit time.
    const expiresAt=patch.validDays===undefined ? existing.expiresAt : addUtcDays(existing.createdAt,patch.validDays);
    const [row]=same ? [existing] : await tx.update(testPromoCodes).set({...patch,expiresAt}).where(eq(testPromoCodes.id,id)).returning();
    if (!row) throw new SubscriptionUnavailable();
    return {result:{promo:promoDto(row,await currentTime(tx,actor),'TEST')},event:{action:'PROMO_UPDATE',subjectId:row.id,reason:'OWNER_REQUEST',outcome:same?'NO_CHANGE':'DB_COMMITTED'}};
  });
}
function trialDto(row: Pick<typeof testTrialGrants.$inferSelect,'userId'|'startsAt'|'endsAt'>, now: Date, eligible=true) {
  return {userId:row.userId,startsAt:row.startsAt.toISOString(),endsAt:row.endsAt.toISOString(),active:eligible&&trialActive(row.startsAt,row.endsAt,now)};
}
export async function listTrials(request: Request) {
  return withSubscriptionOwner(request,async (tx,actor) => {
    requireGet(request); const mode=subscriptionMode();
    if (mode!=='TEST') return {mode,trials:[]};
    const now=await currentTime(tx,actor);
    const rows=await tx.select({userId:testTrialGrants.userId,startsAt:testTrialGrants.startsAt,endsAt:testTrialGrants.endsAt,
      email:users.email,role:users.role,state:users.accessState,initialized:users.authInitialized,accessExpiresAt:users.accessExpiresAt,verifiedAt:accountEmailVerifications.verifiedAt})
      .from(testTrialGrants).innerJoin(users,eq(users.id,testTrialGrants.userId))
      .leftJoin(accountEmailVerifications,eq(accountEmailVerifications.userId,users.id))
      .where(eq(users.role,'USER')).orderBy(desc(testTrialGrants.startsAt),testTrialGrants.userId).limit(maxRows);
    return {mode,trials:rows.filter(row=>row.userId!==actor&&row.email.trim().toLowerCase()!==getOwnerEmail()).map(row=>trialDto(row,now,
      row.initialized&&row.state==='ACTIVE'&&row.verifiedAt!==null&&hasManualAccess(row,now)))};
  });
}
export async function grantTrial(request: Request) {
  return withAuditedSubscriptionOwner(request,async (tx,actor) => {
    requireTestMutation(request);
    const {userId,expectedTrialDays}=parseTrialGrant(await input(request));
    if (userId===actor) throw new ForbiddenError();
    // Acquire the eligible USER lifecycle lock after the actor lock. Never
    // acquire another ADMIN lock, and never write a payment/entitlement.
    const [target]=await tx.select({id:users.id,email:users.email,role:users.role,state:users.accessState,initialized:users.authInitialized,accessExpiresAt:users.accessExpiresAt})
      .from(users).where(and(eq(users.id,userId),eq(users.role,'USER'))).for('update');
    const now=await currentTime(tx,actor);
    if (!target || target.email.trim().toLowerCase()===getOwnerEmail() || !target.initialized || target.state!=='ACTIVE' || !hasManualAccess(target,now)) throw new ForbiddenError();
    const [verification]=await tx.select({verifiedAt:accountEmailVerifications.verifiedAt}).from(accountEmailVerifications).where(eq(accountEmailVerifications.userId,userId));
    if (!verification?.verifiedAt) throw new ForbiddenError();
    const [invoice]=await tx.select({id:billingInvoices.id}).from(billingInvoices).where(and(eq(billingInvoices.userId,userId),eq(billingInvoices.mode,'TEST'))).limit(1);
    const [entitlement]=await tx.select({userId:billingEntitlements.userId}).from(billingEntitlements).where(and(eq(billingEntitlements.userId,userId),eq(billingEntitlements.mode,'TEST'))).limit(1);
    if (invoice || entitlement) throw new SubscriptionConflict();
    const settings=await readSettings(tx);
    // Settings updates and grants share the exact owner row lock. Bind this one-time
    // grant to the duration the owner reviewed, not a newer setting from another tab.
    if (settings.trialDays!==expectedTrialDays) throw new TrialSettingsChanged();
    const [row]=await tx.insert(testTrialGrants).values({userId,startsAt:now,endsAt:addUtcDays(now,expectedTrialDays),grantedDays:expectedTrialDays})
      .onConflictDoNothing({target:testTrialGrants.userId}).returning();
    if (!row) throw new SubscriptionConflict();
    return {result:{trial:trialDto(row,now)},event:{action:'USER_GRANT_TRIAL',subjectId:userId,reason:'OWNER_REQUEST',outcome:'DB_COMMITTED'}};
  });
}
