import { eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { AdminDashboard } from '../../components/planner/admin-dashboard';
import { getDb } from '../../db/index';
import { users } from '../../db/schema';
import { requireOwner } from '../../lib/server/auth/next-owner';

export const dynamic = 'force-dynamic';

export default async function AdminPage() {
  const identity = await requireOwner();
  const [user] = await getDb()
    .select({ role: users.role, accessState: users.accessState })
    .from(users)
    .where(eq(users.id, identity.id));

  if (user?.role !== 'ADMIN' || user.accessState !== 'ACTIVE') redirect('/');

  return <AdminDashboard />;
}
