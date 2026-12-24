/** Server-only deployment setting. Unset preserves existing installations. A typo never enables sending. */
export function publicationBlocked(): boolean {
  const mode = process.env.LENTARO_PUBLICATION_MODE;
  return mode !== undefined && mode !== 'live';
}

export class PublicationDisabledError extends Error {
  readonly code = 'PUBLICATION_DISABLED';
  constructor() {
    super('На этом стенде нельзя отправлять или планировать публикации. Можно сохранить черновик.');
  }
}

// Only a fresh create inside its owner-locked transaction can prove the key was never committed.
export class UncommittedPublicationDisabledError extends PublicationDisabledError {}

export function requirePublicationEnabled(): void {
  if (publicationBlocked()) throw new PublicationDisabledError();
}
