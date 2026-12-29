import { z } from 'zod';
import { createPostSourceSchema, savePostInputSchema } from '../contracts/planner.ts';
import type { ComposerPostInput } from '../planner.ts';
import { canonicalCreationInput } from '../post-creation.ts';
import { editorFields, editorFieldsSchema, optionalEditorUiSchema, type EditorFields, type EditorUiIntent, type RecoveryStorage } from './editor-recovery.ts';
import { PlanlyApiError, savePost } from './planly-api.ts';

const creationInputSchema = savePostInputSchema.and(createPostSourceSchema);
const pendingSchema = z.object({ version: z.literal(1), key: z.string().uuid(),
  input: creationInputSchema, editor: editorFieldsSchema, editorUi: optionalEditorUiSchema,
  intent: z.enum(['draft', 'scheduled', 'now']), editorToken: z.string().uuid(), activeEditorToken: z.string().uuid(),
  acknowledgedId: z.string().min(1).optional(), origin: z.enum(['composer', 'swipe-planner']).optional() });
export type PendingCreation = z.infer<typeof pendingSchema>;
export type CreationIntent = PendingCreation['intent'];
export const pendingCreationKey = (ownerId: string) => `planly:pending-create:v1:${encodeURIComponent(ownerId)}`;

export function readPendingCreation(storage: RecoveryStorage, ownerId: string): PendingCreation | null {
  const raw = storage.getItem(pendingCreationKey(ownerId));
  if (!raw) return null;
  if (raw.length > 150_000) throw new Error('Запись предыдущего сохранения повреждена. Новый пост не отправлен.');
  try { return pendingSchema.parse(JSON.parse(raw)); }
  catch { throw new Error('Запись предыдущего сохранения повреждена. Новый пост не отправлен.'); }
}
export function writePendingCreation(storage: RecoveryStorage, ownerId: string, pending: PendingCreation): void {
  const raw = JSON.stringify(pendingSchema.parse(pending));
  if (raw.length > 150_000) throw new Error('Запрос слишком большой для надёжного восстановления в этой вкладке. Сократи текст перед сохранением.');
  storage.setItem(pendingCreationKey(ownerId), raw);
}
export function completePendingCreation(storage: RecoveryStorage, ownerId: string, key: string): void {
  const pending = readPendingCreation(storage, ownerId);
  if (pending?.key === key) storage.removeItem(pendingCreationKey(ownerId));
}
export function replacePendingEditor(storage: RecoveryStorage, ownerId: string, editorToken: string): void {
  const pending = readPendingCreation(storage, ownerId);
  if (pending) writePendingCreation(storage, ownerId, { ...pending, activeEditorToken: editorToken });
}

// No submission occurs during hydration. The caller invokes this only for an explicit save/retry.
export async function submitPendingCreation(storage: RecoveryStorage, ownerId: string, editorToken: string,
  editor: EditorFields, input: () => ComposerPostInput, intent: CreationIntent, options: { origin?: 'composer' | 'swipe-planner'; editorUi?: EditorUiIntent; isCurrent?: () => boolean } = {}) {
  let pending = readPendingCreation(storage, ownerId);
  if (!pending) {
    const editorUi = options.origin === 'swipe-planner' ? undefined : optionalEditorUiSchema.parse(options.editorUi);
    pending = { version: 1, key: crypto.randomUUID(), input: creationInputSchema.parse(input()),
      editor: editorFields(editor), ...(editorUi ? { editorUi } : {}), intent, editorToken, activeEditorToken: editorToken, ...(options.origin ? {origin:options.origin} : {}) };
    // If persistence fails, never dispatch an unrepeatable creation request.
    writePendingCreation(storage, ownerId, pending);
  }
  let saved;
  try { saved = await savePost(pending.input, undefined, pending.key); }
  catch (error) {
    if (error instanceof PlanlyApiError) {
      // This typed source rejection occurs before creation; release the durable
      // request while keeping the editor available for restore/retry or abandon.
      const sourceRejected = error.status === 409 && error.body && typeof error.body === 'object' &&
        'code' in error.body && ['LIBRARY_SOURCE_CONFLICT', 'LIBRARY_SOURCE_STALE', 'PLANNER_SLOT_CONFLICT'].includes(String(error.body.code));
      const typedValidation = error.status === 422 && error.body && typeof error.body === 'object' && (
        'code' in error.body && [
          'SWIPE_APPROVAL_INVALID','PLANNER_ACCOUNT_UNAVAILABLE','TELEGRAM_CONTENT_LIMIT','TELEGRAM_MEDIA_FORMAT','TELEGRAM_MEDIA_SIZE','TELEGRAM_PHOTO_DIMENSIONS',
          'MAX_CONTENT','MAX_MEDIA','VK_CONTENT_LIMIT','VK_MEDIA_FORMAT','VK_MEDIA_SIZE',
        ].includes(String(error.body.code)));
      const terminal = error.status===410 && error.body && typeof error.body==='object' && 'code' in error.body && error.body.code==='DECISION_RESULT_DELETED';
      const destinationDenied = error.status === 403 && error.body && typeof error.body === 'object' &&
        'code' in error.body && error.body.code === 'POST_DESTINATION_DENIED';
      const publicationDenied = error.status === 503 && error.body && typeof error.body === 'object' &&
        'code' in error.body && error.body.code === 'PUBLICATION_DISABLED' && 'commitApplied' in error.body && error.body.commitApplied === false;
      const rejected = publicationDenied || (pending.input.swipeReview ? sourceRejected || typedValidation || terminal : [400,404,422].includes(error.status) || sourceRejected || destinationDenied);
      if ((!options.isCurrent || options.isCurrent()) && rejected) completePendingCreation(storage, ownerId, pending.key);
    }
    throw error;
  }
  pending = { ...pending, activeEditorToken: readPendingCreation(storage, ownerId)?.activeEditorToken ?? pending.activeEditorToken, acknowledgedId: saved.id };
  // A failed acknowledgement write still leaves the original key safely replayable.
  try { if ((!options.isCurrent || options.isCurrent()) && readPendingCreation(storage,ownerId)?.key === pending.key) writePendingCreation(storage, ownerId, pending); } catch { /* Original durable request remains. */ }
  const belongsToEditor = pending.editorToken === editorToken;
  let updateError: unknown;
  if (belongsToEditor && pending.origin !== 'swipe-planner' && (!options.isCurrent || options.isCurrent())) {
    const currentFields = editorFields(editor);
    if (currentFields.id === pending.acknowledgedId) {
      currentFields.id = pending.editor.id;
      // Acknowledgement clears transient source together with the unsaved ID.
      // Neither change means publish-now needs a fresh timestamp.
      currentFields.sourceLibraryItemId = pending.editor.sourceLibraryItemId ?? null;
      // The acknowledged identity may have acquired a server schedule snapshot
      // during hydration. It is not by itself a local edit to the frozen request.
      if (pending.editor.scheduleBaseline) currentFields.scheduleBaseline = pending.editor.scheduleBaseline;
      else delete currentFields.scheduleBaseline;
    }
    const unchanged = JSON.stringify(currentFields) === JSON.stringify(editorFields(pending.editor)) && intent === pending.intent;
    try {
      const desired = unchanged ? pending.input : input();
      if (canonicalCreationInput(desired) !== canonicalCreationInput(pending.input)) {
        const originalSchedule = pending.input.targets.map(target => ({ provider: target.provider, scheduledAt: target.scheduledAt }));
        saved = await savePost({ ...desired, expectedSchedule: originalSchedule }, saved.id);
      }
    } catch (error) { updateError = error; }
  }
  return { saved, pending, belongsToEditor, updateError };
}
