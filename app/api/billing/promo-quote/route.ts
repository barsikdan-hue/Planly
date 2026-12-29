import { promoQuotePost } from '../../../../lib/server/billing/promo-quote.ts';
export async function POST(request:Request) { return promoQuotePost(request); }
