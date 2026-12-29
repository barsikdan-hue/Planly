import { createHash, randomBytes } from 'node:crypto';
import type { PoolClient } from 'pg';
import { hasManualAccess } from '../../manual-access.ts';
import { getPool } from '../../../db/index.ts';
import { getVkConfig, vkVideoConsentPilotEnabled, VkOAuthError, type VkConfig, type VkOAuthDiagnostic } from './config.ts';
import { vkInvalidGrantReason, vkProviderFailureReason, vkTokenExchangeMetadata } from './diagnostics.ts';
import { openVkPayload, sealVkPayload } from './crypto.ts';
import { readVkAccount, rowEnvelope, withVkAccountLock } from './credentials.ts';
export { VkOAuthError } from './config.ts';

export type VkGrant = { accessToken: string; refreshToken: string; expiresIn: number; scopes: string[] };
export function parseVkGrant(raw: unknown): VkGrant {
  if (!raw || typeof raw !== 'object') throw new VkOAuthError('AUTH', { stage: 'GRANT_VALIDATION', reason: 'INVALID_RESPONSE' });
  const value = raw as Record<string, unknown>;
  if (value.error || typeof value.access_token !== 'string' || !value.access_token || value.access_token.length > 16000 || /[\s\x00-\x1f\x7f]/.test(value.access_token) || typeof value.refresh_token !== 'string' || !value.refresh_token || value.refresh_token.length > 16000 || /[\s\x00-\x1f\x7f]/.test(value.refresh_token) || typeof value.expires_in !== 'number' || !Number.isSafeInteger(value.expires_in) || value.expires_in <= 0 || value.expires_in > 31_536_000 || typeof value.scope !== 'string') throw new VkOAuthError('AUTH', { stage: 'GRANT_VALIDATION', reason: 'INVALID_RESPONSE' });
  const scopes = [...new Set(value.scope.split(/[\s,]+/).filter(Boolean))];
  if (!scopes.includes('wall') || !scopes.includes('photos')) throw new VkOAuthError('AUTH', { stage: 'GRANT_VALIDATION', reason: 'MISSING_PUBLISHING_SCOPES' });
  return { accessToken: value.access_token, refreshToken: value.refresh_token, expiresIn: value.expires_in, scopes };
}

export async function requestVkGrant(fields: Record<string, string>, config: VkConfig, priorScopes?: string[]): Promise<VkGrant> {
  try {
    const response = await fetch('https://id.vk.ru/oauth2/auth', { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ ...fields, client_id: config.clientId, service_token: config.serviceToken, redirect_uri: config.redirectUri }), redirect: 'error', signal: AbortSignal.timeout(15_000) });
    let raw: unknown;
    try { raw = await response.json(); }
    catch { throw new VkOAuthError('AUTH', { stage: 'TOKEN_EXCHANGE', reason: response.ok ? 'INVALID_RESPONSE' : 'HTTP_REJECTED' }); }
    if (!raw || typeof raw !== 'object') throw new VkOAuthError('AUTH', { stage: 'TOKEN_EXCHANGE', reason: response.ok ? 'INVALID_RESPONSE' : 'HTTP_REJECTED' });
    const value = raw as Record<string, unknown>;
    if (value.error) throw new VkOAuthError('AUTH', { stage: 'TOKEN_EXCHANGE', reason: vkProviderFailureReason(value.error) }, value.error === 'invalid_grant' ? vkInvalidGrantReason(value.error_description) : undefined,
      value.error === 'invalid_grant' && fields.grant_type === 'authorization_code' ? vkTokenExchangeMetadata(response.status, value.error_description) : undefined);
    if (!response.ok) throw new VkOAuthError('AUTH', { stage: 'TOKEN_EXCHANGE', reason: 'HTTP_REJECTED' });
    if (value.state !== undefined && value.state !== fields.state) throw new VkOAuthError('AUTH', { stage: 'TOKEN_EXCHANGE', reason: 'STATE_MISMATCH' });
    // A refresh may omit unchanged permissions; the initial grant must always be explicit.
    return parseVkGrant(priorScopes && value.scope === undefined ? { ...value, scope: priorScopes.join(' ') } : value);
  } catch (error) { throw error instanceof VkOAuthError ? error : new VkOAuthError('AUTH', { stage: 'TOKEN_EXCHANGE', reason: 'TRANSPORT_FAILED' }); }
}

function hashState(state: string) { return createHash('sha256').update(state).digest('hex'); }
function communityId(value: string): string {
  if (!/^[1-9]\d{0,14}$/.test(value) || !Number.isSafeInteger(Number(value))) throw new VkOAuthError('VALIDATION');
  return value;
}

async function lockVkOAuthUser(client: PoolClient, userId: string): Promise<number> {
  const { rows: [user] } = await client.query<{
    role: string; access_state: string; auth_initialized: boolean; access_expires_at: Date | null; session_version: number;
  }>('SELECT role,access_state,auth_initialized,access_expires_at,session_version FROM users WHERE id=$1 FOR UPDATE', [userId]);
  if (!user?.auth_initialized || user.access_state !== 'ACTIVE' ||
      !hasManualAccess({ role: user.role, accessExpiresAt: user.access_expires_at })) throw new VkOAuthError('AUTH');
  return user.session_version;
}

async function pilotBinding(client: PoolClient, account: Awaited<ReturnType<typeof readVkAccount>>, community: string, revision?: unknown) {
  if (!vkVideoConsentPilotEnabled() || !account.enabled || account.connection_status !== 'CONNECTED' ||
      account.provider_account_id !== `-${community}` || !Number.isSafeInteger(account.binding_revision) ||
      account.binding_revision < 0 || (revision !== undefined && account.binding_revision !== revision)) throw new VkOAuthError('STATE');
  // Call only inside the transaction already holding the user and account FOR UPDATE.
  // Creation, reconciliation, reschedule and temporary retry take the same user lock;
  // capturePublicationBinding additionally locks the account before inserting work.
  // Thus final read + credential/binding write cannot be overtaken by a new schedule.
  // Include all unresolved history, not just ready or active targets: e.g. a FAILED
  // row can be picked up by a retry; a PUBLISHING row may have dispatched remotely.
  const { rows } = await client.query<{pending: boolean}>(
    "SELECT EXISTS (SELECT 1 FROM publications p JOIN post_targets t ON p.post_target_id = t.id WHERE t.social_account_id=$1 AND p.status NOT IN ('PUBLISHED', 'CANCELLED')) AS pending",
    [account.id],
  );
  if (rows.length !== 1 || rows[0].pending !== false) throw new VkOAuthError('PENDING_PUBLICATIONS');
  return account.binding_revision;
}

export async function startVkOAuth(userId: string, accountId: string, intendedCommunityId: string, consent?: 'video'): Promise<{ authorizationUrl: string }> {
  return withVkAccountLock(accountId, async client => {
    await client.query('BEGIN');
    const sessionVersion = await lockVkOAuthUser(client, userId);
    const account = await readVkAccount(client, accountId, userId);
    const community = communityId(intendedCommunityId); const config = getVkConfig();
    if (consent !== undefined && consent !== 'video') throw new VkOAuthError('VALIDATION');
    const videoIntent = consent === 'video' ? { videoBindingRevision: await pilotBinding(client, account, community) } : {};
    const state = randomBytes(32).toString('base64url'); const verifier = randomBytes(48).toString('base64url');
    const envelope = sealVkPayload({ verifier, stateHash: hashState(state), userId, communityId: community, sessionVersion, ...videoIntent }, { accountId, provider: 'VK', purpose: 'OAUTH_INTENT' }, config);
    await client.query('DELETE FROM vk_oauth_intents WHERE account_id=$1', [accountId]);
    await client.query('INSERT INTO vk_oauth_intents(state_hash,user_id,account_id,community_id,ciphertext,iv,tag,key_version,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)', [hashState(state), userId, accountId, community, envelope.ciphertext, envelope.iv, envelope.tag, envelope.keyVersion, new Date(Date.now() + 10 * 60_000)]);
    await client.query('COMMIT');
    const url = new URL('https://id.vk.ru/authorize');
    // The independently provisioned accept app needs groups permission to prove
    // administration via groups.get. Keep ordinary production/legacy consent and
    // refresh credentials unchanged; only the explicit dedicated accept pilot widens consent.
    const groupsPilot = vkVideoConsentPilotEnabled() && config.clientId === '55005460' &&
      config.redirectUri === 'https://accept.lentaro.ru/api/social-accounts/vk/callback';
    const scope = ['wall', 'photos', ...(groupsPilot ? ['groups'] : []), ...(consent === 'video' ? ['video'] : [])].join(' ');
    url.search = new URLSearchParams({ response_type: 'code', client_id: config.clientId, redirect_uri: config.redirectUri, state, scope, code_challenge_method: 'S256', code_challenge: createHash('sha256').update(verifier).digest('base64url') }).toString();
    return { authorizationUrl: url.toString() };
  });
}

type IntentRow = { state_hash: string; user_id: string; account_id: string; community_id: string; ciphertext: string; iv: string; tag: string; key_version: string; expires_at: Date };
export async function completeVkOAuth(userId: string, input: { state: string; code: string; deviceId: string }, validateCommunity: (token: string, communityId: string, groupScopeGranted: boolean) => Promise<{ destinationId: string; displayName: string }>): Promise<'connected' | 'video-consent'> {
  if (!input.state || input.state.length > 256 || !input.code || input.code.length > 16000 || !input.deviceId || input.deviceId.length > 16000) throw new VkOAuthError('STATE', { stage: 'CALLBACK', reason: 'INVALID_RESPONSE' });
  let stage: VkOAuthDiagnostic['stage'] = 'OAUTH_INTENT';
  try {
    const stateHash = hashState(input.state);
    const found = await getPool().query<IntentRow>('SELECT account_id FROM vk_oauth_intents WHERE state_hash=$1 AND user_id=$2', [stateHash, userId]);
    if (!found.rows[0]) throw new VkOAuthError('STATE');
    const accountId = found.rows[0].account_id;
    return await withVkAccountLock(accountId, async client => {
      await client.query('BEGIN');
      const sessionVersion = await lockVkOAuthUser(client, userId);
      const account = await readVkAccount(client, accountId, userId);
      const result = await client.query<IntentRow>('SELECT * FROM vk_oauth_intents WHERE state_hash=$1 AND account_id=$2 AND user_id=$3 FOR UPDATE', [stateHash, accountId, userId]); const intent = result.rows[0];
      if (!intent || new Date(intent.expires_at).getTime() <= Date.now()) throw new VkOAuthError('STATE');
      const config = getVkConfig();
      const decrypted = openVkPayload(rowEnvelope(intent), { accountId, provider: 'VK', purpose: 'OAUTH_INTENT' }, config) as {
        verifier?: unknown; stateHash?: unknown; userId?: unknown; communityId?: unknown; sessionVersion?: unknown; videoBindingRevision?: unknown;
      };
      if (!decrypted || typeof decrypted.verifier !== 'string' || decrypted.stateHash !== stateHash || decrypted.userId !== userId ||
          decrypted.communityId !== intent.community_id || decrypted.sessionVersion !== sessionVersion) throw new VkOAuthError('STATE');
      const wantsVideo = Object.hasOwn(decrypted, 'videoBindingRevision');
      if (wantsVideo) await pilotBinding(client, account, intent.community_id, decrypted.videoBindingRevision);
      await client.query('DELETE FROM vk_oauth_intents WHERE state_hash=$1', [stateHash]); await client.query('COMMIT');
      stage = 'TOKEN_EXCHANGE';
      const grant = await requestVkGrant({ grant_type: 'authorization_code', code: input.code, device_id: input.deviceId, state: input.state, code_verifier: decrypted.verifier }, config);
      if (wantsVideo && !grant.scopes.includes('video')) throw new VkOAuthError('AUTH', { stage: 'GRANT_VALIDATION', reason: 'MISSING_PUBLISHING_SCOPES' });
      stage = 'COMMUNITY_VALIDATION';
      let destination: { destinationId: string; displayName: string };
      try { destination = await validateCommunity(grant.accessToken, intent.community_id, grant.scopes.includes('groups')); } catch { throw new VkOAuthError('AUTH'); }
      if (destination.destinationId !== `-${intent.community_id}` || !destination.displayName || destination.displayName.length > 512) throw new VkOAuthError('VALIDATION');
      stage = 'CREDENTIAL_PERSISTENCE';
      const envelope = sealVkPayload({ accessToken: grant.accessToken, refreshToken: grant.refreshToken, deviceId: input.deviceId, scopes: grant.scopes }, { accountId, provider: 'VK', purpose: 'CREDENTIALS' }, config);
      await client.query('BEGIN');
      if (await lockVkOAuthUser(client, userId) !== sessionVersion) throw new VkOAuthError('STATE');
      const current = await readVkAccount(client, accountId, userId);
      if (wantsVideo) await pilotBinding(client, current, intent.community_id, decrypted.videoBindingRevision);
      await client.query("INSERT INTO vk_credentials(account_id,ciphertext,iv,tag,key_version,expires_at,refresh_state) VALUES ($1,$2,$3,$4,$5,$6,'READY') ON CONFLICT(account_id) DO UPDATE SET ciphertext=EXCLUDED.ciphertext,iv=EXCLUDED.iv,tag=EXCLUDED.tag,key_version=EXCLUDED.key_version,expires_at=EXCLUDED.expires_at,refresh_state='READY',updated_at=now()", [accountId, envelope.ciphertext, envelope.iv, envelope.tag, envelope.keyVersion, new Date(Date.now() + grant.expiresIn * 1000)]);
      await client.query("UPDATE social_accounts SET provider_account_id=$2,display_name=$3,connection_status='CONNECTED',enabled=true,binding_revision=binding_revision+1,updated_at=now() WHERE id=$1 AND user_id=$4", [accountId, destination.destinationId, destination.displayName, userId]);
      await client.query('COMMIT');
      return wantsVideo ? 'video-consent' as const : 'connected' as const;
    });
  } catch (error) {
    if (error instanceof VkOAuthError) {
      if (!error.diagnostic) Object.assign(error, { diagnostic: { stage, reason: 'FAILED' } });
      throw error;
    }
    throw new VkOAuthError('AUTH', { stage, reason: 'FAILED' });
  }
}

export async function disconnectVkAccount(userId: string, accountId: string): Promise<void> {
  await withVkAccountLock(accountId, async client => {
    await client.query('BEGIN'); await readVkAccount(client, accountId, userId);
    await client.query('DELETE FROM vk_credentials WHERE account_id=$1', [accountId]);
    await client.query('DELETE FROM vk_oauth_intents WHERE account_id=$1', [accountId]);
    await client.query("UPDATE social_accounts SET enabled=false,connection_status='DISCONNECTED',provider_account_id=NULL,binding_revision=binding_revision+1,updated_at=now() WHERE id=$1 AND user_id=$2", [accountId, userId]);
    await client.query('COMMIT');
  });
}
