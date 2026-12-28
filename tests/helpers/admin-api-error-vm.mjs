// Exact admin schedule route and real shared HTTP error classifier; only DB
// and authorization/service dependencies are synthetic. No network or DB calls.
import vm from 'node:vm';
import { stripTypeScriptTypes } from 'node:module';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { DrizzleQueryError } from 'drizzle-orm/errors';
import * as http from '../../lib/server/http.ts';
import { UnauthorizedError } from '../../lib/server/auth/owner.ts';
import { ForbiddenError } from '../../lib/server/auth/access.ts';
import { PostEditConflictError } from '../../lib/server/post-editability.ts';
import { UncommittedPublicationDisabledError } from '../../lib/server/publication-interlock.ts';
import { BillingWriteDenied } from '../../lib/server/billing/access.ts';
const marker='SYNTHETIC_PRIVATE_TEXT_NONSECRET';
const query='update synthetic_posts set base_text=$1 where id=$2';
const err=()=>new DrizzleQueryError(query,[marker,'fixture-post'],new Error('Synthetic inner PostgreSQL message'));
const ambiguousErr=()=>new DrizzleQueryError(query,[marker+' not found','fixture-post'],new Error('Synthetic inner PostgreSQL message'));
const observed=[];
const saved=console.error;
const never=()=>{throw new Error('Unapproved fixture operation');};
let fault,available=true,post=true,target=true,auth;
const view={id:'fixture-post',title:'fixture',baseText:marker,status:'READY',mediaIds:[],targets:[]};
const ctx=vm.createContext({Error,Date,JSON,Request,Response,Headers,URL,console:{error:never},fetch:never});
function stub(spec,values){return new vm.SyntheticModule(Object.keys(values),function(){for(const [key,value] of Object.entries(values))this.setExport(key,value);},{context:ctx,identifier:spec});}
const tx={select(){return {from(){return this;},where(){return this;},async limit(){return available?[{id:'fixture-user'}]:[];}};}};
const deps={'zod':{z},'../../../../../../lib/server/http.ts':http,
  '../../../../../../lib/server/auth/admin.ts':{withAdmin:async(_req,fn)=>{if(auth)throw auth;return fn(tx,'fixture-admin');}},
  '../../../../../../lib/server/auth/admin-audit.ts':{withAdminRescheduleAudit:async(_req,_target,fn)=>{if(auth)throw auth;return fn(tx,'fixture-admin',Object.freeze({}));}},
  '../../../../../../lib/server/posts.ts':{listPlannerPosts:async()=>post?[{...view,targets:target?[{provider:'max',scheduledAt:'2030-01-03T07:00:00.000Z'}]:[]}]:[],updatePost:async()=>{if(fault)throw fault;return view;}},
  '../../../../../../lib/server/post-editability.ts':{PostEditConflictError},'../../../../../../lib/server/managed-post-view.ts':{managedPostView:row=>row},
  'drizzle-orm':{and:()=>true,eq:()=>true,ne:()=>true,sql:()=>true},'../../../../../../db/schema.ts':{users:{id:'id',role:'role',authInitialized:'authInitialized',email:'email'}},
  '../../../../../../lib/server/env.ts':{getOwnerEmail:()=> 'synthetic-owner@example.test'}};
const source=await readFile(new URL('../../app/api/admin/users/[id]/posts/route.ts',import.meta.url),'utf8');
const route=new vm.SourceTextModule(stripTypeScriptTypes(source,{mode:'strip'}),{context:ctx,importModuleDynamically:never});
await route.link(spec=>{assert.ok(Object.hasOwn(deps,spec),'Unexpected import: '+spec);return stub(spec,deps[spec]);});await route.evaluate();
const req=body=>new Request('https://fixture.example.test/api/admin/users/fixture-user/posts',{method:'PATCH',headers:{'content-type':'application/json'},body:JSON.stringify(body??{postId:'fixture-post',provider:'max',scheduledAt:'2030-01-04T07:00:00.000Z',rescheduleRevision:'a'.repeat(64)})});
const call=body=>route.namespace.PATCH(req(body),{params:Promise.resolve({id:'fixture-user'})});
const unknown=async(error)=>{fault=error;const response=await call();assert.equal(response.status,500);assert.deepEqual(await response.json(),{error:'Internal server error'});assert.equal(response.headers.get('cache-control'),'private, no-store');};
const cases={
  'compatibility-domain-404':async()=>{
    for(const message of ['Managed user not found','Post not found','Post target not found','Library item not found','Media not found for owner','Owner not found','Social account not found','Scheduled target not found','Profile not found','Publication not found']){
      const response=http.apiError(new Error(message));assert.equal(response.status,404,message);assert.deepEqual(await response.json(),{error:'Not found'});
    }
    assert.equal(observed.length,0);
    class UnexpectedDriverError extends Error {}
    await unknown(new UnexpectedDriverError('Post not found'));
    assert.doesNotMatch(JSON.stringify(observed),/Post not found/);
  },

  'unexpected-query-error-redaction':async()=>{
    assert.ok(err().message.includes(marker)&&err().message.includes(query),'installed driver incorporates query and values');
    await unknown(err());assert.ok(observed.length>0,'retain a safe diagnostic');
    assert.doesNotMatch(JSON.stringify(observed),/SYNTHETIC_PRIVATE_TEXT|synthetic_posts|fixture-post|Synthetic inner PostgreSQL message|params:/i);
  },
  'not-found-in-private-param':async()=>{
    assert.match(ambiguousErr().message,/not found/i);await unknown(ambiguousErr());
    assert.doesNotMatch(JSON.stringify(observed),/SYNTHETIC_PRIVATE_TEXT|synthetic_posts|fixture-post/i);
  },
  'admin-status-contract':async()=>{
    for(const [name,setup] of [['Managed user',()=>{available=false;}],['Post',()=>{post=false;}],['Post target',()=>{target=false;}]]) {
      available=post=target=true;setup();const response=await call();assert.equal(response.status,404,name);assert.deepEqual(await response.json(),{error:'Not found'});
    }
    available=post=target=true;
    auth=new UnauthorizedError();assert.equal((await call()).status,401);
    auth=new ForbiddenError();assert.equal((await call()).status,403);
    auth=undefined;assert.equal((await call({postId:'fixture-post'})).status,422);
    for(const [error,expected] of [[new PostEditConflictError('fixture conflict'),409],[new BillingWriteDenied(false),403],[new BillingWriteDenied(true),503],[new UncommittedPublicationDisabledError(),503]]){
      fault=error;const response=await call();assert.equal(response.status,expected);
    }
    assert.equal(observed.length,0);
  },
  'unclassified-not-found':async()=>{await unknown(new Error('Unrelated driver detail not found: '+marker));assert.doesNotMatch(JSON.stringify(observed),/SYNTHETIC_PRIVATE_TEXT/);},
};
const which=process.argv[2];assert.ok(Object.hasOwn(cases,which));console.error=(...args)=>observed.push(args);try{await cases[which]();}finally{console.error=saved;}console.log('PASS '+which);
