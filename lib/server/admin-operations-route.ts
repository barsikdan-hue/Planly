import { AdminOperationsInputError } from './admin-operations-data.ts';
import { ForbiddenError } from './auth/access.ts';
import { UnauthorizedError } from './auth/owner.ts';
function reply(data:unknown,status:number) {
  return Response.json(data,{status,headers:{'cache-control':'private, no-store','referrer-policy':'no-referrer'}});
}
export async function adminOperationsReply(work:()=>Promise<unknown>):Promise<Response> {
  try{return reply(await work(),200);}
  catch(error) {
    if(error instanceof UnauthorizedError)return reply({error:'Unauthorized'},401);
    if(error instanceof ForbiddenError)return reply({error:'Forbidden'},403);
    if(error instanceof AdminOperationsInputError)return reply({error:'Некорректный фильтр или страница.'},422);
    return reply({error:'Данные временно недоступны.'},503);
  }
}
