import PlannerApp from '@/components/planner/app';
import { requireOwner } from '@/lib/server/auth/next-owner';
import { getDb } from '@/db/index';
import { users } from '@/db/schema';
import { eq } from 'drizzle-orm';

export const dynamic = 'force-dynamic';

export default async function Home() {
  const owner = await requireOwner();
  const [user] = await getDb().select({ role: users.role, accessState: users.accessState })
    .from(users).where(eq(users.id, owner.id));
  return <PlannerApp showAdmin={user?.role === 'ADMIN' && user.accessState === 'ACTIVE'} />;
}
