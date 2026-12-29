import { z } from 'zod';
import { PayloadLimitError, readBoundedJson } from '../../../../lib/server/analytics/body.ts';
import { readM2Features } from '../../../../lib/server/auth/account-config.ts';
import { requireApiOwner, UnauthorizedError } from '../../../../lib/server/auth/owner.ts';
import { ForbiddenError } from '../../../../lib/server/auth/access.ts';
import { readCheckoutConfig, toCheckoutInvoice } from '../../../../lib/server/billing/checkout.ts';
import { BillingOperationConflict, BillingPendingReview, BillingStateConflict, createMonthlyInvoice } from '../../../../lib/server/billing/invoices.ts';

const inputSchema = z.object({
  operationId: z.string().uuid(),
  purpose: z.enum(['SUBSCRIBE', 'RENEW']),
  expectedPaidThrough: z.iso.datetime().nullable(),
}).strict();
const reply = (data: unknown, status: number) => Response.json(data, { status, headers: { 'cache-control': 'private, no-store' } });

export async function POST(request: Request) {
  const { kind } = readM2Features();
  if (kind === 'LEGACY') return reply({ error: 'Не найдено.' }, 404);
  const config = readCheckoutConfig();
  if (kind !== 'ENFORCED' || !config || config.mode !== 'TEST') return reply({ error: 'Оплата временно недоступна.' }, 503);
  try {
    const user = await requireApiOwner(request);
    const input = inputSchema.parse(await readBoundedJson(request.body, 1024));
    return reply(toCheckoutInvoice(await createMonthlyInvoice(user.id, input.operationId, config.mode, config.merchantLogin, input), config), 200);
  } catch (error) {
    if (error instanceof UnauthorizedError) return reply({ error: 'Войди в Lentaro.' }, 401);
    if (error instanceof ForbiddenError) return reply({ error: 'Оплата недоступна для этого аккаунта.' }, 403);
    if (error instanceof BillingStateConflict) return reply({
      code: 'BILLING_STATE_CHANGED', error: 'Доступ изменился. Обнови страницу перед подготовкой счёта.',
    }, 409);
    if (error instanceof BillingPendingReview) return reply({
      code: 'BILLING_PENDING_REVIEW', error: 'Открытые счета требуют сверки. Не оплачивай повторно.',
    }, 409);
    if (error instanceof BillingOperationConflict) return reply({ error: 'Счёт уже запрошен с другими параметрами.' }, 409);
    if (error instanceof PayloadLimitError) return reply({ error: 'Запрос слишком большой.' }, 413);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return reply({ error: 'Проверь данные запроса.' }, 422);
    return reply({ error: 'Не удалось подготовить счёт. Повтори попытку.' }, 503);
  }
}
