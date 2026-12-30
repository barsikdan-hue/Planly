/** Root-local acceptance pilot only. NOT a public route and never a mail transport. */
import { createHash } from 'node:crypto';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { closeDb, getDb } from '../../../db/index.ts';
import { accountActionTokens, accountEmailVerifications, accountMailOutbox, users } from '../../../db/schema.ts';
import { readAccountMailConfig } from './account-config.ts';
import { createAccountHandler } from './account-http.ts';
import { acceptSyntheticLegalDocuments } from './legal.ts';
import { extractSyntheticVerifyToken, readAcceptSyntheticScope } from './accept-synthetic-enrollment.ts';
import { openAccountMail } from './mail-envelope.ts';

const digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const name='--one-accept-synthetic-verify';
function need(condition: unknown): asserts condition {
  if (!condition) throw new Error('ACCEPT_SYNTHETIC_VERIFY_HOLD');
}

// Shared exact local capture core. The only application entrypoint below is
// the root-local CLI; no HTTP route exposes it. Native disposable tests call
// the same core with a pinned fixture connection, never a live database.
export async function captureSyntheticVerification() {
  const scope=readAcceptSyntheticScope(), docs=acceptSyntheticLegalDocuments();
  need(scope && docs);
  const cfg=readAccountMailConfig();
  need(cfg.origin==='https://accept.lentaro.ru');
  const db=getDb(), now=new Date();
  const matches=await db.select({id:users.id,email:users.email,role:users.role,access:users.accessState,
    initialized:users.authInitialized,legal:users.legalReceipt,createdAt:users.createdAt}).from(users).where(eq(users.email,scope.email)).limit(2);
  need(matches.length===1);
  const user=matches[0], receipt=user.legal;
  need(user.role==='USER' && user.access==='ACTIVE' && user.initialized && receipt &&
    user.createdAt.getTime()>=Date.parse(scope.issuedAt) && user.createdAt.getTime()<Date.parse(scope.expiresAt) &&
    Date.parse(receipt.at)>=Date.parse(scope.issuedAt) && Date.parse(receipt.at)<Date.parse(scope.expiresAt) &&
    receipt.basis==='TEST_CONTRACT' && receipt.source===(scope.method==='REGISTER'?'registration':'invitation') &&
    receipt.terms.version===docs.terms.version && receipt.terms.hash===docs.terms.hash && receipt.terms.accepted===true &&
    receipt.policy.version===docs.policy.version && receipt.policy.hash===docs.policy.hash && receipt.policy.read===true &&
    'pdConsent' in receipt && 'marketingConsent' in receipt &&
    receipt.pdConsent.version===docs.pdConsent.version && receipt.pdConsent.hash===docs.pdConsent.hash &&
    receipt.pdConsent.accepted===false && receipt.pdConsent.scope==='TEST_NON_OPERATIVE' &&
    receipt.marketingConsent.version===docs.marketingConsent.version && receipt.marketingConsent.hash===docs.marketingConsent.hash &&
    receipt.marketingConsent.accepted===false && receipt.marketingConsent.scope==='TEST_NON_OPERATIVE');
  need((await db.select({id:accountEmailVerifications.userId}).from(accountEmailVerifications)
    .where(eq(accountEmailVerifications.userId,user.id)).limit(1)).length===0);
  const candidates=await db.select().from(accountActionTokens).where(and(eq(accountActionTokens.userId,user.id),
    eq(accountActionTokens.purpose,'VERIFY_EMAIL'),isNull(accountActionTokens.consumedAt),gt(accountActionTokens.expiresAt,now))).limit(2);
  need(candidates.length===1);
  const tokenRow=candidates[0];
  need(tokenRow.createdAt.getTime()>=Date.parse(scope.issuedAt) && tokenRow.createdAt.getTime()<Date.parse(scope.expiresAt));
  const mails=await db.select().from(accountMailOutbox).where(and(eq(accountMailOutbox.userId,user.id),
    eq(accountMailOutbox.tokenId,tokenRow.id),eq(accountMailOutbox.purpose,'VERIFY_EMAIL'),
    eq(accountMailOutbox.status,'PENDING'),gt(accountMailOutbox.expiresAt,now))).limit(2);
  need(mails.length===1);
  const mail=mails[0];
  need(mail.envelope && mail.keyVersion===cfg.keyVersion && mail.attempts===0 && mail.leaseUntil===null &&
    mail.createdAt.getTime()>=Date.parse(scope.issuedAt) && mail.createdAt.getTime()<Date.parse(scope.expiresAt) &&
    mail.recipientHash===digest(user.email) && mail.expiresAt.getTime()===tokenRow.expiresAt.getTime());
  const opened=openAccountMail(mail.envelope,{userId:user.id,tokenId:tokenRow.id,purpose:'VERIFY_EMAIL',
    recipientHash:mail.recipientHash,expiresAt:mail.expiresAt.toISOString()},cfg.key);
  const rawToken=extractSyntheticVerifyToken(opened,{mailId:mail.id,email:scope.email,tokenHash:tokenRow.tokenHash});
  need(rawToken);
  // Recheck the exact finite scope and use the existing real verification
  // handler in-process. No fetch, SMTP, Postbox or worker. No token in output.
  const current=readAcceptSyntheticScope();
  need(current?.email===scope.email && current.method===scope.method && current.issuedAt===scope.issuedAt && current.expiresAt===scope.expiresAt &&
    current.ownerSha256===scope.ownerSha256 && current.ticketSha256===scope.ticketSha256);
  const request=new Request('https://accept.lentaro.ru/api/auth/verify-email',{
    method:'POST',headers:{origin:cfg.origin,'sec-fetch-site':'same-origin','content-type':'application/json',
      'x-forwarded-for':'accept-synthetic-local-'+digest(scope.email).slice(0,32)},body:JSON.stringify({token:rawToken}),
  });
  const result=await createAccountHandler('verify')(request);
  need(result.status===200 && (await result.json()).ok===true);
  const [verified]=await db.select({id:accountEmailVerifications.userId}).from(accountEmailVerifications).where(eq(accountEmailVerifications.userId,user.id));
  const [consumed]=await db.select({at:accountActionTokens.consumedAt}).from(accountActionTokens).where(eq(accountActionTokens.id,tokenRow.id));
  const [invalidated]=await db.select({status:accountMailOutbox.status,envelope:accountMailOutbox.envelope,attempts:accountMailOutbox.attempts,lease:accountMailOutbox.leaseUntil})
    .from(accountMailOutbox).where(eq(accountMailOutbox.id,mail.id));
  need(verified?.id===user.id && consumed?.at instanceof Date && invalidated?.status==='INVALIDATED' &&
    invalidated.envelope===null && invalidated.attempts===0 && invalidated.lease===null);
  return {status:'SYNTHETIC_VERIFY_COMPLETE',localCapture:true,standardVerificationHandler:true,
    tokenConsumed:true,oneVerifiedUser:true,outboxInvalidated:true,attempts:0,externalMailSent:false,providerCalled:false};
}

async function verifyOnce() {
  // No generic verifier endpoint, root-local exact canonical accept only.
  need(process.platform==='linux' && typeof process.getuid==='function' && process.getuid()===0 &&
    process.cwd()==='/app' && process.argv.length===3 && process.argv[2]===name && readAcceptSyntheticScope());
  const r=await getDb().execute(sql`SELECT current_database()='planly' AS ok`);
  need(r.rows.length===1 && r.rows[0].ok===true);
  return captureSyntheticVerification();
}
if (process.argv.includes(name)) {
  try { console.log(JSON.stringify(await verifyOnce())); }
  catch { console.log(JSON.stringify({status:'SYNTHETIC_VERIFY_HOLD',externalMailSent:false,providerCalled:false})); process.exitCode=2; }
  finally { try { await closeDb(); } catch { process.exitCode=2; } }
}
