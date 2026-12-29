// Pure, disconnected admission primitives. No env/DB/transport reads.
// Nothing in this module can enable real video publication before provider proof.
// BEGIN TYPES (erasable; hosted body replay is not a TypeScript compiler)
export type VkVideoCapability =
  | { kind: 'OFF'; code: 'VK_VIDEO_DISABLED' }
  | { kind: 'HOLD'; code:
    | 'VK_VIDEO_APP_PERMISSION_UNVERIFIED'
    | 'VK_VIDEO_APP_PERMISSION_DENIED'
    | 'VK_VIDEO_GRANT_UNVERIFIED'
    | 'VK_VIDEO_BASE_SCOPE_MISSING'
    | 'VK_VIDEO_SCOPE_MISSING'
    | 'VK_VIDEO_PROVIDER_CONTRACT_UNVERIFIED' };

export type VkVideoMetadataInspection =
  | { kind: 'VALID_METADATA' }
  | { kind: 'INVALID'; code:
    | 'VK_VIDEO_CONTENT_LIMIT'
    | 'VK_VIDEO_MEDIA_COUNT'
    | 'VK_VIDEO_MEDIA_FORMAT'
    | 'VK_VIDEO_MEDIA_SIZE'
    | 'VK_VIDEO_MEDIA_CHECKSUM' };
// END TYPES

export const VK_VIDEO_MAX_BYTES = 20 * 1024 * 1024;
const VK_TEXT_LIMIT = 4000;

function field(raw: unknown, key: string): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(raw, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function normalizeExplicitScopeSet(scopes: unknown): ReadonlySet<string> | null {
  try {
    if (!Array.isArray(scopes)) return null;
    const lengthDescriptor = Object.getOwnPropertyDescriptor(scopes, 'length');
    const count = lengthDescriptor && Object.hasOwn(lengthDescriptor, 'value') ? lengthDescriptor.value : undefined;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 1 || count > 64) return null;
    // Do not call iterator/includes or read a getter on the supplied array.
    // Normalize only dense own data entries into a fresh trusted Set.
    const seen = new Set<string>();
    for (let index = 0; index < count; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(scopes, String(index));
      const scope = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
      if (typeof scope !== 'string' || scope.length > 128 ||
          !/^[a-z][a-z0-9_.-]*$/.test(scope) || seen.has(scope)) return null;
      seen.add(scope);
    }
    return seen;
  } catch {
    // An unreadable representation is not grant evidence. Do not reflect errors.
    return null;
  }
}

/**
 * Input is a future server-side proof observation, NOT a client DTO or token.
 * The current branch has no provider contract proof, so even fully matching
 * synthetic prerequisites end in HOLD. No real capability can be asserted.
 */
export function assessVkVideoCapability(input: unknown): VkVideoCapability {
  // Unlike legacy publication mode, NEW video capability requires explicit live.
  if (field(input, 'publicationMode') !== 'live' || field(input, 'featureFlag') !== 'true') {
    return { kind: 'OFF', code: 'VK_VIDEO_DISABLED' };
  }
  const permission = field(input, 'appVideoPermission');
  if (permission === 'DENIED') return { kind: 'HOLD', code: 'VK_VIDEO_APP_PERMISSION_DENIED' };
  if (permission !== 'VERIFIED') return { kind: 'HOLD', code: 'VK_VIDEO_APP_PERMISSION_UNVERIFIED' };
  const scopes = field(input, 'grantState') === 'CURRENT' ? normalizeExplicitScopeSet(field(input, 'scopes')) : null;
  if (!scopes) return { kind: 'HOLD', code: 'VK_VIDEO_GRANT_UNVERIFIED' };
  if (!scopes.has('wall') || !scopes.has('photos')) {
    return { kind: 'HOLD', code: 'VK_VIDEO_BASE_SCOPE_MISSING' };
  }
  if (!scopes.has('video')) return { kind: 'HOLD', code: 'VK_VIDEO_SCOPE_MISSING' };
  // Do not accept booleans/URLs/readiness supplied by this input as provider proof.
  return { kind: 'HOLD', code: 'VK_VIDEO_PROVIDER_CONTRACT_UNVERIFIED' };
}

/**
 * Narrow content metadata only; not permission, media ownership, byte-signature
 * validation, checksum recomputation, or proof of VK accepting this file.
 * Existing owner-private storage and byte validation remain mandatory later.
 */
export function inspectVkVideoMetadata(text: unknown, media: unknown): VkVideoMetadataInspection {
  if (typeof text !== 'string' || text.length > VK_TEXT_LIMIT) {
    return { kind: 'INVALID', code: 'VK_VIDEO_CONTENT_LIMIT' };
  }
  if (!Array.isArray(media) || media.length !== 1) return { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_COUNT' };
  const descriptor = Object.getOwnPropertyDescriptor(media, '0');
  const asset = descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
  if (field(asset, 'mimeType') !== 'video/mp4') return { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_FORMAT' };
  const byteSize = field(asset, 'byteSize');
  if (typeof byteSize !== 'number' || !Number.isSafeInteger(byteSize) || byteSize <= 0 || byteSize > VK_VIDEO_MAX_BYTES) {
    return { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_SIZE' };
  }
  const checksum = field(asset, 'checksum');
  // Existing media-validation.ts stores SHA-256 lowercase hex; do not emit it.
  if (typeof checksum !== 'string' || !/^[a-f0-9]{64}$/.test(checksum)) {
    return { kind: 'INVALID', code: 'VK_VIDEO_MEDIA_CHECKSUM' };
  }
  return { kind: 'VALID_METADATA' };
}
