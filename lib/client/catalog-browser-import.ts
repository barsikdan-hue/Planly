// Browser-native TEST catalogue import: no session token, provider, scheduler or DB access.
// The server remains the auth, media, creation and sharing authority.
import { validatePublicationContent } from '../publication-content.ts';

export const CATALOG_IMPORT_ORIGIN='https://accept.lentaro.ru';
const MAX_BYTES=100*1024*1024,MAX_IMAGE=20*1024*1024,MAX_ITEMS=12;
// Clock admission allows 60s skew; reserve an additional minute before any write.
const WRITE_EXPIRY_MARGIN=120_000;
const ID=/^[A-Za-z0-9_-]{1,100}$/,SHA=/^[a-f0-9]{64}$/,UTC=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const sidecars=new Set(['PROVENANCE.json','CAPTION-REVISION-LEDGER.json','DRY-RUN-CONFIG.json','DRY-RUN-RECEIPT.json','dry-run.mjs']);
const providers=['TELEGRAM','MAX','VK'] as const;
const phases=['MEDIA_PENDING','MEDIA_SAVED','SOURCE_PENDING','SOURCE_SAVED','SHARE_PENDING','COMPLETE'] as const;
type Phase=typeof phases[number];
export type CatalogInputFile={relativePath:string;file:File};
export type BrowserCatalogItem={id:string;title:string;text:string;textSHA:string;mediaSHA:string;media:File;expiresAt:string|null;fingerprint:string};
export type BrowserCatalog={period:string;manifestSHA:string;items:BrowserCatalogItem[]};
export type CatalogStorage=Pick<Storage,'getItem'|'setItem'>;
export type CatalogLibraryRow={id:string;title:string|null;text:string;status:string;mediaIds:string[];sourcePostId:string|null};
export type CatalogMediaRow={id:string;originalName:string;mimeType:string;byteSize:number;width:number|null;height:number|null};
export type CatalogSharedRow={id:string;title:string|null;text:string;expiresAt?:string;media:{name:string;mimeType:string}[]};
export type CatalogInventory={library:CatalogLibraryRow[];media:CatalogMediaRow[];shares:{sourceIds:string[];expiryBySource:Record<string,string>}};
export type CatalogTransport={
 guard:()=>Promise<string>;inventory:()=>Promise<CatalogInventory>;mediaHash:(id:string)=>Promise<string>;publicCatalog:()=>Promise<CatalogSharedRow[]>;
 upload:(file:File)=>Promise<string>;create:(input:{title:string;text:string;mediaIds:string[]},key:string)=>Promise<string>;share:(id:string,expiry:string|null)=>Promise<void>;
};
type Progress={fingerprint:string;state:Phase;mediaId?:string;libraryId?:string};
type Journal={version:1;ownerId:string;rows:Record<string,Progress>};
type Inspection={state:'NEW'|'RESUME'|'ALREADY';source?:CatalogLibraryRow;media?:CatalogMediaRow;entry?:Progress};
function fail(code:string):never {throw new Error(code);}
function obj(value:unknown):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value))return fail('CATALOG_INVALID_OBJECT');return value as Record<string,unknown>;}
function only(value:Record<string,unknown>,keys:string[]){if(Object.keys(value).some(k=>!keys.includes(k)))fail('CATALOG_UNEXPECTED_FIELD');}
function safeId(value:unknown):value is string{return typeof value==='string'&&ID.test(value)&&!['__proto__','constructor','prototype'].includes(value);}
function refPath(value:unknown):value is string{return typeof value==='string'&&value.length<=240&&/^[A-Za-z0-9._/-]+$/.test(value)&&value.split('/').every(x=>x&&x!=='.'&&x!=='..');}
function canonicalExpiry(value:unknown):value is string|null{return value===null||typeof value==='string'&&UTC.test(value)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;}
function checkExpiry(value:string|null,now:()=>number){if(value!==null&&Date.parse(value)<=now())fail('CATALOG_EXPIRY_ELAPSED');}
function checkPackageExpiry(pkg:BrowserCatalog,now:()=>number){for(const item of pkg.items)if(item.expiresAt!==null&&Date.parse(item.expiresAt)<=now()+WRITE_EXPIRY_MARGIN)fail('CATALOG_PACKAGE_EXPIRY_HOLD');}
async function hash(data:ArrayBuffer){const result=await crypto.subtle.digest('SHA-256',data);return [...new Uint8Array(result)].map(x=>x.toString(16).padStart(2,'0')).join('');}
const hashText=async(text:string)=>hash(new TextEncoder().encode(text).buffer);
export async function catalogCreationKey(ownerId:string,id:string):Promise<string>{
 const hex=await hashText('lentaro:catalog:v1:'+JSON.stringify([ownerId,id]));
 const variant=(parseInt(hex[16],16)&3|8).toString(16);
 return hex.slice(0,8)+'-'+hex.slice(8,12)+'-4'+hex.slice(13,16)+'-'+variant+hex.slice(17,20)+'-'+hex.slice(20,32);
}
function mediaName(item:BrowserCatalogItem){return 'catalog-'+item.id+'.png';}
export async function loadBrowserCatalog(files:readonly CatalogInputFile[],now=Date.now):Promise<BrowserCatalog>{
 if(!files.length||files.length>300)fail('CATALOG_FILE_COUNT');
 const byPath=new Map<string,File>(),fold=new Set<string>();let folder:string|undefined;
 for(const entry of files){
  if(typeof entry.relativePath!=='string'||entry.relativePath.includes('\\'))fail('CATALOG_INVALID_PATH');
  const slash=entry.relativePath.indexOf('/');if(slash<=0)fail('CATALOG_INVALID_PATH');
  const root=entry.relativePath.slice(0,slash),path=entry.relativePath.slice(slash+1);
  if(root==='.'||root==='..'||!refPath(path)||folder!==undefined&&folder!==root||fold.has(path.toLowerCase()))fail('CATALOG_INVALID_PATH');
  folder=root;fold.add(path.toLowerCase());byPath.set(path,entry.file);
 }
 const mf=byPath.get('catalog-import.json');if(!mf||mf.size>1024*1024)fail('CATALOG_MANIFEST_MISSING');
 const raw=await mf.arrayBuffer(),manifest=obj(JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw)));only(manifest,['period','items']);
 const period=manifest.period;if(typeof period!=='string'||!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)||!Array.isArray(manifest.items)||!manifest.items.length||manifest.items.length>MAX_ITEMS)fail('CATALOG_MANIFEST_INVALID');
 const ids=new Set<string>(),titles=new Set<string>(),hashes=new Set<string>(),used=new Set(['catalog-import.json']);let total=0;
 const items:BrowserCatalogItem[]=[];
 async function asset(raw:unknown,max:number){
  const r=obj(raw);only(r,['path','sha256']);if(!refPath(r.path)||typeof r.sha256!=='string'||!SHA.test(r.sha256))fail('CATALOG_INVALID_PATH_OR_HASH');
  const file=byPath.get(r.path);if(!file||used.has(r.path)||hashes.has(r.sha256)||file.size<=0||file.size>max)fail('CATALOG_ASSET_INVALID');
  used.add(r.path);hashes.add(r.sha256);total+=file.size;if(total>MAX_BYTES)fail('CATALOG_ASSET_LIMIT');
  const bytes=await file.arrayBuffer();if(await hash(bytes)!==r.sha256)fail('CATALOG_HASH_MISMATCH');
  return {file,bytes,sha:r.sha256,path:r.path};
 }
 for(const rawItem of manifest.items){
  const x=obj(rawItem);only(x,['id','title','text','media','expiresAt']);
  if(!safeId(x.id)||ids.has(x.id)||typeof x.title!=='string'||!x.title.trim()||x.title!==x.title.trim()||x.title.length>200||titles.has(x.title)||!Array.isArray(x.media)||x.media.length!==1||!canonicalExpiry(x.expiresAt))fail('CATALOG_ITEM_INVALID');
  checkExpiry(x.expiresAt,now);ids.add(x.id);titles.add(x.title);
  const t=await asset(x.text,100*1024),m=await asset(x.media[0],MAX_IMAGE);
  if(!t.path.endsWith('.txt')||!m.path.endsWith('.png'))fail('CATALOG_FORMAT_INVALID');
  const text=new TextDecoder('utf-8',{fatal:true}).decode(t.bytes).trim();
  if(!text||text.length>1024||!/^https?:\/\//m.test(text.replace(/^[\s\S]*?(https?:\/\/)/,'$1')))fail('CATALOG_CAPTION_INVALID');
  const b=new Uint8Array(m.bytes),view=new DataView(m.bytes);
  if(b.length<33||[137,80,78,71,13,10,26,10].some((v,i)=>b[i]!==v)||view.getUint32(8)!==13||String.fromCharCode(...b.slice(12,16))!=='IHDR'||view.getUint32(16)!==1080||view.getUint32(20)!==1350)fail('CATALOG_PNG_INVALID');
  const meta={mimeType:'image/png',byteSize:m.file.size,width:1080,height:1350};
  if(providers.some(p=>validatePublicationContent(p,text,[meta])))fail('CATALOG_PROVIDER_FORMAT_INVALID');
  const fingerprint=await hashText(JSON.stringify({id:x.id,title:x.title,textSHA:t.sha,captionSHA:await hashText(text),mediaSHA:m.sha,expiresAt:x.expiresAt}));
  items.push({id:x.id,title:x.title,text,textSHA:t.sha,mediaSHA:m.sha,media:m.file,expiresAt:x.expiresAt,fingerprint});
 }
 for(const path of byPath.keys())if(!used.has(path)&&!sidecars.has(path))fail('CATALOG_UNEXPECTED_EXTRA_FILE');
 return {period,manifestSHA:await hash(raw),items};
}
function journalKey(ownerId:string){return 'lentaro:catalog-import:v1:'+encodeURIComponent(ownerId);}
function readJournal(st:CatalogStorage,ownerId:string):Journal{
 try{
  const raw=st.getItem(journalKey(ownerId));if(raw===null)return {version:1,ownerId,rows:Object.create(null)};
  if(raw.length>2_000_000)fail('CATALOG_JOURNAL_INVALID');
  const v=obj(JSON.parse(raw));only(v,['version','ownerId','rows']);if(v.version!==1||v.ownerId!==ownerId)fail('CATALOG_JOURNAL_INVALID');
  const src=obj(v.rows),rows:Record<string,Progress>=Object.create(null);if(Object.keys(src).length>3000)fail('CATALOG_JOURNAL_INVALID');
  for(const [id,value] of Object.entries(src)){
   const r=obj(value);only(r,['fingerprint','state','mediaId','libraryId']);
   if(!safeId(id)||typeof r.fingerprint!=='string'||!SHA.test(r.fingerprint)||!phases.includes(r.state as Phase)||r.mediaId!==undefined&&!safeId(r.mediaId)||r.libraryId!==undefined&&!safeId(r.libraryId))fail('CATALOG_JOURNAL_INVALID');
   const state=r.state as Phase,mediaId=r.mediaId as string|undefined,libraryId=r.libraryId as string|undefined;
   if(state!=='MEDIA_PENDING'&&!mediaId||['SOURCE_SAVED','SHARE_PENDING','COMPLETE'].includes(state)&&!libraryId)fail('CATALOG_JOURNAL_INVALID');
   rows[id]={fingerprint:r.fingerprint,state,...(mediaId?{mediaId}:{}),...(libraryId?{libraryId}:{})};
  }
  return {version:1,ownerId,rows};
 }catch{fail('CATALOG_JOURNAL_HOLD');}
}
function persist(st:CatalogStorage,j:Journal,id:string,next:Progress){
 j.rows[id]=next;
 try{const raw=JSON.stringify(j);st.setItem(journalKey(j.ownerId),raw);if(st.getItem(journalKey(j.ownerId))!==raw)fail('CATALOG_JOURNAL_HOLD');}
 catch{fail('CATALOG_JOURNAL_HOLD');}
}
async function guard(api:CatalogTransport,id:string){if(await api.guard()!==id)fail('CATALOG_OWNER_HOLD');}
async function checkedMedia(item:BrowserCatalogItem,inv:CatalogInventory,id:string,api:CatalogTransport){
 const rows=inv.media.filter(x=>x.id===id);if(rows.length!==1)fail('CATALOG_MEDIA_HOLD');
 const m=rows[0];if(m.mimeType!=='image/png'||m.byteSize!==item.media.size||m.width!==1080||m.height!==1350||await api.mediaHash(id)!==item.mediaSHA)fail('CATALOG_MEDIA_HOLD');
 return m;
}
async function checkedShare(item:BrowserCatalogItem,inv:CatalogInventory,source:CatalogLibraryRow,media:CatalogMediaRow,api:CatalogTransport){
 if(!inv.shares.sourceIds.includes(source.id)||(inv.shares.expiryBySource[source.id]??null)!==item.expiresAt)fail('CATALOG_SHARE_HOLD');
 const rows=(await api.publicCatalog()).filter(x=>x.title===item.title||x.text===item.text);
 if(rows.length!==1)fail('CATALOG_SHARE_HOLD');
 const r=rows[0];if(r.title!==item.title||r.text!==item.text||(r.expiresAt??null)!==item.expiresAt||r.media.length!==1||r.media[0].name!==media.originalName||r.media[0].mimeType!=='image/png')fail('CATALOG_SHARE_HOLD');
}
async function inspect(item:BrowserCatalogItem,j:Journal,api:CatalogTransport,now:()=>number):Promise<Inspection>{
 checkExpiry(item.expiresAt,now);
 const entry=j.rows[item.id];if(entry&&entry.fingerprint!==item.fingerprint)fail('CATALOG_CHANGED_ITEM_HOLD');
 const inventory=await api.inventory(),candidates=inventory.library.filter(x=>x.title===item.title||x.text===item.text);
 if(candidates.length>1)fail('CATALOG_DUPLICATE_HOLD');
 if(candidates.length===1){
  const source=candidates[0];if(source.title!==item.title||source.text!==item.text||source.status!=='READY'||source.sourcePostId!==null||source.mediaIds.length!==1||entry?.libraryId&&entry.libraryId!==source.id||entry?.mediaId&&entry.mediaId!==source.mediaIds[0])fail('CATALOG_EXISTING_SOURCE_HOLD');
  const media=await checkedMedia(item,inventory,source.mediaIds[0],api);
  if(inventory.shares.sourceIds.includes(source.id)){await checkedShare(item,inventory,source,media,api);return {state:'ALREADY',source,media,entry};}
  if(!entry||!['SOURCE_PENDING','SOURCE_SAVED'].includes(entry.state)||entry.mediaId!==media.id)fail('CATALOG_UNSHARED_SOURCE_HOLD');
  if((await api.publicCatalog()).some(x=>x.title===item.title||x.text===item.text))fail('CATALOG_DUPLICATE_HOLD');
  return {state:'RESUME',source,media,entry};
 }
 if((await api.publicCatalog()).some(x=>x.title===item.title||x.text===item.text))fail('CATALOG_DUPLICATE_HOLD');
 if(entry?.libraryId||entry?.state==='SOURCE_SAVED'||entry?.state==='SHARE_PENDING'||entry?.state==='COMPLETE')fail('CATALOG_MISSING_SOURCE_HOLD');
 const named=inventory.media.filter(x=>x.originalName===mediaName(item));
 if(named.length>1)fail('CATALOG_DUPLICATE_MEDIA_HOLD');
 if(named.length===1){
  const media=await checkedMedia(item,inventory,named[0].id,api);
  if(entry?.mediaId&&entry.mediaId!==media.id||inventory.library.some(x=>x.mediaIds.includes(media.id)))fail('CATALOG_MEDIA_OWNERSHIP_HOLD');
  return {state:'RESUME',media,entry};
 }
 // An absent pending upload does not prove that the server or object store
 // never accepted it. Do not retry; only exact owned-byte reconciliation.
 if(entry)fail('CATALOG_PENDING_MEDIA_UNKNOWN_HOLD');
 return {state:'NEW'};
}
export async function reviewCatalog(pkg:BrowserCatalog,ownerId:string,storage:CatalogStorage,api:CatalogTransport,now=Date.now){
 if(!pkg.items.length||pkg.items.length>MAX_ITEMS)fail('CATALOG_ITEM_LIMIT');
 checkPackageExpiry(pkg,now);
 for(const item of pkg.items){
  const fingerprint=await hashText(JSON.stringify({id:item.id,title:item.title,textSHA:item.textSHA,captionSHA:await hashText(item.text),mediaSHA:item.mediaSHA,expiresAt:item.expiresAt}));
  if(fingerprint!==item.fingerprint||await hash(await item.media.arrayBuffer())!==item.mediaSHA)fail('CATALOG_PREPARED_HASH_HOLD');
 }
 await guard(api,ownerId);const j=readJournal(storage,ownerId),result=[];
 // Complete all read-only preflight checks before any upload, source, or share.
 for(const item of pkg.items){const x=await inspect(item,j,api,now);result.push({id:item.id,title:item.title,state:x.state});}
 return result;
}
export async function applyCatalog(pkg:BrowserCatalog,ownerId:string,storage:CatalogStorage,api:CatalogTransport,now=Date.now,onProgress?:(id:string,stage:string)=>void,shouldContinue:()=>boolean=()=>true){
 await reviewCatalog(pkg,ownerId,storage,api,now);const j=readJournal(storage,ownerId);
 const results:{id:string;state:'VERIFIED'|'ALREADY'}[]=[];
 const checkContinue=()=>{if(!shouldContinue())fail('CATALOG_STOPPED');};
 const beforeWrite=async()=>{await guard(api,ownerId);checkContinue();checkPackageExpiry(pkg,now);};
 for(const item of pkg.items){
  checkContinue();await guard(api,ownerId);checkPackageExpiry(pkg,now);
  let current=await inspect(item,j,api,now);
  const save=(state:Phase,mediaId?:string,libraryId?:string)=>persist(storage,j,item.id,{fingerprint:item.fingerprint,state,...(mediaId?{mediaId}:{}),...(libraryId?{libraryId}:{})});
  if(current.state==='ALREADY'){
   save('COMPLETE',current.media!.id,current.source!.id);results.push({id:item.id,state:'ALREADY'});onProgress?.(item.id,'ALREADY');continue;
  }
  let media=current.media;
  if(!media){
   await beforeWrite();save('MEDIA_PENDING');onProgress?.(item.id,'MEDIA_PENDING');
   let uploaded:string;try{uploaded=await api.upload(new File([item.media],mediaName(item),{type:'image/png'}));}
   catch{fail('CATALOG_UPLOAD_UNKNOWN_HOLD');}
   if(!safeId(uploaded))fail('CATALOG_UPLOAD_UNKNOWN_HOLD');
   save('MEDIA_PENDING',uploaded);media=await checkedMedia(item,await api.inventory(),uploaded,api);
   if(media.originalName!==mediaName(item))fail('CATALOG_MEDIA_NAME_HOLD');
  }
  const last=j.rows[item.id];
  if(!last||last.state==='MEDIA_PENDING')save('MEDIA_SAVED',media.id);
  let source=current.source;
  if(!source){
   const key=await catalogCreationKey(ownerId,item.id);await beforeWrite();save('SOURCE_PENDING',media.id);onProgress?.(item.id,'SOURCE_PENDING');
   let created:string;try{created=await api.create({title:item.title,text:item.text,mediaIds:[media.id]},key);}
   catch{fail('CATALOG_CREATE_UNKNOWN_HOLD');}
   if(!safeId(created))fail('CATALOG_CREATE_UNKNOWN_HOLD');
   save('SOURCE_SAVED',media.id,created);
   current=await inspect(item,j,api,now);source=current.source;
   if(!source||source.id!==created)fail('CATALOG_CREATE_READBACK_HOLD');
  }else if(!j.rows[item.id].libraryId)save('SOURCE_SAVED',media.id,source.id);
  if(current.state!=='ALREADY'){
   current=await inspect(item,j,api,now);
   if(current.state!=='RESUME'||current.source?.id!==source.id)fail('CATALOG_SHARE_RECHECK_HOLD');
   await beforeWrite();save('SHARE_PENDING',media.id,source.id);onProgress?.(item.id,'SHARE_PENDING');
   try{await api.share(source.id,item.expiresAt);}catch{fail('CATALOG_SHARE_UNKNOWN_HOLD');}
  }
  current=await inspect(item,j,api,now);
  if(current.state!=='ALREADY'||current.source?.id!==source.id||current.media?.id!==media.id)fail('CATALOG_SHARE_READBACK_HOLD');
  save('COMPLETE',media.id,source.id);results.push({id:item.id,state:'VERIFIED'});onProgress?.(item.id,'VERIFIED');
 }
 return {completed:results.length,results};
}
