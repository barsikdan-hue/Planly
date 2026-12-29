import { adminOperationsReply } from '../../../../../lib/server/admin-operations-route.ts';
import { readAdminOperationsBilling } from '../../../../../lib/server/admin-operations.ts';
export const dynamic = 'force-dynamic';
export function GET(request:Request) {return adminOperationsReply(()=>readAdminOperationsBilling(request));}
