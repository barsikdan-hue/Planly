import { NextResponse } from 'next/server.js';
import { z } from 'zod';
import { eq } from 'drizzle-orm';
import { getDb } from '../../../../db/index.ts';
import { users } from '../../../../db/schema.ts';
import { readM2Features } from '../../../../lib/server/auth/account-config.ts';
import { readAccountVerification } from '../../../../lib/server/auth/account-verification.ts';
import { ForbiddenError, requireSameOriginMutation, SessionAccessError } from '../../../../lib/server/auth/access.ts';
import { authenticateOwner } from '../../../../lib/server/auth/owner.ts';
import {
  createOwnerSession,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from '../../../../lib/server/auth/session.ts';
import {
  checkLoginRateLimit,
  clearLoginFailures,
  reserveLoginAttempt,
} from '../../../../lib/server/auth/rate-limit.ts';

const loginSchema = z.object({
  email: z.string().trim().email().max(320),
  password: z.string().min(1).max(1024),
}).strict();

function loginFingerprint(request: Request): string {
  const forwarded = request.headers.get('x-forwarded-for')?.split(',')[0]?.trim();
  const ip = forwarded || request.headers.get('x-real-ip') || 'unknown';
  // Changing a caller-controlled User-Agent must not grant another failure allowance.
  return ip;
}

function authJson(data:unknown,init:ResponseInit={}) {
  const headers=new Headers(init.headers);headers.set('cache-control','private, no-store');
  return NextResponse.json(data,{...init,headers});
}

function loginLimited(retryAfterSeconds:number) {
  return authJson({ error: 'Слишком много попыток входа. Попробуй позже.' },
    { status: 429, headers: { 'Retry-After': String(retryAfterSeconds) } });
}

function loginUnavailable() {
  return authJson({ error: 'Вход временно недоступен. Попробуй позже.' }, { status: 503 });
}

export async function POST(request: Request) {
  try { requireSameOriginMutation(request); }
  catch(error) { if(error instanceof ForbiddenError)return authJson({error:'Forbidden'},{status:403,headers:{'cache-control':'private, no-store'}});throw error; }
  const fingerprint = loginFingerprint(request);
  let rate: Awaited<ReturnType<typeof checkLoginRateLimit>>;
  try { rate = await checkLoginRateLimit(fingerprint); }
  catch { return loginUnavailable(); }
  if (!rate.allowed) return loginLimited(rate.retryAfterSeconds);

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return authJson({ error: 'Некорректный запрос.' }, { status: 400 });
  }
  const parsed = loginSchema.safeParse(body);
  if (!parsed.success) return authJson({ error: 'Проверь email и пароль.' }, { status: 422 });

  let owner: Awaited<ReturnType<typeof authenticateOwner>>;
  try {
    const admission = await reserveLoginAttempt(fingerprint);
    if (!admission.allowed) return loginLimited(admission.retryAfterSeconds);
    owner = await authenticateOwner(parsed.data.email, parsed.data.password);
    if (!owner) return authJson({ error: 'Неверный email или пароль.' }, { status: 401 });
    // Preserve the credential-success reset point and the subsequent email,
    // access and session gates. A stale success cannot clear a newer grant.
    await clearLoginFailures(admission.reservation);
  } catch { return loginUnavailable(); }
  if (readM2Features().kind === 'ENFORCED') {
    const db = getDb();
    const [user] = await db.select({ role: users.role }).from(users).where(eq(users.id, owner.id));
    if (user?.role === 'USER' && !await readAccountVerification(db, owner.id))
      return authJson({ error: 'Подтвердите адрес электронной почты.', code: 'EMAIL_VERIFICATION_REQUIRED' }, { status: 403 });
  }
  let rawToken: string;
  try { rawToken=await createOwnerSession(owner.id,owner.sessionVersion); }
  catch(error) { if(error instanceof SessionAccessError)return authJson({error:'Неверный email или пароль.'},{status:401,headers:{'cache-control':'private, no-store'}});throw error; }
  const response = authJson({ ok: true },{headers:{'cache-control':'private, no-store'}});
  response.cookies.set(SESSION_COOKIE_NAME, rawToken, sessionCookieOptions());
  return response;
}
