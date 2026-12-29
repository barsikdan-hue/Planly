import { requirePublicationEnabled } from '../publication-interlock.ts';
import type { PublicationErrorType, PublishInput, PublishResult, SocialConnector } from './types.ts';
import { validatePublicationContent } from '../../publication-content.ts';

type Failure = Extract<PublishResult, { ok: false }>;
type ApiResult = { ok: true; result: unknown } | Failure;
type CommunityMethod = 'GET_BY_ID' | 'EDITOR_LIST';
type CommunityReason = 'TOKEN_INVALID' | 'VERSION_INVALID' | 'TRANSPORT_FAILED' | 'INVALID_JSON' | 'HTTP_REJECTED' | 'INVALID_ENVELOPE' | 'PROVIDER_REJECTED' | 'INVALID_COMMUNITY_ID' | 'GROUPS_NOT_ARRAY' | 'GROUP_COUNT_INVALID' | 'GROUP_ID_MISMATCH' | 'GROUP_TYPE_UNSUPPORTED' | 'GROUP_DEACTIVATED' | 'ROLE_PARTIAL' | 'ROLE_NOT_EDITOR_ADMIN' | 'EDITOR_LIST_INVALID' | 'EDITOR_TARGET_ABSENT' | 'EMPTY_DISPLAY_NAME' | 'UNEXPECTED_VALIDATOR';
type CommunityDetail = { method: CommunityMethod; reason: CommunityReason; providerCode?: number | 'OTHER'; httpStatus?: number; listTruncated?: boolean };
type Transport = { token: string; fetchImpl?: typeof fetch; apiVersion?: string; onCommunityReadFailure?: (detail: CommunityDetail) => void };
// Exact official numeric codes only; never preserve provider body, text, ID, or token.
function communityCode(code: unknown): number | 'OTHER' {
  return typeof code === 'number' && [5,6,7,9,14,15,17,20,22,24,25,27,28,29,100,203,260,704,1117].includes(code) ? code : 'OTHER';
}
const record = (value: unknown): Record<string, unknown> | null => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const failure = (errorType: PublicationErrorType, code: string, message: string): Failure => ({ ok: false, errorType, code, message });
const ambiguous = () => failure('PERMANENT', 'AMBIGUOUS_DELIVERY', 'VK delivery outcome is unknown. Check the community wall before sending again.');
const ambiguousPhotoSave = () => failure('PERMANENT', 'VK_PHOTO_SAVE_AMBIGUOUS', 'VK photo save outcome is unknown. Automatic photo save retry has been stopped.');
const unavailable = () => failure('TEMPORARY', 'VK_UNAVAILABLE', 'VK validation or photo preparation is temporarily unavailable.');
const validPositiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const validCommunity = (value: unknown): value is string => typeof value === 'string' && /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
const validDestination = (value: unknown): value is string => typeof value === 'string' && value.startsWith('-') && validCommunity(value.slice(1));
const validToken = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 16384 && !/\s/.test(value);

// Only numeric, recognized API codes are reflected; provider messages/params never leave this module.
function apiFailure(code: unknown, mutation: boolean, unknownOutcome: () => Failure): Failure {
  if (typeof code !== 'number' || !Number.isSafeInteger(code)) return mutation ? unknownOutcome() : unavailable();
  if (code === 6 || code === 29) return { ...failure('TEMPORARY', `VK_${code}`, 'VK rate limit; retry later.'), retryAfterMs: 60_000 };
  if ([5, 7, 14, 15, 17, 20, 24, 25, 27, 28, 214, 704, 1117].includes(code)) return failure('AUTH', `VK_${code}`, 'VK credentials, community permissions or an account challenge require reconnecting.');
  if ([22, 100, 118, 121, 219, 220, 222, 224, 225].includes(code)) return failure('VALIDATION', `VK_${code}`, 'VK rejected the community, text or photo. Check the content and community settings.');
  if (code === 9) return failure('PERMANENT', 'VK_9', 'VK flood control rejected this publication. Review the community before trying again.');
  return mutation ? unknownOutcome() : unavailable();
}

function createApi(options: Transport) {
  const fetchImpl = options.fetchImpl ?? fetch;
  const apiVersion = options.apiVersion ?? '5.199';
  return async (method: 'wall.post' | 'photos.getWallUploadServer' | 'photos.saveWallPhoto' | 'groups.getById' | 'groups.get', params: Record<string, string>, mutation = false): Promise<ApiResult> => {
    const unknownOutcome = method === 'photos.saveWallPhoto' ? ambiguousPhotoSave : ambiguous;
    const observe = (reason: CommunityReason, providerCode?: number | 'OTHER', httpStatus?: number) => {
      if (method === 'groups.getById' || method === 'groups.get') options.onCommunityReadFailure?.({
        method: method === 'groups.getById' ? 'GET_BY_ID' : 'EDITOR_LIST', reason,
        ...(providerCode === undefined ? {} : { providerCode }),
        ...(typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus <= 599 ? { httpStatus } : {}),
      });
    };
    if (!validToken(options.token)) { observe('TOKEN_INVALID'); return failure('AUTH', 'VK_RECONNECT_REQUIRED', 'Reconnect the VK account before publishing.'); }
    if (!/^5\.\d{1,3}$/.test(apiVersion)) { observe('VERSION_INVALID'); return failure('PERMANENT', 'VK_API_VERSION', 'VK API version is not configured correctly on the server.'); }
    try {
      const body = new URLSearchParams({ ...params, access_token: options.token, v: apiVersion });
      const response = await fetchImpl(`https://api.vk.com/method/${method}`, {
        method: 'POST', redirect: 'error', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
        signal: AbortSignal.timeout(30_000),
      });
      let payload: Record<string, unknown> | null;
      try { payload = record(await response.json()); }
      catch { observe('INVALID_JSON', undefined, response.status); return mutation ? unknownOutcome() : unavailable(); }
      if (payload?.error) {
        const code = record(payload.error)?.error_code;
        observe('PROVIDER_REJECTED', communityCode(code), response.status);
        return apiFailure(code, mutation, unknownOutcome);
      }
      if (response.ok && payload && Object.hasOwn(payload, 'response')) return { ok: true, result: payload.response };
      observe(response.ok ? 'INVALID_ENVELOPE' : 'HTTP_REJECTED', undefined, response.status);
      return mutation ? unknownOutcome() : unavailable();
    } catch {
      // Raw transport errors may contain credentials, request bodies or signed upload URLs.
      observe('TRANSPORT_FAILED');
      return mutation ? unknownOutcome() : unavailable();
    }
  };
}

export class VkCommunityValidationError extends Error {
  readonly code: string;
  readonly errorType: PublicationErrorType;
  constructor(result: Failure) {
    super(result.message);
    this.name = 'VkCommunityValidationError';
    this.code = result.code ?? 'VK_COMMUNITY';
    this.errorType = result.errorType;
  }
}

export async function validateVkCommunity(options: Transport & { communityId: string; oauthDiagnostic?: true; groupScopeGranted?: boolean }): Promise<{ destinationId: string; displayName: string }> {
  let detail: CommunityDetail | undefined;
  const report = (d: CommunityDetail) => {
    // Opt in only at the OAuth callback. Never alter the publication path or log raw provider data.
    if (options.oauthDiagnostic === true) {
      try { console.warn(JSON.stringify({ event: 'VK_OAUTH_COMMUNITY_FAILURE', ...d, ...(typeof options.groupScopeGranted === 'boolean' ? { groupScopeGranted: options.groupScopeGranted } : {}) })); } catch { /* diagnostic cannot change the auth outcome */ }
    }
  };
  const reject = (result: Failure, d: CommunityDetail): never => { report(d); throw new VkCommunityValidationError(result); };
  const groupDetail = (reason: CommunityReason): CommunityDetail => ({ method: 'GET_BY_ID', reason });
  const listDetail = (reason: CommunityReason): CommunityDetail => ({ method: 'EDITOR_LIST', reason });
  const call = createApi({ ...options, onCommunityReadFailure: d => { detail = d; } });
  let phase: CommunityMethod = 'GET_BY_ID';
  try {
  if (!validCommunity(options.communityId)) reject(failure('VALIDATION', 'VK_COMMUNITY', 'Use a positive numeric VK community ID.'), groupDetail('INVALID_COMMUNITY_ID'));
  const result = await call('groups.getById', { group_ids: options.communityId, fields: 'is_admin,admin_level' });
  if (!result.ok) return reject(result, detail ?? groupDetail('INVALID_ENVELOPE'));
  const groups = record(result.result)?.groups;
  const group = Array.isArray(groups) && groups.length === 1 ? record(groups[0]) : null;
  if (!group || !validPositiveId(group.id) || String(group.id) !== options.communityId || !['group', 'page', 'event'].includes(String(group.type)) || group.deactivated !== undefined) {
    const reason: CommunityReason = !Array.isArray(groups) ? 'GROUPS_NOT_ARRAY' : !group ? 'GROUP_COUNT_INVALID' : !validPositiveId(group.id) || String(group.id) !== options.communityId ? 'GROUP_ID_MISMATCH' : !['group', 'page', 'event'].includes(String(group.type)) ? 'GROUP_TYPE_UNSUPPORTED' : 'GROUP_DEACTIVATED';
    return reject(failure('VALIDATION', 'VK_COMMUNITY', 'VK did not confirm the selected active community.'), groupDetail(reason));
  }
  if (group.is_admin !== 1 || (group.admin_level !== 2 && group.admin_level !== 3)) {
    // Only joint absence permits the existing positive editor-list fallback.
    if (Object.hasOwn(group, 'is_admin') || Object.hasOwn(group, 'admin_level')) {
      const both = Object.hasOwn(group, 'is_admin') && Object.hasOwn(group, 'admin_level');
      return reject(failure('AUTH', 'VK_POST_PERMISSION', 'VK requires editor or administrator authority in the selected community.'), groupDetail(both ? 'ROLE_NOT_EDITOR_ADMIN' : 'ROLE_PARTIAL'));
    }
    detail = undefined;
    phase = 'EDITOR_LIST';
    const membership = await call('groups.get', { filter: 'editor', extended: '0', count: '1000' });
    if (!membership.ok) return reject(membership, detail ?? listDetail('INVALID_ENVELOPE'));
    const list = record(membership.result), items = list?.items, count = list?.count;
    if (typeof count !== 'number' || !Number.isSafeInteger(count) || count < 0 || !Array.isArray(items) || items.length > 1000 || count < items.length || !items.every(validPositiveId) || new Set(items).size !== items.length || !items.includes(Number(options.communityId))) {
      const shape = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 && Array.isArray(items) && items.length <= 1000 && count >= items.length && items.every(validPositiveId) && new Set(items).size === items.length;
      return reject(failure('AUTH', 'VK_POST_PERMISSION', 'VK did not confirm editor or administrator membership in the selected community.'), shape ? { ...listDetail('EDITOR_TARGET_ABSENT'), listTruncated: (count as number) > (items as unknown[]).length } : listDetail('EDITOR_LIST_INVALID'));
    }
  }
  const displayName = typeof group.name === 'string' && !group.name.includes(options.token) ? group.name.slice(0, 200) : 'VK';
  // The caller already rejects an empty name; retain the same acceptance outcome.
  if (!displayName) report(groupDetail('EMPTY_DISPLAY_NAME'));
  return { destinationId: '-'+options.communityId, displayName };
  } catch (error) {
    if (!(error instanceof VkCommunityValidationError)) report({ method: phase, reason: 'UNEXPECTED_VALIDATOR' });
    throw error;
  }
}

function uploadDestination(value: unknown, token: string): URL | null {
  if (typeof value !== 'string' || value.length > 8192) return null;
  try {
    const url = new URL(value);
    // Deliberately fail closed to the wall-photo upload family. New hosts need verified eligibility.
    if (url.protocol !== 'https:' || !/^pu\d*\.vk\.com$/.test(url.hostname) || url.port || url.username || url.password || url.hash) return null;
    const decoded = decodeURIComponent(url.toString());
    if (value.includes(token) || decoded.includes(token) || /[\r\n\0]/.test(decoded)) return null;
    for (const key of url.searchParams.keys()) if (/^(access_token|refresh_token|authorization)$/i.test(key)) return null;
    return url;
  } catch { return null; }
}


export function createVkConnector(options: { getAccessToken: (socialAccountId: string, destinationId: string, bindingRevision?: number) => Promise<string>; fetchImpl?: typeof fetch; apiVersion?: string }): SocialConnector {
  const fetchImpl = options.fetchImpl ?? fetch;
  return {
    provider: 'VK',
    async publish(input: PublishInput): Promise<PublishResult> {
      requirePublicationEnabled();
      if (input.provider !== 'VK' || !validDestination(input.destinationId) || typeof input.socialAccountId !== 'string' || !input.socialAccountId.trim()) return failure('VALIDATION', 'VK_ACCOUNT', 'Use a connected VK account and its negative community wall ID.');
      if (typeof input.publicationId !== 'string' || !/^[A-Za-z0-9_-]{1,128}$/.test(input.publicationId)) return failure('VALIDATION', 'VK_PUBLICATION_ID', 'VK requires a valid durable publication ID.');
      const media = input.media ?? [];
      const issue = validatePublicationContent('VK', input.text, media.map(asset => ({ ...asset, byteSize: asset.bytes.length })));
      if (issue) return failure('VALIDATION', issue.code, issue.message);
      // Defence in depth until every caller uses the shared provider limits.
      if (media.some(asset => !['image/jpeg', 'image/png'].includes(asset.mimeType))) return failure('VALIDATION', 'VK_MEDIA_FORMAT', 'VK publication supports JPEG and PNG photos.');
      let token: string;
      try { token = await options.getAccessToken(input.socialAccountId, input.destinationId, input.bindingRevision); }
      catch { return failure('AUTH', 'VK_RECONNECT_REQUIRED', 'Reconnect the VK account before publishing.'); }
      if (!validToken(token)) return failure('AUTH', 'VK_RECONNECT_REQUIRED', 'Reconnect the VK account before publishing.');
      const call = createApi({ token, fetchImpl, apiVersion: options.apiVersion });
      const groupId = input.destinationId.slice(1);
      if (input.verifyVkCommunityControl) {
        try {
          await validateVkCommunity({ token, fetchImpl, apiVersion: options.apiVersion, communityId: groupId });
        } catch (error) {
          if (error instanceof VkCommunityValidationError) return failure(error.errorType, error.code, error.message);
          return failure('TEMPORARY', 'VK_CONTROL_UNAVAILABLE', 'VK community control could not be verified.');
        }
      }
      const attachments: string[] = [];
      for (const asset of media) {
        const prepared = await call('photos.getWallUploadServer', { group_id: groupId });
        if (!prepared.ok) return prepared;
        const server = record(prepared.result);
        const uploadUrl = uploadDestination(server?.upload_url, token);
        if (!uploadUrl) return failure('PERMANENT', 'VK_UPLOAD_URL', 'VK did not provide an allowed photo upload destination.');
        if (!Number.isSafeInteger(server?.album_id) || !validPositiveId(server?.user_id) ||
          (server?.group_id !== undefined && (!validPositiveId(server.group_id) || String(server.group_id) !== groupId))) return failure('PERMANENT', 'VK_UPLOAD_RESPONSE', 'VK did not confirm the photo upload community.');
        let uploaded: Record<string, unknown> | null;
        try {
          const bytes = new Uint8Array(asset.bytes.length);
          bytes.set(asset.bytes);
          const form = new FormData();
          // Official VK Java SDK photoWall uses multipart field photo; uploads carry no OAuth token.
          form.set('photo', new Blob([bytes.buffer], { type: asset.mimeType }), asset.mimeType === 'image/png' ? 'photo.png' : 'photo.jpg');
          const response = await fetchImpl(uploadUrl.toString(), { method: 'POST', redirect: 'error', body: form, signal: AbortSignal.timeout(30_000) });
          if (response.status >= 300 && response.status < 400) return failure('PERMANENT', 'VK_UPLOAD_REDIRECT', 'VK photo upload destination attempted a redirect.');
          if (!response.ok) return failure('TEMPORARY', 'VK_UPLOAD_FAILED', 'VK photo upload was not confirmed.');
          uploaded = record(await response.json());
        } catch { return failure('TEMPORARY', 'VK_UPLOAD_FAILED', 'VK photo upload was not confirmed.'); }
        if (!validPositiveId(uploaded?.server) || typeof uploaded?.photo !== 'string' || !uploaded.photo.trim() || uploaded.photo.trim() === '[]' || uploaded.photo.length > 1_048_576 || typeof uploaded.hash !== 'string' || !uploaded.hash.trim() || uploaded.hash.length > 8192) return failure('TEMPORARY', 'VK_UPLOAD_RESPONSE', 'VK photo upload response was incomplete.');
        const saved = await call('photos.saveWallPhoto', { group_id: groupId, server: String(uploaded.server), photo: uploaded.photo, hash: uploaded.hash }, true);
        if (!saved.ok) return saved;
        const items = Array.isArray(saved.result) ? saved.result : [];
        const item = items.length === 1 ? record(items[0]) : null;
        if (!item || !validPositiveId(item.id) ||
          (item.owner_id !== Number(input.destinationId) && item.owner_id !== server.user_id)) {
          return failure('PERMANENT', 'VK_PHOTO_RECEIPT', 'VK did not confirm the saved community photo.');
        }
        // The optional key is validated but never sent in the attachment.
        const accessKey = item.access_key;
        if (accessKey !== undefined && (typeof accessKey !== 'string' || !accessKey || accessKey.length > 8192 ||
          /[\x00-\x20\x7f]/.test(accessKey) || accessKey.includes(token))) {
          return failure('PERMANENT', 'VK_PHOTO_RECEIPT', 'VK returned an invalid saved photo access key.');
        }
        const attachment = `photo${item.owner_id}_${item.id}`;
        if (attachments.includes(attachment)) return failure('PERMANENT', 'VK_PHOTO_RECEIPT', 'VK did not confirm distinct saved community photos.');
        attachments.push(attachment);
      }
      const ownerId = input.destinationId;
      const send = () => call('wall.post', {
        owner_id: ownerId, from_group: '1', message: input.text,
        ...(attachments.length ? { attachments: attachments.join(',') } : {}),
        // Advisory only: a guid never makes an unknown delivery safe to retry.
        guid: input.publicationId,
      }, true);
      const result = await (input.startVkWallPost ? input.startVkWallPost(send) : send());
      if (!result) return failure('AUTH', 'VK_LOCAL_ACCESS_CHANGED', 'VK publishing access changed before the post was sent.');
      if (!result.ok) return result;
      const receipt = record(result.result);
      if (!validPositiveId(receipt?.post_id) || (receipt?.owner_id !== undefined && receipt.owner_id !== Number(input.destinationId))) return ambiguous();
      const remoteId = `${input.destinationId}_${receipt.post_id}`;
      return { ok: true, remoteId, remoteUrl: `https://vk.com/wall${remoteId}` };
    },
  };
}
