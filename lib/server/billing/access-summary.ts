import { hasManualAccess, type ManualAccess } from '../../manual-access.ts';
import type { BillingAccess } from '../../contracts/billing.ts';

export function accessSummary(user: ManualAccess, now: Date, billing?: BillingAccess) {
  const manual = { expiresAt: user.accessExpiresAt?.toISOString() ?? null, canPublish: hasManualAccess(user, now) };
  if (!billing || billing.mode === 'OWNER_LEGACY' || !manual.canPublish) return manual;
  if (billing.mode === 'TRIAL' && billing.trialThrough) {
    const earlier = user.role !== 'ADMIN' && manual.expiresAt && manual.expiresAt < billing.trialThrough;
    return { canPublish: true, expiresAt: earlier ? manual.expiresAt : billing.trialThrough };
  }
  if (billing.mode === 'READ_ONLY' || !billing.paidThrough) {
    return { canPublish: false, expiresAt: billing.paidThrough, subscriptionRequired: true };
  }
  const earlier = user.role !== 'ADMIN' && manual.expiresAt && manual.expiresAt < billing.paidThrough;
  return { canPublish: true, expiresAt: earlier ? manual.expiresAt : billing.paidThrough };
}
