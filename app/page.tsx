import PlannerApp from '@/components/planner/app';
import { getOwnerFromSession } from '@/lib/server/auth/next-session';
import PublicHome from './public-home';
import { getDb } from '@/db/index';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';
import { readM2Features } from '@/lib/server/auth/account-config';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const owner = await getOwnerFromSession();
  if (!owner) return <PublicHome />;
  const [user] = await getDb().select({ role: users.role, accessState: users.accessState })
    .from(users).where(eq(users.id, owner.id));
  return <PlannerApp showBilling={user?.role === 'USER' && readM2Features().kind === 'ENFORCED'} showAdmin={user?.role === 'ADMIN' && user.accessState === 'ACTIVE'} />;
}
