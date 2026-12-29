import { createHash, randomUUID } from 'node:crypto';
import { and, desc, eq, lt, or } from 'drizzle-orm';
import { adminAuditEvents } from '../../../db/schema.ts';
import { withAdmin, type AuthTransaction } from './admin.ts';
import {
  adminAuditActions, adminAuditReasons, adminAuditOutcomes,
  type AdminAuditAction, type AdminAuditEventDto, type AdminAuditMutation,
  type AdminAuditObservation, type AdminAuditOutcome, type AdminAuditReason,
} from '../../contracts/admin-audit.ts';

// All IDs/events are constructed from already-authorized internal state by
// server callers, never forwarded from an arbitrary HTTP body. Stable hashes
// are pseudonymous correlation keys (not anonymous personal data).
const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const refPattern = /^[0-9a-f]{64}$/;
export class AdminAuditInputError extends Error {
  constructor() { super('ADMIN_AUDIT_INVALID'); }
}
export class AdminAuditConflictError extends Error {
  constructor() { super('ADMIN_AUDIT_OPERATION_CONFLICT'); }
}
export class AdminAuditUnavailableError extends Error {
  constructor() { super('ADMIN_AUDIT_UNAVAILABLE'); }
}
function requireOperationId(value: unknown): string {
  if(typeof value !== 'string' || !uuidPattern.test(value)) throw new AdminAuditInputError();
  return value;
}
type SubjectKind='USER'|'INVITATION'|'LIBRARY_ITEM'|'POST_TARGET'|'SUBSCRIPTION_SETTINGS'|'PROMO_CODE';
function internalRef(kind:SubjectKind, id:unknown):string {
  if(typeof id!=='string' || id.length<1 || id.length>256 || /[\u0000-\u001f\u007f]/.test(id)) throw new AdminAuditInputError();
  return createHash('sha256').update('lentaro-admin-audit-v1\0').update(kind).update('\0').update(id).digest('hex');
}
export function adminAuditUserRef(userId:string):string { return internalRef('USER',userId); }
function subjectKind(action:AdminAuditAction):SubjectKind {
  if(action.startsWith('USER_')) return 'USER';
  if(action.startsWith('INVITATION_')) return 'INVITATION';
  if(action.startsWith('LIBRARY_')) return 'LIBRARY_ITEM';
  if(action.startsWith('PROMO_')) return 'PROMO_CODE';
  if(action==='SUBSCRIPTION_SETTINGS_UPDATE') return 'SUBSCRIPTION_SETTINGS';
  return 'POST_TARGET';
}
const mutationOutcomes:readonly AdminAuditOutcome[]=['DB_COMMITTED','NO_CHANGE','CLEANUP_PENDING','QUEUE_RECONCILE_PENDING'];
const observationOutcomes:readonly AdminAuditOutcome[]=['REJECTED','FAILED','UNKNOWN'];
function parseEvent(input:unknown, observation:boolean) {
  if(!input || typeof input!=='object' || Array.isArray(input) ||
    Object.keys(input).some(k=>!['action','subjectId','targetUserId','reason','outcome'].includes(k))) throw new AdminAuditInputError();
  const raw=input as Record<string,unknown>;
  if(typeof raw.action!=='string' || !(adminAuditActions as readonly string[]).includes(raw.action) ||
    typeof raw.reason!=='string' || !(adminAuditReasons as readonly string[]).includes(raw.reason) ||
    typeof raw.outcome!=='string' || !(observation?observationOutcomes:mutationOutcomes).includes(raw.outcome as AdminAuditOutcome)) throw new AdminAuditInputError();
  const action=raw.action as AdminAuditAction,reason=raw.reason as AdminAuditReason,outcome=raw.outcome as AdminAuditOutcome;
  if(!observation) {
    // Committed database changes do not certify downstream cleanup/delivery.
    const allowed = action==='USER_DELETE' ? ['CLEANUP_PENDING'] :
      action==='POST_RESCHEDULE' ? ['QUEUE_RECONCILE_PENDING','NO_CHANGE'] : ['DB_COMMITTED','NO_CHANGE'];
    if(!allowed.includes(outcome)) throw new AdminAuditInputError();
  }
  const kind=subjectKind(action), subjectRef=internalRef(kind,raw.subjectId);
  let targetUserRef:string|null=null;
  if(kind==='USER'){
    if(raw.targetUserId!==undefined && raw.targetUserId!==raw.subjectId)throw new AdminAuditInputError();
    targetUserRef=subjectRef;
  }else if(kind==='POST_TARGET'){
    targetUserRef=internalRef('USER',raw.targetUserId);
  }else if(raw.targetUserId!==undefined){
    targetUserRef=internalRef('USER',raw.targetUserId);
  }
  return { action,reason,outcome,subjectRef,targetUserRef };
}
async function assertOperationUnused(tx:AuthTransaction,operationId:string) {
  let records:{operationId:string}[];
  try { records=await tx.select({operationId:adminAuditEvents.operationId}).from(adminAuditEvents)
    .where(eq(adminAuditEvents.operationId,operationId)).limit(1); }
  catch { throw new AdminAuditUnavailableError(); }
  if(records.length)throw new AdminAuditConflictError();
}
async function append(tx:AuthTransaction,actorId:string,operationId:string,relatedOperationId:string|null,input:unknown,observation:boolean) {
  const row={operationId,relatedOperationId,actorRef:adminAuditUserRef(actorId),...parseEvent(input,observation)};
  let inserted:{operationId:string}[];
  try { inserted=await tx.insert(adminAuditEvents).values(row)
    .onConflictDoNothing({target:adminAuditEvents.operationId}).returning({operationId:adminAuditEvents.operationId}); }
  catch { throw new AdminAuditUnavailableError(); }
  // A concurrent conflict must abort the enclosing mutation; never silently
  // accept an existing row and commit a second business mutation.
  if(inserted.length!==1 || inserted[0].operationId!==operationId)throw new AdminAuditConflictError();
}

// One append is mandatory on every successfully returning domain transaction.
// A duplicate stable operation ID is rejected (not a replay of a prior HTTP
// response). Fresh HTTP requests with fresh IDs are NOT domain-idempotent.
// Callers MUST use only this tx for ALL audited DB changes (no nested tx).
export async function withAuditedAdmin<T>(request:Request,operationId:string,
  work:(tx:AuthTransaction,actorId:string)=>Promise<{result:T;event:AdminAuditMutation}>):Promise<T> {
  const id=requireOperationId(operationId);
  return withAdmin(request,async(tx,actorId)=>{
    await assertOperationUnused(tx,id);
    const change=await work(tx,actorId);
    if(!change || !Object.hasOwn(change,'event'))throw new AdminAuditInputError();
    await append(tx,actorId,id,null,change.event,false);
    return change.result;
  });
}

// System-only lifecycle action; never attributes an automatic retirement to
// the administrator who originally scheduled it. The caller owns the tx.
export async function auditCatalogExpiration(tx:AuthTransaction,sourceId:string):Promise<void>{
  await append(tx,'system:catalog-expiry',randomUUID(),null,{action:'LIBRARY_EXPIRE',subjectId:sourceId,reason:'CATALOG_EXPIRY',outcome:'DB_COMMITTED'},false);
}

// The existing admin reschedule path holds the authorized actor transaction
// while updatePost opens its independent inner mutation transaction. Only
// this server-created, one-use capability may carry that actor into the
// *actual* inner write. Do not append the evidence in the outer transaction,
// or re-lock its actor from the inner connection. This is not an A03 fix.
declare const adminRescheduleAuditBrand: unique symbol;
export type AdminRescheduleAuditCapability = Readonly<{ [adminRescheduleAuditBrand]: true }>;
type RescheduleAuditContext = {
  actorId:string; targetUserId:string; operationId:string; actorTx:AuthTransaction;
  used:boolean; completed:boolean;
};
const rescheduleAudits = new WeakMap<AdminRescheduleAuditCapability,RescheduleAuditContext>();

export async function withAdminRescheduleAudit<T>(request:Request,targetUserId:string,
  work:(actorTx:AuthTransaction,actorId:string,audit:AdminRescheduleAuditCapability)=>Promise<T>):Promise<T> {
  return withAdmin(request,async(actorTx,actorId)=>{
    // The target ID comes from the route but the domain still verifies that
    // it identifies an eligible owned USER; it never becomes a caller-supplied actor.
    adminAuditUserRef(targetUserId);
    const audit=Object.freeze({}) as AdminRescheduleAuditCapability;
    const context:RescheduleAuditContext={actorId,targetUserId,operationId:requireOperationId(randomUUID()),actorTx,used:false,completed:false};
    rescheduleAudits.set(audit,context);
    try {
      const result=await work(actorTx,actorId,audit);
      if(!context.completed)throw new AdminAuditInputError();
      return result;
    } finally { rescheduleAudits.delete(audit); }
  });
}

// Work must use the exact tx supplied here. The callback executes in the
// already-open domain transaction, not in another connection. Failure of
// the append throws before the domain tx returns, so neither selected row
// nor queue mirror can be reported committed.
export async function auditedRescheduleInTx<T extends {changed:boolean}>(tx:AuthTransaction,
  audit:AdminRescheduleAuditCapability,targetUserId:string,subjectId:string,work:()=>Promise<T>):Promise<T> {
  const context=rescheduleAudits.get(audit);
  if(!context || context.used || context.actorTx===tx || context.actorId===targetUserId || context.targetUserId!==targetUserId)
    throw new AdminAuditInputError();
  const live=()=>{if(rescheduleAudits.get(audit)!==context)throw new AdminAuditInputError();};
  context.used=true;
  await assertOperationUnused(tx,context.operationId);
  live();
  const result=await work();
  live();
  if(!result || typeof result.changed!=='boolean')throw new AdminAuditInputError();
  await append(tx,context.actorId,context.operationId,null,{
    action:'POST_RESCHEDULE',subjectId,targetUserId,reason:'SCHEDULE_CHANGE',
    outcome:result.changed?'QUEUE_RECONCILE_PENDING':'NO_CHANGE',
  },false);
  live();
  context.completed=true;
  return result;
}

// Distinct event UUID + correlation of an independently observed failure or
// unknown result, never a business mutation or an update of the old event.
// Do not use for unauthorized or unverified targets, or guess a failure
// merely because the HTTP response was lost. No public POST endpoint.
export async function recordAdminAuditObservation(request:Request,operationId:string,relatedOperationId:string,
  event:AdminAuditObservation):Promise<void> {
  const id=requireOperationId(operationId), related=requireOperationId(relatedOperationId);
  if(id===related)throw new AdminAuditInputError();
  await withAdmin(request,async(tx,actorId)=>{
    await assertOperationUnused(tx,id);
    await append(tx,actorId,id,related,event,true);
  });
}

const selection={
  operationId:adminAuditEvents.operationId,relatedOperationId:adminAuditEvents.relatedOperationId,
  actorRef:adminAuditEvents.actorRef,subjectRef:adminAuditEvents.subjectRef,targetUserRef:adminAuditEvents.targetUserRef,
  action:adminAuditEvents.action,reason:adminAuditEvents.reason,outcome:adminAuditEvents.outcome,
  occurredAt:adminAuditEvents.occurredAt,
};
function filters(url:string){
  const search=new URL(url).searchParams;
  const keys=['limit','cursor','action','outcome','targetUserRef','actorRef'];
  for(const key of search.keys()){
    if(!keys.includes(key)||search.getAll(key).length!==1)throw new AdminAuditInputError();
  }
  const limitText=search.get('limit')??'50';
  if(!/^[1-9]\d{0,2}$/.test(limitText)||Number(limitText)>100)throw new AdminAuditInputError();
  const action=search.get('action'),outcome=search.get('outcome'),targetUserRef=search.get('targetUserRef'),actorRef=search.get('actorRef');
  if(action!==null && !(adminAuditActions as readonly string[]).includes(action) ||
    outcome!==null && !(adminAuditOutcomes as readonly string[]).includes(outcome) ||
    targetUserRef!==null && !refPattern.test(targetUserRef) || actorRef!==null && !refPattern.test(actorRef))throw new AdminAuditInputError();
  const cursor=search.get('cursor');
  let boundary:{at:Date;id:string}|null=null;
  if(cursor!==null){
    const parts=cursor.split('@');
    if(parts.length!==2 || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(parts[0]))throw new AdminAuditInputError();
    const at=new Date(parts[0]);
    if(!Number.isFinite(+at) || at.toISOString()!==parts[0])throw new AdminAuditInputError();
    boundary={at,id:requireOperationId(parts[1])};
  }
  return {limit:Number(limitText),action:action as AdminAuditAction|null,outcome:outcome as AdminAuditOutcome|null,targetUserRef,actorRef,boundary};
}

export async function listAdminAudit(request:Request):Promise<{events:AdminAuditEventDto[];nextCursor:string|null}>{
  return withAdmin(request,async tx=>{
    const f=filters(request.url);
    const rows=await tx.select(selection).from(adminAuditEvents).where(and(
      f.action===null?undefined:eq(adminAuditEvents.action,f.action),
      f.outcome===null?undefined:eq(adminAuditEvents.outcome,f.outcome),
      f.targetUserRef===null?undefined:eq(adminAuditEvents.targetUserRef,f.targetUserRef),
      f.actorRef===null?undefined:eq(adminAuditEvents.actorRef,f.actorRef),
      f.boundary===null?undefined:or(lt(adminAuditEvents.occurredAt,f.boundary.at),and(
        eq(adminAuditEvents.occurredAt,f.boundary.at),lt(adminAuditEvents.operationId,f.boundary.id))),
    )).orderBy(desc(adminAuditEvents.occurredAt),desc(adminAuditEvents.operationId)).limit(f.limit+1);
    const events=rows.slice(0,f.limit).map(row=>({...row,occurredAt:row.occurredAt.toISOString()}));
    const last=events.at(-1);
    return {events,nextCursor:rows.length>f.limit&&last?last.occurredAt+'@'+last.operationId:null};
  });
}
