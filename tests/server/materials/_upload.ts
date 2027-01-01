import type { OwnerPrincipal } from '@/lib/server/identity/types';
import {
  completeMaterialUploadOnce,
  registerMaterialUploadOnce,
} from '@/lib/server/materials/keyed-commands';
import { receiveMaterialPart } from '@/lib/server/materials/uploads';

export const as = (ownerId: string): OwnerPrincipal => ({
  ownerId,
  kind: ownerId.startsWith('anon:') ? 'anonymous' : 'user',
  roles: new Set(),
  assurance: 'verified',
});

/** Upload a file of one part for `ownerId`, as a client does; answers its id. */
export async function uploadMaterial(ownerId: string, name: string, text: string): Promise<string> {
  const owner = as(ownerId);
  const file = Buffer.from(text);
  const { id } = await registerMaterialUploadOnce(
    owner,
    crypto.randomUUID(),
    { name, bytes: file.byteLength },
    new Headers(),
  );
  await receiveMaterialPart(owner, id, 1, file);
  await completeMaterialUploadOnce(owner, crypto.randomUUID(), id);
  return id;
}
