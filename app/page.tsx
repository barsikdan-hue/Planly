import PlannerApp from '@/components/planner/app';
import { cookies } from 'next/headers';
import { requireOwner } from '@/lib/server/auth/next-owner';
import { SESSION_COOKIE_NAME } from '@/lib/server/auth/session';
import PublicHome from './public-home';
import { analyticsCollectionViewer } from '@/lib/server/analytics/collection-viewer';
import { getDb } from '@/db/index';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { readM2Features } from '@/lib/server/auth/account-config';

export const dynamic = 'force-dynamic';

export default async function Home() {
  if (!(await cookies()).has(SESSION_COOKIE_NAME)) return <PublicHome />;
  const owner = await requireOwner();
  const [user] = await getDb().select({ role: users.role, accessState: users.accessState })
    .from(users).where(eq(users.id, owner.id));
  return <PlannerApp collectionViewerId={analyticsCollectionViewer(owner)} showBilling={user?.role === 'USER' && readM2Features().kind === 'ENFORCED'} showAdmin={user?.role === 'ADMIN' && user.accessState === 'ACTIVE'} />;
}
