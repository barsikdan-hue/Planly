// Pure VK request encoding for a future, independently admitted dispatcher.
// This module cannot authorize, send, retry, or mark any publication complete.
// The caller owns the durable stage, destination/claim/lease, and source-text
// fingerprint. Do not log request bodies. No user token or upload URL belongs here.
import { validateMediaUpload } from '../media-validation.ts';
import { VK_VIDEO_MAX_BYTES } from './admission-contract.ts';

type Video = Readonly<{ ownerId: number; videoId: number }>;
type Wall = Readonly<{ ownerId: number; postId: number }>;
type Operation =
  | { kind: 'allocate'; name?: string; autoPublish?: 0|1 }
  | { kind: 'read-video'; video: Video }
  | { kind: 'post'; video: Video; text: string; publicationId: string }
  | { kind: 'read-wall'; wall: Wall };
type Method = 'video.save' | 'video.get' | 'wall.post' | 'wall.getById';
const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
const invalid = (): never => { throw new Error('VK_VIDEO_WIRE_INPUT'); };
const encoded = (method: Method, fields: Record<string,string>) =>
  Object.freeze({ method, form: new URLSearchParams(fields).toString() });

// Preserve the existing server API while keeping title logic browser-safe.
import { isVkVideoTitle } from '../../vk-video-title.ts';
export { isVkVideoTitle, deriveVkVideoTitle, VK_VIDEO_TITLE_MAX_CODEPOINTS } from '../../vk-video-title.ts';

/** Logical method and form fields only. An explicit community ID is mandatory. */
export function encodeVkVideoMethod(groupId: number, op: Operation) {
  if (!positive(groupId) || !op) return invalid();
  const ownerId = -groupId;
  switch (op.kind) {
    case 'allocate': {
      const name=op.name,requested=op.autoPublish,autoPublish=requested===undefined?0:requested;
      if((autoPublish!==0&&autoPublish!==1)||(name!==undefined&&!isVkVideoTitle(name))||(autoPublish===1&&!isVkVideoTitle(name)))return invalid();
      // Encoding alone does not grant authority to make a video visible.
      // wallpost stays 0, even for an explicitly authorized auto_publish=1.
      return encoded('video.save',{group_id:String(groupId),wallpost:'0',auto_publish:String(autoPublish),...(name===undefined?{}:{name})});
    }
    case 'read-wall':
      if (op.wall?.ownerId !== ownerId || !positive(op.wall.postId)) return invalid();
      return encoded('wall.getById',{posts:`${ownerId}_${op.wall.postId}`});
    case 'read-video':
    case 'post': {
      if (op.video?.ownerId !== ownerId || !positive(op.video.videoId)) return invalid();
      const ref = `${ownerId}_${op.video.videoId}`;
      if (op.kind === 'read-video') return encoded('video.get',{videos:ref});
      if (typeof op.text !== 'string' || op.text.length > 4000 ||
          typeof op.publicationId !== 'string' || !/^[A-Za-z0-9._:-]{1,128}$/.test(op.publicationId)) return invalid();
      return encoded('wall.post',{owner_id:String(ownerId),from_group:'1',attachments:`video${ref}`,guid:op.publicationId,message:op.text});
    }
    default: return invalid();
  }
}

/** Format one already-owned local MP4, bound to its retained size and digest.
 * Do not assume caller-provided File methods and its serialized bytes agree.
 * Snapshot into a new native File first; validate and serialize that same
 * immutable object, not the original. Header+digest prove identity only.
 */
export async function encodeVkVideoUpload(
  file: File,
  expected: Readonly<{mediaBytes: number; mediaSha256: string}>,
): Promise<FormData> {
  try {
    if (!(file instanceof File) || file.type !== 'video/mp4' || !expected) return invalid();
    const expectedBytes = expected.mediaBytes;
    const expectedDigest = expected.mediaSha256;
    if (!positive(expectedBytes) || expectedBytes > VK_VIDEO_MAX_BYTES ||
        file.size !== expectedBytes || typeof expectedDigest !== 'string' ||
        !/^[0-9a-f]{64}$/.test(expectedDigest)) return invalid();
    const supplied = await file.arrayBuffer();
    if (!(supplied instanceof ArrayBuffer) || supplied.byteLength !== expectedBytes) return invalid();
    const canonical = new File([supplied], 'video.mp4', { type: 'video/mp4' });
    if (canonical.size !== expectedBytes) return invalid();
    const checked = await validateMediaUpload(canonical);
    if (checked.bytes.byteLength !== expectedBytes || checked.checksum !== expectedDigest) return invalid();
    const data = new FormData();
    data.append('video_file',canonical,'video.mp4');
    return data;
  } catch { return invalid(); }
}
