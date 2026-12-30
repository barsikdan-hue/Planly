// Current owned account/grant metadata only. Never return tokens or use a fake
// video scope merely to advertise eligibility or mint an action receipt.
import { eq } from 'drizzle-orm';
import type { getDb } from '../../../db/index.ts';
import { users,socialAccounts,vkCredentials } from '../../../db/schema.ts';
import type { AuthTransaction } from '../auth/admin.ts';
import { getVkConfig } from '../vk/config.ts';
import { canManageVkConnections } from '../vk/agent-access.ts';
import { inspectVkProductCredentialIdentity } from './product-credentials.ts';
export async function readCombinedVkAccountGrant(db:ReturnType<typeof getDb>|AuthTransaction,user:typeof users.$inferSelect,account:typeof socialAccounts.$inferSelect,now=Date.now()){
  try{
    const destination=account.providerAccountId,groupId=typeof destination==='string'?-Number(destination):0;
    if(account.userId!==user.id||account.provider!=='VK'||!Number.isSafeInteger(groupId)||groupId<=0||String(-groupId)!==destination)return null;
    const [credential]=await db.select().from(vkCredentials).where(eq(vkCredentials.accountId,account.id));if(!credential)return null;
    return inspectVkProductCredentialIdentity({owner_id:user.id,email:user.email,role:user.role,access_state:user.accessState,auth_initialized:user.authInitialized,
      access_expires_at:user.accessExpiresAt,provider:account.provider,enabled:account.enabled,connection_status:account.connectionStatus,provider_account_id:destination,
      binding_revision:account.bindingRevision,connection_generation:account.connectionGeneration,ciphertext:credential.ciphertext,iv:credential.iv,tag:credential.tag,key_version:credential.keyVersion,
      expires_at:credential.expiresAt,refresh_state:credential.refreshState},{userId:user.id,accountId:account.id,groupId,bindingRevision:account.bindingRevision,connectionGeneration:account.connectionGeneration},getVkConfig(),now,canManageVkConnections(user));
  }catch{return null;}
}
