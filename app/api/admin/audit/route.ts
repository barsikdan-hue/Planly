import { AdminAuditInputError, listAdminAudit } from '../../../../lib/server/auth/admin-audit.ts';
import { ForbiddenError } from '../../../../lib/server/auth/access.ts';
import { UnauthorizedError } from '../../../../lib/server/auth/owner.ts';

function response(data:unknown,status=200) {
  return Response.json(data,{status,headers:{'cache-control':'private, no-store','referrer-policy':'no-referrer'}});
}
export async function GET(request:Request) {
  try {return response(await listAdminAudit(request));}
  catch(error) {
    if(error instanceof UnauthorizedError)return response({code:'UNAUTHORIZED'},401);
    if(error instanceof ForbiddenError)return response({code:'FORBIDDEN'},403);
    if(error instanceof AdminAuditInputError)return response({code:'ADMIN_AUDIT_INVALID'},400);
    // SQL errors may contain query parameters. Neither raw error logging nor
    // generic apiError is safe here; classify only, without content.
    return response({code:'ADMIN_AUDIT_UNAVAILABLE'},500);
  }
}
