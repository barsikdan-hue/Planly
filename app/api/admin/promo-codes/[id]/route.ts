import { updatePromoCode, subscriptionError, subscriptionJson } from '../../../../../lib/server/billing/admin-subscription.ts';
export async function PATCH(request:Request,context:{params:Promise<{id:string}>}) {
  try { return subscriptionJson(await updatePromoCode(request,(await context.params).id)); } catch(error) { return subscriptionError(error); }
}
