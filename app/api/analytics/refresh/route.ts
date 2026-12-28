import {requireApiOwner} from '../../../../lib/server/auth/owner.ts';
import {requireOwnerProviderAccess} from '../../../../lib/server/auth/access.ts';
import {analyticsRefreshSchema} from '../../../../lib/contracts/analytics.ts';
import {refreshMaxAnalytics,refreshVkAnalytics} from '../../../../lib/server/analytics/refresh.ts';
import {vkAnalyticsEnabled} from '../../../../lib/server/analytics/repository.ts';
import {analyticsApiError,analyticsJson,requireAnalyticsRefreshRequest} from '../../../../lib/server/analytics/http.ts';
import {PayloadLimitError,readBoundedJson} from '../../../../lib/server/analytics/body.ts';
export async function POST(request:Request):Promise<Response> {
  try{const owner=await requireApiOwner(request);requireOwnerProviderAccess(owner);requireAnalyticsRefreshRequest(request);const input=analyticsRefreshSchema.parse(await readBoundedJson(request.body,4096));if(input.provider==='vk'&&!vkAnalyticsEnabled())return analyticsJson({error:'VK collection is not enabled'},503);return analyticsJson(await (input.provider==='vk'?refreshVkAnalytics(owner.id,input):refreshMaxAnalytics(owner.id,input)));}
  catch(error){return error instanceof PayloadLimitError?analyticsJson({error:'Payload too large'},413):analyticsApiError(error);}
}
