import {requireApiOwner} from '../../../../lib/server/auth/owner.ts';
import {ForbiddenError,requireOwnerProviderAccess} from '../../../../lib/server/auth/access.ts';
import {analyticsRefreshSchema} from '../../../../lib/contracts/analytics.ts';
import {refreshMaxAnalytics,refreshVkAnalytics} from '../../../../lib/server/analytics/refresh.ts';
import {analyticsCollectionViewer} from '../../../../lib/server/analytics/collection-viewer.ts';
import {maxAgentAnalyticsEnabled} from '../../../../lib/server/analytics/max-agent-guard.ts';
import {refreshMaxAgentAnalytics} from '../../../../lib/server/analytics/max-agent.ts';
import {vkAnalyticsEnabled} from '../../../../lib/server/analytics/repository.ts';
import {analyticsApiError,analyticsJson,requireAnalyticsRefreshRequest} from '../../../../lib/server/analytics/http.ts';
import {PayloadLimitError,readBoundedJson} from '../../../../lib/server/analytics/body.ts';
export async function POST(request:Request):Promise<Response> {
  try{
    const owner=await requireApiOwner(request),isOwner=analyticsCollectionViewer(owner)===owner.id;
    if(!isOwner&&!maxAgentAnalyticsEnabled())requireOwnerProviderAccess(owner);
    requireAnalyticsRefreshRequest(request);
    // Bind only the agent button to the currently authenticated actor. This is
    // never a selector: a stale tab cannot trigger collection as a new session.
    const expected=request.headers.get('X-Lentaro-Analytics-Actor');
    if(isOwner?expected!==null:expected!==owner.id)throw new ForbiddenError();
    const input=analyticsRefreshSchema.parse(await readBoundedJson(request.body,4096));
    if(!isOwner){if(input.provider!=='max')throw new ForbiddenError();return analyticsJson(await refreshMaxAgentAnalytics(owner,request,input));}
    requireOwnerProviderAccess(owner);
    if(input.provider==='vk'&&!vkAnalyticsEnabled())return analyticsJson({error:'VK collection is not enabled'},503);
    return analyticsJson(await (input.provider==='vk'?refreshVkAnalytics(owner.id,input):refreshMaxAnalytics(owner.id,input)));
  }catch(error){return error instanceof PayloadLimitError?analyticsJson({error:'Payload too large'},413):analyticsApiError(error);}
}
