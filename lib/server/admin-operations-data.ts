import { sql } from 'drizzle-orm';
import {
  operationProviders, operationPublicationStatuses, operationPublicationIssues, operationErrorTypes,
  operationReceiptStatuses, operationSubscriptionStatuses,
  type AdminOperationsPublications, type AdminOperationsPublication, type AdminOperationsBilling,
  type AdminOperationsBillingSummary, type AdminOperationsInvoice, type AdminOperationsConnection,
  type AdminOperationProvider,
} from '../contracts/admin-operations.ts';
import type { BillingMode } from '../contracts/billing.ts';

export class AdminOperationsInputError extends Error {
  constructor() { super('ADMIN_OPERATIONS_INVALID'); }
}
type OperationsKind = 'publications'|'billing';
type PublicationFilter = 'all'|'attention'|'queue';
export type OperationsPage = {limit:number;filter:PublicationFilter;mode:BillingMode|null;cursor:{at:string;id:string}|null};

function invalid():never { throw new Error('ADMIN_OPERATIONS_INVALID_DB_RESULT'); }
function id(value:unknown):string {
  if(typeof value!=='string'||value.length<1||value.length>256||/[\u0000-\u001f\u007f]/.test(value)) return invalid();
  return value;
}
function exactCursorAt(value:unknown):string {
  if(typeof value!=='string'||!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value)) return invalid();
  const ms=value.slice(0,23)+'Z';
  const date=new Date(ms);
  if(!Number.isFinite(date.getTime())||date.toISOString()!==ms)return invalid();
  return value;
}
function time(value:unknown):string {
  const d=value instanceof Date?value:typeof value==='string'?new Date(value):new Date(NaN);
  if(!Number.isFinite(d.getTime()))return invalid();
  return d.toISOString();
}
function optionalTime(value:unknown):string|null {return value===null?null:time(value);}
function enumeration<const T extends readonly string[]>(value:unknown,values:T):T[number] {
  if(typeof value!=='string'||!values.includes(value))return invalid();
  return value as T[number];
}
function modeValue(value:unknown):BillingMode {return enumeration(value,['TEST','LIVE']);}
function provider(value:unknown):AdminOperationProvider {
  return enumeration(value,['TELEGRAM','MAX','VK']).toLowerCase() as AdminOperationProvider;
}
function bool(value:unknown):boolean {return typeof value==='boolean'?value:invalid();}
function nonNegative(value:unknown):number {
  const n=typeof value==='string'&&/^(?:0|[1-9]\d*)$/.test(value)?Number(value):value;
  if(typeof n!=='number'||!Number.isSafeInteger(n)||n<0)return invalid();
  return n;
}
function decimal(value:unknown):string {
  if(typeof value!=='string'||! /^(?:0|[1-9]\d*)$/.test(value))return invalid();
  return value;
}
function cursorKey(kind:OperationsKind,page:OperationsPage):string {return kind==='publications'?kind+':'+page.filter:kind+':'+page.mode;}
function encodeCursor(kind:OperationsKind,page:OperationsPage,row:Record<string,unknown>):string {
  const at=exactCursorAt(row.cursor_at), key=id(row.id);
  if(at.slice(0,23)+'Z'!==time(kind==='publications'?row.updated_at:row.created_at))return invalid();
  return Buffer.from(JSON.stringify([cursorKey(kind,page),at,key])).toString('base64url');
}

export function parseOperationsPage(url:string,kind:OperationsKind,configuredMode:BillingMode|null):OperationsPage {
  const search=new URL(url).searchParams;
  const allowed=kind==='publications'?['limit','cursor','filter']:['limit','cursor','mode'];
  for(const key of search.keys())if(!allowed.includes(key)||search.getAll(key).length!==1)throw new AdminOperationsInputError();
  const limitText=search.get('limit')??'50';
  if(!/^[1-9]\d{0,2}$/.test(limitText)||Number(limitText)>100)throw new AdminOperationsInputError();
  const page:OperationsPage={limit:Number(limitText),filter:'all',mode:null,cursor:null};
  try {
    page.filter=enumeration(search.get('filter')??'all',['all','attention','queue']);
    page.mode=kind==='billing'?(search.has('mode')?modeValue(search.get('mode')):configuredMode):null;
    const raw=search.get('cursor');
    if(raw!==null) {
      if(!raw||raw.length>2048||! /^[A-Za-z0-9_-]+$/.test(raw)||Buffer.from(raw,'base64url').toString('base64url')!==raw)throw new Error();
      const parts:unknown=JSON.parse(Buffer.from(raw,'base64url').toString('utf8'));
      if(!Array.isArray(parts)||parts.length!==3||parts[0]!==cursorKey(kind,page))throw new Error();
      page.cursor={at:exactCursorAt(parts[1]),id:id(parts[2])};
      if(kind==='billing'&&(page.mode===null||! /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(page.cursor.id)))throw new Error();
    }
  } catch {throw new AdminOperationsInputError();}
  return page;
}

// Current database metadata for managed agents only, aligned with dashboard
// denominator. No caption, account/destination ID, raw provider message, token,
// URL, or credentials. One bounded keyset page; individual publication rows,
// not target aggregates. Cursor preserves PostgreSQL microseconds.
export function publicationPageSql(ownerEmail:string,blocked:boolean,page:OperationsPage) {
  const boundary=page.cursor?sql`AND (updated_at,id) < (${page.cursor.at}::timestamptz,${page.cursor.id}::text)`:sql``;
  return sql`
    WITH clock AS (SELECT transaction_timestamp() AS ts),
    scoped AS (
      SELECT p.id,p.user_id,p.provider,p.status,p.scheduled_at,p.next_retry_at,p.last_attempt_at,
        p.updated_at,p.attempt_count,p.normalized_error_type AS error_type,
        (t.id IS NOT NULL AND po.id IS NOT NULL AND a.id IS NOT NULL) AS scope_consistent,
        (t.id IS NOT NULL AND po.id IS NOT NULL AND a.id IS NOT NULL AND t.active IS TRUE
          AND po.status='READY' AND t.scheduled_at IS NOT NULL AND p.scheduled_at IS NOT NULL AND p.scheduled_at=t.scheduled_at) AS target_current,
        (t.id IS NOT NULL AND po.id IS NOT NULL AND a.id IS NOT NULL AND p.status='PUBLISHED'
          AND p.published_at IS NOT NULL AND p.published_at<=clock.ts
          AND p.provider_remote_id IS NOT NULL AND trim(p.provider_remote_id)<>'') AS has_recorded_receipt,
        (p.status='FAILED' AND p.provider_error_code='AMBIGUOUS_DELIVERY') IS TRUE AS ambiguous,
        (p.status='PUBLISHED' AND (p.published_at IS NULL OR p.published_at>clock.ts
          OR p.provider_remote_id IS NULL OR trim(p.provider_remote_id)='')) AS incomplete_receipt,
        CASE WHEN p.scheduled_at IS NOT NULL THEN GREATEST(p.scheduled_at,p.next_retry_at) END AS due_at,
        clock.ts
      FROM publications p
      JOIN users u ON u.id=p.user_id AND u.role='USER' AND u.auth_initialized AND lower(trim(u.email))<>${ownerEmail}
      LEFT JOIN post_targets t ON t.id=p.post_target_id AND t.post_id=p.post_id
      LEFT JOIN posts po ON po.id=p.post_id AND po.user_id=p.user_id
      LEFT JOIN social_accounts a ON a.id=t.social_account_id AND a.user_id=p.user_id AND a.provider=p.provider
      CROSS JOIN clock
    ), classified AS (
      SELECT scoped.*,CASE
        WHEN ambiguous THEN 'AMBIGUOUS'
        WHEN NOT scope_consistent THEN 'SCOPE_MISMATCH'
        WHEN incomplete_receipt THEN 'INCOMPLETE_RECEIPT'
        WHEN status='PUBLISHING' THEN 'PUBLISHING'
        WHEN target_current AND status='REQUIRES_RECONNECT' THEN 'RECONNECT'
        WHEN target_current AND status='BILLING_HOLD' THEN 'BILLING_HOLD'
        WHEN target_current AND status='FAILED' THEN 'FAILED'
        WHEN target_current AND status IN ('SCHEDULED','QUEUED') AND due_at<=ts AND ${blocked} THEN 'DUE_WHILE_BLOCKED'
        WHEN target_current AND status IN ('SCHEDULED','QUEUED') AND ts-due_at>=interval '15 minutes' THEN 'OVERDUE'
        ELSE NULL END AS issue
      FROM scoped
    )
    SELECT id,user_id,provider,status,scheduled_at,next_retry_at,last_attempt_at,updated_at,attempt_count,
      error_type,issue,target_current,scope_consistent,has_recorded_receipt,
      to_char(updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
    FROM classified
    WHERE CASE ${page.filter}::text WHEN 'attention' THEN issue IS NOT NULL
      WHEN 'queue' THEN status IN ('SCHEDULED','QUEUED','PUBLISHING','REQUIRES_RECONNECT','BILLING_HOLD') AND (target_current OR status='PUBLISHING')
      ELSE TRUE END
      ${boundary}
    ORDER BY updated_at DESC,id DESC LIMIT ${page.limit+1}
  `;
}

export function billingPageSql(ownerEmail:string,page:OperationsPage) {
  const boundary=page.cursor?sql`AND (i.created_at,i.id) < (${page.cursor.at}::timestamptz,${page.cursor.id}::uuid)`:sql``;
  return sql`
    WITH clock AS (SELECT transaction_timestamp() AS ts),
    ledger AS (
      SELECT i.id,i.user_id,i.mode,i.amount_kopeks,i.currency,i.status,i.created_at,
        p.confirmed_at,b.starts_at,b.ends_at,e.paid_through,
        CASE
          WHEN i.status='PENDING' AND p.id IS NULL THEN 'PENDING'
          WHEN i.status='CONFIRMED' AND p.id IS NOT NULL AND p.confirmed_at<=clock.ts
            AND i.amount_kopeks>0 AND i.currency='RUB' THEN 'LOCAL_CONFIRMED'
          ELSE 'INCONSISTENT' END AS receipt_status,
        CASE
          WHEN p.id IS NULL AND i.status='PENDING' THEN 'NO_LOCAL_PERIOD'
          WHEN i.status<>'CONFIRMED' OR p.id IS NULL OR p.confirmed_at>clock.ts OR b.payment_id IS NULL
            OR e.user_id IS NULL OR e.paid_through<b.ends_at THEN 'INCONSISTENT'
          WHEN b.starts_at<=clock.ts AND clock.ts<b.ends_at AND clock.ts<e.paid_through THEN 'ACTIVE_LOCAL_PERIOD'
          WHEN b.ends_at<=clock.ts THEN 'EXPIRED_LOCAL_PERIOD'
          WHEN b.starts_at>clock.ts THEN 'FUTURE_LOCAL_PERIOD'
          ELSE 'INCONSISTENT' END AS subscription_status
      FROM billing_invoices i
      JOIN users u ON u.id=i.user_id AND u.role='USER' AND u.auth_initialized AND lower(trim(u.email))<>${ownerEmail}
      LEFT JOIN billing_payments p ON p.invoice_id=i.id AND p.user_id=i.user_id AND p.mode=i.mode
      LEFT JOIN billing_periods b ON b.payment_id=p.id AND b.user_id=p.user_id AND b.mode=p.mode
      LEFT JOIN billing_entitlements e ON e.user_id=i.user_id AND e.mode=i.mode
      CROSS JOIN clock
      WHERE i.mode::text=${page.mode} ${boundary}
      ORDER BY i.created_at DESC,i.id DESC LIMIT ${page.limit+1}
    )
    SELECT ledger.*,to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_at
    FROM ledger ORDER BY created_at DESC,id DESC
  `;
}

// Same receipt and registered-user scope as the existing dashboard. A selected
// LIVE ledger is a local recorded value even while TEST is configured; it does
// not assert gateway reconciliation, cash receipts or refunds/net revenue.
export function billingSummarySql(ownerEmail:string,mode:BillingMode) {
  return sql`
    WITH clock AS (
      SELECT transaction_timestamp() AS ts,
        (date_trunc('month',transaction_timestamp() AT TIME ZONE 'Europe/Moscow') AT TIME ZONE 'Europe/Moscow') AS month_start
    ), selected_invoices AS MATERIALIZED (
      SELECT i.id,i.user_id,i.mode,i.amount_kopeks,i.status,i.created_at
      FROM billing_invoices i
      JOIN users u ON u.id=i.user_id AND u.role='USER' AND u.auth_initialized AND lower(trim(u.email))<>${ownerEmail}
      WHERE i.mode::text=${mode} AND i.currency='RUB' AND i.amount_kopeks>0
    ), ledger AS MATERIALIZED (
      SELECT i.user_id,i.mode,i.amount_kopeks,i.created_at,p.id AS payment_id,p.confirmed_at
      FROM selected_invoices i
      JOIN billing_payments p ON p.invoice_id=i.id AND p.user_id=i.user_id AND p.mode=i.mode
      CROSS JOIN clock
      WHERE i.status='CONFIRMED' AND p.confirmed_at <= clock.ts
    ), paid AS (
      SELECT DISTINCT l.user_id FROM ledger l
      JOIN billing_periods b ON b.payment_id=l.payment_id AND b.user_id=l.user_id AND b.mode=l.mode
      JOIN billing_entitlements e ON e.user_id=l.user_id AND e.mode=l.mode
      CROSS JOIN clock
      WHERE b.starts_at <= clock.ts AND clock.ts < b.ends_at AND clock.ts < e.paid_through
    ), invoice_cohort AS (
      SELECT DISTINCT i.user_id FROM selected_invoices i CROSS JOIN clock
      WHERE i.created_at>=clock.month_start AND i.created_at<=clock.ts
    ), qualifying_ledger AS MATERIALIZED (
      -- A receipt confirmed before its own invoice was created cannot prove
      -- conversion or a coherent paid term. Keep existing gross ledger totals
      -- intact, but exclude that inconsistent record from this measurement.
      SELECT * FROM ledger WHERE confirmed_at>=created_at
    ), invoice_confirmed_cohort AS (
      SELECT DISTINCT q.user_id FROM qualifying_ledger q CROSS JOIN clock
      WHERE q.created_at>=clock.month_start AND q.created_at<=clock.ts
    ), terms AS MATERIALIZED (
      SELECT q.user_id,q.mode,q.payment_id,q.confirmed_at,b.starts_at,b.ends_at
      FROM qualifying_ledger q
      JOIN billing_periods b ON b.payment_id=q.payment_id AND b.user_id=q.user_id AND b.mode=q.mode
      WHERE b.starts_at>=q.confirmed_at AND b.ends_at>b.starts_at
    ), ranked_receipts AS (
      -- Rank all locally confirmed receipts first, even inconsistent ones.
      -- Never skip an incomplete first receipt and call a later one the first.
      SELECT l.*,row_number() OVER (PARTITION BY l.user_id ORDER BY l.confirmed_at,l.payment_id) AS ordinal,
        count(*) OVER (PARTITION BY l.user_id,l.confirmed_at) AS same_instant
      FROM ledger l
    ), first_terms AS MATERIALIZED (
      SELECT f.user_id,f.mode,f.payment_id,t.starts_at,t.ends_at,
        (f.same_instant=1 AND t.payment_id IS NOT NULL AND NOT EXISTS (
          SELECT 1 FROM terms oth WHERE oth.user_id=f.user_id AND oth.mode=f.mode AND oth.payment_id<>f.payment_id
            AND oth.starts_at<t.ends_at AND oth.ends_at>t.starts_at
        )) IS TRUE AS assessable
      FROM ranked_receipts f LEFT JOIN terms t ON t.payment_id=f.payment_id AND t.user_id=f.user_id AND t.mode=f.mode
      WHERE f.ordinal=1
    ), matured AS MATERIALIZED (
      SELECT f.user_id,f.mode,f.payment_id,f.ends_at FROM first_terms f CROSS JOIN clock
      WHERE f.assessable AND f.ends_at<=clock.ts
    ), renewed AS (
      SELECT m.user_id FROM matured m WHERE EXISTS (
        SELECT 1 FROM terms n WHERE n.user_id=m.user_id AND n.mode=m.mode AND n.payment_id<>m.payment_id
          AND n.starts_at=m.ends_at AND n.confirmed_at<=m.ends_at
          AND NOT EXISTS (SELECT 1 FROM terms overlap_term WHERE overlap_term.user_id=n.user_id AND overlap_term.mode=n.mode
            AND overlap_term.payment_id<>n.payment_id AND overlap_term.starts_at<n.ends_at AND overlap_term.ends_at>n.starts_at)
      )
    )
    SELECT (clock.month_start AT TIME ZONE 'Europe/Moscow')::date::text AS month,
      (SELECT count(*)::text FROM paid) AS paid_count,
      (SELECT count(*)::text FROM ledger WHERE confirmed_at>=clock.month_start) AS receipt_count,
      (SELECT coalesce(sum(amount_kopeks::numeric),0)::text FROM ledger WHERE confirmed_at>=clock.month_start) AS gross_kopeks,
      (SELECT count(*)::text FROM invoice_cohort) AS invoice_users,
      (SELECT count(*)::text FROM invoice_confirmed_cohort) AS invoice_confirmed_users,
      (SELECT count(*)::text FROM matured) AS renewal_matured_users,
      (SELECT count(*)::text FROM renewed) AS renewal_contiguous_users,
      (SELECT count(*)::text FROM first_terms WHERE assessable AND ends_at>clock.ts) AS renewal_immature_users,
      (SELECT count(*)::text FROM first_terms WHERE NOT assessable) AS renewal_unassessable_users
    FROM clock
  `;
}

export function shapePublicationPage(rows:Record<string,unknown>[],clock:Date,blocked:boolean,page:OperationsPage):AdminOperationsPublications {
  if(rows.length>page.limit+1)return invalid();
  const items:AdminOperationsPublication[]=rows.slice(0,page.limit).map(row=>({
    id:id(row.id),userId:id(row.user_id),provider:provider(row.provider),status:enumeration(row.status,operationPublicationStatuses),
    scheduledAt:optionalTime(row.scheduled_at),nextRetryAt:optionalTime(row.next_retry_at),lastAttemptAt:optionalTime(row.last_attempt_at),
    updatedAt:time(row.updated_at),attemptCount:nonNegative(row.attempt_count),issue:row.issue===null?null:enumeration(row.issue,operationPublicationIssues),
    errorType:row.error_type===null?null:enumeration(row.error_type,operationErrorTypes),targetCurrent:bool(row.target_current),
    scopeConsistent:bool(row.scope_consistent),hasRecordedReceipt:bool(row.has_recorded_receipt),
    retryEligible:false,retryReason:blocked?'DISPATCH_BLOCKED':'NOT_AVAILABLE',
  }));
  return {asOf:time(clock),dispatchBlocked:blocked,scope:'CURRENT_DATABASE_UNCLASSIFIED',items,
    nextCursor:rows.length>page.limit?encodeCursor('publications',page,rows[page.limit-1]):null};
}

export function shapeBillingSummary(row:Record<string,unknown>,clock:Date):AdminOperationsBillingSummary {
  const monthStartMoscow=new Intl.DateTimeFormat('sv-SE',{timeZone:'Europe/Moscow',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock).slice(0,7)+'-01';
  if(row.month!==monthStartMoscow)return invalid();
  const confirmedReceiptCount=nonNegative(row.receipt_count),grossConfirmedKopeks=decimal(row.gross_kopeks);
  if((confirmedReceiptCount===0)!==(grossConfirmedKopeks==='0'))return invalid();
  const invoiceUsers=nonNegative(row.invoice_users),confirmedUsers=nonNegative(row.invoice_confirmed_users);
  const maturedUsers=nonNegative(row.renewal_matured_users),renewedWithoutGapUsers=nonNegative(row.renewal_contiguous_users);
  const notMaturedUsers=nonNegative(row.renewal_immature_users),unassessableUsers=nonNegative(row.renewal_unassessable_users);
  const percent=(n:number,d:number)=>{
    if(n>d)return invalid();
    return d===0?null:Math.round(n/d*1000)/10;
  };
  if(!Number.isSafeInteger(maturedUsers+notMaturedUsers+unassessableUsers))return invalid();
  return {monthStartMoscow,recordedActivePaidUsers:nonNegative(row.paid_count),confirmedReceiptCount,grossConfirmedKopeks,
    analytics:{scope:'LOCAL_LEDGER_SELECTED_MODE_CURRENT_AGENTS',
      invoiceConversion:{invoiceUsers,confirmedUsers,percent:percent(confirmedUsers,invoiceUsers)},
      firstPaidPeriodRenewal:{maturedUsers,renewedWithoutGapUsers,notMaturedUsers,unassessableUsers,percent:percent(renewedWithoutGapUsers,maturedUsers)},
    }};
}
export function shapeBillingPage(rows:Record<string,unknown>[],clock:Date,configuredMode:BillingMode|null,page:OperationsPage,summary:AdminOperationsBillingSummary|null):AdminOperationsBilling {
  if(rows.length>page.limit+1||page.mode===null&&(rows.length||summary!==null)||page.mode!==null&&summary===null)return invalid();
  const items:AdminOperationsInvoice[]=rows.slice(0,page.limit).map(row=>{
    const mode=modeValue(row.mode);if(mode!==page.mode)return invalid();
    const amountKopeks=nonNegative(row.amount_kopeks);if(amountKopeks===0||row.currency!=='RUB')return invalid();
    return {id:id(row.id),userId:id(row.user_id),mode,amountKopeks,currency:'RUB',
      status:enumeration(row.status,['PENDING','CONFIRMED']),createdAt:time(row.created_at),
      confirmedAt:optionalTime(row.confirmed_at),startsAt:optionalTime(row.starts_at),endsAt:optionalTime(row.ends_at),
      paidThrough:optionalTime(row.paid_through),receiptStatus:enumeration(row.receipt_status,operationReceiptStatuses),
      subscriptionStatus:enumeration(row.subscription_status,operationSubscriptionStatuses)};
  });
  return {asOf:time(clock),mode:page.mode,configuredMode,status:page.mode===null?'CONFIG_UNAVAILABLE':'LOCAL_LEDGER_ONLY',
    items,nextCursor:rows.length>page.limit?encodeCursor('billing',page,rows[page.limit-1]):null,providerReconciled:false,summary};
}

export function connectionsSql(ownerEmail:string) {
  return sql`SELECT a.provider,a.connection_status,a.enabled,count(*)::text AS count
    FROM social_accounts a JOIN users u ON u.id=a.user_id
    WHERE u.role='USER' AND u.auth_initialized AND lower(trim(u.email))<>${ownerEmail}
    GROUP BY a.provider,a.connection_status,a.enabled`;
}
export function lastRecordedPublicationsSql(ownerEmail:string) {
  return sql`SELECT p.provider,max(p.published_at) AS last_recorded_at
    FROM publications p JOIN users u ON u.id=p.user_id
    JOIN post_targets t ON t.id=p.post_target_id AND t.post_id=p.post_id
    JOIN posts po ON po.id=p.post_id AND po.user_id=p.user_id
    JOIN social_accounts a ON a.id=t.social_account_id AND a.user_id=p.user_id AND a.provider=p.provider
    WHERE u.role='USER' AND u.auth_initialized AND lower(trim(u.email))<>${ownerEmail}
      AND p.status='PUBLISHED' AND p.published_at<=transaction_timestamp()
      AND p.provider_remote_id IS NOT NULL AND trim(p.provider_remote_id)<>''
    GROUP BY p.provider`;
}
export function shapeConnections(rows:Record<string,unknown>[]):AdminOperationsConnection[] {
  const result=operationProviders.map(provider=>({provider,connected:0,connectedEnabled:0,connectedDisabled:0,disconnected:0,error:0}));
  const seen=new Set<string>();
  for(const row of rows) {
    const p=provider(row.provider),s=enumeration(row.connection_status,['CONNECTED','DISCONNECTED','ERROR']).toLowerCase() as 'connected'|'disconnected'|'error';
    const enabled=bool(row.enabled),key=p+':'+s+':'+enabled;
    if(seen.has(key))return invalid();seen.add(key);
    const item=result.find(x=>x.provider===p)!,n=nonNegative(row.count);
    item[s]=nonNegative(item[s]+n);
    if(s==='connected') {
      const split=enabled?'connectedEnabled':'connectedDisabled';
      item[split]=nonNegative(item[split]+n);
    }
  }
  return result;
}
export function shapeLastRecordedPublications(rows:Record<string,unknown>[],clock:Date):Record<AdminOperationProvider,string|null> {
  const result:Record<AdminOperationProvider,string|null>={telegram:null,max:null,vk:null};
  for(const row of rows) {
    const p=provider(row.provider),date=time(row.last_recorded_at);
    if(result[p]!==null||date>time(clock))return invalid();
    result[p]=date;
  }
  return result;
}
