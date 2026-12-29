// Pure, disconnected response inspectors for official VK API 5.199 shapes.
// Raw `response` values only, not envelope/error parsing or a transport.
// Every result is safe metadata/typed HOLD/PENDING; never READY or PUBLISHED.
// BEGIN TYPES (erasable; hosted body replay is not a TypeScript compiler)
export type VkVideoIdentity = Readonly<{ ownerId: number; videoId: number }>;
export type VkVideoWallIdentity = Readonly<{ ownerId: number; postId: number }>;
type HoldCode =
  | 'VK_VIDEO_EXPECTATION_INVALID'
  | 'VK_VIDEO_ALLOCATION_IDENTITY_UNVERIFIED'
  | 'VK_VIDEO_UPLOAD_URL_INVALID'
  | 'VK_VIDEO_UPLOAD_ORIGIN_UNVERIFIED'
  | 'VK_VIDEO_ACCESS_KEY_INVALID'
  | 'VK_VIDEO_READ_IDENTITY_UNVERIFIED'
  | 'VK_VIDEO_PROCESSING_MARKER_INVALID'
  | 'VK_VIDEO_READINESS_UNVERIFIED'
  | 'AMBIGUOUS_DELIVERY'
  | 'VK_VIDEO_WALL_READBACK_REQUIRED'
  | 'VK_VIDEO_WALL_READBACK_UNVERIFIED'
  | 'VK_VIDEO_PLAYBACK_UNVERIFIED';

export type VkVideoResponseInspection =
  | { kind: 'HOLD'; code: HoldCode; video?: VkVideoIdentity; wall?: VkVideoWallIdentity }
  | { kind: 'PENDING'; code: 'VK_VIDEO_PROCESSING'; video: VkVideoIdentity };
// END TYPES

function field(raw: unknown, key: string): unknown {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(raw, key);
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function hasField(raw: unknown, key: string): boolean {
  return raw !== null && typeof raw === 'object' && !Array.isArray(raw) && Object.hasOwn(raw, key);
}

function onlyItem(raw: unknown): unknown {
  if (!Array.isArray(raw) || raw.length !== 1) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(raw, '0');
  return descriptor && Object.hasOwn(descriptor, 'value') ? descriptor.value : undefined;
}

function positiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function negativeOwner(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value < 0;
}

function videoIdentity(raw: unknown): VkVideoIdentity | undefined {
  const ownerId = field(raw, 'ownerId');
  const videoId = field(raw, 'videoId');
  return negativeOwner(ownerId) && positiveId(videoId) ? { ownerId, videoId } : undefined;
}

function wallIdentity(raw: unknown): VkVideoWallIdentity | undefined {
  const ownerId = field(raw, 'ownerId');
  const postId = field(raw, 'postId');
  return negativeOwner(ownerId) && positiveId(postId) ? { ownerId, postId } : undefined;
}

/**
 * Shape check ONLY; no host is authorized by this function, even an official-
 * looking domain. An actual future transport needs its own proven allowlist,
 * canonical URL/DNS/effective-connection checks, and redirect refusal.
 * Signed URL stays in the input, never returned or logged.
 */
function plausibleUploadShape(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.length || raw.length > 8192 ||
      /[\s\x00-\x1f\x7f\\#]/.test(raw) ||
      !/^https:\/\/(?:[A-Za-z0-9.-]+|\[[A-Fa-f0-9:.]+\])(?:[/?].*)?$/.test(raw)) return false;
  try {
    if (/[\x00-\x1f\x7f\\]/.test(decodeURIComponent(raw))) return false;
    const queryAt = raw.indexOf('?');
    if (queryAt !== -1) {
      for (const part of raw.slice(queryAt + 1).split('&')) {
        const key = decodeURIComponent(part.split('=', 1)[0].replace(/\+/g, ' '));
        if (/^(access_token|refresh_token|authorization)$/i.test(key)) return false;
      }
    }
    return true;
  } catch {
    return false;
  }
}

export function inspectVkVideoAllocation(raw: unknown, expectedOwnerId: unknown): VkVideoResponseInspection {
  if (!negativeOwner(expectedOwnerId)) return { kind: 'HOLD', code: 'VK_VIDEO_EXPECTATION_INVALID' };
  const ownerId = field(raw, 'owner_id');
  const videoId = field(raw, 'video_id');
  if (ownerId !== expectedOwnerId || !positiveId(videoId)) {
    return { kind: 'HOLD', code: 'VK_VIDEO_ALLOCATION_IDENTITY_UNVERIFIED' };
  }
  // Preserve the matching remote identity even when its upload URL is unsafe/
  // unproven: a reservation may already exist; do not allocate another.
  const video = { ownerId: expectedOwnerId, videoId };
  if (!plausibleUploadShape(field(raw, 'upload_url'))) {
    return { kind: 'HOLD', code: 'VK_VIDEO_UPLOAD_URL_INVALID', video };
  }
  if (hasField(raw, 'access_key')) {
    const key = field(raw, 'access_key');
    if (typeof key !== 'string' || !key.length || key.length > 8192 || /[\s\x00-\x1f\x7f]/.test(key)) {
      return { kind: 'HOLD', code: 'VK_VIDEO_ACCESS_KEY_INVALID', video };
    }
    // Official upload uses the exact provider URL; a structurally valid object
    // key is optional metadata, not proof of failure or origin authority.
  }
  return { kind: 'HOLD', code: 'VK_VIDEO_UPLOAD_ORIGIN_UNVERIFIED', video };
}

export function inspectVkVideoProcessing(raw: unknown, expected: unknown): VkVideoResponseInspection {
  const video = videoIdentity(expected);
  if (!video) return { kind: 'HOLD', code: 'VK_VIDEO_EXPECTATION_INVALID' };
  const item = onlyItem(field(raw, 'items'));
  if (field(raw, 'count') !== 1 || field(item, 'owner_id') !== video.ownerId || field(item, 'id') !== video.videoId) {
    return { kind: 'HOLD', code: 'VK_VIDEO_READ_IDENTITY_UNVERIFIED' };
  }
  // Official schema: processing is optional base_property_exists (integer 1);
  // converting optional bool-int (0/1). Absent is NOT a ready signal.
  const processing = field(item, 'processing');
  const converting = field(item, 'converting');
  if ((hasField(item, 'processing') && processing !== 1) ||
      (hasField(item, 'converting') && converting !== 0 && converting !== 1)) {
    return { kind: 'HOLD', code: 'VK_VIDEO_PROCESSING_MARKER_INVALID', video };
  }
  if (processing === 1 || converting === 1) return { kind: 'PENDING', code: 'VK_VIDEO_PROCESSING', video };
  // Duration/player/files/access_key are not a proved playable contract. Never
  // reflect these opaque fields and do not infer readiness from their presence.
  return { kind: 'HOLD', code: 'VK_VIDEO_READINESS_UNVERIFIED', video };
}

export function inspectVkVideoWallReceipt(raw: unknown, expectedOwnerId: unknown): VkVideoResponseInspection {
  if (!negativeOwner(expectedOwnerId)) return { kind: 'HOLD', code: 'VK_VIDEO_EXPECTATION_INVALID' };
  const postId = field(raw, 'post_id');
  if (!positiveId(postId) || (hasField(raw, 'owner_id') && field(raw, 'owner_id') !== expectedOwnerId)) {
    return { kind: 'HOLD', code: 'AMBIGUOUS_DELIVERY' };
  }
  // wall.post receipt is not a readback. The caller must persist it before
  // attempting read-only verification and must never resend an unknown post.
  return { kind: 'HOLD', code: 'VK_VIDEO_WALL_READBACK_REQUIRED', wall: { ownerId: expectedOwnerId, postId } };
}

export function inspectVkVideoWallReadback(raw: unknown, expectedWall: unknown, expectedVideo: unknown): VkVideoResponseInspection {
  const wall = wallIdentity(expectedWall);
  const video = videoIdentity(expectedVideo);
  if (!wall || !video || wall.ownerId !== video.ownerId) return { kind: 'HOLD', code: 'VK_VIDEO_EXPECTATION_INVALID' };
  const item = onlyItem(field(raw, 'items'));
  const attachment = onlyItem(field(item, 'attachments'));
  const saved = field(attachment, 'video');
  if (field(item, 'owner_id') !== wall.ownerId || field(item, 'from_id') !== wall.ownerId ||
      field(item, 'id') !== wall.postId || field(attachment, 'type') !== 'video' ||
      field(saved, 'owner_id') !== video.ownerId || field(saved, 'id') !== video.videoId) {
    return { kind: 'HOLD', code: 'VK_VIDEO_WALL_READBACK_UNVERIFIED' };
  }
  // Identity and exactly one video match. Playability is not proved and this
  // fixture-only module cannot promote a target to PUBLISHED.
  return { kind: 'HOLD', code: 'VK_VIDEO_PLAYBACK_UNVERIFIED', wall, video };
}
