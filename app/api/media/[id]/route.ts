import { requireApiOwner } from '../../../../lib/server/auth/owner.ts';
import { apiError, json } from '../../../../lib/server/http.ts';
import { deleteMediaAsset, MediaAttachedError, MediaNotFoundError, MediaStageHeldError, privateMediaResponse } from '../../../../lib/server/media.ts';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, context: Context): Promise<Response> {
  try {
    const owner = await requireApiOwner(request);
    const { id } = await context.params;
    return await privateMediaResponse(owner.id, id, request) ?? json({ error: 'Media not found' }, 404);
  } catch (error) {
    return apiError(error);
  }
}

export async function DELETE(request: Request, context: Context): Promise<Response> {
  try {
    const owner = await requireApiOwner(request);
    const { id } = await context.params;
    await deleteMediaAsset(owner.id, id);
    return new Response(null, { status: 204 });
  } catch (error) {
    if (error instanceof MediaNotFoundError) return json({ error: 'Not found' }, 404);
    if (error instanceof MediaStageHeldError) return json({ error: error.message, code: 'MEDIA_STAGE_REVIEW_REQUIRED' }, 409);
    if (error instanceof MediaAttachedError) {
      return Response.json({ error: 'Media is attached to content' }, { status: 409 });
    }
    return apiError(error);
  }
}
