import { readAdminDashboard } from '../../../../lib/server/admin-dashboard-readonly.ts';
import { ForbiddenError } from '../../../../lib/server/auth/access.ts';
import { UnauthorizedError } from '../../../../lib/server/auth/owner.ts';

export const dynamic = 'force-dynamic';

function reply(data: unknown, status: number) {
  return Response.json(data, { status, headers: { 'cache-control': 'private, no-store', 'referrer-policy': 'no-referrer' } });
}

export async function GET(request: Request) {
  try {
    return reply(await readAdminDashboard(request), 200);
  } catch (error) {
    if (error instanceof UnauthorizedError) return reply({ error: 'Unauthorized' }, 401);
    if (error instanceof ForbiddenError) return reply({ error: 'Forbidden' }, 403);
    // DB/config errors may contain private information. No raw detail or
    // deceptive empty metrics are returned or logged.
    return reply({ error: 'Сводка временно недоступна.' }, 503);
  }
}
