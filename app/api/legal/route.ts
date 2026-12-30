import { displayedEnrollmentDocuments } from '../../../lib/server/auth/legal.ts';

export const dynamic = 'force-dynamic';
export function GET() {
  const docs = displayedEnrollmentDocuments();
  return Response.json(docs, { status: docs ? 200 : 404, headers: { 'cache-control': 'no-store' } });
}
