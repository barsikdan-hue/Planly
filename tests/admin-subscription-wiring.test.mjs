import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
const file=p=>new URL('../'+p,import.meta.url), text=p=>{assert.ok(existsSync(file(p)),`${p} is missing`);return readFileSync(file(p),'utf8')}, json=p=>JSON.parse(text(p));
test('append-only TEST schema has three real tables and preserves legacy billing data',()=>{
 const sql=text('drizzle/0032_admin_subscription_controls.sql'), base=json('drizzle/meta/0029_snapshot.json'), next=json('drizzle/meta/0032_snapshot.json');
 assert.equal(next.prevId,base.id);
 assert.deepEqual(Object.keys(next.tables).filter(k=>!(k in base.tables)).sort(),['public.test_promo_codes','public.test_subscription_settings','public.test_trial_grants']);
 for(const name of Object.keys(base.tables))assert.deepEqual(next.tables[name],base.tables[name],name);
 assert.doesNotMatch(sql,/INSERT INTO|UPDATE\s+"|DELETE FROM|DROP\s|ALTER TABLE\s+"(?:billing_|users|admin_audit_events)/i);
 assert.match(sql,/CREATE TABLE "test_trial_grants"/);assert.match(sql,/"user_id" text PRIMARY KEY NOT NULL/);assert.match(sql,/test_trial_grants_user_id_users_id_fk/);
 assert.match(sql,/test_promo_codes_code_unique/);assert.match(sql,/test_subscription_settings_singleton/);
 const journal=json('drizzle/meta/_journal.json').entries;assert.equal(journal[30].tag,'0032_admin_subscription_controls');assert.equal(journal[30].idx,30);assert.equal(journal[30].when,1798520324599);
 assert.equal(journal.filter(e=>e.tag==='0032_admin_subscription_controls').length,1);
});
test('admin POST/PATCH implementations authenticate, audit and gate TEST-only without payments',()=>{
 const source=text('lib/server/billing/admin-subscription.ts');
 for(const route of ['subscription-settings','promo-codes','promo-codes/[id]','trials'])assert.match(text('app/api/admin/'+route+'/route.ts'),/admin-subscription\.ts/);
 assert.match(source,/withAuditedAdmin/);assert.match(source,/withAdmin/);assert.match(source,/validSubscriptionMutationRequest/);assert.match(source,/readBoundedJson/);assert.match(source,/subscriptionMode/);
 for(const action of ['SUBSCRIPTION_SETTINGS_UPDATE','PROMO_CREATE','PROMO_UPDATE','USER_GRANT_TRIAL'])assert.match(source,new RegExp(action));
 assert.doesNotMatch(source,/insert\(billing(?:Invoices|Payments|Entitlements|Periods)\)|createMonthlyInvoice\(|confirmPayment\(|fetch\(/);
 assert.match(source,/for\('update'\)/);assert.match(source,/onConflictDoNothing/);assert.match(source,/simulatedPromoAmount/);
});
test('trial is separate from paid entitlement and respects worker publication due time',()=>{
 const access=text('lib/server/billing/access.ts');assert.match(access,/testTrialGrants/);assert.match(access,/mode:\s*'TRIAL'/);assert.match(access,/trialHandoffAllowed\(start,end,clock.at,publicationDueTimes\)/);assert.match(access,/subscriptionMode\(\).*'TEST'/s);
 assert.match(text('lib/server/billing/access-summary.ts'),/trialThrough/);assert.match(text('components/account/billing-status.tsx'),/TRIAL/);
});

test('quote route uses read-only transaction and exact authenticated session, no quota or ledger mutation',()=>{
 const source=text('lib/server/billing/promo-quote.ts');assert.match(text('app/api/billing/promo-quote/route.ts'),/promo-quote\.ts/);
 assert.match(source,/accessMode:\s*'read only'/);assert.match(source,/isolationLevel:\s*'repeatable read'/);assert.match(source,/sessionTokenHash\(rawToken\)/);assert.match(source,/eq\(sessions.sessionVersion,users.sessionVersion\)/);assert.match(source,/actor.role!=='USER'/);assert.match(source,/!actor.verifiedAt/);assert.match(source,/hasManualAccess\(actor,actor.now\)/);assert.match(source,/validPromoQuoteRequest/);
 assert.doesNotMatch(source,/\.(?:insert|update|delete)\(|createMonthlyInvoice\(|confirmPayment\(|fetch\(|console\./);
});

test('new subscription owner route wrappers reject alternate ADMIN before any existing auth bootstrap or business work',()=>{
 const s=text('lib/server/billing/admin-subscription.ts');
 assert.match(s,/async function preflightSubscriptionOwner/);
 assert.match(s,/accessMode:\s*'read only'/);
 assert.match(s,/actor\.role!=='ADMIN'\s*\|\|\s*actor\.exactOwner!==true/);
 assert.match(s,/async function requireLockedSubscriptionOwner/);
 assert.match(s,/eq\(users\.id,actorId\),eq\(users\.email,getOwnerEmail\(\)\)/);
 for(const name of ['listSubscriptionSettings','updateSubscriptionSettings','listPromoCodes','createPromoCode','updatePromoCode','listTrials','grantTrial']){
  const start=s.indexOf('export async function '+name+'(');assert.ok(start>=0,name);
  assert.match(s.slice(start,start+180),/return with(?:Audited)?SubscriptionOwner\(/,name);
 }
 assert.match(s,/await preflightSubscriptionOwner\(request\);\s*return withAdmin\(request,async \(tx,actor\) => \{\s*await requireLockedSubscriptionOwner\(tx,actor\)/);
 assert.match(s,/await preflightSubscriptionOwner\(request\);\s*return withAuditedAdmin\(request,randomUUID\(\),async \(tx,actor\) => \{\s*await requireLockedSubscriptionOwner\(tx,actor\)/);
});
