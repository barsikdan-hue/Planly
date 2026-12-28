import { eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { getDb } from '../../../../db/index';
import { users } from '../../../../db/schema';
import { requireOwner } from '../../../../lib/server/auth/next-owner';
import { manageableUser } from '../../../../lib/server/auth/managed-user-scope';
import { ManagedUserPosts } from '../../../../components/planner/managed-user-posts';
import '../users.css';

export const dynamic = 'force-dynamic';

export default async function ManagedUserPage({ params }: { params: Promise<{ id: string }> }) {
  const identity = await requireOwner();
  const [admin] = await getDb().select({ role: users.role, accessState: users.accessState, authInitialized: users.authInitialized }).from(users).where(eq(users.id, identity.id));
  if (admin?.role !== 'ADMIN' || admin.accessState !== 'ACTIVE' || !admin.authInitialized) redirect('/admin/users');
  const { id } = await params;
  const [managed] = await getDb().select({ email: users.email, displayName: users.displayName }).from(users).where(manageableUser(id, identity.id)).limit(1);
  if (!managed) redirect('/admin/users');
  return <ManagedUserPosts userId={id} email={managed.email} displayName={managed.displayName} />;
}
