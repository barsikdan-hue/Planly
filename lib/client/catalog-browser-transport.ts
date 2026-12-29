import { CATALOG_IMPORT_ORIGIN, type CatalogTransport, type CatalogLibraryRow, type CatalogMediaRow, type CatalogSharedRow } from './catalog-browser-import.ts';

const idPattern=/^[A-Za-z0-9_-]{1,200}$/;
const utc=/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
function hold():never{throw new Error('CATALOG_API_READBACK_HOLD');}
function object(v:unknown){if(!v||typeof v!=='object'||Array.isArray(v))return hold();return v as Record<string,unknown>;}
function id(v:unknown){if(typeof v!=='string'||!idPattern.test(v)||['__proto__','constructor','prototype'].includes(v))return hold();return v;}
function str(v:unknown,max:number){if(typeof v!=='string'||v.length>max)return hold();return v;}
function nullable(v:unknown){return v===null?null:id(v);}
function count(v:unknown){if(typeof v!=='number'||!Number.isSafeInteger(v)||v<0)return hold();return v;}
function dimension(v:unknown){return v===null?null:count(v);}
function expiry(v:unknown){const s=str(v,24);if(!utc.test(s)||!Number.isFinite(Date.parse(s))||new Date(s).toISOString()!==s)return hold();return s;}
function array<T>(v:unknown,parse:(x:unknown)=>T,max=5000){if(!Array.isArray(v)||v.length>max)return hold();return v.map(parse);}
function distinct<T>(rows:T[],key:(r:T)=>string){if(new Set(rows.map(key)).size!==rows.length)return hold();return rows;}
const rawId=(v:unknown)=>id(v);
function library(v:unknown):CatalogLibraryRow {
 const x=object(v),status=str(x.status,20),mediaIds=distinct(array(x.mediaIds,rawId,20),x=>x);
 if(!['READY','USED','ARCHIVED'].includes(status))return hold();
 return {id:id(x.id),title:x.title===null?null:str(x.title,200),text:str(x.text,20000),status,mediaIds,sourcePostId:nullable(x.sourcePostId)};
}
function media(v:unknown):CatalogMediaRow{
 const x=object(v);return {id:id(x.id),originalName:str(x.originalName,255),mimeType:str(x.mimeType,100),byteSize:count(x.byteSize),width:dimension(x.width),height:dimension(x.height)};
}
function shared(v:unknown):CatalogSharedRow{
 const x=object(v);return {id:id(x.id),title:x.title===null?null:str(x.title,200),text:str(x.text,20000),...(x.expiresAt===undefined?{}:{expiresAt:expiry(x.expiresAt)}),
 media:array(x.media,raw=>{const x=object(raw);return {name:str(x.name,255),mimeType:str(x.mimeType,100)};},20)};
}
export function createOwnerCatalogTransport(ownerId:string,origin:string,fetcher:typeof fetch=fetch):CatalogTransport{
 if(origin!==CATALOG_IMPORT_ORIGIN)throw new Error('CATALOG_ORIGIN_HOLD');
 const currentOwner=id(ownerId),binding={'x-lentaro-catalog-owner':currentOwner};
 async function req(path:string,options:RequestInit={},timeout=15000){
  try{
   const response=await fetcher(path,{...options,method:options.method??'GET',redirect:'error',cache:'no-store',credentials:'same-origin',signal:AbortSignal.timeout(timeout)});
   if(!response.ok)hold();return response;
  }catch{throw new Error('CATALOG_API_HOLD');}
 }
 async function data(path:string,options:RequestInit={},expected=200,timeout=15000):Promise<unknown>{
  const response=await req(path,options,timeout);if(response.status!==expected)hold();
  const raw=await response.text();if(raw.length>8*1024*1024)hold();
  try{return JSON.parse(raw);}catch{return hold();}
 }
 return {
  async guard(){
   const status=object(await data('/api/admin/operations/status'));
   if(status.billingMode!=='TEST'||status.dispatch!=='BLOCKED'||status.workerAdmission!=='BLOCKED_CONFIG'||status.database!=='REACHABLE'||Math.abs(Date.now()-Date.parse(expiry(status.asOf)))>60000)hold();
   const profile=object(await data('/api/profile'));if(id(profile.id)!==currentOwner)hold();
   return currentOwner;
  },
  async inventory(){
   // Sequential bounded reads on the small VPS; no provider/status side calls
   // inside inventory. Never retain signed media-preview URLs.
   const libs=distinct(array(await data('/api/library-items'),library),x=>x.id);
   const meds=distinct(array(await data('/api/media'),media),x=>x.id);
   const raw=object(await data('/api/admin/shared-library')),sourceIds=distinct(array(raw.sourceIds,rawId),x=>x);
   const expiryBySource:Record<string,string>=Object.create(null);
   if(raw.expiryBySource!==undefined)for(const [key,value] of Object.entries(object(raw.expiryBySource))){if(!sourceIds.includes(id(key)))hold();expiryBySource[key]=expiry(value);}
   return {library:libs,media:meds,shares:{sourceIds,expiryBySource}};
  },
  async mediaHash(mediaId){
   const response=await req('/api/media/'+encodeURIComponent(id(mediaId)),{},30000);
   if(response.headers.get('content-type')?.split(';')[0]!=='image/png')hold();
   const size=Number(response.headers.get('content-length'));if(Number.isFinite(size)&&size>20*1024*1024)hold();
   const bytes=await response.arrayBuffer();if(!bytes.byteLength||bytes.byteLength>20*1024*1024)hold();
   return [...new Uint8Array(await crypto.subtle.digest('SHA-256',bytes))].map(x=>x.toString(16).padStart(2,'0')).join('');
  },
  async publicCatalog(){const raw=object(await data('/api/shared-library'));return distinct(array(raw.items,shared),x=>x.id);},
  async upload(file){const form=new FormData();form.set('file',file);return id(object(await data('/api/media',{method:'POST',headers:binding,body:form},201,60000)).id);},
  async create(input,key){const result=object(await data('/api/library-items',{method:'POST',headers:{...binding,'content-type':'application/json','idempotency-key':key},body:JSON.stringify(input)},201));return id(result.id);},
  async share(libraryId,deadline){
   const r=object(await data('/api/admin/shared-library/'+encodeURIComponent(id(libraryId)),{method:'POST',headers:{...binding,'content-type':'application/json'},body:JSON.stringify({shared:true,expiresAt:deadline===null?null:expiry(deadline)})}));
   if(r.shared!==true)hold();
  },
 };
}
