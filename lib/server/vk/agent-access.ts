import { requireOwnerProviderAccess } from '../auth/access.ts';

export function requireVkConnectionAccess(identity: { email: string }): void {
  if (process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED !== 'true') {
    requireOwnerProviderAccess(identity);
  }
}
