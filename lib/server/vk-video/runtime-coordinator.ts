// Existing worker maintenance only. No live VK transport in this slice.
// Future registered product runtime owns admitted due-stage processing.
import { and, asc, eq, gt, notInArray } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { publications, vkVideoPublicationStages } from '../../../db/schema.ts';
import { publicationBlocked } from '../publication-interlock.ts';
import { registeredVkVideoRuntime, vkVideoRuntimeAvailable } from './runtime-shell.ts';
import { quarantineOriginalVkVideoStage } from './stage-repository.ts';
const BATCH_LIMIT=5;
let recoveryCursor:string|null=null;
export async function maintainVkVideoStages():Promise<{scanned:number;processed:number;failed:number}> {
  if(publicationBlocked())return {scanned:0,processed:0,failed:0};
  const runtime=registeredVkVideoRuntime();
  if(vkVideoRuntimeAvailable()&&runtime)return runtime.continueDue(BATCH_LIMIT);
  // If a former version left active stages when this feature became OFF,
  // quarantine originals only. Existing terminal evidence is never reopened.
  // No stage rows on ordinary current runtime, so this is a bounded read.
  const rows=await getDb().select({publicationId:vkVideoPublicationStages.publicationId}).from(vkVideoPublicationStages)
    .innerJoin(publications,eq(vkVideoPublicationStages.publicationId,publications.id))
    .where(and(eq(publications.status,'PUBLISHING'),notInArray(vkVideoPublicationStages.phase,['PUBLISHED','CANCELLED','REVIEW_REQUIRED','AMBIGUOUS_DELIVERY']),
      recoveryCursor===null?undefined:gt(vkVideoPublicationStages.publicationId,recoveryCursor)))
    .orderBy(asc(vkVideoPublicationStages.publicationId)).limit(BATCH_LIMIT);
  // An unquarantinable historical row must not starve other owners forever.
  // Cursor only optimizes bounded inspection, never authorizes or retries IO.
  recoveryCursor=rows.at(-1)?.publicationId??null;
  let processed=0,failed=0;
  for(const row of rows){
    if(publicationBlocked())break;
    try{const result=await getDb().transaction(tx=>quarantineOriginalVkVideoStage(tx,row.publicationId,'FEATURE_DISABLED'));
      if(result.kind==='STAGED')processed++;else failed++;
    }catch{failed++;}
  }
  return {scanned:rows.length,processed,failed};
}
