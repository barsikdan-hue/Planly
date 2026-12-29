import { createHash, randomUUID } from 'node:crypto';
import { and, asc, eq } from 'drizzle-orm';
import { getDb } from '../../db/index.ts';
import { libraryItemMedia, mediaAssets, mediaUploadIntents, postMedia, users } from '../../db/schema.ts';
import { EXTENSIONS } from '../contracts/media-upload.ts';
import type { MediaAssetDto } from '../contracts/planner.ts';
import { validateMediaUpload, type ValidatedMedia } from './media-validation.ts';
import { getObjectStorage, readMediaObjectBytes, type ObjectStorage } from './storage.ts';

import { requireManualWrite } from './auth/manual-access.ts';
import { requireBillingWrite } from './billing/access.ts';
import { unresolvedStageRetainsMedia } from './vk-video/legacy-stage-guard.ts';
export type MediaWithPreview = MediaAssetDto & { previewUrl: string };

function toDto(row: typeof mediaAssets.$inferSelect): MediaAssetDto {
  return {
    id: row.id,
    originalName: row.originalName,
    mimeType: row.mimeType,
    byteSize: row.byteSize,
    width: row.width,
    height: row.height,
    durationMs: row.durationMs,
    source: row.source,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function listMediaAssets(userId: string): Promise<MediaAssetDto[]> {
  const rows = await getDb().select().from(mediaAssets)
    .where(eq(mediaAssets.userId, userId))
    .orderBy(asc(mediaAssets.createdAt));
  return rows.map(toDto);
}

export function privateMediaPreviewUrl(id: string): string {
  return `/api/media/${encodeURIComponent(id)}`;
}

export async function listMediaAssetsWithPreview(userId: string): Promise<MediaWithPreview[]> {
  return (await listMediaAssets(userId)).map(asset => ({
    ...asset,
    previewUrl: privateMediaPreviewUrl(asset.id),
  }));
}

export async function privateMediaResponse(userId: string, id: string, request: Request): Promise<Response | null> {
  const [asset] = await getDb().select({
    key: mediaAssets.storageKey,
    mimeType: mediaAssets.mimeType,
    size: mediaAssets.byteSize,
  }).from(mediaAssets).where(and(eq(mediaAssets.userId, userId), eq(mediaAssets.id, id))).limit(1);
  if (!asset || !Object.hasOwn(EXTENSIONS, asset.mimeType)) return null;

  const headers = new Headers({
    'cache-control': 'private, no-store',
    'x-content-type-options': 'nosniff',
    'accept-ranges': 'bytes',
  });
  const requested = request.headers.get('range');
  let range: { start: number; end: number } | undefined;
  if (requested !== null) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(requested);
    const start = match?.[1] ? Number(match[1]) : Math.max(0, asset.size - Number(match?.[2]));
    const end = match?.[1] && match[2] ? Math.min(Number(match[2]), asset.size - 1) : asset.size - 1;
    if (!match || (!match[1] && !match[2]) || !Number.isSafeInteger(start) || start >= asset.size || start > end) {
      headers.set('content-range', `bytes */${asset.size}`);
      return new Response(null, { status: 416, headers });
    }
    range = { start, end };
    headers.set('content-range', `bytes ${start}-${end}/${asset.size}`);
  }
  const bytes = await readMediaObjectBytes(asset.key, asset.size, request.signal, range);
  headers.set('content-type', asset.mimeType);
  headers.set('content-length', String(bytes.byteLength));
  return new Response(bytes, { status: range ? 206 : 200, headers });
}

function ownerPrefix(userId: string): string {
  return createHash('sha256').update(userId).digest('hex').slice(0, 16);
}
function newStorageKey(userId: string, extension: string) {
  return `users/${ownerPrefix(userId)}/${randomUUID()}.${extension}`;
}

export async function putMediaObject(
  input: { userId: string; media: ValidatedMedia },
  storage: ObjectStorage = getObjectStorage(),
): Promise<{ key: string }> {
  const key = newStorageKey(input.userId, input.media.extension);
  await storage.put(key, input.media.bytes, input.media.mimeType);
  return { key };
}

export class MediaStorageUnavailable extends Error {}

export async function createMediaAsset(
  userId: string,
  file: File,
  suppliedStorage?: ObjectStorage,
): Promise<MediaAssetDto> {
  const media = await validateMediaUpload(file);
  let storage: ObjectStorage;
  try { storage = suppliedStorage ?? getObjectStorage(); }
  catch { throw new MediaStorageUnavailable(); }
  const id = randomUUID();
  const key = newStorageKey(userId, media.extension);
  await getDb().transaction(async tx => {
    await requireManualWrite(tx, userId);
    await requireBillingWrite(tx, userId);
    await tx.insert(mediaUploadIntents).values({ id, userId, storageKey: key });
  });
  // A thrown/unknown PUT leaves its intent held. Never blindly retry or clear it.
  try { await storage.put(key, media.bytes, media.mimeType); }
  catch { throw new MediaStorageUnavailable(); }
  try {
    const row = await getDb().transaction(async tx => {
      await requireManualWrite(tx, userId);
      await requireBillingWrite(tx, userId);
      const [saved] = await tx.insert(mediaAssets).values({
      id,
      userId,
      storageKey: key,
      originalName: file.name.slice(0, 255) || 'upload',
      mimeType: media.mimeType,
      byteSize: media.byteSize,
      checksum: media.checksum,
      width: media.width,
      height: media.height,
      source: 'UPLOAD',
      }).returning();
      await tx.delete(mediaUploadIntents).where(eq(mediaUploadIntents.id, id));
      return saved;
    });
    return toDto(row);
  } catch (error) {
    // A rejected COMMIT can have committed successfully. Read back before any
    // destructive compensation; failure to establish the outcome stays HOLD.
    let recovery: { saved: typeof mediaAssets.$inferSelect | null; cleanup: boolean };
    try {
      recovery = await getDb().transaction(async tx => {
        await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for('update');
        const [saved] = await tx.select().from(mediaAssets).where(eq(mediaAssets.storageKey, key)).for('update');
        if (saved) return { saved: saved.id === id && saved.userId === userId ? saved : null, cleanup: false };
        const [intent] = await tx.select().from(mediaUploadIntents).where(and(eq(mediaUploadIntents.id, id), eq(mediaUploadIntents.userId, userId), eq(mediaUploadIntents.storageKey, key))).for('update');
        if (!intent) return { saved: null, cleanup: false };
        await tx.update(mediaUploadIntents).set({ cleanupReady: true }).where(eq(mediaUploadIntents.id, id));
        return { saved: null, cleanup: true };
      });
    } catch { throw error; }
    if (recovery.saved) return toDto(recovery.saved);
    if (!recovery.cleanup) throw error;
    try {
      await storage.delete(key);
      await getDb().delete(mediaUploadIntents).where(eq(mediaUploadIntents.id, id));
    } catch {
      console.warn('Media upload compensation pending');
    }
    throw error;
  }
}

export async function processPendingMediaCleanup(storage?: ObjectStorage): Promise<number> {
  const pending = await getDb().select().from(mediaUploadIntents).where(eq(mediaUploadIntents.cleanupReady, true)).limit(20);
  let completed = 0;
  for (const item of pending) {
    try {
      await (storage ?? getObjectStorage()).delete(item.storageKey);
      await getDb().delete(mediaUploadIntents).where(and(eq(mediaUploadIntents.id, item.id), eq(mediaUploadIntents.cleanupReady, true)));
      completed++;
    } catch { console.warn('Media upload compensation pending'); }
  }
  return completed;
}

export class MediaNotFoundError extends Error {
  constructor() { super('Media not found'); }
}

export class MediaAttachedError extends Error {
  constructor() { super('Media is attached to content'); }
}

export class MediaStageHeldError extends Error {
  constructor() { super('Файл нужен для сверки отправки видео в VK. Удаление пока остановлено.'); }
}

export async function deleteMediaAsset(
  userId: string,
  mediaId: string,
  storage: ObjectStorage = getObjectStorage(),
): Promise<void> {
  const db = getDb();
  const cleanupId = randomUUID();
  let row: typeof mediaAssets.$inferSelect;
  try {
    row = await db.transaction(async tx => {
      // Account deletion checks pending media intents under this same owner lock.
      // Keep its lifecycle check serialized with enrollment of the cleanup intent.
      const [owner] = await tx.select({ id: users.id }).from(users)
        .where(eq(users.id, userId)).limit(1).for('update');
      if (!owner) throw new MediaNotFoundError();
      // FK attachment inserts lock this asset too. Check references only after
      // acquiring the lock so a concurrent attachment cannot be cascaded away.
      const [owned] = await tx.select().from(mediaAssets)
        .where(and(eq(mediaAssets.id, mediaId), eq(mediaAssets.userId, userId)))
        .limit(1).for('update');
      if (!owned) throw new MediaNotFoundError();
      const [postAttachment] = await tx.select({ mediaId: postMedia.mediaId }).from(postMedia)
        .where(eq(postMedia.mediaId, mediaId)).limit(1);
      const [libraryAttachment] = await tx.select({ mediaId: libraryItemMedia.mediaId }).from(libraryItemMedia)
        .where(eq(libraryItemMedia.mediaId, mediaId)).limit(1);
      if (postAttachment || libraryAttachment) throw new MediaAttachedError();
      // A stale graph may have detached the original binary while a VK
      // attempt remains unresolved. Do not enroll its irreversible cleanup.
      if (await unresolvedStageRetainsMedia(tx, userId, mediaId)) throw new MediaStageHeldError();
      // Enroll this exact owned key atomically with metadata removal. A unique
      // intent collision must roll back, not replace an unknown PUT outcome.
      await tx.insert(mediaUploadIntents).values({
        id: cleanupId, userId, storageKey: owned.storageKey, cleanupReady: true,
      });
      await tx.delete(mediaAssets).where(and(eq(mediaAssets.id, mediaId), eq(mediaAssets.userId, userId)));
      return owned;
    });
  } catch (error) {
    if (error instanceof MediaNotFoundError || error instanceof MediaAttachedError || error instanceof MediaStageHeldError) throw error;
    // Query/driver errors can contain private object keys in SQL parameters.
    // Replace, rather than wrapping with a cause that could leak to API logs.
    throw new Error('Media deletion transaction failed');
  }
  // Only an acknowledged COMMIT permits direct storage deletion. On a lost
  // COMMIT acknowledgment, the committed intent is recoverable by the worker.
  try {
    await storage.delete(row.storageKey);
    await db.delete(mediaUploadIntents).where(and(
      eq(mediaUploadIntents.id, cleanupId), eq(mediaUploadIntents.userId, userId),
      eq(mediaUploadIntents.storageKey, row.storageKey), eq(mediaUploadIntents.cleanupReady, true),
    ));
  } catch {
    console.warn('Media deletion cleanup pending');
  }
}
