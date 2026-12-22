/**
 * The `folders` resource: how an owner files its courses. A folder exists on
 * its own, so an empty one is listed too; which folder a course is in is the
 * course's `folderId`.
 */
import { Type, type Static } from 'typebox';

import { Seq } from './common';

/** Folders made before this contract may have an id of any length. */
export const FolderId = Type.String({ minLength: 1 });

export const Folder = Type.Object({
  id: FolderId,
  seq: Seq,
  name: Type.String(),
  order: Type.Number({ description: 'Folders are shown in ascending order.' }),
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  updatedAt: Type.Number({ description: 'Milliseconds since 1970.' }),
});
export type Folder = Static<typeof Folder>;

export const FolderList = Type.Object({ folders: Type.Array(Folder) });
export type FolderList = Static<typeof FolderList>;

export const FolderNameBody = Type.Object({
  name: Type.String({
    maxLength: 200,
    description:
      'Surrounding space is dropped. At most 40 columns wide, where a full-width character takes two; no other folder of the owner may have the name in any case.',
  }),
});
export type FolderNameBody = Static<typeof FolderNameBody>;
