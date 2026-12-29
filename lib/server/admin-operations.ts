import type { AdminOperationsStatus } from '../contracts/admin-operations.ts';
import { dashboardBillingMode } from './admin-dashboard-readonly.ts';
import { withAdminOperationsRead } from './auth/admin-operations-readonly.ts';
import {
  AdminOperationsInputError,parseOperationsPage,publicationPageSql,billingPageSql,billingSummarySql,
  shapePublicationPage,shapeBillingPage,shapeBillingSummary,connectionsSql,shapeConnections,
  lastRecordedPublicationsSql,shapeLastRecordedPublications,
} from './admin-operations-data.ts';
import { publicationBlocked } from './publication-interlock.ts';
import { createPublicationProducerConnection } from './scheduler/redis.ts';
import { probeAdminRedis } from './admin-redis-probe.ts';

export async function readAdminOperationsPublications(request:Request) {
  return withAdminOperationsRead(request,async(tx,email,clock)=>{
    const page=parseOperationsPage(request.url,'publications',null),blocked=publicationBlocked();
    const result=await tx.execute(publicationPageSql(email,blocked,page));
    return shapePublicationPage(result.rows,clock,blocked,page);
  });
}
export async function readAdminOperationsBilling(request:Request) {
  return withAdminOperationsRead(request,async(tx,email,clock)=>{
    const configuredMode=dashboardBillingMode(),page=parseOperationsPage(request.url,'billing',configuredMode);
    if(page.mode===null)return shapeBillingPage([],clock,configuredMode,page,null);
    const result=await tx.execute(billingPageSql(email,page));
    const summary=await tx.execute(billingSummarySql(email,page.mode));
    if(summary.rows.length!==1)throw new Error('ADMIN_OPERATIONS_INVALID_DB_RESULT');
    return shapeBillingPage(result.rows,clock,configuredMode,page,shapeBillingSummary(summary.rows[0],clock));
  });
}
export async function readAdminOperationsStatus(request:Request):Promise<AdminOperationsStatus> {
  const started=performance.now();
  const current=await withAdminOperationsRead(request,async(tx,email,clock)=>{
    if(new URL(request.url).search)throw new AdminOperationsInputError();
    const connections=await tx.execute(connectionsSql(email));
    const recorded=await tx.execute(lastRecordedPublicationsSql(email));
    return {asOf:clock.toISOString(),connections:shapeConnections(connections.rows),
      lastRecordedPublicationAt:shapeLastRecordedPublications(recorded.rows,clock)};
  });
  // Only after authenticated, authorized DB reads. Never probe external
  // providers, process tables or Docker. This is Redis transport, not queue or
  // worker liveness, and config blocking does not prove a process is stopped.
  const redis=await probeAdminRedis(createPublicationProducerConnection);
  const blocked=publicationBlocked(),mem=process.memoryUsage();
  return {...current,...redis,database:'REACHABLE',dispatch:blocked?'BLOCKED':'ENABLED_CONFIG',
    workerAdmission:blocked?'BLOCKED_CONFIG':'ENABLED_CONFIG',queue:'UNKNOWN',worker:'UNKNOWN',
    provider:'NOT_CHECKED',billingMode:dashboardBillingMode(),host:null,
    webProcess:{rssBytes:mem.rss,heapUsedBytes:mem.heapUsed,uptimeSeconds:process.uptime()},
    responseMs:Math.round((performance.now()-started)*10)/10};
}
