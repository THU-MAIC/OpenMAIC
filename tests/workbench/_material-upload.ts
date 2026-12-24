/** What `uploadMaterialFile` answers, for the tests that stand in for it. */
import type { MaterialSnapshot } from '@/runtime/contract/generated/sdk';

export const storedMaterial = (
  id: string,
  originalName: string,
  { mimeType = 'application/pdf', processing = 'done' }: Partial<MaterialSnapshot> = {},
) => ({ id, originalName, bytes: 3, mimeType, processing }) as MaterialSnapshot;

/** The refusal of an upload, of the class the modules loaded now check against. */
export async function refusedUpload(status: number, message = 'refused'): Promise<never> {
  const { RuntimeApiError } = await import('@/runtime/contract/generated/sdk');
  throw new RuntimeApiError(status, 'REFUSED', message);
}
