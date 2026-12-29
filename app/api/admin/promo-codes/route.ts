import { listPromoCodes, createPromoCode, subscriptionError, subscriptionJson } from '../../../../lib/server/billing/admin-subscription.ts';
export async function GET(request:Request) {
  try { return subscriptionJson(await listPromoCodes(request)); } catch (error) { return subscriptionError(error); }
}
export async function POST(request:Request) {
  try { return subscriptionJson(await createPromoCode(request),201); } catch (error) { return subscriptionError(error); }
}
