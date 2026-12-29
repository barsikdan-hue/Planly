import { ZodError } from 'zod';
import { ForbiddenError } from '../auth/access.ts';
import { UnauthorizedError } from '../auth/owner.ts';
import { json } from '../http.ts';
import { parseVkRedirectUri, VkOAuthError } from './config.ts';

export function vkApiError(error: unknown): Response {
  if(error instanceof ForbiddenError)return json({error:'Forbidden'},403);
  if (error instanceof UnauthorizedError) return json({ error: 'Unauthorized' }, 401);
  if (error instanceof SyntaxError) return json({ error: 'Malformed JSON' }, 400);
  if (error instanceof ZodError) return json({ error: 'Validation failed' }, 422);
  if (error instanceof VkOAuthError) {
    if (error.code === 'PENDING_PUBLICATIONS') return json({
      error: 'Дождитесь завершения или отмены всех незавершённых публикаций VK, затем запросите доступ к видео.',
      code: error.code,
    }, 409);
    const status = error.code === 'CONFIG' ? 503 : error.code === 'NOT_FOUND' ? 404 : 422;
    return json({ error: error.code === 'CONFIG' ? 'VK setup is required.' : 'VK authorization could not be confirmed. Reconnect through VK ID.', code: error.code }, status);
  }
  // Never log transport, database or credential exceptions from OAuth requests.
  return json({ error: 'VK request could not be completed.' }, 500);
}

export function requireVkSameOrigin(request: Request, configuredOrigin?: string): void {
  const origin = request.headers.get('origin');
  if (!origin) return;
  let expected: string;
  try { expected = configuredOrigin ?? parseVkRedirectUri(process.env.VK_REDIRECT_URI ?? '')?.origin ?? new URL(request.url).origin; }
  catch { throw new VkOAuthError('CONFIG'); }
  if (origin !== expected) throw new UnauthorizedError();
}
