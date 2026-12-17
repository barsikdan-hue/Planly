import { eq } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { users } from '../../../db/schema.ts';
import { readM2Features } from '../../../lib/server/auth/account-config.ts';
import { readBillingAccess } from '../../../lib/server/billing/access.ts';
import { accessSummary } from '../../../lib/server/billing/access-summary.ts';
import { requireApiOwner } from '../../../lib/server/auth/owner.ts';
import { apiError, json } from '../../../lib/server/http.ts';
export async function GET(request: Request) {
  try {
    const owner = await requireApiOwner(request);
    const [user] = await getDb().select().from(users).where(eq(users.id, owner.id));
    if (!user) return json({ error: 'Unauthorized' }, 401);
    const now = new Date();
    const { kind } = readM2Features();
    if (kind === 'LEGACY') return json(accessSummary(user, now));
    const mode = process.env.LENTARO_BILLING_MODE;
    if (kind !== 'ENFORCED' || (mode !== 'TEST' && mode !== 'LIVE')) {
      return json({ error: 'Billing unavailable' }, 503);
    }
    const access = await readBillingAccess(getDb(), owner.id, now, mode);
    return json(accessSummary(user, now, access));
  } catch (error) { return apiError(error); }
}
