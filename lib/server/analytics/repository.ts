import {and,eq,gte,lte,sql} from 'drizzle-orm';
import {getDb} from '../../../db/index.ts';
import {posts,postTargets,publications,socialAccounts,publicationMetrics} from '../../../db/schema.ts';
import {isCount,legacyTelegramDestination,numericDestination,parseTelegramPrimaryId,publicationWindow,summarizeObserved,validMaxMessageId,safeAnalyticsUrl,parseVkWallIdentity} from '../../analytics.ts';
import type {AnalyticsDto,AnalyticsError,AnalyticsMetric,AnalyticsQuery,MetricObservation} from '../../contracts/analytics.ts';

export function vkAnalyticsEnabled(env:Record<string,string|undefined>=process.env):boolean{return env.LENTARO_VK_ANALYTICS_ENABLED==='true';}
const providerFor=(provider:AnalyticsQuery['provider'])=>provider==='vk'?'VK' as const:provider==='max'?'MAX' as const:'TELEGRAM' as const;
const metricFor=(provider:typeof publications.$inferSelect.provider):AnalyticsMetric=>provider==='TELEGRAM'?'reactions':'views';
const sourceFor=(provider:typeof publications.$inferSelect.provider)=>provider==='MAX'?'MAX_MESSAGE' as const:provider==='VK'?'VK_WALL_POST' as const:'TELEGRAM_AGGREGATE' as const;
export type AnalyticsTx = Parameters<Parameters<ReturnType<typeof getDb>['transaction']>[0]>[0];
export type OwnedObservation = {userId:string;publicationId:string;accountId:string;destinationId:string;remoteMessageId:string;metric:AnalyticsMetric;value:number;observedAt:Date;providerEventAt:Date|null;updateId:number|null};
export async function analyticsCohort(userId:string,query:AnalyticsQuery,now:Date) {
  const window=publicationWindow(query.period,now);
  return getDb().select({publication:publications,account:socialAccounts,metric:publicationMetrics,text:sql<string>`left(coalesce(${postTargets.textOverride},${posts.baseText}),200)`}).from(publications)
    .innerJoin(posts,eq(posts.id,publications.postId)).innerJoin(postTargets,eq(postTargets.id,publications.postTargetId))
    .innerJoin(socialAccounts,eq(socialAccounts.id,postTargets.socialAccountId)).leftJoin(publicationMetrics,eq(publicationMetrics.publicationId,publications.id))
    .where(and(eq(publications.userId,userId),eq(posts.userId,userId),eq(socialAccounts.userId,userId),eq(publications.provider,providerFor(query.provider)),query.provider==='vk'?eq(socialAccounts.provider,'VK'):query.provider==='max'?eq(socialAccounts.provider,'MAX'):undefined,query.provider==='vk'||query.provider==='max'?eq(postTargets.postId,publications.postId):undefined,eq(publications.status,'PUBLISHED'),gte(publications.publishedAt,window.from),lte(publications.publishedAt,window.through)));
}
export function publicationIdentity(publication:typeof publications.$inferSelect): {remoteId:string;destinationId:string|null} | null {
  const raw=publication.providerRemoteId;
  if(!raw)return null;
  if(publication.provider==='TELEGRAM') {
    const remoteId=parseTelegramPrimaryId(raw);
    if(!remoteId)return null;
    const destinationId=publication.analyticsDestinationId??legacyTelegramDestination(publication.providerUrl,remoteId);
    return {remoteId,destinationId:destinationId?.startsWith('-100')&&numericDestination(destinationId)?destinationId:null};
  }
  if(publication.provider==='VK') {
    const identity=parseVkWallIdentity(raw);
    if(!identity||(publication.analyticsDestinationId!=null&&publication.analyticsDestinationId!==identity.destinationId)||(publication.socialBindingDestinationId!=null&&publication.socialBindingDestinationId!==identity.destinationId))return null;
    return identity;
  }
  return publication.provider==='MAX'&&validMaxMessageId(raw)?{remoteId:raw,destinationId:publication.analyticsDestinationId}:null;
}
export async function listAnalytics(userId:string,query:AnalyticsQuery,now:Date):Promise<AnalyticsDto> {
  const cohort=await analyticsCohort(userId,query,now);
  const rows=cohort.map(({publication,metric,text})=>{
    const identity=publicationIdentity(publication);
    const metricMatches=!!identity&&!!metric&&metric.remoteMessageId===identity.remoteId&&(!identity.destinationId||metric.destinationId===identity.destinationId)&&metric.metric===metricFor(providerFor(query.provider))&&(query.provider!=='vk'||metric.source==='VK_WALL_POST')&&(query.provider!=='max'||metric.source==='MAX_MESSAGE');
    const value=metricMatches&&isCount(metric?.value)?metric.value:null;
    const observedAt=value!==null&&metric?.observedAt?metric.observedAt.toISOString():null;
    const coverage:MetricObservation['coverage']=value!==null?'AVAILABLE':!identity||(query.provider!=='max'&&!identity.destinationId)?'IDENTITY_UNPROVEN':metricMatches?metric!.coverage:'NO_DATA';
    return {publicationId:publication.id,text,publishedAt:publication.publishedAt!.toISOString(),providerUrl:safeAnalyticsUrl(publication.providerUrl,query.provider),primaryMessageOnly:query.provider==='telegram'&&!!publication.providerRemoteId?.includes(','),metric:{value,observedAt,coverage,stale:!!observedAt&&now.getTime()-Date.parse(observedAt)>86400000,collectionError:metricMatches?metric!.collectionError:null}};
  });
  rows.sort((a,b)=> a.metric.value===null&&b.metric.value!==null?1:b.metric.value===null&&a.metric.value!==null?-1:(b.metric.value??0)-(a.metric.value??0)||Date.parse(b.publishedAt)-Date.parse(a.publishedAt)||a.publicationId.localeCompare(b.publicationId));
  return {...query,...(query.provider==='vk'?{collectionEnabled:vkAnalyticsEnabled()}:{}),pageSize:20,eligibleCount:rows.length,...summarizeObserved(rows.map(r=>r.metric.value)),rows:rows.slice(query.page*20,(query.page+1)*20),asOf:now.toISOString()};
}

async function lockOwned(tx:AnalyticsTx,input:Omit<OwnedObservation,'value'|'observedAt'|'providerEventAt'|'updateId'>) {
  const [row]=await tx.select({publication:publications,account:socialAccounts}).from(publications)
    .innerJoin(postTargets,eq(postTargets.id,publications.postTargetId)).innerJoin(socialAccounts,eq(socialAccounts.id,postTargets.socialAccountId)).innerJoin(posts,eq(posts.id,publications.postId))
    .where(and(eq(publications.id,input.publicationId),eq(publications.userId,input.userId),eq(posts.userId,input.userId),eq(socialAccounts.userId,input.userId),eq(socialAccounts.id,input.accountId),eq(publications.status,'PUBLISHED'),eq(postTargets.postId,publications.postId)))
    .for('update',{of:[publications,socialAccounts]});
  if(!row||row.account.provider!==row.publication.provider||!row.account.enabled||row.account.connectionStatus!=='CONNECTED'||row.account.providerAccountId!==input.destinationId)return null;
  const identity=publicationIdentity(row.publication);
  if(!identity||identity.remoteId!==input.remoteMessageId||(identity.destinationId&&identity.destinationId!==input.destinationId)||(row.publication.provider!=='MAX'&&!identity.destinationId)||input.metric!==metricFor(row.publication.provider))return null;
  return row;
}
export async function saveObservation(tx:AnalyticsTx,input:OwnedObservation):Promise<boolean> {
  if(!isCount(input.value))return false;
  const row=await lockOwned(tx,input);if(!row)return false;
  const [previous]=await tx.select().from(publicationMetrics).where(eq(publicationMetrics.publicationId,input.publicationId));
  if(input.providerEventAt&&previous?.providerEventAt&&(input.providerEventAt<previous.providerEventAt||(input.providerEventAt.getTime()===previous.providerEventAt.getTime()&&(input.updateId??-1)<=(previous.lastUpdateId??-1))))return false;
  const values={publicationId:input.publicationId,remoteMessageId:input.remoteMessageId,destinationId:input.destinationId,metric:input.metric,source:sourceFor(row.publication.provider),value:input.value,coverage:'AVAILABLE' as const,observedAt:input.observedAt,providerEventAt:input.providerEventAt,lastUpdateId:input.updateId,collectionError:null,attemptedAt:input.observedAt,nextAttemptAt:new Date(input.observedAt.getTime()+900000)};
  await tx.insert(publicationMetrics).values(values).onConflictDoUpdate({target:publicationMetrics.publicationId,set:values});return true;
}
export type CollectionResult = Omit<OwnedObservation,'value'|'observedAt'|'providerEventAt'|'updateId'> & {coverage:MetricObservation['coverage'];value:number|null;error:AnalyticsError|null};
export async function saveCollectionResult(input:CollectionResult,now:Date):Promise<boolean> {
  return getDb().transaction(tx=>saveCollectionResultInTransaction(tx,input,now));
}
// Caller must have admitted the exact owned observation in this transaction.
export async function saveCollectionResultInTransaction(tx:AnalyticsTx,input:CollectionResult,now:Date):Promise<boolean> {
    if(input.value!==null&&!input.error)return saveObservation(tx,{...input,value:input.value,observedAt:now,providerEventAt:null,updateId:null});
    const row=await lockOwned(tx,input);if(!row)return false;
    const values={publicationId:input.publicationId,remoteMessageId:input.remoteMessageId,destinationId:input.destinationId,metric:input.metric,source:sourceFor(row.publication.provider),coverage:input.coverage,collectionError:input.error,attemptedAt:now,nextAttemptAt:new Date(now.getTime()+900000)};
    // Error/absent observations never erase a known value or its original timestamp.
    await tx.insert(publicationMetrics).values(values).onConflictDoUpdate({target:publicationMetrics.publicationId,set:{
      // A definitive reply can classify an unmeasured row; neither failures nor missing data overwrite a measured count.
      ...(input.error?{}:{coverage:sql`case when ${publicationMetrics.value} is null then ${input.coverage} else ${publicationMetrics.coverage} end`}),
      collectionError:input.error,attemptedAt:now,nextAttemptAt:values.nextAttemptAt,
    }});return true;
}
