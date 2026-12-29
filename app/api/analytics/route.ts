import {requireApiOwner} from '../../../lib/server/auth/owner.ts';
import {listAnalytics} from '../../../lib/server/analytics/repository.ts';
import {analyticsCollectionStatus} from '../../../lib/server/analytics/collection-viewer.ts';
import {analyticsApiError,analyticsJson,analyticsQuery} from '../../../lib/server/analytics/http.ts';
export async function GET(request:Request):Promise<Response> {
  try{const owner=await requireApiOwner(request);const query=analyticsQuery(request);const data=await listAnalytics(owner.id,query,new Date());return analyticsJson({...data,collectionStatus:analyticsCollectionStatus(owner,query.provider)});}catch(error){return analyticsApiError(error);}
}
