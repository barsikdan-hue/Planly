import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { loadBrowserCatalog, catalogCreationKey, reviewCatalog, applyCatalog, type CatalogInputFile, type CatalogTransport, type CatalogStorage, type BrowserCatalog } from '../lib/client/catalog-browser-import.ts';

const digest = (x:string|Uint8Array) => createHash('sha256').update(x).digest('hex');
const png = new Uint8Array(33);
png.set([137,80,78,71,13,10,26,10]);new DataView(png.buffer).setUint32(8,13);png.set([73,72,68,82],12);new DataView(png.buffer).setUint32(16,1080);new DataView(png.buffer).setUint32(20,1350);
const deadline='2030-01-01T21:00:00.000Z',now=()=>Date.parse('2029-01-01T00:00:00Z');
const title='Synthetic item',caption='Exact synthetic caption https://example.invalid/source';
const item={id:'LNT-EDIT-TEST-001',title,text:{path:'materials/one.txt',sha256:digest(caption)},media:[{path:'assets/one.png',sha256:digest(png)}],expiresAt:deadline};
const file=(path:string,data:string|Uint8Array):CatalogInputFile=>({relativePath:'bundle/'+path,file:new File([typeof data==='string'?data:new Uint8Array(data)],path.split('/').at(-1)!)});
function bundle(overrides:Partial<typeof item>={},extras:CatalogInputFile[]=[]){
 return [file('catalog-import.json',JSON.stringify({period:'2026-12',items:[{...item,...overrides}]})),file('materials/one.txt',caption),file('assets/one.png',png),...extras];
}
const load=()=>loadBrowserCatalog(bundle(),now);
function storage():CatalogStorage {
 const m=new Map<string,string>();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>{m.set(k,v)}};
}
type Inventory=Awaited<ReturnType<CatalogTransport['inventory']>>;
function fixture(){
 const inv:Inventory={library:[],media:[],shares:{sourceIds:[],expiryBySource:{}}};
 const actions:string[]=[],shared=[] as {id:string;title:string;text:string;expiresAt?:string;media:{name:string;mimeType:string}[]}[];
 const hashes=new Map<string,string>();
 let failUpload=false,commitUpload=false,failCreate=false,failShare=false;
 const api:CatalogTransport={
  async guard(){return 'synthetic-owner';},async inventory(){return structuredClone(inv);},
  async mediaHash(id){return hashes.get(id)??'0'.repeat(64);},
  async publicCatalog(){return structuredClone(shared);},
  async upload(file){actions.push('upload');const row={id:'media-1',originalName:file.name,mimeType:'image/png',byteSize:file.size,width:1080,height:1350};
   if(!failUpload||commitUpload){inv.media.push(row);hashes.set(row.id,digest(new Uint8Array(await file.arrayBuffer())));}if(failUpload)throw Error('network');return row.id;},
  async create(input,key){actions.push('create:'+key);let row=inv.library.find(x=>x.title===input.title);
   if(!row){row={id:'library-1',...input,status:'READY',sourcePostId:null};inv.library.push(row);}if(failCreate)throw Error('network');return row.id;},
  async share(id,expiry){actions.push('share');const row=inv.library.find(x=>x.id===id)!;
   if(!inv.shares.sourceIds.includes(id))inv.shares.sourceIds.push(id);
   if(expiry)inv.shares.expiryBySource[id]=expiry;else delete inv.shares.expiryBySource[id];
   if(!shared.some(x=>x.title===row.title))shared.push({id:'share-1',title:row.title!,text:row.text,...(expiry?{expiresAt:expiry}:{}),media:[{name:inv.media[0].originalName,mimeType:'image/png'}]});
   if(failShare)throw Error('network');}
 };
 return {api,inv,shared,actions,hashes,setUploadFail:(flag:boolean,commit=false)=>{failUpload=flag;commitUpload=commit;},setCreateFail:(flag:boolean)=>{failCreate=flag;},setShareFail:(flag:boolean)=>{failShare=flag;}};
}
test('exact manifest, source-visible caption, and PNG bytes are checked before apply',async()=>{
 const p=await load();assert.equal(p.items[0].text,caption);assert.equal(p.items[0].title,title);assert.equal(p.items[0].expiresAt,deadline);assert.equal(p.items[0].mediaSHA,item.media[0].sha256);
 await assert.rejects(loadBrowserCatalog(bundle({text:{path:'materials/one.txt',sha256:'f'.repeat(64)}}),now),/HASH/);
 await assert.rejects(loadBrowserCatalog(bundle({},[file('unexpected.txt','not allowed')]),now),/EXTRA/);
 await assert.rejects(loadBrowserCatalog(bundle({text:{path:'../one.txt',sha256:digest(caption)}}),now),/PATH/);
 await assert.rejects(loadBrowserCatalog(bundle({expiresAt:'2029-01-01T00:00:00.000Z'}),now),/EXPIRY/);
});
test('stable creation identity depends on owner and editorial ID, not package or retry',async()=>{
 const a=await catalogCreationKey('synthetic-owner',item.id);assert.match(a,/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
 assert.equal(a,await catalogCreationKey('synthetic-owner',item.id));assert.notEqual(a,await catalogCreationKey('another-owner',item.id));
});
test('review does not write; apply journals and readbacks exactly one media/source/share',async()=>{
 const p=await load(),f=fixture(),st=storage();const first=await reviewCatalog(p,'synthetic-owner',st,f.api,now);
 assert.deepEqual(first.map(x=>x.state),['NEW']);assert.deepEqual(f.actions,[]);
 const result=await applyCatalog(p,'synthetic-owner',st,f.api,now);assert.equal(result.completed,1);assert.equal(f.inv.media.length,1);assert.equal(f.inv.library.length,1);assert.equal(f.shared.length,1);assert.equal(f.inv.shares.expiryBySource['library-1'],deadline);
 const actions=[...f.actions];assert.equal((await applyCatalog(p,'synthetic-owner',st,f.api,now)).completed,1);assert.deepEqual(f.actions,actions);
});
test('unknown media outcome absent in inventory is HOLD and never retried',async()=>{
 const p=await load(),f=fixture(),st=storage();f.setUploadFail(true);
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD|UNKNOWN/);
 f.setUploadFail(false);await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD|UNKNOWN/);assert.deepEqual(f.actions,['upload']);
});
test('unknown committed upload reconciles exact deterministic filename and full bytes, no second upload',async()=>{
 const p=await load(),f=fixture(),st=storage();f.setUploadFail(true,true);
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD|UNKNOWN/);
 f.setUploadFail(false);assert.equal((await applyCatalog(p,'synthetic-owner',st,f.api,now)).completed,1);assert.equal(f.actions.filter(x=>x==='upload').length,1);
});
test('unknown create and share outcomes resume using verified owned IDs; no duplicate source or share',async()=>{
 const p=await load(),f=fixture(),st=storage();f.setCreateFail(true);
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD|UNKNOWN/);f.setCreateFail(false);f.setShareFail(true);
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD|UNKNOWN/);f.setShareFail(false);
 assert.equal((await applyCatalog(p,'synthetic-owner',st,f.api,now)).completed,1);
 assert.equal(f.inv.library.length,1);assert.equal(f.inv.media.length,1);assert.equal(f.actions.filter(x=>x.startsWith('create')).length,1);assert.equal(f.actions.filter(x=>x==='share').length,1);
});
test('pre-existing UI canary exact title, full text, PNG, expiry is verified and skipped',async()=>{
 const p=await load(),f=fixture(),st=storage();
 f.inv.media.push({id:'old-media',originalName:'original.png',mimeType:'image/png',byteSize:png.length,width:1080,height:1350});f.hashes.set('old-media',digest(png));
 f.inv.library.push({id:'old-source',title,text:caption,status:'READY',mediaIds:['old-media'],sourcePostId:null});
 f.inv.shares.sourceIds.push('old-source');f.inv.shares.expiryBySource['old-source']=deadline;
 f.shared.push({id:'old-share',title,text:caption,expiresAt:deadline,media:[{name:'original.png',mimeType:'image/png'}]});
 assert.deepEqual((await reviewCatalog(p,'synthetic-owner',st,f.api,now)).map(x=>x.state),['ALREADY']);assert.equal((await applyCatalog(p,'synthetic-owner',st,f.api,now)).completed,1);assert.deepEqual(f.actions,[]);
});
test('existing different title/body/media/expiry or unshared source does not get overwritten',async()=>{
 const p=await load(),f=fixture(),st=storage();
 f.inv.library.push({id:'old-source',title,text:'different',status:'READY',mediaIds:[],sourcePostId:null});
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD/);assert.deepEqual(f.actions,[]);
});
test('complete source later unshared is not silently republished',async()=>{
 const p=await load(),f=fixture(),st=storage();await applyCatalog(p,'synthetic-owner',st,f.api,now);
 f.inv.shares.sourceIds=[];f.inv.shares.expiryBySource={};f.shared.splice(0);const actions=[...f.actions];
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD/);assert.deepEqual(f.actions,actions);
});
test('read-only mode, invalid journal or unavailable persistence prevent writes',async()=>{
 const p=await load(),f=fixture();f.api.guard=async()=>{throw Error('blocked')};
 await assert.rejects(applyCatalog(p,'synthetic-owner',storage(),f.api,now));assert.deepEqual(f.actions,[]);
 const g=fixture();const bad:CatalogStorage={getItem:()=>null,setItem:()=>{throw Error('disk')}};
 await assert.rejects(applyCatalog(p,'synthetic-owner',bad,g.api,now),/JOURNAL|HOLD/);assert.deepEqual(g.actions,[]);
});

test('stop after already-started upload leaves durable receipt and never creates until explicit resume',async()=>{
 const p=await load(),f=fixture(),st=storage();let proceed=true;
 const upload=f.api.upload;f.api.upload=async(file)=>{const saved=await upload(file);proceed=false;return saved;};
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now,undefined,()=>proceed),/STOPPED/);
 assert.equal(f.inv.media.length,1);assert.equal(f.inv.library.length,0);assert.deepEqual(f.actions,['upload']);
 proceed=true;f.api.upload=upload;
 assert.equal((await applyCatalog(p,'synthetic-owner',st,f.api,now,undefined,()=>proceed)).completed,1);
 assert.equal(f.actions.filter(x=>x==='upload').length,1);
});

test('prepared media or caption changed after preview fails before any write',async()=>{
 const p=await load(),f=fixture(),st=storage();p.items[0].text='Changed caption https://example.invalid';
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HASH|HOLD/);assert.deepEqual(f.actions,[]);
 const q=await load(),g=fixture();const bad=new Uint8Array(png);bad[30]=1;q.items[0].media=new File([bad],'one.png');
 await assert.rejects(applyCatalog(q,'synthetic-owner',storage(),g.api,now),/HASH|HOLD/);assert.deepEqual(g.actions,[]);
});

test('foreign shared duplicate or changed owner stops before any further mutation',async()=>{
 const p=await load(),f=fixture(),st=storage();f.shared.push({id:'foreign',title,text:caption,expiresAt:deadline,media:[{name:'other.png',mimeType:'image/png'}]});
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD/);assert.deepEqual(f.actions,[]);
 const g=fixture();let actor='synthetic-owner';g.api.guard=async()=>actor;
 const upload=g.api.upload;g.api.upload=async(file)=>{const saved=await upload(file);actor='other';return saved;};
 await assert.rejects(applyCatalog(p,'synthetic-owner',storage(),g.api,now),/HOLD/);assert.deepEqual(g.actions,['upload']);
});
test('unknown SHARE_PENDING with missing share is HOLD, never resurrect or replay',async()=>{
 const p=await load(),f=fixture(),st=storage();const original=f.api.share;
 f.api.share=async()=>{f.actions.push('share');throw new Error('unknown before commit');};
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD/);f.api.share=original;
 const prior=[...f.actions];await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,now),/HOLD/);assert.deepEqual(f.actions,prior);
});
test('earliest expiry applies to the whole package even after a successful first item',async()=>{
 const late={...item,id:'LNT-EDIT-TEST-002',title:'Second',expiresAt:'2031-01-01T21:00:00.000Z',text:{path:'materials/two.txt',sha256:digest(caption+' second')},media:[{path:'assets/two.png',sha256:digest(new Uint8Array([...png,0]))}]};
 const files=[file('catalog-import.json',JSON.stringify({period:'2026-12',items:[item,late]})),file('materials/one.txt',caption),file('assets/one.png',png),file('materials/two.txt',caption+' second'),file('assets/two.png',new Uint8Array([...png,0]))];
 const p=await loadBrowserCatalog(files,now),f=fixture(),st=storage();let time=now();
 await assert.rejects(applyCatalog(p,'synthetic-owner',st,f.api,()=>time,(_id,state)=>{if(state==='VERIFIED')time=Date.parse(deadline);}),/EXPIRY/);
 assert.equal(f.actions.filter(x=>x==='upload').length,1);assert.equal(f.shared.length,1);
});
