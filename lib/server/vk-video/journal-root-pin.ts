// Read-only Linux journal identity proof. A prior owner-reviewed pin must be
// supplied independently; never capture a replacement root automatically.
import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, type BigIntStats } from 'node:fs';
import { posix } from 'node:path';

export type JournalDirIdentity=Readonly<{path:string;device:string;inode:string;uid:number;gid:number;mode:number}>;
export type JournalRootPin=Readonly<{format:1;rootPath:string;operatorUid:number;exclusiveWriterConfirmed:true;exclusiveWriterEvidenceSha256:string;chain:readonly JournalDirIdentity[]}>;
const hex=(s:unknown):s is string=>typeof s==='string'&&/^[a-f0-9]{64}$/.test(s);
const uid=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=0xffffffff;
const mode=(n:unknown):n is number=>typeof n==='number'&&Number.isSafeInteger(n)&&n>=0&&n<=0o7777;
const device=(v:unknown):v is string=>typeof v==='string'&&/^(?:0|[1-9][0-9]{0,19})$/.test(v)&&BigInt(v)<=BigInt('18446744073709551615');
const inode=(v:unknown):v is string=>device(v)&&v!=='0';
function field(o:unknown,k:string):unknown {
  if(o===null||typeof o!=='object')return undefined;
  const d=Object.getOwnPropertyDescriptor(o,k);return d&&Object.hasOwn(d,'value')?d.value:undefined;
}
function paths(root:unknown):string[]|null {
  if(typeof root!=='string'||root.length>4096||root==='/'||root.endsWith('/')||/[\x00-\x1f\x7f]/.test(root)||!posix.isAbsolute(root)||posix.normalize(root)!==root)return null;
  const all=['/'];let p='';for(const part of root.slice(1).split('/')){if(!part)return null;p+='/'+part;all.push(p);}
  return all.length<=64?all:null;
}
function identity(raw:unknown,path:string,operator:number,last:boolean):JournalDirIdentity|null {
  const dev=field(raw,'device'),ino=field(raw,'inode'),u=field(raw,'uid'),g=field(raw,'gid'),m=field(raw,'mode');
  if(field(raw,'path')!==path||!device(dev)||!inode(ino)||!uid(u)||!uid(g)||!mode(m))return null;
  // Every parent is owned by root/the dedicated operator, never writable by
  // group/other. Root exactly private and operator-owned. Same-UID/root writer
  // exclusion remains a separately verified deployment obligation.
  if(last?(u!==operator||m!==0o700):((u!==0&&u!==operator)||(m&0o022)!==0))return null;
  return Object.freeze({path,device:dev,inode:ino,uid:u,gid:g,mode:m});
}
function chain(raw:unknown,expected:string[],operator:number):readonly JournalDirIdentity[]|null {
  if(!Array.isArray(raw)||field(raw,'length')!==expected.length)return null;
  const rows:JournalDirIdentity[]=[];
  for(let i=0;i<expected.length;i++){const row=identity(field(raw,String(i)),expected[i],operator,i===expected.length-1);if(!row)return null;rows.push(row);}
  return Object.freeze(rows);
}
export function normalizeJournalRootPin(raw:unknown):JournalRootPin|null {
  try {
    const root=field(raw,'rootPath'),operator=field(raw,'operatorUid'),evidence=field(raw,'exclusiveWriterEvidenceSha256'),expected=paths(root);
    if(field(raw,'format')!==1||field(raw,'exclusiveWriterConfirmed')!==true||typeof root!=='string'||!expected||!uid(operator)||!hex(evidence))return null;
    const rows=chain(field(raw,'chain'),expected,operator);return rows?Object.freeze({format:1,rootPath:root,operatorUid:operator,exclusiveWriterConfirmed:true,exclusiveWriterEvidenceSha256:evidence,chain:rows}):null;
  }catch{return null;}
}
export function journalRootPinDigest(raw:unknown):string|null {
  const pin=normalizeJournalRootPin(raw);return pin?createHash('sha256').update(JSON.stringify(pin)).digest('hex'):null;
}
export function verifyJournalRootPin(raw:unknown,rootPath:string,operatorUid:number,observed:unknown):boolean {
  try {
    const pin=normalizeJournalRootPin(raw),expected=paths(rootPath);
    if(!pin||!expected||pin.rootPath!==rootPath||pin.operatorUid!==operatorUid)return false;
    const current=chain(observed,expected,operatorUid);return current!==null&&JSON.stringify(current)===JSON.stringify(pin.chain);
  }catch{return false;}
}
export function journalDirectoryIdentity(path:string,s:BigIntStats):JournalDirIdentity|null {
  if(!s.isDirectory()||s.isSymbolicLink())return null;
  return Object.freeze({path,device:s.dev.toString(),inode:s.ino.toString(),uid:Number(s.uid),gid:Number(s.gid),mode:Number(s.mode&BigInt(0o7777))});
}
export function sameJournalDirectory(a:JournalDirIdentity|null,b:JournalDirIdentity):boolean {
  return a!==null&&a.path===b.path&&a.device===b.device&&a.inode===b.inode&&a.uid===b.uid&&a.gid===b.gid&&a.mode===b.mode;
}
export function readLinuxJournalChain(rootPath:string):readonly JournalDirIdentity[]|null {
  try {
    const expected=paths(rootPath);if(process.platform!=='linux'||!expected||realpathSync(rootPath)!==rootPath)return null;
    const rows:JournalDirIdentity[]=[];
    for(const p of expected){const row=journalDirectoryIdentity(p,lstatSync(p,{bigint:true}));if(!row)return null;rows.push(row);}
    return Object.freeze(rows);
  }catch{return null;}
}
/** Read-only candidate observation for independent operator approval. This does
 * NOT authorize the supplied writer evidence or automatically replace a pin. */
export function observeLinuxJournalRootPin(rootPath:string,operatorUid:number,exclusiveWriterConfirmed:true,exclusiveWriterEvidenceSha256:string):JournalRootPin|null {
  if(process.platform!=='linux'||process.geteuid?.()!==operatorUid)return null;
  const observed=readLinuxJournalChain(rootPath);
  return normalizeJournalRootPin({format:1,rootPath,operatorUid,exclusiveWriterConfirmed,exclusiveWriterEvidenceSha256,chain:observed});
}
