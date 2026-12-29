import { requireOwnerProviderAccess } from '../auth/access.ts';
import type { AnalyticsCollectionStatus, AnalyticsProvider } from '../../contracts/analytics.ts';
import { vkAnalyticsEnabled } from './repository.ts';

// A display hint scoped to this authenticated viewer, never an authorization.
// Send no identity for other accounts. An unknown configuration also hides controls.
export function analyticsCollectionViewer(identity: { id: string; email: string }): string | null {
  try {
    requireOwnerProviderAccess(identity);
    return identity.id;
  } catch {
    return null;
  }
}

// A safe display capability only. Never return credentials, claim a webhook is
// delivering, check provider connectivity, or grant collection to another user.
export function analyticsCollectionStatus(identity:{id:string;email:string},provider:AnalyticsProvider,env:Record<string,string|undefined>=process.env):AnalyticsCollectionStatus {
  if(analyticsCollectionViewer(identity)!==identity.id)return 'OWNER_ONLY';
  if(provider==='telegram') {
    return /^[A-Za-z0-9_-]{1,256}$/.test(env.TELEGRAM_ANALYTICS_WEBHOOK_SECRET??'')?'CONFIGURED_UNVERIFIED':'NOT_CONFIGURED';
  }
  if(provider==='vk') {
    if(!vkAnalyticsEnabled(env))return 'DISABLED';
    const token=env.VK_SERVICE_TOKEN??'';
    return token&&token.length<=8192&&!/[\x00-\x20\x7f]/.test(token)?'OWNER_CAN_REQUEST':'NOT_CONFIGURED';
  }
  const token=(env.MAX_BOT_TOKEN??'').trim();
  return token&&token.length<=4096&&!/[\x00-\x20\x7f]/.test(token)?'OWNER_CAN_REQUEST':'NOT_CONFIGURED';
}
