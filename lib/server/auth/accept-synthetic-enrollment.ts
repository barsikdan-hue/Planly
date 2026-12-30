import { createHash, timingSafeEqual } from 'node:crypto';

type Env = Record<string, string | undefined>;
type Scope = Readonly<{
  email: string; ownerSha256: string; method: 'REGISTER' | 'INVITE';
  ticketSha256: string | null; issuedAt: string; expiresAt: string;
}>;
const hex = /^[a-f0-9]{64}$/;
const ticketPattern = /^[A-Za-z0-9_-]{43}$/;
const normalized = (s: string) => s.trim().toLowerCase();
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const isReservedSyntheticEmail = (email: unknown): email is string =>
  typeof email === 'string' && /^lentaro-qa-[a-f0-9]{32}@example\.test$/.test(normalized(email));
const date = (x: unknown): x is string =>
  typeof x === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(x) &&
  Number.isFinite(Date.parse(x)) && new Date(x).toISOString() === x;
const exactKeys = (x: object, keys: string[]) =>
  Reflect.ownKeys(x).length === keys.length && keys.every(k => Object.hasOwn(x,k));

// This is a separate, deliberately non-operative accept-only pilot. Never
// widen the existing disposable fixture gate or switch off billing/dispatch.
export function readAcceptSyntheticScope(env: Env = process.env, now = new Date()): Scope | null {
  try {
    if (env.PLANLY_PUBLIC_ORIGIN !== 'https://accept.lentaro.ru' || env.LENTARO_BILLING_MODE !== 'TEST' ||
        env.LENTARO_PUBLICATION_MODE !== 'blocked' || env.LENTARO_ACCOUNT_ENROLLMENT_ENABLED !== 'true' ||
        env.LENTARO_BILLING_ENFORCEMENT_ENABLED !== 'true' || env.LENTARO_LEGAL_FIXTURE === 'true' ||
        env.PLANLY_MULTIUSER_HTTP_TEST || !env.OWNER_EMAIL || !Number.isFinite(now.getTime())) return null;
    const db = new URL(env.DATABASE_URL ?? '');
    if (!['postgres:', 'postgresql:'].includes(db.protocol) || db.hostname !== 'postgres' || db.pathname !== '/planly' ||
        (db.port !== '' && db.port !== '5432')) return null;
    const owner=normalized(env.OWNER_EMAIL);
    if (!owner || owner.endsWith('@example.test') || isReservedSyntheticEmail(owner)) return null;
    const raw=env.LENTARO_ACCEPT_SYNTHETIC_ENROLLMENT;
    if (!raw || Buffer.byteLength(raw,'utf8')>2048) return null;
    const s: unknown = JSON.parse(raw);
    if (!s || typeof s !== 'object' || Array.isArray(s) || !exactKeys(s,['version','email','ownerSha256','method','ticketSha256','issuedAt','expiresAt'])) return null;
    const p=s as Record<string,unknown>;
    if (p.version!==1 || !isReservedSyntheticEmail(p.email) || p.email!==normalized(p.email) ||
        p.ownerSha256!==digest(owner) || !date(p.issuedAt) || !date(p.expiresAt) ||
        Date.parse(p.issuedAt)>now.getTime() || Date.parse(p.expiresAt)<=now.getTime() ||
        Date.parse(p.expiresAt)-Date.parse(p.issuedAt)>30*60_000 || Date.parse(p.expiresAt)<=Date.parse(p.issuedAt)) return null;
    const method=p.method;
    if (method!=='REGISTER' && method!=='INVITE') return null;
    if (method==='REGISTER' ? typeof p.ticketSha256!=='string' || !hex.test(p.ticketSha256) : p.ticketSha256!==null) return null;
    return Object.freeze({email:p.email,ownerSha256:p.ownerSha256,method,ticketSha256:p.ticketSha256 as string|null,issuedAt:p.issuedAt,expiresAt:p.expiresAt});
  } catch { return null; }
}

export function acceptSyntheticRegistrationAllowed(scope: Scope | null, email: string, ticket: unknown): boolean {
  return !!scope && scope.method==='REGISTER' && normalized(email)===scope.email &&
    typeof ticket==='string' && ticketPattern.test(ticket) && typeof scope.ticketSha256==='string' &&
    timingSafeEqual(Buffer.from(scope.ticketSha256,'hex'),Buffer.from(digest(ticket),'hex'));
}

export function acceptSyntheticInviteAllowed(scope: Scope | null, email: string, ownerEmail: string): boolean {
  return !!scope && scope.method==='INVITE' && normalized(email)===scope.email && digest(normalized(ownerEmail))===scope.ownerSha256;
}

/** In-memory-only extraction from an already authenticated mail envelope. */
export function extractSyntheticVerifyToken(
  mail: {id:string;to:string;subject:string;text:string},
  expected:{mailId:string;email:string;tokenHash:string},
): string | null {
  try {
    if (!isReservedSyntheticEmail(expected.email) || mail.id!==expected.mailId ||
        mail.to!==expected.email || !hex.test(expected.tokenHash) ||
        typeof mail.subject!=='string' || /[\r\n]/.test(mail.subject) || typeof mail.text!=='string' ||
        Buffer.byteLength(mail.text,'utf8')>8192) return null;
    const prefix=mail.subject+'\nhttps://accept.lentaro.ru/verify-email#token=';
    if (!mail.text.startsWith(prefix)) return null;
    const token=mail.text.slice(prefix.length);
    return ticketPattern.test(token) && timingSafeEqual(Buffer.from(expected.tokenHash,'hex'),Buffer.from(digest(token),'hex')) ? token : null;
  } catch { return null; }
}
