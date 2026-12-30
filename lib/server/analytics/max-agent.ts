import {createHash} from 'node:crypto';
import {and,desc,eq,gte,lte,ne,sql} from 'drizzle-orm';
import {getDb} from '../../../db/index.ts';
import {accountEmailVerifications,postTargets,posts,publications,publicationMetrics,socialAccounts,socialBindings,users} from '../../../db/schema.ts';
import {getOwnerEmail} from '../env.ts';
import {ForbiddenError} from '../auth/access.ts';
import {requestCookie} from '../auth/owner.ts';
import {SESSION_COOKIE_NAME,sessionTokenHash} from '../auth/session.ts';
import {readM2Features} from '../auth/account-config.ts';
import {createMaxConnector} from '../connectors/max.ts';
import {socialConnectionConfig} from '../social-connections/config.ts';
import {assertDestinationAvailable,lockConnectionActor,lockOwnedConnectionAccount,lockProviderDestinations,SocialConnectionError,type ConnectionTransaction} from '../social-connections/state.ts';
import {createPublicationProducerConnection} from '../scheduler/redis.ts';
import {publicationWindow} from '../../analytics.ts';
import type {AnalyticsCollectionStatus,AnalyticsQuery,RefreshSummary} from '../../contracts/analytics.ts';
import {collectionDeadline} from './body.ts';
import {createMaxAnalyticsReader} from './max.ts';
import {collectMaxAgentPage} from './max-agent-page.ts';
import {createMaxAgentReadFence,maxAgentAnalyticsEnabled,pinMaxAgentBinding,pinMaxAgentPublication,sameMaxAgentBinding,sameMaxAgentPublication,type MaxAgentBinding,type MaxAgentPublication} from './max-agent-guard.ts';
import {saveCollectionResultInTransaction} from './repository.ts';

type Identity={id:string;email:string};
type RequestScope={identity:Identity;tokenHash:string;accountId:string};
// Protect the shared 10-connection pool without a long-lived DB lease. Redis
// owns the separate per-user request reservation across web processes. Never
// acquire a second connection while holding a page-long DB advisory lease.
let activeAgentPages=0;
const empty=():RefreshSummary=>({checked:0,observed:0,unavailable:0,skipped:0,busy:false,nextPage:null});
async function requestScope(identity:Identity,request:Request):Promise<RequestScope|null>{
 if(!maxAgentAnalyticsEnabled()||identity.email===getOwnerEmail()||readM2Features().kind!=='ENFORCED')return null;
 const raw=requestCookie(request,SESSION_COOKIE_NAME);if(!raw||raw.length>4096)return null;
 const [account]=await getDb().select({id:socialAccounts.id}).from(socialAccounts).where(and(eq(socialAccounts.userId,identity.id),eq(socialAccounts.provider,'MAX'))).limit(1);
 return account?{identity,tokenHash:sessionTokenHash(raw),accountId:account.id}:null;
}
async function shortTransaction<T>(fn:(tx:ConnectionTransaction)=>Promise<T>):Promise<T>{
 return getDb().transaction(async tx=>{
  await tx.execute(sql`SET LOCAL lock_timeout = '1500ms'`);await tx.execute(sql`SET LOCAL statement_timeout = '5000ms'`);
  return fn(tx);
 });
}
// All three lifecycle locks are shared with normal connection setup, pause,
// release and logout; additionally share the existing provider destination lock.
async function currentBinding(tx:ConnectionTransaction,scope:RequestScope){
 if(!maxAgentAnalyticsEnabled()||readM2Features().kind!=='ENFORCED')return null;
 try{
  const actor=await lockConnectionActor(tx,scope.tokenHash,Date.now);
  if(actor.userId!==scope.identity.id)return null;
  const account=await lockOwnedConnectionAccount(tx,actor,scope.accountId,Date.now);
  if(account.provider!=='MAX')return null;
  const [user]=await tx.select().from(users).where(eq(users.id,actor.userId));
  const [binding]=await tx.select().from(socialBindings).where(eq(socialBindings.accountId,account.id));
  const [verified]=await tx.select({id:accountEmailVerifications.userId}).from(accountEmailVerifications).where(eq(accountEmailVerifications.userId,actor.userId)).limit(1);
  const config=socialConnectionConfig('MAX');
  if(!user)return null;
  const proof=pinMaxAgentBinding({identity:scope.identity,ownerEmail:getOwnerEmail(),actor,user,account,binding,configRevision:config.revision,now:Date.now(),emailVerified:!!verified});
  if(!proof)return null;
  await lockProviderDestinations(tx,'MAX');
  await assertDestinationAvailable(tx,account.id,'MAX',proof.destinationId);
  // Recheck local process config/time after waiting for the common lock.
  if(!maxAgentAnalyticsEnabled()||socialConnectionConfig('MAX').revision!==proof.configRevision||!pinMaxAgentBinding({identity:scope.identity,ownerEmail:getOwnerEmail(),actor,user,account,binding,configRevision:config.revision,now:Date.now(),emailVerified:!!verified}))return null;
  return {proof,token:config.token};
 }catch(error){if(error instanceof SocialConnectionError)return null;throw error;}
}
const rowsFor=(tx:ConnectionTransaction)=>tx.select({publication:publications,post:{id:posts.id,userId:posts.userId,updatedAt:posts.updatedAt},target:{id:postTargets.id,postId:postTargets.postId,socialAccountId:postTargets.socialAccountId,updatedAt:postTargets.updatedAt},nextAttemptAt:publicationMetrics.nextAttemptAt}).from(publications).innerJoin(posts,eq(posts.id,publications.postId)).innerJoin(postTargets,eq(postTargets.id,publications.postTargetId)).leftJoin(publicationMetrics,eq(publicationMetrics.publicationId,publications.id));
const ownedWhere=(b:MaxAgentBinding)=>and(eq(publications.userId,b.userId),eq(posts.userId,b.userId),eq(postTargets.postId,publications.postId),eq(postTargets.socialAccountId,b.accountId),eq(publications.provider,'MAX'),eq(publications.status,'PUBLISHED'));
async function currentPublication(tx:ConnectionTransaction,b:MaxAgentBinding,p:MaxAgentPublication){
 const [row]=await rowsFor(tx).where(and(ownedWhere(b),eq(publications.id,p.publicationId))).limit(1).for('update',{of:publications});
 const pin=row?pinMaxAgentPublication(b,row,Date.now()):null;
 if(!pin||!sameMaxAgentPublication(p,pin))return false;
 // A duplicated foreign receipt (even for an older/disconnected destination)
 // is not proof of this user's own delivery. No foreign data leaves the DB.
 const [foreign]=await tx.select({id:publications.id}).from(publications).where(and(eq(publications.provider,'MAX'),eq(publications.status,'PUBLISHED'),eq(publications.providerRemoteId,p.remoteId),ne(publications.userId,b.userId))).limit(1);
 return !foreign;
}
// This Redis key is a rate reservation only, never a queue/job or provider
// credential. Retain even on failed proof, across processes, for sixty seconds.
async function reserveAgentRead(userId:string){
 const key='lentaro:analytics:max-agent:'+createHash('sha256').update(userId).digest('hex');
 const connection=createPublicationProducerConnection();
 try{await connection.connect();return await connection.set(key,'1','EX',60,'NX')==='OK';}finally{connection.disconnect();}
}
export async function maxAgentCollectionStatus(identity:Identity,request:Request):Promise<AnalyticsCollectionStatus>{
 if(!maxAgentAnalyticsEnabled())return 'OWNER_ONLY';
 if(readM2Features().kind!=='ENFORCED')return 'NOT_CONFIGURED';
 try{socialConnectionConfig('MAX');}catch{return 'NOT_CONFIGURED';}
 const scope=await requestScope(identity,request);
 return scope&&await shortTransaction(tx=>currentBinding(tx,scope))?'AGENT_CAN_REQUEST':'AGENT_BINDING_REQUIRED';
}
export async function refreshMaxAgentAnalytics(identity:Identity,request:Request,query:AnalyticsQuery):Promise<RefreshSummary>{
 if(query.provider!=='max'||!maxAgentAnalyticsEnabled())throw new ForbiddenError();
 const scope=await requestScope(identity,request);if(!scope)throw new ForbiddenError();
 if(activeAgentPages>=2)return {...empty(),busy:true,agentError:'RATE_LIMITED',retryAfterSeconds:60};
 activeAgentPages++;
 const deadline=collectionDeadline(25000,request.signal);let controlAt:number|null=null;
 const fresh=()=>!deadline.signal.aborted&&controlAt!==null&&performance.now()>=controlAt&&performance.now()-controlAt<=30000;
 try{
  const now=new Date();const window=publicationWindow(query.period,now);
  const page=await shortTransaction(async tx=>{
   const context=await currentBinding(tx,scope);if(!context)return null;
   const b=context.proof,rows=await rowsFor(tx).where(and(ownedWhere(b),gte(publications.publishedAt,window.from),lte(publications.publishedAt,window.through))).orderBy(desc(publications.publishedAt),publications.id).limit(21).offset(query.page*20);
   return {context,rows:rows.slice(0,20).map(row=>({publication:pinMaxAgentPublication(b,row,now.getTime()),nextAttemptAt:row.nextAttemptAt})),nextPage:rows.length>20?query.page+1:null};
  });
  if(!page)throw new ForbiddenError();
  const {proof:b,token}=page.context;
  // Each underlying HTTP GET (including the reader's second GET) starts only
  // under the exact current binding, session and, for metrics, receipt lock.
  const admit=(p:MaxAgentPublication|null)=>(start:()=>Promise<Response>)=>shortTransaction(async tx=>{
   const current=await currentBinding(tx,scope);
   if(!current||!sameMaxAgentBinding(b,current.proof)||!fresh()||p&&!await currentPublication(tx,b,p)||!fresh())return null;
   const outcome=start().then(value=>({ok:true as const,value}),error=>({ok:false as const,error}));return {outcome};
  });
  const chat='/chats/'+b.destinationId;
  return await collectMaxAgentPage({now:now.getTime(),rows:page.rows,nextPage:page.nextPage,signal:deadline.signal,reserve:()=>reserveAgentRead(b.userId),control:async()=>{
   controlAt=performance.now();
   const fetcher=createMaxAgentReadFence({paths:new Set(['/me',chat,chat+'/members/me',chat+'/members?user_ids='+b.humanId]),token,signal:deadline.signal,admit:admit(null)});
   const verified=await createMaxConnector({token,fetcher,timeoutMs:5000}).validateControl(b.destinationId,b.humanId);
   return fresh()&&verified.ok&&verified.destinationId===b.destinationId&&verified.humanId===b.humanId&&verified.botId===b.botId;
  },read:async p=>{
   const fetcher=createMaxAgentReadFence({paths:new Set([chat,'/messages/'+p.remoteId]),token,signal:deadline.signal,admit:admit(p)});
   return createMaxAnalyticsReader({token,fetcher,timeoutMs:5000}).read({destinationId:b.destinationId,remoteId:p.remoteId},deadline.signal);
  },save:async(p,result)=>{
   // Revalidate after provider IO and commit only within this transaction.
   const observedAt=new Date();
   return shortTransaction(async tx=>{
    const current=await currentBinding(tx,scope);
    if(!current||!sameMaxAgentBinding(b,current.proof)||!fresh()||!await currentPublication(tx,b,p)||!fresh())return false;
    const saved=await saveCollectionResultInTransaction(tx,{userId:b.userId,publicationId:p.publicationId,accountId:b.accountId,destinationId:b.destinationId,remoteMessageId:p.remoteId,metric:'views',...result},observedAt);
    if(!fresh())throw new Error('MAX_AGENT_COLLECTION_DEADLINE'); // rollback any late write
    return saved;
   });
  }});
 }finally{deadline.dispose();activeAgentPages--;}
}
