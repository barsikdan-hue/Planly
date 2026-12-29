import { testLegalDocuments } from '../../../lib/server/auth/legal.ts';

export const dynamic = 'force-dynamic';
export function GET() {
  const docs = testLegalDocuments();
  return Response.json(docs, { status: docs ? 200 : 404, headers: { 'cache-control': 'no-store' } });
}
