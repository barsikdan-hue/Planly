import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { createOwnerCatalogTransport } from '../lib/client/catalog-browser-transport.ts';
const json=(x:unknown,status=200)=>new Response(JSON.stringify(x),{status,headers:{'content-type':'application/json'}});
test('transport uses only exact accept same-origin owner gate and existing library routes',async()=>{
 const paths:string[]=[],png=new Uint8Array([1,2,3]);
 const fetcher:typeof fetch=async(input,init)=>{
  const path=String(input);paths.push(init?.method+' '+path);if(init?.method==='POST')assert.equal(new Headers(init.headers).get('x-lentaro-catalog-owner'),'owner');assert.equal(init?.credentials,'same-origin');assert.equal(init?.redirect,'error');
  switch(path){
   case '/api/admin/operations/status':return json({billingMode:'TEST',dispatch:'BLOCKED',workerAdmission:'BLOCKED_CONFIG',database:'REACHABLE',asOf:new Date().toISOString()});
   case '/api/profile':return json({id:'owner'});
   case '/api/library-items':return init?.method==='POST'?json({id:'source'},201):json([]);
   case '/api/media':return init?.method==='POST'?json({id:'media'},201):json([]);
   case '/api/media/media':return new Response(png,{headers:{'content-type':'image/png'}});
   case '/api/admin/shared-library':return json({sourceIds:[]});
   case '/api/shared-library':return json({items:[]});
   case '/api/admin/shared-library/source':assert.deepEqual(JSON.parse(String(init?.body)),{shared:true,expiresAt:null});return json({shared:true});
   default:throw Error('unexpected path '+path);
  }
 };
 const t=createOwnerCatalogTransport('owner','https://accept.lentaro.ru',fetcher);assert.equal(await t.guard(),'owner');
 assert.deepEqual(JSON.parse(JSON.stringify(await t.inventory())),{library:[],media:[],shares:{sourceIds:[],expiryBySource:{}}});
 assert.equal(await t.mediaHash('media'),createHash('sha256').update(png).digest('hex'));
 assert.equal(await t.upload(new File([png],'test.png',{type:'image/png'})),'media');
 assert.equal(await t.create({title:'t',text:'b',mediaIds:['media']},'00000000-0000-4000-8000-000000000001'),'source');
 await t.share('source',null);assert.deepEqual(await t.publicCatalog(),[]);
 assert.deepEqual(paths,['GET /api/admin/operations/status','GET /api/profile','GET /api/library-items','GET /api/media','GET /api/admin/shared-library','GET /api/media/media','POST /api/media','POST /api/library-items','POST /api/admin/shared-library/source','GET /api/shared-library']);
});
test('production origin, missing owner gate, rejected response, and malformed read fail closed',async()=>{
 let traffic=0;const never:typeof fetch=async()=>{traffic++;throw Error('forbidden')};
 assert.throws(()=>createOwnerCatalogTransport('owner','https://lentaro.ru',never),/ORIGIN/);assert.equal(traffic,0);
 const t=createOwnerCatalogTransport('owner','https://accept.lentaro.ru',async()=>json({dispatch:'ENABLED_CONFIG'}));
 await assert.rejects(t.guard(),/HOLD/);
 const malformed=createOwnerCatalogTransport('owner','https://accept.lentaro.ru',async()=>json({wrong:true}));
 await assert.rejects(malformed.inventory(),/HOLD/);
});
