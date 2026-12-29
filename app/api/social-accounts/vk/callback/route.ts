import { ForbiddenError } from '../../../../../lib/server/auth/access.ts';
import { requireVkConnectionAccess } from '../../../../../lib/server/vk/agent-access.ts';
import { requireApiOwner } from '../../../../../lib/server/auth/owner.ts';
import { UnauthorizedError } from '../../../../../lib/server/auth/owner.ts';
import { completeVkOAuth } from '../../../../../lib/server/vk/oauth.ts';
import { validateVkCommunity } from '../../../../../lib/server/connectors/vk.ts';
import { vkApiError } from '../../../../../lib/server/vk/http.ts';
import { VkOAuthError } from '../../../../../lib/server/vk/config.ts';
import { logVkOAuthFailure, vkProviderFailureReason } from '../../../../../lib/server/vk/diagnostics.ts';

function feedback(result: 'connected' | 'video-consent' | 'reconnect' | 'video-consent-pending'): Response {
  try {
    const redirect = new URL(process.env.VK_REDIRECT_URI || '');
    if (redirect.protocol !== 'https:' || redirect.username || redirect.password) return vkApiError(new Error());
    const destination = new URL(`/?vk=${result}#settings`, redirect.origin);
    return new Response(null, { status: 303, headers: { location: destination.toString(), 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' } });
  } catch { return vkApiError(new Error()); }
}
export async function GET(request: Request): Promise<Response> {
  try {
    const owner = await requireApiOwner(request); requireVkConnectionAccess(owner);
    const query = new URL(request.url).searchParams;
    if (query.has('error')) throw new VkOAuthError('AUTH', { stage: 'CALLBACK', reason: vkProviderFailureReason(query.get('error')) });
    const result = await completeVkOAuth(owner.id, { state: query.get('state') || '', code: query.get('code') || '', deviceId: query.get('device_id') || '' },
      (token, communityId, groupScopeGranted) => validateVkCommunity({ token, communityId, oauthDiagnostic: true, groupScopeGranted }));
    return feedback(result);
  } catch (error) {
    if (error instanceof UnauthorizedError || error instanceof ForbiddenError) return vkApiError(error);
    logVkOAuthFailure(error);
    return feedback(error instanceof VkOAuthError && error.code === 'PENDING_PUBLICATIONS' ? 'video-consent-pending' : 'reconnect');
  }
}
