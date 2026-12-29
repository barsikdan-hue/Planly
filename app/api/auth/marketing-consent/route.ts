import { z } from 'zod';
import { PayloadLimitError } from '../../../../lib/server/analytics/body.ts';
import { ForbiddenError } from '../../../../lib/server/auth/access.ts';
import { LegalUnavailable } from '../../../../lib/server/auth/legal.ts';
import { UnauthorizedError } from '../../../../lib/server/auth/owner.ts';
import { selfTestMarketingConsent } from '../../../../lib/server/auth/test-marketing-consent.ts';

export const dynamic = 'force-dynamic';
const headers = { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' };
const reply = (data: unknown, status: number) => Response.json(data, { status, headers });
async function handle(request: Request, withdraw: boolean) {
  try { return reply(await selfTestMarketingConsent(request, withdraw), 200); }
  catch (error) {
    if (error instanceof LegalUnavailable) return reply({ code: 'UNAVAILABLE' }, 404);
    if (error instanceof UnauthorizedError) return reply({ code: 'UNAUTHORIZED' }, 401);
    if (error instanceof ForbiddenError) return reply({ code: 'FORBIDDEN' }, 403);
    if (error instanceof PayloadLimitError) return reply({ code: 'TOO_LARGE' }, 413);
    if (error instanceof z.ZodError || error instanceof SyntaxError) return reply({ code: 'INVALID' }, 422);
    return reply({ code: 'UNAVAILABLE' }, 503);
  }
}
export function GET(request: Request) { return handle(request, false); }
export function POST(request: Request) { return handle(request, true); }
