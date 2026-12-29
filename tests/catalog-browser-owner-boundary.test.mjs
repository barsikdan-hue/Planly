import assert from 'node:assert/strict';
import test from 'node:test';
import {readFileSync} from 'node:fs';
import {stripTypeScriptTypes} from 'node:module';
// Exercise the real requireApiOwner source with isolated auth/database seams.
const raw=readFileSync('lib/server/auth/owner.ts','utf8');
const code=stripTypeScriptTypes(raw.slice(raw.indexOf('export async function requireApiOwner(')).replace('export async function','async function'),{mode:'strip'});
const make=new Function('getOwnerBySessionToken','requestCookie','SESSION_COOKIE_NAME','UnauthorizedError','ForbiddenError','rejectIdentitySelectors','requireSameOriginMutation','hasCurrentManualAccess','ManualAccessExpiredError','getOwnerEmail','getDb','users','eq','process',code+'\nreturn requireApiOwner;');
class UnauthorizedError extends Error{}class ForbiddenError extends Error{}class ManualAccessExpiredError extends Error{}
const exact={id:'owner',email:'owner@example.invalid'},good={role:'ADMIN',authInitialized:true,accessState:'ACTIVE'};
const environment={PLANLY_PUBLIC_ORIGIN:'https://accept.lentaro.ru',LENTARO_BILLING_MODE:'TEST',LENTARO_PUBLICATION_MODE:'blocked'};
function fixture(identity=exact,actor=good,env=environment){let roles=0;
 const api=make(async()=>identity,()=> 'synthetic-cookie','session',UnauthorizedError,ForbiddenError,()=>{},()=>{},async()=>true,ManualAccessExpiredError,()=>exact.email,()=>({select(){roles++;return {from(){return this},where(){return this},limit(){return Promise.resolve(actor?[actor]:[])}}}}),{role:'role',authInitialized:'authInitialized',accessState:'accessState',id:'id'},()=>true,{env});
 return {api,roles:()=>roles};}
function req(path='/api/media',headers={},method='POST',marked=true){return new Request('http://127.0.0.1'+path,{method,headers:{...(marked?{'x-lentaro-catalog-owner':exact.id}:{}),'origin':'https://accept.lentaro.ru','sec-fetch-site':'same-origin',...headers}})}
test('actual mutation auth retains ordinary unmarked callers and admits only the configured TEST owner',async()=>{
 const usual=fixture({id:'agent',email:'agent@example.invalid'},null);
 assert.equal((await usual.api(req('/api/media',{},'POST',false))).id,'agent');assert.equal(usual.roles(),0);
 const owner=fixture();for(const path of ['/api/media','/api/library-items','/api/admin/shared-library/source'])assert.equal((await owner.api(req(path))).id,'owner');assert.equal(owner.roles(),3);
});
test('actual mutation auth denies foreign USER, other ADMIN, role drift, stale session, forged marker, mode and origin',async()=>{
 for(const actor of [good,{...good,role:'USER'}]){
  const foreign=fixture({id:'foreign',email:'foreign@example.invalid'},actor);await assert.rejects(foreign.api(req()),ForbiddenError);assert.equal(foreign.roles(),0);
 }
 for(const actor of [{...good,role:'USER'},{...good,accessState:'BLOCKED'},null])await assert.rejects(fixture(exact,actor).api(req()),ForbiddenError);
 const stale=fixture(null);await assert.rejects(stale.api(req()),UnauthorizedError);assert.equal(stale.roles(),0);
 for(const headers of [{'x-lentaro-catalog-owner':'foreign'},{origin:'https://lentaro.ru'},{'sec-fetch-site':'same-site'}])await assert.rejects(fixture().api(req('/api/media',headers)),ForbiddenError);
 for(const env of [{...environment,LENTARO_BILLING_MODE:'LIVE'},{...environment,LENTARO_PUBLICATION_MODE:'enabled'},{...environment,PLANLY_PUBLIC_ORIGIN:'https://lentaro.ru'}])await assert.rejects(fixture(exact,good,env).api(req()),ForbiddenError);
 await assert.rejects(fixture().api(req('/api/posts')),ForbiddenError);await assert.rejects(fixture().api(req('/api/media',{},'GET')),ForbiddenError);
});
