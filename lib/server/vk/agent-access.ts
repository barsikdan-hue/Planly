import { and, eq } from 'drizzle-orm';
import { getDb } from '../../../db/index.ts';
import { socialAccounts, users, vkCredentials } from '../../../db/schema.ts';
import { hasManualAccess } from '../../manual-access.ts';
import { ForbiddenError } from '../auth/access.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { getOwnerEmail } from '../env.ts';
import type { PublishInput } from '../connectors/types.ts';

export function vkAgentConnectionsEnabled(): boolean {
  return process.env.LENTARO_VK_AGENT_CONNECTIONS_ENABLED === 'true';
}

export function canManageVkConnections(identity: { email: string }): boolean {
  return vkAgentConnectionsEnabled() || identity.email === getOwnerEmail();
}

export function requireVkConnectionAccess(identity: { email: string }): void {
  if (!canManageVkConnections(identity)) throw new ForbiddenError();
}

export async function beginVkAgentHandoff<T>(userId: string, input: PublishInput, start: () => Promise<T>, checkBilling?: (tx: AuthTransaction) => Promise<boolean>) {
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
    if (checkBilling && !await checkBilling(tx)) return null;
    const outcome = start().then(value => ({ ok: true as const, value }), error => ({ ok: false as const, error }));
    return { outcome };
  });
}
