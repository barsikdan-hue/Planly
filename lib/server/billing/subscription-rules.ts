import { readM2Features } from '../auth/account-config.ts';

export type SubscriptionMode = 'TEST' | 'UNAVAILABLE';
export type SubscriptionSettings = { trialDays: number; discountPercent: number; usesPerUser: number; validDays: number };
export type PromoInput = Omit<SubscriptionSettings, 'trialDays'> & { code: string };
export type PromoPatch = Partial<Omit<PromoInput, 'code'> & { active: boolean }>;
export type PromoStatus = 'ACTIVE' | 'DISABLED' | 'EXPIRED';
export const subscriptionDefaults: Readonly<SubscriptionSettings> = Object.freeze({ trialDays: 7, discountPercent: 10, usesPerUser: 1, validDays: 30 });
export const subscriptionAcceptOrigin = 'https://accept.lentaro.ru';
export class SubscriptionInputError extends Error { constructor() { super('SUBSCRIPTION_INPUT_INVALID'); } }
const invalid = (): never => { throw new SubscriptionInputError(); };
const limits = { trialDays: [1,30], discountPercent: [1,90], usesPerUser: [1,10], validDays: [1,365] } as const;
function record(value: unknown, keys: readonly string[], nonempty = true): Record<string,unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const body = value as Record<string, unknown>;
  if ((nonempty && !Object.keys(body).length) || Object.keys(body).some(k => !keys.includes(k))) return invalid();
  return body;
}
function number(value: unknown, field: keyof typeof limits): number {
  const [min,max] = limits[field];
  if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) return invalid();
  return value;
}
export function parseSubscriptionSettings(input: unknown): SubscriptionSettings {
  const b = record(input, Object.keys(limits));
  return { trialDays: number(b.trialDays,'trialDays'), discountPercent: number(b.discountPercent,'discountPercent'), usesPerUser: number(b.usesPerUser,'usesPerUser'), validDays: number(b.validDays,'validDays') };
}
function normalizedPromoCode(code: unknown): string {
  if (typeof code !== 'string' || code.length > 64 || !/^[A-Za-z0-9][A-Za-z0-9_-]{2,31}$/.test(code.trim())) return invalid();
  return code.trim().toUpperCase();
}
export function parsePromoQuote(input: unknown): { code: string } {
  return { code: normalizedPromoCode(record(input,['code']).code) };
}
export function parseNewPromo(input: unknown, defaults: Readonly<SubscriptionSettings>): PromoInput {
  const b = record(input, ['code','discountPercent','usesPerUser','validDays']);
  return { code: normalizedPromoCode(b.code), discountPercent: number(Object.hasOwn(b,'discountPercent') ? b.discountPercent : defaults.discountPercent,'discountPercent'), usesPerUser: number(Object.hasOwn(b,'usesPerUser') ? b.usesPerUser : defaults.usesPerUser,'usesPerUser'), validDays: number(Object.hasOwn(b,'validDays') ? b.validDays : defaults.validDays,'validDays') };
}
export function parsePromoPatch(input: unknown): PromoPatch {
  const b = record(input, ['discountPercent','usesPerUser','validDays','active']);
  const out: PromoPatch = {};
  for (const field of ['discountPercent','usesPerUser','validDays'] as const) if (Object.hasOwn(b,field)) out[field] = number(b[field],field);
  if (Object.hasOwn(b,'active')) { if (typeof b.active !== 'boolean') return invalid(); out.active = b.active; }
  return out;
}
export function parseTrialGrant(input: unknown): {userId:string; expectedTrialDays:number} {
  const b = record(input,['userId','expectedTrialDays']);
  if (typeof b.userId !== 'string' || b.userId.length < 1 || b.userId.length > 128 || /[\u0000-\u0020\u007f]/.test(b.userId)) return invalid();
  return { userId: b.userId, expectedTrialDays: number(b.expectedTrialDays,'trialDays') };
}
export function subscriptionMode(env: Record<string,string|undefined> = process.env): SubscriptionMode {
  return readM2Features(env).kind === 'ENFORCED' && env.LENTARO_BILLING_MODE === 'TEST' && env.PLANLY_PUBLIC_ORIGIN === subscriptionAcceptOrigin ? 'TEST' : 'UNAVAILABLE';
}
export function addUtcDays(start: Date, days: number): Date {
  if (!Number.isFinite(+start) || !Number.isInteger(days) || days < 1 || days > 365) return invalid();
  const end = new Date(+start + days * 86_400_000);
  if (!Number.isFinite(+end)) return invalid();
  return end;
}
export function promoStatus(enabled: boolean, ends: Date, now: Date): PromoStatus {
  return !enabled ? 'DISABLED' : Number.isFinite(+ends) && Number.isFinite(+now) && now < ends ? 'ACTIVE' : 'EXPIRED';
}
export function simulatedPromoAmount(kopeks: number, discountPercent: number, status: PromoStatus, mode: SubscriptionMode): number | null {
  if (mode !== 'TEST' || status !== 'ACTIVE') return null;
  if (!Number.isSafeInteger(kopeks) || kopeks <= 0 || kopeks > 1_000_000_000) return invalid();
  return Math.floor(kopeks * (100 - number(discountPercent,'discountPercent')) / 100);
}
// Read-only quote, not an invoice, reservation, redeem or proof of unused
// allowance. A real usage ledger must be implemented alongside checkout.
export function quotePersistedPromo(row: { active:boolean; expiresAt:Date; discountPercent:number; usesPerUser:number }, now:Date, originalAmountKopeks:number, mode:SubscriptionMode) {
  const quotedAmountKopeks=simulatedPromoAmount(originalAmountKopeks,row.discountPercent,promoStatus(row.active,row.expiresAt,now),mode);
  if (quotedAmountKopeks===null) return null;
  return { originalAmountKopeks,quotedAmountKopeks,discountPercent:row.discountPercent,usesPerUser:number(row.usesPerUser,'usesPerUser'),validUntil:row.expiresAt.toISOString(),paymentAvailable:false as const,redemptionAvailable:false as const,usageEnforced:false as const };
}
export function trialActive(start: Date, end: Date, now: Date): boolean { return Number.isFinite(+start) && Number.isFinite(+end) && Number.isFinite(+now) && start <= now && now < end; }
export function trialCovers(start: Date, end: Date, due: Date, now: Date): boolean { return trialActive(start,end,now) && Number.isFinite(+due) && start <= due && due <= now; }
// An empty list is normal draft/schedule admission. A supplied due time is
// a worker handoff: require it to be due on the authoritative DB clock, and
// the complete due-to-now interval to fit inside the active trial.
export function trialHandoffAllowed(start:Date,end:Date,now:Date,dueTimes:readonly Date[]):boolean {
  return trialActive(start,end,now) && dueTimes.every(due=>trialCovers(start,end,due,now));
}
function validSubscriptionRequest(request: Request, origin: string, method: readonly string[], marker: string): boolean {
  const site = request.headers.get('sec-fetch-site');
  if (!method.includes(request.method) || origin !== subscriptionAcceptOrigin || request.headers.get('origin') !== origin || request.headers.get(marker) !== '1' || request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' || (site && site !== 'same-origin') || new URL(request.url).search) return false;
  for (const name of request.headers.keys()) if (name === 'authorization' || /^x-(?:planly-)?(?:user|owner|human|session|account|actor|provider)(?:-|$)/i.test(name)) return false;
  return true;
}

export function validSubscriptionMutationRequest(request:Request,origin:string):boolean { return validSubscriptionRequest(request,origin,['POST','PATCH'],'x-planly-admin-subscription'); }
export function validPromoQuoteRequest(request:Request,origin:string):boolean { return validSubscriptionRequest(request,origin,['POST'],'x-planly-promo-quote'); }
