import { PublicationDisabledError, UncommittedPublicationDisabledError } from './publication-interlock.ts';
import { ZodError } from 'zod';
import { ForbiddenError, rejectIdentityPayload } from './auth/access.ts';
import { DecisionResultDeletedError } from './swipe-feedback.ts';
import { UnauthorizedError } from './auth/owner.ts';
import { PublicationContentError } from '../publication-content.ts';
import { CreationConflictError } from './post-idempotency.ts';
import { LibraryCreationConflictError, LibraryCreationDeletedError } from './library-creation.ts';
import { PostEditConflictError } from './post-editability.ts';
import { VkDestinationChangedError } from './post-relations.ts';
import { LibrarySourceConflictError } from './library-conversion-error.ts';
import { LibrarySourceStaleError, PlannerAccountUnavailableError, PlannerSlotConflictError, SwipeApprovalValidationError } from './planner-slots.ts';
import { ManualAccessExpiredError } from './auth/manual-access.ts';
import { BillingWriteDenied } from './billing/access.ts';

// Compatibility for existing local plain Error throws only. Never classify
// an unknown database/provider error or a substring of its private parameters.
const legacyNotFoundMessages = new Set([
  'Managed user not found', 'Post not found', 'Post target not found',
  'Library item not found', 'Media not found for owner', 'Owner not found',
  'Social account not found', 'Scheduled target not found', 'Profile not found',
  'Publication not found',
]);

export function json(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers:{'cache-control':'private, no-store'} });
}

export function apiError(error: unknown): Response {
  if (error instanceof PublicationDisabledError) return json({error:error.message,code:error.code,
    ...(error instanceof UncommittedPublicationDisabledError ? {commitApplied:false} : {})},503);
  if (error instanceof BillingWriteDenied) return error.unavailable
    ? json({ error: 'Проверка подписки временно недоступна.', code: 'BILLING_UNAVAILABLE' }, 503)
    : json({ error: 'Для этого действия нужна активная подписка.', code: 'SUBSCRIPTION_REQUIRED' }, 403);
  if (error instanceof ManualAccessExpiredError) return json({ error: 'Срок доступа истёк. Обратитесь к администратору для продления.', code: 'ACCESS_EXPIRED' }, 403);
  if(error instanceof ForbiddenError)return json({error:'Forbidden'},403);
  if(error instanceof DecisionResultDeletedError) return json({error:error.message,code:'DECISION_RESULT_DELETED'},410);
  if (error instanceof UnauthorizedError) return json({ error: 'Unauthorized' }, 401);
  if (error instanceof SyntaxError) return json({ error: 'Malformed JSON' }, 400);
  if (error instanceof SwipeApprovalValidationError) return json({error:'Validation failed',code:'SWIPE_APPROVAL_INVALID',issues:error.issues},422);
  if (error instanceof ZodError) return json({ error: 'Validation failed', issues: error.issues }, 422);
  if (error instanceof PublicationContentError) return json({ error: error.message, code: error.code }, 422);
  if (error instanceof CreationConflictError) return json({ error: error.message, code: 'CREATION_KEY_CONFLICT' }, 409);
  if (error instanceof LibraryCreationConflictError) return json({ error: error.message, code: 'LIBRARY_CREATION_KEY_CONFLICT' }, 409);
  if (error instanceof LibraryCreationDeletedError) return json({ error: error.message, code: 'LIBRARY_CREATION_RESULT_DELETED' }, 410);
  if (error instanceof PostEditConflictError) return json({ error: error.message, code: 'POST_EDIT_BLOCKED' }, 409);
  if (error instanceof VkDestinationChangedError) return json({ error: error.message, code: 'VK_DESTINATION_CHANGED' }, 409);
  if (error instanceof LibrarySourceConflictError) return json({ error: error.message, code: 'LIBRARY_SOURCE_CONFLICT' }, 409);
  if (error instanceof LibrarySourceStaleError) return json({ error: error.message, code: 'LIBRARY_SOURCE_STALE' }, 409);
  if (error instanceof PlannerSlotConflictError) return json({ error: error.message, code: 'PLANNER_SLOT_CONFLICT' }, 409);
  if (error instanceof PlannerAccountUnavailableError) return json({ error: error.message, code: 'PLANNER_ACCOUNT_UNAVAILABLE' }, 422);
  const localMessage = error instanceof Error && Object.getPrototypeOf(error) === Error.prototype ? error.message : undefined;
  if (localMessage !== undefined && legacyNotFoundMessages.has(localMessage))
    return json({ error: 'Not found' }, 404);
  // Unexpected errors can contain SQL, bound values, credentials or user
  // content even in their message and cause. Log only fixed safe markers.
  // Media deletion already replaces its transaction error before reaching here.
  console.error('API request failed', localMessage === 'Media deletion transaction failed'
    ? 'Media deletion transaction failed' : 'UNEXPECTED_API_ERROR');
  return json({ error: 'Internal server error' }, 500);
}

export async function readJson(request: Request): Promise<unknown> {
  const body: unknown=await request.json();
  rejectIdentityPayload(body);
  return body;
}
