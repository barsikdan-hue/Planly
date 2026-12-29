import type { SavePostInput } from '../contracts/planner.ts';

type PublicationHistory = { status: string; providerErrorCode?: string | null };

export function postEditBlockedReason(history: readonly PublicationHistory[]): string | null {
  return history.some(row => row.status === 'PUBLISHED' || row.status === 'PUBLISHING' ||
    row.status === 'REQUIRES_RECONNECT' || (row.status === 'FAILED' && row.providerErrorCode === 'AMBIGUOUS_DELIVERY'))
    ? 'Этот пост уже опубликован, отправляется или требует проверки результата. Для нового текста создай копию в черновиках.'
    : null;
}

export class PostEditConflictError extends Error {
  readonly code: 'POST_EDIT_BLOCKED' | 'POST_SCHEDULE_CHANGED';
  constructor(message: string, code: 'POST_EDIT_BLOCKED' | 'POST_SCHEDULE_CHANGED' = 'POST_EDIT_BLOCKED') { super(message); this.name = 'PostEditConflictError'; this.code = code; }
}

export function assertPostScheduleCurrent(current: SavePostInput, input: SavePostInput): void {
  const canonical = (targets: Pick<SavePostInput['targets'][number], 'provider' | 'scheduledAt'>[]) =>
    JSON.stringify(targets.map(target => ({ provider: target.provider, scheduledAt: target.scheduledAt ? new Date(target.scheduledAt).toISOString() : null })).sort((a,b) => a.provider.localeCompare(b.provider)));
  const mixed = new Set(current.targets.map(target => target.scheduledAt ? Date.parse(target.scheduledAt) : null)).size > 1;
  if (input.expectedSchedule ? canonical(input.expectedSchedule) !== canonical(current.targets)
      : mixed && input.status === 'READY' && canonical(input.targets) !== canonical(current.targets)) {
    throw new PostEditConflictError('Расписание изменилось. Обнови страницу и проверь время площадок перед сохранением.', 'POST_SCHEDULE_CHANGED');
  }
}

export function hasNewScheduledTime(input: SavePostInput): boolean {
  const expected = input.expectedSchedule;
  if (!expected) return true; // legacy explicit scheduling request
  return input.targets.some(target => target.scheduledAt !== null &&
    !expected.some(previous => previous.provider === target.provider &&
      previous.scheduledAt !== null && Date.parse(previous.scheduledAt) === Date.parse(target.scheduledAt!)));
}

export function samePostInput(left: SavePostInput, right: SavePostInput): boolean {
  const canonical = (input: SavePostInput) => JSON.stringify({
    title: input.title ?? null, baseText: input.baseText, status: input.status,
    targets: input.targets.map(target => ({ provider: target.provider, textOverride: target.textOverride,
      scheduledAt: target.scheduledAt ? new Date(target.scheduledAt).toISOString() : null,
    })).sort((a, b) => a.provider.localeCompare(b.provider)),
    mediaIds: input.mediaIds,
  });
  return canonical(left) === canonical(right);
}

export function isOnlyPostCancellation(current: SavePostInput, input: SavePostInput): boolean {
  return current.status === 'READY' && input.status === 'DRAFT' &&
    input.targets.every(target => target.scheduledAt === null) &&
    samePostInput(input, { ...current, status: 'DRAFT', targets: current.targets.map(target => ({ ...target, scheduledAt: null })) });
}
