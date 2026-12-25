import './helpers/require-disposable-fixture.ts';
import test, { after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { asc, eq } from 'drizzle-orm';
import { getDb, getPool, closeDb } from '../db/index.ts';
import { users, sessions, posts, postTargets, socialAccounts, socialBindings, publications, mediaAssets, postMedia, adminAuditEvents, vkVideoPublicationStages, vkVideoMutationIntents } from '../db/schema.ts';
import { adminAuditUserRef } from '../lib/server/auth/admin-audit.ts';
import { socialConnectionConfig } from '../lib/server/social-connections/config.ts';
import { hashOwnerPassword } from '../lib/server/auth/password.ts';
import { createOwnerSession } from '../lib/server/auth/session.ts';
import { applyPublicationQueueChanges } from '../lib/server/scheduler/reconcile.ts';
import { closePublicationQueue, ensurePublicationJob, getPublicationQueue } from '../lib/server/scheduler/queue.ts';
import { closeRedisConnection } from '../lib/server/scheduler/redis.ts';
import { insertFixtureStage } from './helpers/vk-video-stage-fixture.ts';

const isolated = new URL(process.env.DATABASE_URL!);
assert.ok(['127.0.0.1', 'localhost'].includes(isolated.hostname) && isolated.pathname === '/planly_test', 'Disposable native database required');
const db = getDb();
const ids = { admin: 'admin-posts-admin', agent: 'admin-posts-agent', other: 'admin-posts-other' };
const postId = 'admin-posts-post';
const targetId = 'admin-posts-target';
const publicationId = 'admin-posts-open';
const originalTime = '2030-01-02T07:00:00.000Z';
const nextTime = '2030-01-03T07:00:00.000Z';
const adminPath = '/api/admin/users/' + ids.agent + '/posts';
const context = { params: Promise.resolve({ id: ids.agent }) };
let adminToken: string;

function request(path: string, token: string, method = 'GET', body?: unknown) {
  return new Request(`http://planly.test${path}`, {
    method,
    headers: { cookie: `planly_session=${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

beforeEach(async () => {
  process.env.MAX_BOT_TOKEN = 'synthetic_admin_posts_token_only';
  process.env.MAX_MINI_APP_URL = 'https://max.ru/fixture_bot';
  const passwordHash = await hashOwnerPassword('admin-posts-password');
  await db.delete(publications); await db.delete(postTargets); await db.delete(posts); await db.delete(socialAccounts); await db.delete(sessions); await db.delete(users);
  await db.insert(users).values([
    { id: ids.admin, email: 'admin-posts-admin@example.test', displayName: 'Admin', role: 'ADMIN', accessState: 'ACTIVE', authInitialized: true, passwordHash },
    { id: ids.agent, email: 'admin-posts-agent@example.test', displayName: 'Agent', role: 'USER', accessState: 'ACTIVE', authInitialized: true, passwordHash },
    { id: ids.other, email: 'admin-posts-other@example.test', displayName: 'Other', role: 'USER', accessState: 'ACTIVE', authInitialized: true, passwordHash },
  ]);
  adminToken = await createOwnerSession(ids.admin);
  await db.insert(socialAccounts).values({ id: 'admin-posts-account', userId: ids.agent, provider: 'MAX', displayName: 'Agent MAX', providerAccountId: 'agent-max', enabled: true, connectionStatus: 'CONNECTED', bindingRevision: 1 });
  await db.insert(socialBindings).values({ accountId: 'admin-posts-account', userId: ids.agent, provider: 'MAX', destinationId: 'agent-max', humanId: '123', botId: '456', sessionVersion: 0, revision: 1, configRevision: socialConnectionConfig('MAX').revision, checkedAt: new Date() });
  await db.insert(posts).values({ id: postId, userId: ids.agent, baseText: 'Agent post', status: 'READY' });
  await db.insert(postTargets).values({ id: targetId, postId, socialAccountId: 'admin-posts-account', scheduledAt: new Date(originalTime), active: true });
  await db.insert(publications).values({ id: publicationId, userId: ids.agent, postId, postTargetId: targetId,
    provider: 'MAX', status: 'SCHEDULED', scheduledAt: new Date(originalTime), socialBindingRevision: 1,
    socialBindingDestinationId: 'agent-max', idempotencyKey: 'publication:'+publicationId });
});

// Events deliberately survive synthetic user cleanup in the disposable DB.
async function rescheduleAuditRows() {
  return (await db.select().from(adminAuditEvents).where(eq(adminAuditEvents.targetUserRef,adminAuditUserRef(ids.agent))))
    .filter(row=>row.action==='POST_RESCHEDULE');
}
async function newRescheduleAuditRows(before:ReadonlySet<string>) {
  return (await rescheduleAuditRows()).filter(row=>!before.has(row.operationId));
}
async function currentRevision(provider = 'max'): Promise<string> {
  const { GET } = await import('../app/api/admin/users/[id]/posts/route.ts');
  const response = await GET(request(adminPath,adminToken),context);
  assert.equal(response.status,200);
  const body = await response.json();
  const revision = body.posts.find((post: {id:string}) => post.id===postId)?.targets.find((target: {provider:string}) => target.provider===provider)?.rescheduleRevision;
  assert.match(revision,/^[a-f0-9]{64}$/);
  return revision;
}
async function transfer(revision: string | undefined, scheduledAt=nextTime, provider='max') {
  const { PATCH } = await import('../app/api/admin/users/[id]/posts/route.ts');
  return PATCH(request(adminPath,adminToken,'PATCH',{postId,provider,scheduledAt,...(revision===undefined?{}:{rescheduleRevision:revision})}),context);
}

afterEach(async () => {
  const rows = await db.select({ id: publications.id }).from(publications).where(eq(publications.userId, ids.agent));
  await applyPublicationQueueChanges(rows.map(row => ({ publicationId: row.id, action: 'remove' })));
});
after(async () => { await db.delete(users); await closePublicationQueue(); await closeRedisConnection(); await closeDb(); });

test('ADMIN can list an agent schedule without credentials or private media', async () => {
  await db.insert(posts).values({ id: 'private-draft', userId: ids.agent, baseText: 'Private draft must remain private', status: 'DRAFT' });
  await db.insert(mediaAssets).values({ id: 'private-media', userId: ids.agent, storageKey: 'private-key', originalName: 'private.png', mimeType: 'image/png', byteSize: 100, checksum: 'fixture', width: 10, height: 10 });
  await db.insert(postMedia).values({ postId, mediaId: 'private-media', position: 0 });
  const { GET } = await import('../app/api/admin/users/[id]/posts/route.ts');
  const response = await GET(request(`/api/admin/users/${ids.agent}/posts`, adminToken), { params: Promise.resolve({ id: ids.agent }) });
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.posts.length, 1);
  assert.equal(Object.hasOwn(body.posts[0], 'baseText'), false);
  assert.equal(Object.hasOwn(body.posts[0], 'title'), false);
  assert.equal(body.posts[0].id, postId);
  assert.equal(body.posts[0].targets[0].scheduledAt, '2030-01-02T07:00:00.000Z');
  assert.ok(!JSON.stringify(body).includes('providerAccountId'));
  assert.ok(!JSON.stringify(body).includes('Private draft'));
  assert.ok(!JSON.stringify(body).includes('private-media'));
  assert.equal(Object.hasOwn(body.posts[0], 'mediaIds'), false);
  assert.match(body.posts[0].targets[0].rescheduleRevision,/^[a-f0-9]{64}$/);
  assert.ok(!JSON.stringify(body).includes(targetId));
  assert.ok(!JSON.stringify(body).includes(publicationId));
});

test('ADMIN moves only the existing selected target; exhausted neighbour retry and job stay unchanged', async t => {
  let external=0;t.mock.method(globalThis,'fetch',async()=>{external++;throw new Error('unexpected provider IO');});
  process.env.TELEGRAM_BOT_TOKEN = '123456:synthetic_admin_posts_token_only_12345';
  process.env.TELEGRAM_MINI_APP_URL = 'https://t.me/fixture_bot';
  const neighborAccount='admin-posts-neighbor-account', neighborTarget='admin-posts-neighbor-target',neighborId='admin-posts-neighbor';
  const retryAt=new Date('2030-01-04T07:00:00.000Z');
  await db.insert(socialAccounts).values({id:neighborAccount,userId:ids.agent,provider:'TELEGRAM',displayName:'Synthetic TG',providerAccountId:'-100123',enabled:true,connectionStatus:'CONNECTED',bindingRevision:1});
  await db.insert(socialBindings).values({accountId:neighborAccount,userId:ids.agent,provider:'TELEGRAM',destinationId:'-100123',humanId:'123',botId:'456',sessionVersion:0,revision:1,configRevision:socialConnectionConfig('TELEGRAM').revision,checkedAt:new Date()});
  await db.insert(postTargets).values({id:neighborTarget,postId,socialAccountId:neighborAccount,scheduledAt:new Date(originalTime),active:true});
  await db.insert(publications).values({id:neighborId,userId:ids.agent,postId,postTargetId:neighborTarget,provider:'TELEGRAM',status:'FAILED',scheduledAt:new Date(originalTime),
    nextRetryAt:retryAt,attemptCount:5,lastAttemptAt:new Date('2029-01-01T00:00:00Z'),normalizedErrorType:'TEMPORARY',providerErrorCode:'SYNTHETIC_TEMP',providerErrorMessage:'Synthetic failure',
    socialBindingRevision:1,socialBindingDestinationId:'-100123',idempotencyKey:'publication:'+neighborId});
  await ensurePublicationJob(publicationId,new Date(originalTime));await ensurePublicationJob(neighborId,retryAt);
  const beforePost=(await db.select().from(posts).where(eq(posts.id,postId)))[0];
  const beforeNeighbor=(await db.select().from(publications).where(eq(publications.id,neighborId)))[0];
  const beforeNeighborTarget=(await db.select().from(postTargets).where(eq(postTargets.id,neighborTarget)))[0];
  const queueBefore=getPublicationQueue();const beforeJob=await queueBefore.getJob(neighborId);assert.ok(beforeJob);
  const revision=await currentRevision();
  const auditBefore=new Set((await rescheduleAuditRows()).map(row=>row.operationId));
  const response=await transfer(revision);assert.equal(response.status,200);
  const updated=await response.json();assert.equal(Object.hasOwn(updated,'baseText'),false);assert.equal(Object.hasOwn(updated,'title'),false);
  assert.deepEqual((await db.select().from(posts).where(eq(posts.id,postId)))[0],beforePost);
  assert.deepEqual((await db.select().from(publications).where(eq(publications.id,neighborId)))[0],beforeNeighbor);
  assert.deepEqual((await db.select().from(postTargets).where(eq(postTargets.id,neighborTarget)))[0],beforeNeighborTarget);
  assert.equal((await db.select().from(postTargets).where(eq(postTargets.id,targetId)))[0].scheduledAt?.toISOString(),nextTime);
  const rows=await db.select().from(publications).where(eq(publications.postId,postId));
  assert.equal(rows.length,2);
  assert.equal(rows.find(row=>row.id===publicationId)?.scheduledAt?.toISOString(),nextTime);
  const queueAfter=getPublicationQueue();const afterJob=await queueAfter.getJob(neighborId),movedJob=await queueAfter.getJob(publicationId);
  assert.ok(afterJob&&movedJob);assert.equal(afterJob.timestamp,beforeJob.timestamp);assert.equal(afterJob.opts.delay,beforeJob.opts.delay);
  assert.equal(movedJob.timestamp+Number(movedJob.opts.delay??0),Date.parse(nextTime));
  assert.equal(external,0);
  assert.notEqual(await currentRevision(),revision);
  assert.equal((await transfer(revision,'2030-01-05T07:00:00Z')).status,409);
  const audit=await newRescheduleAuditRows(auditBefore);assert.equal(audit.length,1);
  assert.equal(audit[0].actorRef,adminAuditUserRef(ids.admin));assert.equal(audit[0].targetUserRef,adminAuditUserRef(ids.agent));
  assert.equal(audit[0].outcome,'QUEUE_RECONCILE_PENDING');assert.equal(audit[0].reason,'SCHEDULE_CHANGE');
  assert.match(audit[0].subjectRef,/^[a-f0-9]{64}$/);assert.ok(!JSON.stringify(audit).includes(targetId));
});

test('native ADMIN cannot move a valid MAX sibling while a retained VK video stage has stale-looking FAILED status',async t=>{
  let external=0;t.mock.method(globalThis,'fetch',async()=>{external++;throw Error('UNEXPECTED_SYNTHETIC_FETCH');});
  const vkAccount='admin-posts-vk-held-account',vkTarget='admin-posts-vk-held-target',vkPublication='admin-posts-vk-held-publication',vkMedia='admin-posts-vk-held-media';
  const ref={publicationId:vkPublication,userId:ids.agent,postId,targetId:vkTarget,accountId:vkAccount,attempt:1};
  const vkDue=new Date(Date.now()-60_000); // VK fresh claim due; MAX schedule remains future.
  try{
    await db.transaction(async tx=>{
      await tx.insert(socialAccounts).values({id:vkAccount,userId:ids.agent,provider:'VK',displayName:'Synthetic VK',
        providerAccountId:'-123',enabled:true,connectionStatus:'CONNECTED',bindingRevision:7,connectionGeneration:4});
      await tx.insert(postTargets).values({id:vkTarget,postId,socialAccountId:vkAccount,active:true,scheduledAt:vkDue});
      await tx.insert(mediaAssets).values({id:vkMedia,userId:ids.agent,storageKey:'synthetic-held-video-key',originalName:'fixture.mp4',
        mimeType:'video/mp4',byteSize:9_000_000,checksum:'a'.repeat(64),width:360,height:640,durationMs:1000});
      await tx.insert(postMedia).values({postId,mediaId:vkMedia,position:0});
      await tx.insert(publications).values({id:vkPublication,userId:ids.agent,postId,postTargetId:vkTarget,provider:'VK',
        status:'SCHEDULED',scheduledAt:vkDue,attemptCount:0,socialBindingRevision:7,
        socialBindingDestinationId:'-123',idempotencyKey:'publication:'+vkPublication});
      const staged=await insertFixtureStage(tx,ref);
      assert.equal(staged.kind,'STAGED');
    });
    // Synthetic stale visible status only; a real stage writer/transport is
    // deliberately not installed. Existing revision/content gates now allow
    // MAX (one small MP4); retained VK evidence must still fence the Post.
    await db.update(publications).set({status:'FAILED',providerErrorCode:null}).where(eq(publications.id,vkPublication));
    const revision=await currentRevision();
    await ensurePublicationJob(publicationId,new Date(originalTime));
    const q=getPublicationQueue(),beforeJob=await q.getJob(publicationId);assert.ok(beforeJob);
    const snapshot=async()=>({
      post:await db.select().from(posts).where(eq(posts.id,postId)),
      targets:await db.select().from(postTargets).where(eq(postTargets.postId,postId)).orderBy(asc(postTargets.id)),
      publications:await db.select().from(publications).where(eq(publications.postId,postId)).orderBy(asc(publications.id)),
      stage:await db.select().from(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,vkPublication)),
      accounts:await db.select().from(socialAccounts).where(eq(socialAccounts.userId,ids.agent)).orderBy(asc(socialAccounts.id)),
      media:await db.select().from(mediaAssets).where(eq(mediaAssets.id,vkMedia)),
      attachment:await db.select().from(postMedia).where(eq(postMedia.postId,postId)),
    });
    const before=await snapshot(),auditBefore=new Set((await rescheduleAuditRows()).map(row=>row.operationId));
    assert.equal(before.stage.length,1);
    const blocked=await transfer(revision);
    assert.equal(blocked.status,409);
    assert.equal((await blocked.json()).code,'POST_EDIT_BLOCKED');
    assert.deepEqual(await snapshot(),before);
    assert.deepEqual(await newRescheduleAuditRows(auditBefore),[]);
    const still=await q.getJob(publicationId);assert.ok(still);
    assert.equal(still.timestamp,beforeJob.timestamp);assert.equal(still.opts.delay,beforeJob.opts.delay);
    assert.equal(await q.getJob(vkPublication),undefined);
    // An identical date has no schedule/publication or queue effect; preserve
    // the existing honest NO_CHANGE audit, not a fictional success.
    assert.equal((await transfer(revision,originalTime)).status,200);
    assert.deepEqual(await snapshot(),before);
    const sameAudit=await newRescheduleAuditRows(auditBefore);assert.deepEqual(sameAudit.map(row=>row.outcome),['NO_CHANGE']);
    const sameJob=await q.getJob(publicationId);assert.ok(sameJob);
    assert.equal(sameJob.timestamp,beforeJob.timestamp);assert.equal(sameJob.opts.delay,beforeJob.opts.delay);
    assert.equal(await q.getJob(vkPublication),undefined);
    assert.equal(external,0);
  }finally{
    // Exact synthetic stage cleanup only, before existing fixture teardown.
    await db.delete(vkVideoMutationIntents).where(eq(vkVideoMutationIntents.publicationId,vkPublication));
    await db.delete(vkVideoPublicationStages).where(eq(vkVideoPublicationStages.publicationId,vkPublication));
  }
});
test('native same-date ADMIN reschedule records NO_CHANGE without modifying schedule or creating a job',async()=>{
  const auditBefore=new Set((await rescheduleAuditRows()).map(row=>row.operationId));
  const before=await db.select().from(publications).where(eq(publications.id,publicationId));
  const beforeTarget=await db.select().from(postTargets).where(eq(postTargets.id,targetId));
  assert.equal((await transfer(await currentRevision(),originalTime)).status,200);
  const audit=await newRescheduleAuditRows(auditBefore);assert.equal(audit.length,1);assert.equal(audit[0].outcome,'NO_CHANGE');
  assert.deepEqual(await db.select().from(publications).where(eq(publications.id,publicationId)),before);
  assert.deepEqual(await db.select().from(postTargets).where(eq(postTargets.id,targetId)),beforeTarget);
  assert.equal(await getPublicationQueue().getJob(publicationId),undefined);
});

test('native stale revision is rejected after waiting on the owner lock; no late overwrite', async () => {
  const auditBefore=new Set((await rescheduleAuditRows()).map(row=>row.operationId));
  const revision=await currentRevision(),client=await getPool().connect();
  const {rows:[{pid}]}=await client.query<{pid:number}>('select pg_backend_pid() as pid');
  let pending:Promise<Response>|undefined, committed=false;
  try {
    await client.query('BEGIN');
    await client.query('select id from users where id=$1 for update',[ids.agent]);
    pending=transfer(revision);void pending.catch(()=>{});
    let blocked=false;const deadline=Date.now()+5000;
    while(Date.now()<deadline){
      const waiting=await getPool().query('select 1 from pg_stat_activity where $1=ANY(pg_blocking_pids(pid)) limit 1',[pid]);
      if(waiting.rowCount){blocked=true;break;}await new Promise(resolve=>setTimeout(resolve,10));
    }
    assert.ok(blocked,'ADMIN update must wait at the owned lifecycle lock');
    const changed='2030-01-06T07:00:00.000Z';
    await client.query('update post_targets set scheduled_at=$1, updated_at=clock_timestamp() where id=$2',[changed,targetId]);
    await client.query('update publications set scheduled_at=$1, updated_at=clock_timestamp() where id=$2',[changed,publicationId]);
    await client.query('COMMIT');committed=true;
    const rejected=await pending;assert.equal(rejected.status,409);
    assert.equal((await db.select().from(postTargets).where(eq(postTargets.id,targetId)))[0].scheduledAt?.toISOString(),changed);
    assert.equal((await db.select().from(publications).where(eq(publications.id,publicationId)))[0].scheduledAt?.toISOString(),changed);
    assert.equal((await db.select().from(publications).where(eq(publications.postId,postId))).length,1);
    assert.equal(await getPublicationQueue().getJob(publicationId),undefined);
    assert.equal((await newRescheduleAuditRows(auditBefore)).length,0);
  } finally { if(!committed)await client.query('ROLLBACK'); client.release(); await pending?.catch(()=>{}); }
});

test('ADMIN rejects past/now, absent revision, duplicate/receipt/open-missing state without creating work',async()=>{
  const revision=await currentRevision();
  const before=await db.select().from(publications).where(eq(publications.postId,postId));
  assert.equal((await transfer(revision,'2000-01-01T00:00:00.000Z')).status,409);
  assert.equal((await transfer(revision,new Date().toISOString())).status,409);
  assert.equal((await transfer(undefined)).status,422);
  assert.deepEqual(await db.select().from(publications).where(eq(publications.postId,postId)),before);
  await db.update(publications).set({providerRemoteId:'synthetic-receipt'}).where(eq(publications.id,publicationId));
  assert.equal((await transfer(revision)).status,409);
  await db.update(publications).set({providerRemoteId:null}).where(eq(publications.id,publicationId));
  await db.insert(publications).values({id:'admin-posts-duplicate',userId:ids.agent,postId,postTargetId:targetId,provider:'MAX',status:'SCHEDULED',scheduledAt:new Date(originalTime),
    socialBindingRevision:1,socialBindingDestinationId:'agent-max',idempotencyKey:'publication:admin-posts-duplicate'});
  assert.equal((await transfer(revision)).status,409);
  await db.delete(publications).where(eq(publications.postId,postId));
  assert.equal((await transfer(revision)).status,409);
  assert.deepEqual(await db.select().from(publications).where(eq(publications.postId,postId)),[]);
  assert.equal((await db.select().from(postTargets).where(eq(postTargets.id,targetId)))[0].scheduledAt?.toISOString(),originalTime);
});

test('ADMIN cannot shorten selected QUEUED Retry-After after a delivery attempt',async t=>{
  let external=0;t.mock.method(globalThis,'fetch',async()=>{external++;throw new Error('unexpected provider IO');});
  const clean=await currentRevision();
  const auditBefore=new Set((await rescheduleAuditRows()).map(row=>row.operationId));
  const retryAt=new Date('2030-01-04T07:00:00.000Z');
  await db.update(publications).set({status:'QUEUED',attemptCount:5,lastAttemptAt:new Date('2029-01-02T00:00:00Z'),nextRetryAt:retryAt,
    normalizedErrorType:'TEMPORARY',providerErrorCode:'RATE_LIMIT',providerErrorMessage:'Synthetic Retry-After'}).where(eq(publications.id,publicationId));
  await ensurePublicationJob(publicationId,retryAt);
  const before=await db.select().from(publications).where(eq(publications.postId,postId));
  const targetBefore=await db.select().from(postTargets).where(eq(postTargets.id,targetId));
  const jobBefore=await getPublicationQueue().getJob(publicationId);assert.ok(jobBefore);
  const {GET}=await import('../app/api/admin/users/[id]/posts/route.ts');
  const response=await GET(request(adminPath,adminToken),context);assert.equal(response.status,200);
  const body=await response.json();
  const offered=body.posts.find((post:{id:string})=>post.id===postId)?.targets.find((target:{provider:string})=>target.provider==='max')?.rescheduleRevision;
  assert.equal((await transfer(offered??clean,nextTime)).status,409);
  assert.equal(offered,undefined);
  assert.deepEqual(await db.select().from(publications).where(eq(publications.postId,postId)),before);
  assert.deepEqual(await db.select().from(postTargets).where(eq(postTargets.id,targetId)),targetBefore);
  const jobAfter=await getPublicationQueue().getJob(publicationId);assert.ok(jobAfter);
  assert.equal(jobAfter.timestamp,jobBefore.timestamp);assert.equal(jobAfter.opts.delay,jobBefore.opts.delay);
  assert.equal(jobAfter.timestamp+Number(jobAfter.opts.delay??0),retryAt.getTime());
  assert.equal((await newRescheduleAuditRows(auditBefore)).length,0);
  assert.equal(external,0);
});
test('ADMIN rejects published posts and cannot turn a private draft into scheduled work',async()=>{
  const revision=await currentRevision();
  await db.update(publications).set({status:'PUBLISHED',publishedAt:new Date(),providerRemoteId:'synthetic-receipt'}).where(eq(publications.id,publicationId));
  assert.equal((await transfer(revision)).status,409);
  await db.delete(publications).where(eq(publications.id,publicationId));
  await db.update(posts).set({status:'DRAFT'}).where(eq(posts.id,postId));
  assert.equal((await transfer(revision)).status,404);
  assert.equal((await db.select().from(postTargets).where(eq(postTargets.id,targetId)))[0].scheduledAt?.toISOString(),originalTime);
});

test('missing USER provider proof still denies ADMIN rescheduling atomically', async () => {
  const revision=await currentRevision();
  const before=await db.select().from(publications).where(eq(publications.postId,postId));
  await db.delete(socialBindings).where(eq(socialBindings.userId,ids.agent));
  assert.equal((await transfer(revision)).status,403);
  assert.deepEqual(await db.select().from(publications).where(eq(publications.postId,postId)),before);
  assert.equal((await db.select().from(postTargets).where(eq(postTargets.id,targetId)))[0].scheduledAt?.toISOString(),originalTime);
});

test('USER cannot use the admin schedule endpoint for another user', async () => {
  const { GET } = await import('../app/api/admin/users/[id]/posts/route.ts');
  const token = await createOwnerSession(ids.agent);
  const response = await GET(request(`/api/admin/users/${ids.other}/posts`, token), { params: Promise.resolve({ id: ids.other }) });
  assert.equal(response.status, 403);
});
