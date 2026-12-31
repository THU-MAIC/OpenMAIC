import { apiSuccess } from '@/lib/server/api-response';
import { healthReport } from '@/lib/server/health';

export async function GET() {
  return apiSuccess(await healthReport());
}
