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
  if (error instanceof Error && /not found/i.test(error.message)) return json({ error: 'Not found' }, 404);
  console.error('API request failed', error instanceof Error ? error.message : 'unknown error');
  return json({ error: 'Internal server error' }, 500);
}

export async function readJson(request: Request): Promise<unknown> {
  const body: unknown=await request.json();
  rejectIdentityPayload(body);
  return body;
}
