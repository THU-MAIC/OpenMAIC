/**
 * The `imports` resource: course packages (`.maic.zip`) and PowerPoint files
 * that become courses of the owner. A file is sent in parts like a material and completed; the
 * runtime then reads it in the background and creates the course at the end,
 * whole or not at all.
 */
import { Type, type Static } from 'typebox';

import { Seq } from './common';
import { FolderId } from './folders';

/** The largest package. */
export const IMPORT_PACKAGE_MAX_BYTES = 1024 * 1024 * 1024;

export const ImportId = Type.String({ pattern: '^[^\\u0000]+$' });

export const ImportStatus = Type.Union([
  Type.Literal('uploading'),
  Type.Literal('queued'),
  Type.Literal('importing'),
  Type.Literal('succeeded'),
  Type.Literal('failed'),
  Type.Literal('cancelled'),
]);
export type ImportStatus = Static<typeof ImportStatus>;

export const ImportSnapshot = Type.Object({
  id: ImportId,
  seq: Seq,
  name: Type.String({ description: 'The file name.' }),
  status: ImportStatus,
  progress: Type.Number({
    minimum: 0,
    maximum: 1,
    description: 'How much of the file is stored, while it is `importing`.',
  }),
  courseId: Type.Optional(Type.String({ description: 'The course it became, once it succeeded.' })),
  errorCode: Type.Optional(
    Type.String({ description: 'Why it failed. Stable and machine-readable.' }),
  ),
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  expiresAt: Type.Optional(
    Type.Number({
      description:
        'Once it has ended: when it is removed from the list, in milliseconds since 1970. The course stays.',
    }),
  ),
  upload: Type.Optional(
    Type.Object(
      {
        partBytes: Type.Integer({
          description: 'The size of every part but the last, which holds the rest.',
        }),
        receivedParts: Type.Integer({
          minimum: 0,
          description:
            'The parts received: go on with the one after them. They are not part of what `seq` counts.',
        }),
        expiresAt: Type.Number({
          description:
            'When the upload is given up unless another part arrives, in milliseconds since 1970.',
        }),
      },
      { description: 'Only while it is `uploading`.' },
    ),
  ),
});
export type ImportSnapshot = Static<typeof ImportSnapshot>;

export const ImportList = Type.Object({
  imports: Type.Array(ImportSnapshot, {
    description: 'The owner’s, newest first, until they expire.',
  }),
});
export type ImportList = Static<typeof ImportList>;

export const RegisterImportBody = Type.Object({
  name: Type.String({
    pattern: '\\S',
    maxLength: 512,
    description:
      'The file name of the package, such as `Tides.maic.zip`. One that ends in `.pptx` is imported as a PowerPoint file, a page for each slide, and names the course.',
  }),
  bytes: Type.Integer({ minimum: 1, description: 'The size of the file.' }),
  folderId: Type.Optional(
    Type.Union([FolderId, Type.Null()], {
      description: 'The folder to file the course in; none otherwise.',
    }),
  ),
});
export type RegisterImportBody = Static<typeof RegisterImportBody>;

/** The size of an archive part except the last. */
export const RENDER_PART_BYTES = 8 * 1024 * 1024;
