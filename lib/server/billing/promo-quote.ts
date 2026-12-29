import { and, eq, gt, sql } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { accountEmailVerifications, sessions, testPromoCodes, users } from '../../../db/schema.ts';
import { hasManualAccess } from '../../manual-access.ts';
import { PayloadLimitError, readBoundedJson } from '../analytics/body.ts';
import { ForbiddenError, rejectIdentitySelectors } from '../auth/access.ts';
import { requestCookie, UnauthorizedError } from '../auth/owner.ts';
import { SESSION_COOKIE_NAME, sessionTokenHash } from '../auth/session.ts';
import { getOwnerEmail } from '../env.ts';
import { monthlyTariff } from './invoices.ts';
import { parsePromoQuote, quotePersistedPromo, SubscriptionInputError, subscriptionAcceptOrigin, subscriptionMode, validPromoQuoteRequest } from './subscription-rules.ts';

class QuoteUnavailable extends Error {}
class CodeUnavailable extends Error {}
const reply = (data: unknown, status=200) => Response.json(data,{status,headers:{'cache-control':'private, no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'}});
export function promoQuoteError(error: unknown) {
  if (error instanceof UnauthorizedError) return reply({error:'Войди в Lentaro.'},401);
  if (error instanceof ForbiddenError) return reply({error:'Расчёт недоступен для этого аккаунта.'},403);
  if (error instanceof QuoteUnavailable) return reply({error:'Приём платежей не подключён. Расчёт скидки пока недоступен.'},503);
  if (error instanceof CodeUnavailable || error instanceof SubscriptionInputError || error instanceof SyntaxError) return reply({error:'Промокод недоступен. Проверь код и срок его действия.'},422);
  if (error instanceof PayloadLimitError) return reply({error:'Запрос слишком большой.'},413);
  // No raw code, account identity or arbitrary driver error in a response/log.
  return reply({error:'Не удалось рассчитать скидку.'},503);
}
export async function readPromoQuote(request:Request) {
  // Same cookie/session verification pattern as readAdminDashboard. Do not
  // call requireApiOwner/withAdmin: they invoke a potentially writing owner
  // bootstrap. No invoice, external traffic or usage reservation is made.
  rejectIdentitySelectors(request);
  if (!validPromoQuoteRequest(request,subscriptionAcceptOrigin)) throw new ForbiddenError();
  const rawToken=requestCookie(request,SESSION_COOKIE_NAME);
  if (!rawToken || !/^[A-Za-z0-9_-]{43}$/.test(rawToken)) throw new UnauthorizedError();
  if (subscriptionMode()!=='TEST') throw new QuoteUnavailable();
  const {code}=parsePromoQuote(await readBoundedJson(request.body,512));
  const tokenHash=sessionTokenHash(rawToken), ownerEmail=getOwnerEmail();
  return getDb().transaction(async tx => {
    await tx.execute(sql`set local statement_timeout = '3000ms'`);
    const [actor]=await tx.select({role:users.role,email:users.email,accessExpiresAt:users.accessExpiresAt,verifiedAt:accountEmailVerifications.verifiedAt,
      now:sql<Date>`transaction_timestamp()`.mapWith(users.createdAt)})
      .from(sessions).innerJoin(users,eq(sessions.userId,users.id))
      .leftJoin(accountEmailVerifications,eq(accountEmailVerifications.userId,users.id))
      .where(and(eq(sessions.tokenHash,tokenHash),gt(sessions.expiresAt,sql<Date>`transaction_timestamp()`),eq(sessions.sessionVersion,users.sessionVersion),
        eq(users.authInitialized,true),eq(users.accessState,'ACTIVE'))).limit(1);
    if (!actor) throw new UnauthorizedError();
    if (actor.role!=='USER'||actor.email.trim().toLowerCase()===ownerEmail||!actor.verifiedAt||!hasManualAccess(actor,actor.now)) throw new ForbiddenError();
    const [promo]=await tx.select({active:testPromoCodes.active,expiresAt:testPromoCodes.expiresAt,discountPercent:testPromoCodes.discountPercent,usesPerUser:testPromoCodes.usesPerUser})
      .from(testPromoCodes).where(eq(testPromoCodes.code,code)).limit(1);
    const quote=promo?quotePersistedPromo(promo,actor.now,monthlyTariff.amountKopeks,'TEST'):null;
    if (!quote) throw new CodeUnavailable();
    return {quote};
  },{isolationLevel:'repeatable read',accessMode:'read only'});
}
export async function promoQuotePost(request:Request) {
  try { return reply(await readPromoQuote(request)); }
  catch(error) { return promoQuoteError(error); }
}
