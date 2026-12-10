import { and, eq } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { socialAccounts, users, vkCredentials } from '../../../db/schema.ts';
import { hasManualAccess } from '../../manual-access.ts';
import { requireOwnerProviderAccess } from '../auth/access.ts';
import type { PublishInput } from '../connectors/types.ts';

export function vkAgentConnectionsEnabled(): boolean {
  return process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED === 'true';
}

export function requireVkConnectionAccess(identity: { email: string }): void {
  if (!vkAgentConnectionsEnabled()) {
    requireOwnerProviderAccess(identity);
  }
}

export async function beginVkAgentHandoff<T>(userId: string, input: PublishInput, start: () => Promise<T>) {
  const { socialAccountId, destinationId, bindingRevision } = input;
  if (!vkAgentConnectionsEnabled() || input.provider !== 'VK' || !socialAccountId ||
      !destinationId || bindingRevision === undefined) return null;

  return getDb().transaction(async tx => {
    const [user] = await tx.select().from(users).where(eq(users.id, userId)).for('update');
    if (!user?.authInitialized || user.accessState !== 'ACTIVE' || !hasManualAccess(user)) return null;
    const [account] = await tx.select({ id: socialAccounts.id }).from(socialAccounts)
      .innerJoin(vkCredentials, eq(vkCredentials.accountId, socialAccounts.id))
      .where(and(eq(socialAccounts.id, socialAccountId), eq(socialAccounts.userId, userId),
        eq(socialAccounts.provider, 'VK'), eq(socialAccounts.enabled, true),
        eq(socialAccounts.connectionStatus, 'CONNECTED'), eq(socialAccounts.providerAccountId, destinationId),
        eq(socialAccounts.bindingRevision, bindingRevision), eq(vkCredentials.refreshState, 'READY')))
      .for('update', { of: socialAccounts });
    if (!account) return null;
    const outcome = start().then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
    return { outcome };
  });
}
