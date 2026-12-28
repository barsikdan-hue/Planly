import { AdminAuditJournal } from '../../../components/planner/admin-audit-journal';
import './audit.css';

export const dynamic = 'force-dynamic';

// This nested route inherits the mandatory owner/ADMIN/ACTIVE server gate
// in app/admin/layout.tsx. The journal's GET endpoint checks authorization too.
export default function AdminAuditPage() {
  return <AdminAuditJournal />;
}
