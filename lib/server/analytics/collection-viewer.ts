import { requireOwnerProviderAccess } from '../auth/access.ts';

// A display hint scoped to this authenticated viewer, never an authorization.
// Send no identity for other accounts. An unknown configuration also hides controls.
export function analyticsCollectionViewer(identity: { id: string; email: string }): string | null {
  try {
    requireOwnerProviderAccess(identity);
    return identity.id;
  } catch {
    return null;
  }
}
