import { evidence, legalEvidenceInput, legalDocuments } from './legal.ts';
import { acceptSyntheticRegistrationAllowed, isReservedSyntheticEmail, readAcceptSyntheticScope } from './accept-synthetic-enrollment.ts';
import { enrollmentDisplayNameSchema } from '../../contracts/account.ts';
import { createHash } from 'node:crypto';
import { z } from 'zod';
import { PayloadLimitError, readBoundedJson } from '../analytics/body.ts';
import { consumeAccountAction, registerAccount, requestAccountMail } from './account-actions.ts';
import { readAccountMailConfig, readAccountOrigin, readM2Features } from './account-config.ts';
import { ForbiddenError, rejectIdentitySelectors } from './access.ts';
import { consumePublicAuthBudget } from './invitations.ts';

const email = z.string().trim().email().max(320).transform(value => value.toLowerCase());
const password = z.string().min(12).max(128);
const token = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const schemas = {
  register: z.object({ email, password, legal: legalEvidenceInput, displayName: enrollmentDisplayNameSchema, syntheticTicket: z.string().regex(/^[A-Za-z0-9_-]{43}$/).optional() }).strict(),
  resend: z.object({ email, password }).strict(),
  requestReset: z.object({ email }).strict(),
  verify: z.object({ token }).strict(),
  reset: z.object({ token, password }).strict(),
};

const headers = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const reply = (data: unknown, status: number, extra?: Record<string, string>) =>
  Response.json(data, { status, headers: { ...headers, ...extra } });
const budgets = (scope: string, value: string) =>
  consumePublicAuthBudget(createHash('sha256').update(`m2-account:${scope}:${value}`).digest('hex'));
const limited = (retry: number) => reply({ error: 'Слишком много попыток. Попробуйте позже.' }, 429, { 'retry-after': String(retry) });

export function createAccountHandler(action: keyof typeof schemas) {
  return async function POST(request: Request) {
    const features = readM2Features();
    if (features.kind === 'LEGACY') return reply({ error: 'Не найдено.' }, 404);
    if (features.kind === 'CONFIG_UNAVAILABLE') return reply({ error: 'Действие временно недоступно.' }, 503);
    try {
      rejectIdentitySelectors(request);
      const site = request.headers.get('sec-fetch-site');
      if (request.headers.get('origin') !== readAccountOrigin() || (site && site !== 'same-origin') || new URL(request.url).search)
        return reply({ error: 'Запрос отклонён.' }, 403);
      if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json')
        return reply({ error: 'Требуется JSON.' }, 415);
      const ip = request.headers.get('x-forwarded-for')?.split(',')[0].trim() || request.headers.get('x-real-ip') || 'unknown';
      const ipBudget = await budgets('ip', ip);
      if (!ipBudget.allowed) return limited(ipBudget.retryAfterSeconds);
      const syntheticScope = action === 'register' ? readAcceptSyntheticScope() : null;
      const fixture = action === 'register' && !!legalDocuments();
      if (action === 'register' && !fixture && syntheticScope?.method!=='REGISTER') return reply({ error: 'Регистрация временно недоступна.' }, 503);
      const input = schemas[action].parse(await readBoundedJson(request.body, 4096));
      if (action==='register' && 'email' in input && 'legal' in input) {
        const suppliedTicket='syntheticTicket' in input ? input.syntheticTicket : undefined;
        if (fixture) { if (suppliedTicket!==undefined) return reply({ error: 'Проверьте введённые данные.' }, 422); evidence.parse(input.legal); }
        else if (!acceptSyntheticRegistrationAllowed(syntheticScope,input.email,suppliedTicket)) return reply({ error: 'Регистрация временно недоступна.' }, 503);
      }
      // Reserved QA recipients never cause resend/reset mail.
      if (action!=='register' && 'email' in input && isReservedSyntheticEmail(input.email)) return reply({ accepted: true }, 202);
      const identityBudget = 'email' in input ? await budgets('email', input.email) : await budgets('token', input.token);
      if (!identityBudget.allowed) return limited(identityBudget.retryAfterSeconds);
      const providedPassword = 'password' in input && typeof input.password === 'string' ? input.password : undefined;
      if ('email' in input) {
        const config = readAccountMailConfig();
        if (action === 'register' && providedPassword) await registerAccount(input.email, providedPassword, config, 'legal' in input ? input.legal : undefined, enrollmentDisplayNameSchema.parse('displayName' in input ? input.displayName : undefined), 'syntheticTicket' in input ? input.syntheticTicket : undefined);
        else if (action === 'resend') await requestAccountMail(input.email, 'VERIFY_EMAIL', config, providedPassword);
        else await requestAccountMail(input.email, 'RESET_PASSWORD', config);
        return reply({ accepted: true }, 202);
      }
      const result = action === 'reset'
        ? await consumeAccountAction('RESET_PASSWORD', input.token, providedPassword)
        : await consumeAccountAction('VERIFY_EMAIL', input.token);
      return result === 'CONSUMED' ? reply({ ok: true }, 200) : reply({ error: 'Ссылка недействительна или истекла.' }, 410);
    } catch (error) {
      if (error instanceof ForbiddenError) return reply({ error: 'Запрос отклонён.' }, 403);
      if (error instanceof PayloadLimitError) return reply({ error: 'Запрос слишком большой.' }, 413);
      if (error instanceof z.ZodError || error instanceof SyntaxError) return reply({ error: 'Проверьте введённые данные.' }, 422);
      return reply({ error: 'Действие временно недоступно.' }, 503);
    }
  };
}
