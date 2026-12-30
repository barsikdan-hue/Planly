// Read-only existing per-account VK credential, for a future trusted product
// caller. No token refresh or provider request inside a video mutation stage.
import {createHash} from 'node:crypto';
import {getVkConfig} from '../vk/config.ts';
import {openVkPayload} from '../vk/crypto.ts';
import {withVkAccountLock,rowEnvelope} from '../vk/credentials.ts';
import {canManageVkConnections} from '../vk/agent-access.ts';
import {hasManualAccess} from '../../manual-access.ts';
import type {VkVideoScope} from './stage-machine.ts';
type CredentialRow={owner_id:string;email:string;role:string;access_state:string;auth_initialized:boolean;access_expires_at:Date|null;provider:string;enabled:boolean;connection_status:string;provider_account_id:string|null;binding_revision:number;connection_generation:number;ciphertext:string;iv:string;tag:string;key_version:string;expires_at:Date;refresh_state:string};
export type VkProductVideoCredential=Readonly<{scope:VkVideoScope;accessToken:string;refreshToken:string;scopes:readonly string[];expiresAtMs:number;generationSha256:string}>;
export type VkProductCredentialIdentity=Readonly<Pick<VkVideoScope,'userId'|'accountId'|'groupId'|'bindingRevision'|'connectionGeneration'>>;
export type VkProductCredentialMetadata=Readonly<Pick<VkProductVideoCredential,'scopes'|'expiresAtMs'|'generationSha256'>>;
type CredentialCore=Omit<VkProductVideoCredential,'scope'>;
const validId=(x:unknown):x is string=>typeof x==='string'&&/^[A-Za-z0-9._:-]{1,128}$/.test(x);
const nat=(x:unknown):x is number=>typeof x==='number'&&Number.isSafeInteger(x)&&x>=0;
const validSecret=(x:unknown):x is string=>typeof x==='string'&&x.length>0&&x.length<=16000&&!/[\s\x00-\x1f\x7f]/.test(x);
function inspectCredentialCore(row:CredentialRow,identity:VkProductCredentialIdentity,config:ReturnType<typeof getVkConfig>,now:number,connectionAllowed:boolean):CredentialCore|null{
  try{
    const expiry=new Date(row.expires_at).getTime();
    if(!connectionAllowed||!Number.isSafeInteger(now)||now<1||!validId(identity.userId)||!validId(identity.accountId)||!nat(identity.groupId)||identity.groupId<1||!nat(identity.bindingRevision)||!nat(identity.connectionGeneration)||row.owner_id!==identity.userId||row.provider!=='VK'||!row.enabled||row.connection_status!=='CONNECTED'||row.provider_account_id!==String(-identity.groupId)||row.binding_revision!==identity.bindingRevision||row.connection_generation!==identity.connectionGeneration||
      !row.auth_initialized||row.access_state!=='ACTIVE'||!hasManualAccess({role:row.role,accessExpiresAt:row.access_expires_at},new Date(now))||row.refresh_state!=='READY'||row.key_version!==config.keyVersion||!Number.isSafeInteger(expiry)||expiry<=now+30000)return null;
    const g=openVkPayload(rowEnvelope(row),{accountId:identity.accountId,provider:'VK',purpose:'CREDENTIALS'},config) as {accessToken?:unknown;refreshToken?:unknown;deviceId?:unknown;scopes?:unknown};
    const scopes=g?.scopes;
    if(!g||!validSecret(g.accessToken)||!validSecret(g.refreshToken)||!validSecret(g.deviceId)||!Array.isArray(scopes)||scopes.length>64||!scopes.every(s=>typeof s==='string'&&/^[a-z][a-z0-9_.-]{0,127}$/.test(s))||new Set(scopes).size!==scopes.length||!['wall','photos','groups','video'].every(x=>scopes.includes(x)))return null;
    const generationSha256=createHash('sha256').update(JSON.stringify([row.ciphertext,row.iv,row.tag,row.key_version,expiry])).digest('hex');
    return Object.freeze({accessToken:g.accessToken,refreshToken:g.refreshToken,scopes:Object.freeze([...scopes]) as readonly string[],expiresAtMs:expiry,generationSha256});
  }catch{return null;}
}
/** Account capability/admission needs no artificial publication/media scope.
 * Uses the identical authenticated ciphertext and current grant checks, and
 * returns only metadata. Never expose a decrypted token through this path. */
export function inspectVkProductCredentialIdentity(row:CredentialRow,identity:VkProductCredentialIdentity,config:ReturnType<typeof getVkConfig>,now:number,connectionAllowed:boolean):VkProductCredentialMetadata|null{
  const core=inspectCredentialCore(row,identity,config,now,connectionAllowed);return core?Object.freeze({scopes:core.scopes,expiresAtMs:core.expiresAtMs,generationSha256:core.generationSha256}):null;
}
export function inspectScopedVkCredential(row:CredentialRow,scope:VkVideoScope,config:ReturnType<typeof getVkConfig>,now:number,connectionAllowed:boolean):VkProductVideoCredential|null{
  const core=inspectCredentialCore(row,scope,config,now,connectionAllowed);return core?Object.freeze({scope,...core}):null;
}
export async function loadScopedVkProductVideoCredential(scope:VkVideoScope):Promise<VkProductVideoCredential|null>{
  try{
    // Same native account advisory lock as ordinary refresh/reconnect. This
    // loader is read-only and releases it before any caller's transport. A
    // standard rotation, if separately necessary, occurs before stage claim.
    return await withVkAccountLock(scope.accountId,async client=>{
      await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
      try{
        const q=await client.query<CredentialRow>(`SELECT u.id AS owner_id,u.email,u.role,u.access_state,u.auth_initialized,u.access_expires_at,
          a.provider,a.enabled,a.connection_status,a.provider_account_id,a.binding_revision,a.connection_generation,
          k.ciphertext,k.iv,k.tag,k.key_version,k.expires_at,k.refresh_state
          FROM social_accounts a JOIN users u ON a.user_id=u.id JOIN vk_credentials k ON k.account_id=a.id
          WHERE a.id=$1 AND a.user_id=$2`,[scope.accountId,scope.userId]);
        if(q.rows.length!==1)return null;
        const row=q.rows[0];
        return inspectScopedVkCredential(row,scope,getVkConfig(),Date.now(),canManageVkConnections(row));
      }finally{await client.query('ROLLBACK');}
    });
  }catch{return null;}
}
