import type {MaxMetricRead} from '../../analytics.ts';
import type {RefreshSummary} from '../../contracts/analytics.ts';
import type {MaxAgentPublication} from './max-agent-guard.ts';

// The caller loads strictly owned, persisted targets and supplies guarded
// read/commit adapters. This path is manual, one bounded page at a time.
export async function collectMaxAgentPage(input:{now:number;rows:readonly {publication:MaxAgentPublication|null;nextAttemptAt:Date|null}[];nextPage:number|null;signal:AbortSignal;reserve:()=>Promise<boolean>;control:()=>Promise<boolean>;read:(publication:MaxAgentPublication)=>Promise<MaxMetricRead>;save:(publication:MaxAgentPublication,result:MaxMetricRead)=>Promise<boolean>}):Promise<RefreshSummary> {
 const r:RefreshSummary={checked:0,observed:0,unavailable:0,skipped:0,busy:false,nextPage:input.nextPage};
 const due=input.rows.slice(0,20).flatMap(row=>row.publication&&(!row.nextAttemptAt||row.nextAttemptAt.getTime()<=input.now)?[row.publication]:[]);
 r.skipped=input.rows.length-due.length;
 if(!due.length)return r;
 if(input.signal.aborted)return {...r,skipped:input.rows.length,agentError:'DEADLINE'};
 if(!await input.reserve())return {...r,skipped:input.rows.length,busy:true,agentError:'RATE_LIMITED',retryAfterSeconds:60};
 if(input.signal.aborted)return {...r,skipped:input.rows.length,agentError:'DEADLINE'};
 if(!await input.control())return {...r,unavailable:due.length,agentError:input.signal.aborted?'DEADLINE':'CONTROL_UNVERIFIED'};
 for(const publication of due){
  if(input.signal.aborted){r.agentError='DEADLINE';r.skipped++;continue;}
  r.checked++;
  let result:MaxMetricRead;
  try{result=await input.read(publication);}catch{result={coverage:'NO_DATA',value:null,error:'UNAVAILABLE'};}
  // A stale/aborted read is never committed, even as a successful observation.
  if(input.signal.aborted){r.unavailable++;r.agentError='DEADLINE';continue;}
  const saved=await input.save(publication,result);
  if(!saved){r.unavailable++;r.agentError='BINDING_CHANGED';break;}
  if(result.value!==null&&!result.error)r.observed++;else r.unavailable++;
 }
 // Once identity changes, do not attempt further provider reads for this page.
 r.skipped+=input.rows.length-r.checked-r.skipped;
 return r;
}
