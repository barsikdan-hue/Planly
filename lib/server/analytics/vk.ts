import { isCount, parseVkWallIdentity, record, type MaxMetricRead, type VkWallIdentity } from '../../analytics.ts';
import type { AnalyticsError } from '../../contracts/analytics.ts';
import { abortable, collectionDeadline, readBoundedJson } from './body.ts';

export {parseVkWallIdentity} from '../../analytics.ts';
const unavailable=(error:AnalyticsError|null):MaxMetricRead=>({coverage:'NO_DATA',value:null,error});
function matches(expected:VkWallIdentity):boolean {
  return parseVkWallIdentity(expected.remoteId)?.destinationId===expected.destinationId;
}

// Official VK API schema 5.199 wall.getById: response.items; wall item has
// owner_id, id and optional views.count. Never treat an absent field as zero.
export function parseVkViews(raw:unknown,expected:VkWallIdentity):MaxMetricRead {
  if(!matches(expected))return unavailable('INVALID_RESPONSE');
  const envelope=record(raw);
  if(!envelope||Object.hasOwn(envelope,'error'))return unavailable('INVALID_RESPONSE');
  const items=record(envelope.response)?.items;
  if(!Array.isArray(items))return unavailable('INVALID_RESPONSE');
  if(items.length===0)return unavailable('NOT_FOUND_OR_INACCESSIBLE');
  if(items.length!==1)return unavailable('INVALID_RESPONSE');
  const post=record(items[0]);
  const postId=expected.remoteId.split('_')[1];
  if(!post || !Number.isSafeInteger(post.owner_id) || String(post.owner_id)!==expected.destinationId ||
     !Number.isSafeInteger(post.id) || String(post.id)!==postId ||
     post.is_deleted===true || post.is_deleted===1 || (post.post_type!==undefined&&post.post_type!=='post'))return unavailable('INVALID_RESPONSE');
  if(post.views===undefined || post.views===null)return unavailable(null);
  const views=record(post.views)?.count;
  return isCount(views)?{coverage:'AVAILABLE',value:views,error:null}:unavailable('INVALID_RESPONSE');
}
function vkError(code:unknown):AnalyticsError {
  if(typeof code!=='number'||!Number.isSafeInteger(code))return 'INVALID_RESPONSE';
  if([5,7,15,27,28].includes(code))return 'ACCESS_DENIED';
  if([6,29].includes(code))return 'RATE_LIMITED';
  if([1,2,9,10].includes(code))return 'UNAVAILABLE';
  return 'INVALID_RESPONSE';
}
export type VkAnalyticsReader = {read(expected:VkWallIdentity,signal?:AbortSignal):Promise<MaxMetricRead>};
export function createVkAnalyticsReader(options:{token:string;fetcher?:typeof fetch;timeoutMs?:number}):VkAnalyticsReader {
  const fetcher=options.fetcher??fetch;const token=options.token;
  return {async read(expected,parent){
    if(!matches(expected))return unavailable('INVALID_RESPONSE');
    if(!token || token.length>8192 || /[\x00-\x20\x7f]/.test(token))return unavailable('ACCESS_DENIED');
    if(parent?.aborted)return unavailable('UNAVAILABLE');
    const deadline=collectionDeadline(Math.min(options.timeoutMs??10000,10000),parent);
    try {
      const body=new URLSearchParams({posts:expected.remoteId,v:'5.199',extended:'0',access_token:token});
      const response=await abortable(fetcher('https://api.vk.com/method/wall.getById',{method:'POST',redirect:'error',headers:{'Content-Type':'application/x-www-form-urlencoded'},body,signal:deadline.signal}),deadline.signal);
      if(!response.ok){
        await response.body?.cancel().catch(()=>{});
        return unavailable(response.status===401||response.status===403?'ACCESS_DENIED':response.status===404?'NOT_FOUND_OR_INACCESSIBLE':response.status===429?'RATE_LIMITED':response.status>=500?'UNAVAILABLE':'INVALID_RESPONSE');
      }
      let raw:unknown;
      try{raw=await abortable(readBoundedJson(response.body,1048576),deadline.signal);}
      catch{return unavailable(deadline.signal.aborted?'UNAVAILABLE':'INVALID_RESPONSE');}
      const envelope=record(raw);
      if(envelope&&Object.hasOwn(envelope,'error')){
        return unavailable(Object.hasOwn(envelope,'response')?'INVALID_RESPONSE':vkError(record(envelope.error)?.error_code));
      }
      return parseVkViews(raw,expected);
    }catch{return unavailable('UNAVAILABLE');}
    finally{deadline.dispose();}
  }};
}