// Loads the actual reset routes and production token service in a closed VM.
// DB/KDF/transport are synthetic; no DB module, credentials, or network imports.
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { z } from 'zod';
const never=()=>{throw new Error('Unexpected non-fixture operation');};
const source=path=>readFile(new URL('../../'+path,import.meta.url),'utf8');
const table=name=>new Proxy({name},{get:(_,key)=>key==='name'?name:key==='then'?undefined:{table:name,key}});
const schema=Object.fromEntries(['users','sessions','passwordResetTokens','accountActionTokens','accountEmailVerifications','accountMailOutbox','userInvitations'].map(n=>[n,table(n)]));
const {users,sessions,passwordResetTokens,accountActionTokens,accountEmailVerifications,accountMailOutbox}=schema;
const eq=(a,b)=>row=>row[a.key]===b;
const and=(...checks)=>row=>checks.every(check=>check(row));
const isNull=a=>row=>row[a.key]===null;
const inArray=(a,vs)=>row=>vs.includes(row[a.key]);
const gt=(a,b)=>row=>row[a.key]>b;
const lte=(a,b)=>row=>row[a.key]<=b;
const sql=(chunks,...values)=>({chunks:[...chunks],values});
const digest=raw=>createHash('sha256').update(raw).digest('hex');
const ownerEmail='owner@example.test', origin='https://lentaro.example.test';
const actor='synthetic-target', foreign='synthetic-other';
const passwords={initial:'fixture-initial-password',admin:'fixture-admin-password',mail:'fixture-email-password'};
const clock=Date.now();
const seedUser=(id,email,accessState='BLOCKED')=>({id,email,role:'USER',authInitialized:true,accessState,sessionVersion:5,passwordHash:'synthetic-initial'});
const deferred=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve};};
async function fixture(){
  const data=Object.fromEntries(Object.keys(schema).map(k=>[k,[]]));
  data.users.push(seedUser(actor,'target@example.test'),seedUser(foreign,'other@example.test','ACTIVE'));
  data.accountEmailVerifications.push({userId:actor,verifiedAt:new Date(clock)});
  data.sessions.push({userId:actor,id:'old-session'},{userId:foreign,id:'foreign-session'});
  let network=0,chain=Promise.resolve(),transactions=0,failMail=false,hashBarrier;
  const view=(r,shape)=>shape?Object.fromEntries(Object.entries(shape).map(([field,column])=>[field,r[column.key]])):{...r};
  function rows(t){assert.ok(Object.hasOwn(data,t.name));return data[t.name];}
  const db={
    select(shape){let target,predicate=()=>true,limit;return {from(t){target=t;return this;},where(p){predicate=p;return this;},limit(n){limit=n;return this;},for(kind){assert.equal(kind,'update');return this;},then(ok,bad){return Promise.resolve().then(()=>rows(target).filter(predicate).slice(0,limit??Infinity).map(r=>view(r,shape))).then(ok,bad);}};},
    update(t){return {set(values){return {where(predicate){let ran=false;const execute=()=>Promise.resolve().then(()=>{
      assert.equal(ran,false);ran=true;
      if(t===accountMailOutbox&&failMail){failMail=false;throw new Error('Synthetic mail invalidation failure');}
      return rows(t).filter(predicate).map(row=>{
        for(const [key,value] of Object.entries(values)){
          if(key==='sessionVersion'){assert.equal(value.values[0].key,'sessionVersion');row[key]++;}
          else row[key]=value;
        }
        return {...row};
      });
    });return {returning(shape){return execute().then(rs=>rs.map(r=>view(r,shape)));},then(ok,bad){return execute().then(ok,bad);}};}};}};},
    delete(t){return {async where(predicate){data[t.name]=rows(t).filter(r=>!predicate(r));}};},
    insert(t){return {values(value){const row={...value};if(t===accountActionTokens)row.consumedAt=null;if(t===accountMailOutbox){row.status='PENDING';row.leaseUntil=null;}rows(t).push(row);return {then(ok,bad){return Promise.resolve().then(ok,bad);},onConflictDoNothing(){return Promise.resolve();}};}};},
    transaction(fn){const run=chain.then(async()=>{transactions++;const snapshot=structuredClone(data);try{return await fn(db);}catch(error){Object.assign(data,snapshot);throw error;}});chain=run.catch(()=>{});return run;},
  };
  const ctx=vm.createContext({Error,Date,JSON,Request,Response,Headers,URL,URLSearchParams,Buffer,TextDecoder,Uint8Array,process:{env:{NODE_ENV:'test'}},fetch:()=>{network++;return never();}});
  function stub(spec,values){return new vm.SyntheticModule(Object.keys(values),function(){for(const [key,value] of Object.entries(values))this.setExport(key,value);},{context:ctx,identifier:spec});}
  async function load(path,deps){const m=new vm.SourceTextModule(stripTypeScriptTypes(await source(path),{mode:'strip'}),{context:ctx,identifier:path,importModuleDynamically:never});await m.link(spec=>{assert.ok(Object.hasOwn(deps,spec),'Unexpected import: '+spec);return deps[spec] instanceof vm.Module?deps[spec]:stub(spec,deps[spec]);});await m.evaluate();return m;}
  const drizzle={eq,and,isNull,inArray,gt,lte,sql};
  const common={'node:crypto':{createHash,randomBytes,randomUUID},'drizzle-orm':drizzle,'../../../db/index.ts':{getDb:()=>db},'../../../db/schema.ts':schema,'../env.ts':{getOwnerEmail:()=>ownerEmail,getOwnerAuthEnv:never},'./password.ts':{verifyOwnerPassword:never,hashOwnerPassword:async p=>{if(hashBarrier){hashBarrier.count++;if(hashBarrier.count===2)hashBarrier.enter.resolve();await hashBarrier.release.promise;}return 'fixture-hash:'+p;}},'zod':{z,ZodError:z.ZodError}};
  // Allowlisted shared reset invalidation module is linked if present in the candidate.
  const helperPath='lib/server/auth/reset-capabilities.ts';
  let resetHelper;
  try {await source(helperPath);resetHelper=await load(helperPath,common);} catch(error){if(error.code!=='ENOENT')throw error;}
  const helper=resetHelper?{'./reset-capabilities.ts':resetHelper}:{};
  const legacy=await load('lib/server/auth/password-reset.ts',{...common,...helper});
  const accountContract=await load('lib/contracts/account.ts',{'zod':common.zod});
  const mail=await load('lib/server/auth/account-actions.ts',{...common,...helper,'../../contracts/account.ts':accountContract,'node:crypto':{createHash,randomBytes,randomUUID},'./account-verification.ts':{readAccountVerification:never},'./account-email-lock.ts':{lockAccountEmail:never},'./mail-envelope.ts':{sealAccountMail:payload=>({syntheticOnly:payload.text})},'./legal.ts':{enrollmentReceipt:never,acceptSyntheticEnrollmentReceipt:never},'./accept-synthetic-enrollment.ts':{readAcceptSyntheticScope:()=>null,isReservedSyntheticEmail:()=>false}});
  const body=await load('lib/server/analytics/body.ts',{});
  const access=await load('lib/server/auth/access.ts',{...common,'../../manual-access.ts':{hasManualAccess:never}});
  const config={readAccountMailConfig:never,readAccountOrigin:()=>origin,readM2Features:()=>({kind:'ENFORCED'})};
  const allowed=async()=>({allowed:true,retryAfterSeconds:0});
  const invitations={consumePublicAuthBudget:allowed,consumeInvitationRateLimit:allowed,consumeInvitationTokenRateLimit:allowed,InvitationError:class extends Error{}};
  const legacyHttp=await load('lib/server/auth/password-reset-http.ts',{'zod':common.zod,'./password-reset.ts':legacy,'./invitations.ts':invitations,'./access.ts':access,'../analytics/body.ts':body,'./account-config.ts':config,'./account-actions.ts':mail});
  const accountHttp=await load('lib/server/auth/account-http.ts',{'../../contracts/account.ts':accountContract,'./legal.ts':{evidence:z.any(),legalEvidenceInput:z.any(),legalDocuments:never},'./accept-synthetic-enrollment.ts':{readAcceptSyntheticScope:()=>null,isReservedSyntheticEmail:()=>false,acceptSyntheticRegistrationAllowed:never},'node:crypto':{createHash},'zod':common.zod,'../analytics/body.ts':body,'./account-actions.ts':mail,'./account-config.ts':config,'./access.ts':access,'./invitations.ts':invitations});
  const legacyRoute=await load('app/api/auth/password-reset/route.ts',{'../../../../lib/server/auth/password-reset-http.ts':legacyHttp});
  const emailRoute=await load('app/api/auth/reset-password/route.ts',{'../../../../lib/server/auth/account-http.ts':accountHttp});
  const issueLegacy=(userId=actor)=>db.transaction(tx=>legacy.namespace.issuePasswordReset(tx,userId)).then(r=>r.resetToken);
  async function issueMail(purpose='RESET_PASSWORD',userId=actor){
    const user=data.users.find(r=>r.id===userId);
    await db.transaction(tx=>mail.namespace.queueAccountAction(tx,user,purpose,{origin,key:new Uint8Array(32),keyVersion:'fixture'}));
    const token=data.accountActionTokens.find(r=>r.purpose===purpose&&r.userId===userId&&r.consumedAt===null);
    const outbox=data.accountMailOutbox.find(r=>r.tokenId===token.id);
    return new URLSearchParams(new URL(outbox.envelope.syntheticOnly.split('\n')[1]).hash.slice(1)).get('token');
  }
  function submit(which,token,password){
    const route=which==='admin'?legacyRoute:emailRoute;
    return route.namespace.POST(new Request(origin+'/api/auth/'+(which==='admin'?'password-reset':'reset-password'),{method:'POST',headers:{origin,'sec-fetch-site':'same-origin','content-type':'application/json','x-forwarded-for':'192.0.2.1'},body:JSON.stringify({token,password})}));
  }
  const user=()=>data.users.find(r=>r.id===actor);
  const state=(token)=>{const t=data.accountActionTokens.find(r=>r.tokenHash===digest(token));return {token:t,mail:data.accountMailOutbox.find(r=>r.tokenId===t.id)};};
  return {data,user,state,submit,issueLegacy,issueMail,counts:()=>({network,transactions}),failMail(){failMail=true;},holdHashes(){hashBarrier={count:0,enter:deferred(),release:deferred()};return hashBarrier;}};
}
const assertSuccess=async r=>{assert.equal(r.status,200);assert.deepEqual(await r.json(),{ok:true});assert.equal(r.headers.get('set-cookie'),null);};
const assertInvalid=async r=>{assert.equal(r.status,410);assert.equal(r.headers.get('set-cookie'),null);assert.doesNotMatch(await r.text(),/fixture-admin-password|fixture-email-password/);};
async function checkOrder(first){
  const f=await fixture();const admin=await f.issueLegacy(),email=await f.issueMail(),verify=await f.issueMail('VERIFY_EMAIL'),other=await f.issueMail('RESET_PASSWORD',foreign),otherLegacy=await f.issueLegacy(foreign);
  assert.equal(f.state(email).token.consumedAt,null,'issuing admin or mail does not revoke the other capability before success');
  await assertSuccess(await f.submit(first,first==='admin'?admin:email,passwords[first]));
  assert.equal(f.user().sessionVersion,6);assert.equal(f.user().accessState,'BLOCKED');assert.equal(f.user().role,'USER');
  assert.equal(f.user().passwordHash,'fixture-hash:'+passwords[first]);
  assert.equal(f.data.sessions.some(r=>r.userId===actor),false);
  // A fresh session that survives the stale link is evidence it cannot reset twice.
  f.data.sessions.push({id:'new-session',userId:actor});
  const second=first==='admin'?'mail':'admin';
  await assertInvalid(await f.submit(second,second==='admin'?admin:email,passwords[second]));
  assert.equal(f.user().sessionVersion,6);assert.equal(f.user().passwordHash,'fixture-hash:'+passwords[first]);
  assert.ok(f.data.sessions.some(r=>r.id==='new-session'));
  assert.ok(f.state(email).token.consumedAt instanceof Date);
  assert.equal(f.state(email).mail.status,'INVALIDATED');assert.equal(f.state(email).mail.envelope,null);
  assert.equal(f.state(verify).token.consumedAt,null);assert.equal(f.state(verify).mail.status,'PENDING');
  assert.equal(f.state(other).token.consumedAt,null);assert.ok(f.data.passwordResetTokens.some(r=>r.tokenHash===digest(otherLegacy)));
  assert.equal(f.counts().network,0);
}
const cases={
  'admin-then-email':()=>checkOrder('admin'),
  'email-then-admin':()=>checkOrder('mail'),
  'concurrent-cross-channel':async()=>{const f=await fixture(),admin=await f.issueLegacy(),mail=await f.issueMail(),h=f.holdHashes();
    const a=f.submit('admin',admin,passwords.admin),b=f.submit('mail',mail,passwords.mail);let timer;
    try{await Promise.race([h.enter.promise,new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('Both references were not observed')),2000);})]);}
    finally{clearTimeout(timer);h.release.resolve();}
    const results=await Promise.all([a,b]);assert.deepEqual(results.map(r=>r.status).sort(),[200,410]);assert.equal(f.user().sessionVersion,6);assert.equal(f.counts().network,0);
  },
  'invalidation-rollback':async()=>{const f=await fixture(),admin=await f.issueLegacy(),email=await f.issueMail();f.failMail();const denied=await f.submit('admin',admin,passwords.admin);
    assert.equal(denied.status,500);assert.equal(f.user().sessionVersion,5);assert.equal(f.user().passwordHash,'synthetic-initial');assert.ok(f.data.sessions.some(r=>r.id==='old-session'));assert.equal(f.state(email).token.consumedAt,null);assert.equal(f.state(email).mail.status,'PENDING');
    await assertSuccess(await f.submit('admin',admin,passwords.admin));await assertInvalid(await f.submit('mail',email,passwords.mail));assert.equal(f.counts().network,0);
  },
};
const which=process.argv[2];assert.ok(Object.hasOwn(cases,which));await cases[which]();console.log('PASS '+which);
