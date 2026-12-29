import assert from 'node:assert/strict';
import test from 'node:test';
import { drizzle } from 'drizzle-orm/node-postgres';
import { prepareAccountDeletion } from '../lib/server/auth/account-deletion.ts';

// Compile the actual service's first projection with the installed PgDialect.
// No driver execute/then is ever called, no PostgreSQL/Redis connection,
// no credentials, no provider/storage. A sentinel stops before any mutation.
test('retained VK history binds the user and qualifies both sides of the FK join and ownership filter', async () => {
  const builder = drizzle.mock();
  const generated = [];
  const stop = new Error('SYNTHETIC_SQL_CAPTURE_ONLY');
  const userId = "synthetic-owner'fixture";
  const tx = {
    select(fields) {
      return {
        from(table) {
          return {
            async where(condition) {
              generated.push(builder.select(fields).from(table).where(condition).toSQL());
              throw stop;
            },
          };
        },
      };
    },
  };
  await assert.rejects(prepareAccountDeletion(tx, userId, 'fixture@example.test'), error => error === stop);
  assert.equal(generated.length, 1);
  const { sql, params } = generated[0];
  const normalized = sql.replace(/\s+/g, ' ');
  assert.match(normalized, /exists \(select 1 from "vk_video_publication_stages" inner join "publications" on "vk_video_publication_stages"\."publication_id" = "publications"\."id" where "publications"\."user_id" = \$3\)/);
  assert.deepEqual(params, [userId, userId, userId, userId]);
  assert.ok(!sql.includes(userId));
});
