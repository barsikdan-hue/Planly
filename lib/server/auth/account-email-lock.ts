import { sql } from 'drizzle-orm';
import type { AuthTransaction } from './admin.ts';

export async function lockAccountEmail(tx: AuthTransaction, email: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${email}, 1))`);
}
