export type VkOAuthDiagnostic = {
  stage: 'CALLBACK' | 'OAUTH_INTENT' | 'TOKEN_EXCHANGE' | 'GRANT_VALIDATION' | 'COMMUNITY_VALIDATION' | 'CREDENTIAL_PERSISTENCE';
  reason: 'FAILED' | 'INVALID_SCOPE' | 'INVALID_GRANT' | 'INVALID_CLIENT' | 'ACCESS_DENIED' | 'PROVIDER_REJECTED' | 'HTTP_REJECTED' | 'INVALID_RESPONSE' | 'TRANSPORT_FAILED' | 'STATE_MISMATCH' | 'MISSING_PUBLISHING_SCOPES';
};

export type VkInvalidGrantReason = 'PKCE_MISMATCH' | 'CODE_VERIFIER_REJECTED' | 'CODE_INVALID_EXPIRED_OR_USED' | 'DEVICE_ID_REJECTED' | 'REDIRECT_REJECTED' | 'SERVICE_TOKEN_REJECTED' | 'OTHER_INVALID_GRANT';

export type VkDescriptionState = 'MISSING' | 'NON_STRING' | 'EMPTY' | 'PRESENT' | 'TOO_LONG';
export type VkDescriptionMention = 'PKCE' | 'CODE' | 'DEVICE_ID' | 'REDIRECT_URI' | 'SERVICE_TOKEN';
export type VkServiceTokenTerm = 'INVALID' | 'MISSING' | 'REQUIRED' | 'EXPIRED' | 'REVOKED' | 'IP' | 'APPLICATION' | 'CONFIDENTIAL' | 'RESTRICTED' | 'ALLOWLIST';
export type VkTokenExchangeMetadata = {
  providerHttpStatus: number;
  providerDescriptionState: VkDescriptionState;
  providerDescriptionMentions: readonly VkDescriptionMention[];
  providerServiceTokenTerms?: readonly VkServiceTokenTerm[];
};

export class VkOAuthError extends Error {
  readonly code: string;
  readonly diagnostic?: VkOAuthDiagnostic;
  readonly invalidGrantReason?: VkInvalidGrantReason;
  readonly tokenExchangeMetadata?: VkTokenExchangeMetadata;
  constructor(code: 'AUTH' | 'CONFIG' | 'NOT_FOUND' | 'STATE' | 'VALIDATION' | 'PENDING_PUBLICATIONS', diagnostic?: VkOAuthDiagnostic, invalidGrantReason?: VkInvalidGrantReason, tokenExchangeMetadata?: VkTokenExchangeMetadata) {
    super(`VK authorization failed (${code})`);
    this.name = 'VkOAuthError';
    this.code = code;
    this.diagnostic = diagnostic;
    this.invalidGrantReason = invalidGrantReason;
    this.tokenExchangeMetadata = tokenExchangeMetadata;
  }
}

export type VkCryptoConfig = { encryptionKey: string; keyVersion: string };
export type VkConfig = VkCryptoConfig & { clientId: string; serviceToken: string; redirectUri: string };

export function decodeVkKey(value: string): Buffer {
  const key = Buffer.from(value, 'base64');
  if (key.length !== 32 || key.toString('base64') !== value) throw new VkOAuthError('CONFIG');
  return key;
}

export function parseVkRedirectUri(value: string): URL | null {
  try {
    const url = new URL(value);
    if (url.protocol === 'https:' && !url.username && !url.password && !url.hash && !url.search) return url;
  } catch {
    // Missing or malformed configuration cannot establish a trusted origin.
  }
  return null;
}

// A consent pilot only: this never enables VK video transmission.
export function vkVideoConsentPilotEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.LENTARO_VK_VIDEO_CONSENT_PILOT === 'true' &&
    parseVkRedirectUri(env.VK_REDIRECT_URI ?? '')?.origin === 'https://accept.lentaro.ru';
}

export function getVkConfig(env: Record<string, string | undefined> = process.env): VkConfig {
  const clientId = env.VK_CLIENT_ID ?? ''; const serviceToken = env.VK_SERVICE_TOKEN ?? '';
  const redirectUri = env.VK_REDIRECT_URI ?? ''; const encryptionKey = env.VK_CREDENTIAL_ENCRYPTION_KEY ?? '';
  const keyVersion = env.VK_CREDENTIAL_KEY_VERSION ?? '';
  if (!/^[1-9]\d*$/.test(clientId) || !serviceToken || serviceToken !== serviceToken.trim() || !/^[A-Za-z0-9_-]{1,32}$/.test(keyVersion)) throw new VkOAuthError('CONFIG');
  decodeVkKey(encryptionKey);
  if (!parseVkRedirectUri(redirectUri)) throw new VkOAuthError('CONFIG');
  return { clientId, serviceToken, redirectUri, encryptionKey, keyVersion };
}
