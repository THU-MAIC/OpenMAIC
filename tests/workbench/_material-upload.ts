/** What `uploadMaterialFile` and the library answer, for the tests that stand in for them. */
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

/** The answer to a read of the library that holds one processed PDF; none to another request. */
export function libraryAnswer(url: string, id: string, name: string): Response | undefined {
  if (url.startsWith('/api/v1/material-folders')) return Response.json({ folders: [] });
  if (!url.startsWith('/api/v1/materials?')) return undefined;
  return Response.json({ materials: [{ ...storedMaterial(id, name), name, folderId: null }] });
}
