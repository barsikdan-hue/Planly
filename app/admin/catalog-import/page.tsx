import { notFound } from 'next/navigation';
import { requireOwner } from '@/lib/server/auth/next-owner';
import { getOwnerEmail } from '@/lib/server/env';
import { AdminCatalogImport } from '../../../components/planner/admin-catalog-import';

export const dynamic='force-dynamic';
export default async function Page(){
 if(process.env.PLANLY_PUBLIC_ORIGIN!=='https://accept.lentaro.ru'||process.env.LENTARO_BILLING_MODE!=='TEST'||process.env.LENTARO_PUBLICATION_MODE!=='blocked')notFound();
 const owner=await requireOwner();
 if(owner.email!==getOwnerEmail())notFound();
 // AdminLayout independently requires ACTIVE ADMIN. Every client request
 // also rechecks the exact configured owner via /api/admin/operations/status.
 return <AdminCatalogImport ownerId={owner.id}/>;
}
