import {requireApiOwner} from '../../../lib/server/auth/owner.ts';
import {listAnalytics} from '../../../lib/server/analytics/repository.ts';
import {analyticsCollectionStatus} from '../../../lib/server/analytics/collection-viewer.ts';
import {maxAgentAnalyticsEnabled} from '../../../lib/server/analytics/max-agent-guard.ts';
import {maxAgentCollectionStatus} from '../../../lib/server/analytics/max-agent.ts';
import {analyticsApiError,analyticsJson,analyticsQuery} from '../../../lib/server/analytics/http.ts';
export async function GET(request:Request):Promise<Response> {
  try{const owner=await requireApiOwner(request);const query=analyticsQuery(request);const data=await listAnalytics(owner.id,query,new Date());const status=analyticsCollectionStatus(owner,query.provider);const collectionStatus=status==='OWNER_ONLY'&&query.provider==='max'&&maxAgentAnalyticsEnabled()?await maxAgentCollectionStatus(owner,request):status;return analyticsJson({...data,collectionStatus});}catch(error){return analyticsApiError(error);}
}
