import { providerActionResponse } from '@/lib/server/api-response';
import { listChatGPTPlanModels } from '@/lib/server/chatgpt-plan/model';
import { chatGPTPlanRoute } from '@/lib/server/chatgpt-plan/route';

export const runtime = 'nodejs';

/** GET /api/chatgpt-plan/models — the models the connected account offers. */
export function GET(request: Request) {
  return chatGPTPlanRoute(request, async () => {
    try {
      const refresh = new URL(request.url).searchParams.get('refresh') === '1';
      return Response.json({ success: true, models: await listChatGPTPlanModels({ refresh }) });
    } catch (error) {
      // The connection's failures carry fixed, translatable messages.
      const response = providerActionResponse(error);
      if (response) return response;
      throw error;
    }
  });
}
