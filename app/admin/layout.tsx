import type { ReactNode } from 'react';
import { eq } from 'drizzle-orm';
import { redirect } from 'next/navigation';
import { getDb } from '@/db/index';
import { users } from '@/db/schema';
import { requireOwner } from '@/lib/server/auth/next-owner';
import { getOwnerEmail } from '@/lib/server/env';
import { AdminTabs } from '@/components/planner/admin-tabs';
import './admin.css';

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const owner = await requireOwner();
  const [user] = await getDb().select({ role: users.role, accessState: users.accessState })
    .from(users).where(eq(users.id, owner.id));
  if (user?.role !== 'ADMIN' || user.accessState !== 'ACTIVE') redirect('/');
  const showCatalogImport=process.env.PLANLY_PUBLIC_ORIGIN==='https://accept.lentaro.ru'&&process.env.LENTARO_BILLING_MODE==='TEST'&&process.env.LENTARO_PUBLICATION_MODE==='blocked'&&owner.email===getOwnerEmail();
  return <div className="admin-workspace">
    <header className="admin-brand">Lentaro <span>Управление агентами</span></header>
    <AdminTabs showCatalogImport={showCatalogImport} />
    {children}
  </div>;
}
