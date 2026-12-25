import './helpers/require-disposable-fixture.ts';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { eq, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../db/index.ts';
import { accountEmailVerifications, billingEntitlements, billingInvoices, billingPayments, billingPeriods,
  posts, publications, socialAccounts, socialBindings, users } from '../db/schema.ts';
import { socialConnectionConfig } from '../lib/server/social-connections/config.ts';
import type { SavePostInput } from '../lib/contracts/planner.ts';
import { BillingWriteDenied } from '../lib/server/billing/access.ts';
import { createPost, updatePost } from '../lib/server/posts.ts';
import { createLibraryItemForIntent, listLibraryItems, updateLibraryItem } from '../lib/server/library-items.ts';
import { processPublication } from '../lib/server/scheduler/processor.ts';
import { monthlyTariff } from '../lib/server/billing/invoices.ts';

test('post creation and edits require paid access, while cancellation remains available', async () => {
  const url = new URL(process.env.DATABASE_URL ?? '');
  assert.ok(['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/planly_test');
  const db = getDb(), userId = randomUUID();
  const env = { LENTARO_ACCOUNT_ENROLLMENT_ENABLED: 'true', LENTARO_BILLING_ENFORCEMENT_ENABLED: 'true',
    LENTARO_BILLING_MODE: 'TEST', TELEGRAM_BOT_TOKEN: '1:synthetic_token_only_for_tests',
    TELEGRAM_MINI_APP_URL: 'https://t.me/LentaroTestBot' };
  const previous = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const options = { mirrorQueue: async () => undefined };
  const libraryInput = { title: 'Billing check', text: 'Library fixture', mediaIds: [] };
  const libraryOperation = randomUUID();
  const input: SavePostInput = { status: 'READY', baseText: 'Billing check', mediaIds: [],
    targets: [{ provider: 'telegram', textOverride: null, scheduledAt: new Date(Date.now() + 3_600_000).toISOString() }] };
  Object.assign(process.env, env);
  try {
    await db.insert(users).values({ id: userId, email: userId + '@example.test', displayName: 'Billing posts',
      authInitialized: true, accessState: 'ACTIVE' });
    const accountId = randomUUID(), destinationId = '-100123456789';
    await db.insert(socialAccounts).values({ id: accountId, userId, provider: 'TELEGRAM', displayName: 'Telegram',
      enabled: true, connectionStatus: 'CONNECTED', bindingRevision: 1, providerAccountId: destinationId });
    await db.insert(socialBindings).values({ accountId, userId, provider: 'TELEGRAM', destinationId,
      humanId: '123', botId: '1', revision: 1, sessionVersion: 0, checkedAt: new Date(),
      configRevision: socialConnectionConfig('TELEGRAM').revision });
    await db.insert(accountEmailVerifications).values({ userId, verifiedAt: new Date() });
    await assert.rejects(createPost(userId, input, options), BillingWriteDenied);
    await assert.rejects(createLibraryItemForIntent(userId, libraryInput, libraryOperation), BillingWriteDenied);
    assert.equal((await db.select().from(posts).where(eq(posts.userId, userId))).length, 0);
    await db.insert(billingEntitlements).values({ userId, mode: 'TEST', paidThrough: new Date(Date.now() + 3_600_000) });
    const post = await createPost(userId, input, options);
    const item = await createLibraryItemForIntent(userId, libraryInput, libraryOperation);
    assert.equal(post.status, 'READY');

    const now = Date.now();
    const renewedAt = new Date(now - 60_000), paidThrough = new Date(now + 3_600_000);
    const [invoice] = await db.insert(billingInvoices)
      .values({ userId, mode: 'TEST', operationId: randomUUID(), requestHash: 'fixture', status: 'CONFIRMED', ...monthlyTariff }).returning();
    const [payment] = await db.insert(billingPayments)
      .values({ userId, mode: 'TEST', invoiceId: invoice.id, confirmedAt: renewedAt }).returning();
    await db.insert(billingPeriods).values({ userId, mode: 'TEST', paymentId: payment.id, startsAt: renewedAt, endsAt: paidThrough });
    const previousStart = new Date(now - 180_000), previousEnd = new Date(now - 120_000);
    const [olderInvoice] = await db.insert(billingInvoices)
      .values({ userId, mode: 'TEST', operationId: randomUUID(), requestHash: 'fixture', status: 'CONFIRMED', ...monthlyTariff }).returning();
    const [olderPayment] = await db.insert(billingPayments)
      .values({ userId, mode: 'TEST', invoiceId: olderInvoice.id, confirmedAt: previousStart }).returning();
    await db.insert(billingPeriods).values({
      userId, mode: 'TEST', paymentId: olderPayment.id, startsAt: previousStart, endsAt: previousEnd,
    });
    const scheduled = async (timestamp: number) => {
      const saved = await createPost(userId, { ...input, targets: [{ ...input.targets[0],
        scheduledAt: new Date(timestamp).toISOString() }] }, options);
      const [row] = await db.select().from(publications).where(eq(publications.postId, saved.id));
      return row.id;
    };
    const gap = await scheduled(renewedAt.getTime() - 1);
    const stale = await scheduled(previousStart.getTime());
    const covered = await scheduled(renewedAt.getTime());
    let deliveries = 0;
    const resolveMock = () => ({ provider: 'TELEGRAM' as const, async publish() {
      deliveries++;
      return { ok: true as const, remoteId: 'fixture-message' };
    } });
    assert.deepEqual(await processPublication(gap, resolveMock), { status: 'BILLING_HOLD', skipped: true });
    assert.deepEqual(await processPublication(stale, resolveMock), { status: 'BILLING_HOLD', skipped: true });
    assert.equal(deliveries, 0);
    assert.equal((await processPublication(covered, resolveMock)).status, 'PUBLISHED');
    assert.equal(deliveries, 1);
    const [gapRow] = await db.select().from(publications).where(eq(publications.id, gap));
    const oldInput: SavePostInput = { ...input, targets: [{ ...input.targets[0], scheduledAt: gapRow.scheduledAt!.toISOString() }] };
    await assert.rejects(updatePost(userId, gapRow.postId, oldInput, options), /новое время/);
    await updatePost(userId, gapRow.postId, input, options);
    await updatePost(userId, gapRow.postId, input, options);
    const revisions = await db.select().from(publications).where(eq(publications.postId, gapRow.postId));
    assert.equal(revisions.length, 2);
    assert.equal(revisions.find(row => row.id === gap)?.status, 'CANCELLED');
    assert.equal(revisions.find(row => row.id !== gap)?.status, 'SCHEDULED');

    const expiresDuringClaim = await scheduled(renewedAt.getTime());
    assert.match(expiresDuringClaim, /^[0-9a-f-]{36}$/);
    // Expire only this fixture's entitlement in the claim transaction, between
    // the initial admission check and the final provider handoff.
    const fixtureName = 'billing_expire_' + randomUUID().replaceAll('-', '');
    const identifier = sql.identifier(fixtureName);
    await db.execute(sql`CREATE FUNCTION ${identifier}() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        UPDATE billing_entitlements SET paid_through = clock_timestamp()
          WHERE user_id = NEW.user_id AND mode = 'TEST';
        RETURN NEW;
      END
    $$`);
    try {
      await db.execute(sql`CREATE TRIGGER ${identifier} AFTER UPDATE OF status ON publications
        FOR EACH ROW WHEN (NEW.id = ${sql.raw("'" + expiresDuringClaim + "'")} AND NEW.status = 'PUBLISHING')
        EXECUTE FUNCTION ${identifier}()`);
      assert.deepEqual(await processPublication(expiresDuringClaim, resolveMock), { status: 'BILLING_HOLD', skipped: true });
      assert.equal(deliveries, 1);
      const [afterClaim] = await db.select().from(publications).where(eq(publications.id, expiresDuringClaim));
      assert.equal(afterClaim.attemptCount, 1);
      assert.equal(afterClaim.normalizedErrorType, null);
    } finally {
      await db.execute(sql`DROP TRIGGER IF EXISTS ${identifier} ON publications`);
      await db.execute(sql`DROP FUNCTION ${identifier}()`);
    }

    await db.update(billingEntitlements).set({ paidThrough: new Date(0) }).where(eq(billingEntitlements.userId, userId));
    const [publication] = await db.select().from(publications).where(eq(publications.postId, post.id));
    const unexpectedConnector = () => { throw new Error('Held publication must never resolve a connector'); };
    assert.deepEqual(await processPublication(publication.id, unexpectedConnector), { status: 'BILLING_HOLD', skipped: true });
    const [hold] = await db.select().from(publications).where(eq(publications.id, publication.id));
    assert.equal(hold.normalizedErrorType, null);
    assert.equal(hold.attemptCount, 0);
    await db.update(billingEntitlements).set({ paidThrough: new Date(Date.now() + 3_600_000) }).where(eq(billingEntitlements.userId, userId));
    assert.deepEqual(await processPublication(publication.id, unexpectedConnector), { status: 'BILLING_HOLD', skipped: true });
    await db.update(billingEntitlements).set({ paidThrough: new Date(0) }).where(eq(billingEntitlements.userId, userId));
    await assert.rejects(updatePost(userId, post.id, { ...input, baseText: 'Restricted edit',
      targets: [{ ...input.targets[0], scheduledAt: new Date(now + 7_200_000).toISOString() }] }, options), BillingWriteDenied);
    await assert.rejects(updateLibraryItem(userId, item.id, { ...libraryInput, status: 'READY', text: 'Restricted edit' }), BillingWriteDenied);
    assert.equal((await createLibraryItemForIntent(userId, libraryInput, libraryOperation)).id, item.id);
    assert.equal((await listLibraryItems(userId)).length, 1);
    const canceled = await updatePost(userId, post.id, { ...input, status: 'DRAFT',
      targets: input.targets.map(target => ({ ...target, scheduledAt: null })) }, options);
    assert.equal(canceled.status, 'DRAFT');
    assert.equal(canceled.targets[0].scheduledAt, null);
    const [cancelled] = await db.select().from(publications).where(eq(publications.id, publication.id));
    assert.equal(cancelled.status, 'CANCELLED');
  } finally {
    try {
      await db.delete(billingEntitlements).where(eq(billingEntitlements.userId, userId));
      await db.delete(billingPeriods).where(eq(billingPeriods.userId, userId));
      await db.delete(billingPayments).where(eq(billingPayments.userId, userId));
      await db.delete(billingInvoices).where(eq(billingInvoices.userId, userId));
      await db.delete(users).where(eq(users.id, userId));
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await closeDb();
    }
  }
});
