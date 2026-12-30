import {numericDestination,validMaxMessageId} from '../../analytics.ts';
import {hasManualAccess} from '../../manual-access.ts';
import {abortable,readBoundedText} from './body.ts';

// NEVER a client-selected identity or provider permission. This OFF-by-default
// flag admits a request to the separate, verified MAX-only observation path.
export function maxAgentAnalyticsEnabled(env:Record<string,string|undefined>=process.env){return env.LENTARO_MAX_AGENT_ANALYTICS_ENABLED==='true';}
const epoch=(n:number)=>Number.isSafeInteger(n)&&n>=0;
const positiveId=(v:string)=>/^[1-9]\d{0,15}$/.test(v)&&Number.isSafeInteger(Number(v));
const time=(d:Date|null)=>d instanceof Date&&Number.isFinite(d.getTime())?d.getTime():null;
export type MaxAgentBinding={userId:string;sessionId:string;sessionVersion:number;accountId:string;generation:number;revision:number;destinationId:string;humanId:string;botId:string;configRevision:string};
type BindingInput={
 identity:{id:string;email:string};ownerEmail:string;now:number;emailVerified:boolean;
 actor:{userId:string;sessionId:string;sessionVersion:number;sessionExpiresAt:number};
 user:{id:string;email:string;role:string;authInitialized:boolean;accessState:string;sessionVersion:number;accessExpiresAt:Date|null};
 account:{id:string;userId:string;provider:string;providerAccountId:string|null;enabled:boolean;connectionStatus:string;connectionGeneration:number;bindingRevision:number};
 binding:{accountId:string;userId:string;provider:string;destinationId:string;humanId:string;botId:string;configRevision:string;sessionVersion:number;revision:number}|undefined;
 configRevision:string;
};
export function pinMaxAgentBinding({identity,ownerEmail,now,emailVerified,actor,user,account,binding,configRevision}:BindingInput):MaxAgentBinding|null {
 if(!Number.isFinite(now)||!identity.id||!actor.sessionId||identity.email===ownerEmail||identity.id!==user.id||identity.email!==user.email||actor.userId!==user.id||!user.authInitialized||user.role!=='USER'||user.accessState!=='ACTIVE'||!emailVerified||!hasManualAccess(user,new Date(now))||!epoch(user.sessionVersion)||actor.sessionVersion!==user.sessionVersion||!Number.isFinite(actor.sessionExpiresAt)||actor.sessionExpiresAt<=now)return null;
 if(!binding||!account.id||account.userId!==user.id||account.provider!=='MAX'||!account.enabled||account.connectionStatus!=='CONNECTED'||!epoch(account.connectionGeneration)||!epoch(account.bindingRevision)||account.bindingRevision<1||!account.providerAccountId||!numericDestination(account.providerAccountId))return null;
 if(binding.accountId!==account.id||binding.userId!==user.id||binding.provider!=='MAX'||binding.destinationId!==account.providerAccountId||binding.revision!==account.bindingRevision||binding.sessionVersion!==user.sessionVersion||!/^[a-f0-9]{64}$/.test(configRevision)||binding.configRevision!==configRevision||!positiveId(binding.humanId)||!positiveId(binding.botId)||binding.humanId===binding.botId)return null;
 return {userId:user.id,sessionId:actor.sessionId,sessionVersion:actor.sessionVersion,accountId:account.id,generation:account.connectionGeneration,revision:binding.revision,destinationId:binding.destinationId,humanId:binding.humanId,botId:binding.botId,configRevision};
}
export function sameMaxAgentBinding(a:MaxAgentBinding,b:MaxAgentBinding):boolean{return a.userId===b.userId&&a.sessionId===b.sessionId&&a.sessionVersion===b.sessionVersion&&a.accountId===b.accountId&&a.generation===b.generation&&a.revision===b.revision&&a.destinationId===b.destinationId&&a.humanId===b.humanId&&a.botId===b.botId&&a.configRevision===b.configRevision;}
export type MaxAgentPublication={publicationId:string;postId:string;targetId:string;remoteId:string;publishedAt:number;publicationUpdatedAt:number;postUpdatedAt:number;targetUpdatedAt:number;idempotencyKey:string;attemptCount:number};
type PublicationInput={publication:{id:string;userId:string;postId:string;postTargetId:string;provider:string;status:string;publishedAt:Date|null;updatedAt:Date;providerRemoteId:string|null;analyticsDestinationId:string|null;socialBindingRevision:number|null;socialBindingDestinationId:string|null;attemptCount:number;idempotencyKey:string};post:{id:string;userId:string;updatedAt:Date};target:{id:string;postId:string;socialAccountId:string;updatedAt:Date}};
export function pinMaxAgentPublication(binding:MaxAgentBinding,{publication:p,post,target}:PublicationInput,now:number):MaxAgentPublication|null {
 const publishedAt=time(p.publishedAt),publicationUpdatedAt=time(p.updatedAt),postUpdatedAt=time(post.updatedAt),targetUpdatedAt=time(target.updatedAt);
 if(p.userId!==binding.userId||post.userId!==binding.userId||p.postId!==post.id||p.postTargetId!==target.id||target.postId!==post.id||target.socialAccountId!==binding.accountId||p.provider!=='MAX'||p.status!=='PUBLISHED'||!p.id||!post.id||!target.id||!p.idempotencyKey||!epoch(p.attemptCount)||p.attemptCount<1||publishedAt===null||!Number.isFinite(now)||publishedAt>now||publicationUpdatedAt===null||postUpdatedAt===null||targetUpdatedAt===null)return null;
 if(!p.providerRemoteId||!validMaxMessageId(p.providerRemoteId)||p.analyticsDestinationId!==binding.destinationId||p.socialBindingRevision!==binding.revision||p.socialBindingDestinationId!==binding.destinationId)return null;
 return {publicationId:p.id,postId:post.id,targetId:target.id,remoteId:p.providerRemoteId,publishedAt,publicationUpdatedAt,postUpdatedAt,targetUpdatedAt,idempotencyKey:p.idempotencyKey,attemptCount:p.attemptCount};
}
export function sameMaxAgentPublication(a:MaxAgentPublication,b:MaxAgentPublication):boolean{return a.publicationId===b.publicationId&&a.postId===b.postId&&a.targetId===b.targetId&&a.remoteId===b.remoteId&&a.publishedAt===b.publishedAt&&a.publicationUpdatedAt===b.publicationUpdatedAt&&a.postUpdatedAt===b.postUpdatedAt&&a.targetUpdatedAt===b.targetUpdatedAt&&a.idempotencyKey===b.idempotencyKey&&a.attemptCount===b.attemptCount;}

type StartedRead={outcome:Promise<{ok:true;value:Response}|{ok:false;error:unknown}>};
// Every admitted fetch is one exact provider GET; the caller revalidates the
// local binding (and for metrics, the persisted publication) while starting it.
// A handled promise is returned outside the transaction so no network await
// holds user/provider/database locks. No foreign redirects or arbitrary URL.
export function createMaxAgentReadFence(options:{paths:ReadonlySet<string>;token:string;signal:AbortSignal;admit:(start:()=>Promise<Response>)=>Promise<StartedRead|null>;fetcher?:typeof fetch;bodyLimit?:number}):typeof fetch {
 const origin='https://platform-api2.max.ru',fetcher=options.fetcher??fetch,used=new Set<string>();
 return async (input,init)=>{
  const fail=()=>new Error('MAX_AGENT_READ_UNAVAILABLE');
  if(options.signal.aborted||typeof input!=='string'&&!(input instanceof URL)||init?.method!=='GET'||init.redirect!=='error'||init.body!=null||!options.token||/[\r\n]/.test(options.token))throw fail();
  const raw=String(input),url=new URL(raw),path=url.pathname+url.search;
  if(url.origin!==origin||url.username||url.password||url.hash||raw!==origin+path||!options.paths.has(path))throw fail();
  const signal=init.signal?AbortSignal.any([options.signal,init.signal]):options.signal;
  if(signal.aborted||used.has(path))throw fail();
  used.add(path); // one attempt per admitted exact control/metric path, even on failure
  const started=await options.admit(()=>{
   if(signal.aborted)return Promise.reject(fail());
   return fetcher(raw,{method:'GET',redirect:'error',headers:{authorization:options.token},signal});
  });
  if(!started)throw fail();
  const result=await abortable(started.outcome,signal);
  if(!result.ok)throw fail();
  const response=result.value;
  if(signal.aborted||response.url!==raw){await response.body?.cancel().catch(()=>{});throw fail();}
  // Reconstruct only a bounded body, avoiding existing validateControl.json()
  // consuming an unbounded response. No remote headers or URLs leave this fence.
  const body=response.body?await abortable(readBoundedText(response.body,Math.min(options.bodyLimit??1048576,1048576)),signal):null;
  if(signal.aborted)throw fail();
  return new Response(body,{status:response.status,headers:{'content-type':'application/json'}});
 };
}
