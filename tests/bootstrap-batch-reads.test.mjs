// Exercise the actual bootstrap and list/read function bodies against a deterministic,
// side-effect-free query terminal. No database URL, Redis, network or app startup.
import test from 'node:test';
import {createHmac} from 'node:crypto';
import ts from 'typescript';
import {existsSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import vm from 'node:vm';
import assert from 'node:assert/strict';
import {hasTestCalendarMarker} from '../lib/test-calendar.ts';
import {isVkVideoConsentKey} from '../lib/server/vk-video/action-consent.ts';
import {currentCombinedVkContract} from '../lib/server/vk-video/action-admission.ts';
const root=resolve(import.meta.dirname,'..');
const cache=new Map();
function source(file){if(!cache.has(file)){const b=readFileSync(resolve(root,file),'utf8');cache.set(file,ts.createSourceFile(file,b,ts.ScriptTarget.Latest,true,ts.ScriptKind.TS));}return cache.get(file);}
function has(file,name){return source(file).statements.some(n=>((ts.isFunctionDeclaration(n)||ts.isClassDeclaration(n))&&n.name?.text===name)||(ts.isVariableStatement(n)&&n.declarationList.declarations.some(d=>d.name.getText(source(file))===name)));}
function one(file,name){const sf=source(file);const found=sf.statements.filter(n=>((ts.isFunctionDeclaration(n)||ts.isClassDeclaration(n))&&n.name?.text===name)||(ts.isVariableStatement(n)&&n.declarationList.declarations.some(d=>d.name.getText(sf)===name)));assert.equal(found.length,1,`${file}:${name}`);return found[0].getText(sf).replace(/^export\s+/,'');}
function expose(file,names,exp,env){return evaluate(names.filter(n=>has(file,n)).map(n=>one(file,n)).join('\n'),exp,env,file);}
function evaluate(src,exp,env,name){const code=ts.transpileModule(src,{compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.None},reportDiagnostics:true});assert(!code.diagnostics?.some(d=>d.category===ts.DiagnosticCategory.Error),name);const ctx=vm.createContext({Date,Intl,Response,Request,URL,JSON,console:{error(){throw Error('unexpected route error')}} ,...env});return new vm.Script(code.outputText+'\n;('+exp+')',{filename:name}).runInContext(ctx,{timeout:1000});}
const tables=['users','sessions','accountEmailVerifications','posts','postTargets','socialAccounts','postMedia','mediaAssets','publications','libraryItems','libraryItemMedia','socialBindings','socialConnectionIntents'];
const t={};for(const name of tables)t[name]=new Proxy({__table:name},{get(o,k){if(k==='__table')return name;if(k==='__subquery')return undefined;if(typeof k==='symbol')return o[k];return {field:true,table:name,column:k};}});
const eq=(a,b)=>({op:'eq',a,b}),gt=(a,b)=>({op:'gt',a,b}),and=(...xs)=>({op:'and',xs:xs.filter(x=>x!==undefined)}),or=(...xs)=>({op:'or',xs:xs.filter(x=>x!==undefined)}),inArray=(a,b)=>({op:'in',a,b}),asc=a=>({a,dir:1}),desc=a=>({a,dir:-1}),exists=q=>({op:'exists',q}),sql=()=>({op:'true'});
function v(x,row){if(x?.field)return row[x.table]?.[x.column];return x;}
function pred(p,row){if(!p)return true;switch(p.op){case'true':return true;case'eq':return v(p.a,row)===v(p.b,row);case'gt':return v(p.a,row)>v(p.b,row);case'and':return p.xs.every(x=>pred(x,row));case'or':return p.xs.some(x=>pred(x,row));case'in':return p.b.includes(v(p.a,row));case'exists':return p.q.rows(row).length>0;default:throw Error(`unknown predicate ${p.op}`);}}
function mockDb(data,owner){const events=[];let afterRead;
 class Q{constructor(kind,projection,base){this.kind=kind;this.projection=projection;this.base=base;this.j=[];this.order=[];this.max=Infinity;this.executed=false;}from(x){this.base=x;return this;}innerJoin(x,p){this.j.push([x,p,false]);return this;}leftJoin(x,p){this.j.push([x,p,true]);return this;}leftJoinLateral(x,p){this.j.push([x,p,true]);return this;}as(name){return new Proxy({__table:name,__subquery:this},{get(o,k){if(k in o)return o[k];return {field:true,table:name,column:k};}});}where(p){this.p=p;return this;}orderBy(...o){this.order=o;return this;}limit(n){this.max=n;return this;}values(x){this.val=x;return this;}onConflictDoNothing(){return this;}set(x){this.val=x;return this;}
  rows(outer={}){assert(this.base?.__table);const name=this.base.__table;let rr=data[name].map(x=>({...outer,[name]:x}));for(const [tab,p,left] of this.j){const n=tab.__table;rr=rr.flatMap(r=>{const matched=(tab.__subquery?tab.__subquery.rows(r):data[n]).map(x=>({...r,[n]:x})).filter(x=>pred(p,x));return matched.length?matched:left?[{...r,[n]:null}]:[];});}rr=rr.filter(x=>pred(this.p,x));if(this.order.length)rr.sort((x,y)=>{for(const {a,dir}of this.order){const q=v(a,x),z=v(a,y);if(q<z)return-dir;if(q>z)return dir;}return 0;});return rr.slice(0,this.max).map(r=>this.projection?Object.fromEntries(Object.entries(this.projection).map(([k,x])=>[k,x?.__table?r[x.__table]:v(x,r)])):r[name]);}
  then(resolve,reject){try{assert(!this.executed,'query executed twice');this.executed=true;let rows=[];if(this.kind==='SELECT')rows=this.rows();else if(this.kind==='INSERT'){assert.equal(this.base.__table,'socialAccounts');assert.equal(this.val.length,3);assert(this.val.every(x=>x.userId===owner));}else if(this.kind==='UPDATE'){assert.equal(this.base.__table,'users');assert.equal(this.rows().length,0,'legacy fixture update must match no owner');}else throw Error('unexpected write');events.push({kind:this.kind,table:this.base.__table,returned:rows.length});afterRead?.(events.at(-1),rows);return Promise.resolve(rows).then(resolve,reject);}catch(e){return Promise.reject(e).then(resolve,reject);}}
 }
 const db={select:p=>new Q('SELECT',p),insert:x=>new Q('INSERT',undefined,x),update:x=>new Q('UPDATE',undefined,x)};
 return {db,events,afterRead(fn){afterRead=fn;},reset(){events.length=0;},summary(){const byKind={},byTable={};for(const e of events){byKind[e.kind]=(byKind[e.kind]||0)+1;const k=`${e.kind}/${e.table}`;byTable[k]=(byTable[k]||0)+1;}return {awaitedStatements:events.length,byKind,byTable};}};
}
const when=new Date('2035-01-02T00:00:00Z'),future=new Date('2099-01-01T10:00:00Z'), secret='synthetic-b11-local-only',token='synthetic-b11-session';
function fixture(P,L,M,owner,pending=1){const data=Object.fromEntries(tables.map(n=>[n,[]]));const user={id:owner,email:`${owner}@example.invalid`,displayName:'Synthetic local agent',role:'USER',authInitialized:true,accessState:'ACTIVE',sessionVersion:1};data.users.push(user);data.sessions.push({userId:owner,tokenHash:createHmac('sha256',secret).update(token).digest('hex'),expiresAt:future,sessionVersion:1});data.accountEmailVerifications.push({userId:owner});
 for(const provider of ['TELEGRAM','MAX','VK'])data.socialAccounts.push({id:`${owner}-${provider}`,userId:owner,provider,providerAccountId:null,displayName:provider,enabled:false,connectionStatus:'DISCONNECTED',bindingRevision:1,connectionGeneration:1});
 for(let i=0;i<M;i++)data.mediaAssets.push({id:`${owner}-m${i}`,userId:owner,originalName:'fixture-image.png',mimeType:'image/png',byteSize:100,width:100,height:100,durationMs:null,source:'UPLOAD',createdAt:when});
 for(let i=0;i<P;i++){const id=`${owner}-p${i}`,isPending=i<pending;data.posts.push({id,userId:owner,title:`Synthetic post ${i}`,baseText:'Fixture only local text. '.repeat(5),status:isPending?'READY':'DRAFT',sourceLibraryItemId:null,createdAt:when,updatedAt:when});data.postTargets.push({id:`${id}-target`,postId:id,socialAccountId:`${owner}-TELEGRAM`,active:true,textOverride:null,scheduledAt:isPending?future:null,approvalCancelledAt:null,updatedAt:when});if(M)data.postMedia.push({postId:id,mediaId:`${owner}-m${i%M}`,position:0});if(isPending)data.publications.push({id:`${id}-pub`,postId:id,postTargetId:`${id}-target`,userId:owner,provider:'TELEGRAM',status:'SCHEDULED',providerRemoteId:null,providerUrl:null,publishedAt:null,analyticsDestinationId:null,providerErrorCode:null,providerErrorMessage:null,normalizedErrorType:null,attemptCount:0,lastAttemptAt:null,createdAt:when,updatedAt:when});}
 for(let i=0;i<L;i++){const id=`${owner}-l${i}`;data.libraryItems.push({id,userId:owner,title:`Synthetic item ${i}`,bodyText:'Fixture library text. '.repeat(5),status:'READY',createdAt:when,updatedAt:when});if(M)data.libraryItemMedia.push({libraryItemId:id,mediaId:`${owner}-m${i%M}`,position:0});}
 data.posts.push({id:'foreign-post',userId:'other-owner',title:'FOREIGN_SENTINEL'});data.libraryItems.push({id:'foreign-library',userId:'other-owner',title:'FOREIGN_SENTINEL'});data.mediaAssets.push({id:'foreign-media',userId:'other-owner',originalName:'FOREIGN_SENTINEL'});
 const mock=mockDb(data,owner),base={...t,getDb:()=>mock.db,eq,gt,and,or,inArray,asc,desc,exists,sql};let ids=0;
 const helper='lib/server/read-batches.ts';
 if(existsSync(resolve(root,helper)))Object.assign(base,expose(helper,['READ_BATCH_SIZE','readBatches','groupRows'],'{readBatches,groupRows}',{}));
 const {fromDbProvider}=expose('lib/contracts/planner.ts',['fromDbProvider'],'{fromDbProvider}',{});
 const {postEditBlockedReason}=expose('lib/server/post-editability.ts',['postEditBlockedReason'],'{postEditBlockedReason}',{});
 const {cancellationPreview}=expose('lib/server/publication-approval-history.ts',['approvalHistory','cancellationPreview'],'{cancellationPreview}',{});
 const posts=expose('lib/server/posts.ts',['providerOrder','combinedVkEditReason','projectOwnedPost','readOwnedPost','listPlannerPosts'],'{listPlannerPosts,readOwnedPost}',{...base,fromDbProvider,postEditBlockedReason,cancellationPreview,hasTestCalendarMarker,isVkVideoConsentKey});
 const lib=expose('lib/server/library-items.ts',['projectOwnedLibraryItem','readOwnedLibraryItem','listLibraryItems'],'{listLibraryItems,readOwnedLibraryItem}',base);
 const media=expose('lib/server/media.ts',['toDto','listMediaAssets','privateMediaPreviewUrl','listMediaAssetsWithPreview'],'{listMediaAssetsWithPreview}',base);
 const profile=expose('lib/server/profile.ts',['toDto','getProfile'],'{getProfile}',base);
 const meta=expose('lib/server/social-connections/metadata.ts',['socialAccountDto','readSocialAccountDtos'],'{readSocialAccountDtos}',{...base,fromDbProvider,getOwnerEmail:()=> 'configured-owner@example.invalid',socialConnectionConfig:()=>({revision:'fixture'}),socialConnectionAccountHint:id=>id,currentCombinedVkContract,readCombinedVkAccountGrant:()=>{throw Error('disabled fixture must not read a credential')}});
 const social=expose('lib/server/social-accounts.ts',['ensureOwnerSocialAccounts','listSocialAccounts'],'{ensureOwnerSocialAccounts,listSocialAccounts}',{...base,...meta,randomUUID:()=>`synthetic-${++ids}`});
 const access=expose('lib/server/auth/access.ts',['ForbiddenError','initializeLegacyOwner','rejectIdentitySelectors'],'{initializeLegacyOwner,rejectIdentitySelectors}',{...base,getOwnerEmail:()=> 'configured-owner@example.invalid'});
 const sess=expose('lib/server/auth/session.ts',['SESSION_COOKIE_NAME','sessionTokenHash','getOwnerBySessionToken'],'{SESSION_COOKIE_NAME,getOwnerBySessionToken}',{...base,...access,createHmac,getSessionEnv:()=>({SESSION_SECRET:secret}),readM2Features:()=>({kind:'ENFORCED'})});
 const auth=expose('lib/server/auth/owner.ts',['UnauthorizedError','requestCookie','requireApiOwner'],'{requireApiOwner}',{...sess,rejectIdentitySelectors:access.rejectIdentitySelectors,requireSameOriginMutation:()=>{throw Error('unexpected mutation')},hasCurrentManualAccess:()=>{throw Error('unexpected mutation')},ManualAccessExpiredError:Error});
 const http=expose('lib/server/http.ts',['json'],'{json}',{});
 const route=expose('app/api/bootstrap/route.ts',['GET'],'{GET}',{...auth,...http,...posts,...lib,...media,...profile,...social,canManageVkConnections:()=>false,apiError:e=>{throw e;}});
 const get=(suffix='',extra={},session=token)=>route.GET(new Request('https://fixture.invalid/api/bootstrap'+suffix,{headers:{cookie:`planly_session=${session}`,...extra}}));
 return {mock,get,data,posts,lib,profile:user,async bootstrap(){const res=await get();assert.equal(res.status,200);const text=await res.text();assert(!text.includes('FOREIGN_SENTINEL'));const body=JSON.parse(text);assert.equal(body.posts.length,data.posts.filter(x=>x.userId===owner).length);assert.equal(body.libraryItems.length,data.libraryItems.filter(x=>x.userId===owner).length);assert.equal(body.media.length,data.mediaAssets.filter(x=>x.userId===owner).length);assert.equal(body.profile.id,owner);return {body,bytes:Buffer.byteLength(text)};}};
}
const plain=x=>JSON.parse(JSON.stringify(x));
test('30 posts and 30 Library items need no more than 15 awaited bootstrap statements',async()=>{
 const f=fixture(30,30,30,'agent-a');const result=await f.bootstrap();const q=f.mock.summary();
 assert.equal(result.body.posts.length,30);
 assert.equal(q.byKind.INSERT,1);assert.equal(q.byKind.UPDATE,1); // existing catalog/auth path unchanged
 assert.ok(q.awaitedStatements<=15,`actual source executed ${q.awaitedStatements} awaited statements; expected <=15`);
});
test('batch boundaries and empty workspace do not amplify requests per item',async()=>{
 for(const [n,cap] of [[0,8],[1,15],[64,15],[65,22],[100,22],[129,29]]){
  const f=fixture(n,n,n,'agent-b');await f.bootstrap();
  assert.ok(f.mock.summary().awaitedStatements<=cap,`${n}: ${f.mock.summary().awaitedStatements} > ${cap}`);
 }
});
test('full DTO is equal to individual readers with owner fences, history and ordering',async()=>{
 const o='agent-c',f=fixture(10,10,10,o,0),d=f.data,p=i=>`${o}-p${i}`,l=i=>`${o}-l${i}`,t=i=>`${p(i)}-target`,m=i=>`${o}-m${i}`;
 // Linked sources: two owned candidates and a foreign one; LIMIT 1 has always been unordered.
 d.posts[0].sourceLibraryItemId=l(0);d.posts[1].sourceLibraryItemId=l(0);
 d.posts.find(x=>x.id==='foreign-post').sourceLibraryItemId=l(1);
 d.posts[2].createdAt=new Date('2034-01-01');d.libraryItems[1].updatedAt=new Date('2036-01-01');
 d.posts[4].title=null;d.libraryItems[4].title=null;
 d.postMedia.push({postId:p(0),mediaId:m(1),position:2},{postId:p(0),mediaId:'foreign-media',position:1});
 d.libraryItemMedia.push({libraryItemId:l(0),mediaId:m(2),position:2},{libraryItemId:l(0),mediaId:'foreign-media',position:1});
 d.socialAccounts.push({id:'foreign-account',userId:'other-owner',provider:'MAX'});
 d.postTargets.push({id:'foreign-target',postId:p(4),socialAccountId:'foreign-account',active:true,updatedAt:when});
 d.postTargets.find(x=>x.id===t(8)).active=false;
 d.postTargets.push({id:p(9)+'-vk',postId:p(9),socialAccountId:o+'-VK',active:true,scheduledAt:null,approvalCancelledAt:null,textOverride:'vk',updatedAt:when},{id:p(9)+'-max',postId:p(9),socialAccountId:o+'-MAX',active:true,scheduledAt:null,approvalCancelledAt:null,textOverride:'max',updatedAt:when});
 const publication=(id,postId,postTargetId,attrs={})=>({id,postId,postTargetId,userId:o,provider:'TELEGRAM',status:'SCHEDULED',providerRemoteId:null,providerUrl:null,publishedAt:null,analyticsDestinationId:null,providerErrorCode:null,providerErrorMessage:null,normalizedErrorType:null,attemptCount:0,lastAttemptAt:null,createdAt:when,updatedAt:when,...attrs});
 d.publications.push(
  publication('old',p(0),t(0),{status:'FAILED',providerErrorCode:'AMBIGUOUS_DELIVERY',createdAt:new Date('2034-01-01')}),
  publication('aa',p(0),t(0),{status:'QUEUED'}),
  publication('zz',p(0),t(0),{status:'SCHEDULED',providerRemoteId:'tie-winner'}),
  publication('foreign-row',p(2),t(3),{userId:'other-owner',status:'PUBLISHED',providerRemoteId:'FOREIGN_SENTINEL',providerErrorMessage:'FOREIGN_SENTINEL'}),
  publication('inactive',p(8),t(8),{status:'PUBLISHED'}),
  publication('safe-auth',p(5),t(5),{status:'REQUIRES_RECONNECT',normalizedErrorType:'AUTH',providerErrorCode:'PERSONAL_PROVIDER_SETUP_REQUIRED',socialBindingDestinationId:'owned-destination'}),
  publication('unsafe-auth',p(6),t(6),{status:'REQUIRES_RECONNECT',normalizedErrorType:'AUTH',providerErrorCode:'PERSONAL_PROVIDER_SETUP_REQUIRED'}),
  publication('unsafe-old',p(6),t(6),{status:'FAILED',providerErrorCode:'AMBIGUOUS_DELIVERY',createdAt:new Date('2034-01-01')}),
  publication('vk',p(9),p(9)+'-vk',{provider:'VK',status:'FAILED',providerErrorCode:'VK_BINDING_CHANGED',providerErrorMessage:'internal-error'}));
 const {body}=await f.bootstrap();
 const individuallyReadPosts=await Promise.all(body.posts.map(x=>f.posts.readOwnedPost(o,x.id)));
 const individuallyReadItems=await Promise.all(body.libraryItems.map(x=>f.lib.readOwnedLibraryItem(o,x.id)));
 assert.deepEqual(body.posts,plain(individuallyReadPosts));assert.deepEqual(body.libraryItems,plain(individuallyReadItems));
 const byPost=id=>body.posts.find(x=>x.id===id),byItem=id=>body.libraryItems.find(x=>x.id===id);
 assert.equal(body.posts[0].id,p(2));assert.equal(body.libraryItems[0].id,l(1));assert.equal(body.libraryItems[1].id,l(9));
 assert.deepEqual(byPost(p(0)).mediaIds,[m(0),m(1)]);assert.deepEqual(byItem(l(0)).mediaIds,[m(0),m(2)]);
 assert.equal(byPost(p(0)).targets[0].publication.remoteId,'tie-winner');assert.ok(byPost(p(0)).editBlockedReason);
 for(const id of [p(2),p(3),p(8)])assert.ok(byPost(id).editBlockedReason,id);
 assert.equal(byPost(p(3)).targets[0].publication,null);
 assert.equal(byPost(p(4)).targets.length,1);assert.equal(byPost(p(8)).targets.length,0);
 assert.equal(byPost(p(5)).targets[0].cancelApproval.eligible,true);assert.equal(byPost(p(5)).targets[0].cancelApproval.historicalDestinationId,'owned-destination');
 assert.equal(byPost(p(6)).targets[0].cancelApproval.eligible,false);
 assert.deepEqual(byPost(p(9)).targets.map(t=>t.provider),['telegram','max','vk']);
 assert.match(byPost(p(9)).targets[2].publication.error,/Отправка в VK остановлена/);
 assert.equal(byPost(p(4)).title,null);assert.equal(byItem(l(4)).title,null);
 assert.ok([p(0),p(1)].includes(byItem(l(0)).sourcePostId));assert.equal(byItem(l(1)).sourcePostId,null);
 assert.equal(body.socialAccounts.find(x=>x.provider==='vk').vkConnectionUnavailable,true);
 // New terminal/media state must still be reflected on the very next full bootstrap.
 d.publications.find(x=>x.id==='zz').status='PUBLISHED';d.postMedia=d.postMedia.filter(x=>x.mediaId!==m(1));d.mediaAssets=d.mediaAssets.filter(x=>x.id!==m(1));
 const next=(await f.bootstrap()).body;assert.equal(next.posts.find(x=>x.id===p(0)).targets[0].publication.status,'PUBLISHED');assert.deepEqual(next.posts.find(x=>x.id===p(0)).mediaIds,[m(0)]);
 assert.ok(!JSON.stringify(next).includes('FOREIGN_SENTINEL'));
});
test('non-owner identity selectors and invalid sessions cannot enter the list readers',async()=>{
 const f=fixture(1,1,1,'agent-d');for(const invoke of [
  ()=>f.get('?ownerId=other-owner'),()=>f.get('?userId=other-owner'),()=>f.get('',{'x-owner-id':'other-owner'}),()=>f.get('',{'x-user-id':'other-owner'}),()=>f.get('',{},'not-a-session')
 ]){f.mock.reset();await assert.rejects(invoke);assert.equal(f.mock.events.some(e=>['posts','libraryItems','mediaAssets','socialAccounts'].includes(e.table)),false);}
});


test('selected parent vanishing before its owner re-read still rejects the entire list',async()=>{
 for(const [table,list] of [['posts','listPlannerPosts'],['libraryItems','listLibraryItems']]){
  const o='agent-e',f=fixture(1,1,1,o);
  f.mock.afterRead((event,rows)=>{
   if(event.table===table&&event.kind==='SELECT'){
    f.mock.afterRead(undefined);f.data[table]=f.data[table].filter(x=>x.id!==rows[0].id);
   }
  });
  const reader=table==='posts'?f.posts:f.lib;
  await assert.rejects(()=>reader[list](o),{message:table==='posts'?'Post not found':'Library item not found'});
 }
});
test('inconsistent direct-post and target history remains visible to both safety classifiers across batches',async()=>{
 const o='agent-f',f=fixture(65,1,1,o,0),p0=o+'-p0',p64=o+'-p64';
 f.data.publications.push({id:'bad-history',postId:p0,postTargetId:p64+'-target',userId:'other-owner',provider:'TELEGRAM',status:'FAILED',providerErrorCode:'AMBIGUOUS_DELIVERY',providerErrorMessage:'FOREIGN_SENTINEL',providerRemoteId:null,providerUrl:null,publishedAt:null,analyticsDestinationId:null,normalizedErrorType:null,attemptCount:1,lastAttemptAt:when,createdAt:when,updatedAt:when});
 const {body}=await f.bootstrap();
 for(const id of [p0,p64]){const post=body.posts.find(x=>x.id===id);assert.ok(post.editBlockedReason);assert.equal(post.targets[0].publication,null);}
 assert.equal(f.mock.events.filter(e=>e.table==='publications').length,2);
});
test('actual Drizzle compiles owner-scoped batched predicates and correlated LIMIT 1 without connecting',async()=>{
 const {drizzle}=await import('drizzle-orm/node-postgres'),schema=await import('../db/schema.ts'),orm=await import('drizzle-orm');
 const builder=drizzle.mock({schema}),generated=[];
 // Only .toSQL() is called: never delegate then/execute to the driver.
 const owner='synthetic-sql-owner',p='synthetic-post',l='synthetic-library',target='synthetic-target';
 const replies=[
  [{id:p}],[{id:p,userId:owner,title:null,baseText:'fixture',status:'DRAFT',createdAt:when,updatedAt:when}],[{target:{id:target,postId:p,socialAccountId:'account',textOverride:null,scheduledAt:null,approvalCancelledAt:null,updatedAt:when},account:{id:'account',userId:owner,provider:'TELEGRAM',bindingRevision:1}}],[],[],
  [{id:l}],[{id:l,userId:owner,title:null,bodyText:'fixture',status:'READY',createdAt:when,updatedAt:when}],[],[{itemId:l,sourcePostId:null}]
 ];
 const wrap=query=>new Proxy(query,{get(target,key){
  if(key==='then')return (resolve,reject)=>{try{generated.push(target.toSQL());assert.ok(replies.length);resolve(replies.shift());}catch(e){reject(e);}};
  const value=Reflect.get(target,key);
  if(typeof value!=='function')return value;
  if(key==='as')return value.bind(target);
  return (...args)=>wrap(value.apply(target,args));
 }});
 const env={...schema,...orm,hasTestCalendarMarker,isVkVideoConsentKey,getDb:()=>({select:(...args)=>wrap(builder.select(...args))}),...expose('lib/server/read-batches.ts',['READ_BATCH_SIZE','readBatches','groupRows'],'{readBatches,groupRows}',{}),
  ...expose('lib/contracts/planner.ts',['fromDbProvider'],'{fromDbProvider}',{}),
  ...expose('lib/server/post-editability.ts',['postEditBlockedReason'],'{postEditBlockedReason}',{}),
  ...expose('lib/server/publication-approval-history.ts',['approvalHistory','cancellationPreview'],'{cancellationPreview}',{})};
 const postReader=expose('lib/server/posts.ts',['providerOrder','combinedVkEditReason','projectOwnedPost','readOwnedPost','listPlannerPosts'],'{listPlannerPosts}',env);
 const libraryReader=expose('lib/server/library-items.ts',['projectOwnedLibraryItem','readOwnedLibraryItem','listLibraryItems'],'{listLibraryItems}',env);
 assert.equal((await postReader.listPlannerPosts(owner))[0].id,p);
 assert.equal((await libraryReader.listLibraryItems(owner))[0].sourcePostId,null);
 assert.equal(replies.length,0);assert.equal(generated.length,9);
 assert.deepEqual(generated[1].params,[p,owner]);assert.match(generated[1].sql,/"posts"."id" in .*"posts"."user_id" = /);
 assert.deepEqual(generated[2].params,[p,true,owner]);assert.match(generated[2].sql,/"post_targets"."post_id" in .*"post_targets"."active" = .*"social_accounts"."user_id" = /);
 assert.deepEqual(generated[3].params,[p,owner]);assert.match(generated[3].sql,/"post_media"."post_id" in .*"media_assets"."user_id" = .*order by "post_media"."position" asc/);
 assert.deepEqual(generated[4].params,[p,target]);assert.match(generated[4].sql,/"publications"."post_id" in .* or "publications"."post_target_id" in .*order by "publications"."created_at" desc, "publications"."id" desc/);
 assert.deepEqual(generated[6].params,[l,owner]);assert.match(generated[6].sql,/"library_items"."id" in .*"library_items"."user_id" = /);
 assert.deepEqual(generated[7].params,[l,owner]);assert.match(generated[7].sql,/"library_item_media"."library_item_id" in .*"media_assets"."user_id" = .*order by "library_item_media"."position" asc/);
 assert.deepEqual(generated[8].params,[owner,1,l,owner]);
 assert.match(generated[8].sql,/left join lateral \(select "id" from "posts" where \("posts"."source_library_item_id" = "library_items"."id" and "posts"."user_id" = \$1\) limit \$2\) "source_post" on true/);
 assert.match(generated[8].sql,/where \("library_items"."id" in \(\$3\) and "library_items"."user_id" = \$4\)/);
});
