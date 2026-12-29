import { listSubscriptionSettings, updateSubscriptionSettings, subscriptionError, subscriptionJson } from '../../../../lib/server/billing/admin-subscription.ts';
export async function GET(request:Request) {
  try { return subscriptionJson(await listSubscriptionSettings(request)); } catch (error) { return subscriptionError(error); }
}
export async function PATCH(request:Request) {
  try { return subscriptionJson(await updateSubscriptionSettings(request)); } catch (error) { return subscriptionError(error); }
}
