/**
 * The `materials` resource: the files of an owner's library, the folders they
 * are filed in, and how a file is uploaded.
 *
 * A file is sent in parts: a command registers it, each part is a `PUT` of its
 * bytes, and a command completes it. Its snapshot lists the parts received, so
 * an interrupted upload goes on where it stopped. A completed one is processed:
 * its text and images are read for the agent.
 */
import { Type, type Static } from 'typebox';

import { Seq } from './common';

/** Every part of an upload has this size, except the last. */
export const MATERIAL_PART_BYTES = 8 * 1024 * 1024;

const Id = Type.String({ pattern: '^[^\\u0000]+$' });
export const MaterialId = Id;
export const MaterialFolderId = Id;

const Bytes = Type.Integer({ minimum: 0 });
const InFolder = Type.Union([MaterialFolderId, Type.Null()], {
  description: 'null: in no material folder.',
});

export const MaterialProcessing = Type.Union(
  [
    Type.Literal('idle'),
    Type.Literal('pending'),
    Type.Literal('running'),
    Type.Literal('done'),
    Type.Literal('failed'),
  ],
  { description: 'Whether its text and images were read. `idle`: nobody asked for it.' },
);
export type MaterialProcessing = Static<typeof MaterialProcessing>;

export const MaterialFailure = Type.Object({
  reasonCode: Type.Optional(
    Type.String({ description: 'Stable, such as `password_protected`. Absent when unknown.' }),
  ),
  reasonValues: Type.Optional(
    Type.Record(Type.String(), Type.Number(), {
      description: 'Counts that explain the reason, such as `pages` and `maxPages`.',
    }),
  ),
  errorCode: Type.Optional(
    Type.String({
      description:
        'The code this installation gave a failure of its own, such as a refused extraction.',
    }),
  ),
  message: Type.String({ description: 'For people; never parse it.' }),
});
export type MaterialFailure = Static<typeof MaterialFailure>;

const materialFields = {
  id: MaterialId,
  seq: Seq,
  name: Type.String({ description: 'The name it was given, or the file’s until then.' }),
  originalName: Type.Union([Type.String(), Type.Null()], {
    description: 'The name of the uploaded file.',
  }),
  mimeType: Type.String(),
  bytes: Bytes,
  folderId: InFolder,
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  processing: MaterialProcessing,
  failure: Type.Optional(MaterialFailure),
  parsedLocally: Type.Optional(
    Type.Literal(true, {
      description:
        'The configured parsing service failed, and the built-in parser read the file instead.',
    }),
  ),
  textChars: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: 'The length of the text read from it. Absent until `done`, or when unknown.',
    }),
  ),
  pageCount: Type.Optional(
    Type.Integer({ minimum: 1, description: 'Its pages. Absent when it has none, or unknown.' }),
  ),
};

export const MaterialListItem = Type.Object(materialFields);
export type MaterialListItem = Static<typeof MaterialListItem>;

export const MaterialLimits = Type.Object(
  {
    documentMaxBytes: Type.Integer({ description: 'The largest document or image.' }),
    mediaMaxBytes: Type.Integer({ description: 'The largest audio or video file.' }),
    maxCount: Type.Integer({ description: 'The most materials an owner may have.' }),
    maxTotalBytes: Type.Integer({ description: 'The most bytes they may have together.' }),
    usedCount: Type.Integer(),
    usedBytes: Bytes,
    assetQuotaBytes: Type.Union([Type.Integer(), Type.Null()], {
      description: 'What all of the owner’s stored files may take; null for no limit.',
    }),
    assetUsedBytes: Bytes,
  },
  { description: 'What an upload is held to, and how much of it the owner uses.' },
);
export type MaterialLimits = Static<typeof MaterialLimits>;

export const MaterialList = Type.Object({
  materials: Type.Array(MaterialListItem),
  limits: MaterialLimits,
  nextCursor: Type.Optional(
    Type.String({ description: 'Pass it as `cursor` for the next page. Absent on the last one.' }),
  ),
});
export type MaterialList = Static<typeof MaterialList>;

export const MaterialPart = Type.Object({
  number: Type.Integer({ minimum: 1 }),
  bytes: Bytes,
  sha256: Type.String({ description: 'Of the part, in lower-case hexadecimal.' }),
});
export type MaterialPart = Static<typeof MaterialPart>;

export const MaterialImage = Type.Object({
  id: Type.String({ description: 'Read the image as the content of this id.' }),
  mimeType: Type.String(),
  bytes: Bytes,
  pageNumber: Type.Optional(Type.Integer({ description: 'The page it is on, from 1.' })),
  timeMs: Type.Optional(Type.Number({ description: 'Where in the video it was taken.' })),
});
export type MaterialImage = Static<typeof MaterialImage>;

export const MaterialSnapshot = Type.Object({
  ...materialFields,
  images: Type.Array(MaterialImage, { description: 'The images found in it.' }),
  upload: Type.Optional(
    Type.Object(
      {
        partBytes: Type.Integer({
          description: 'The size of every part but the last, which holds the rest.',
        }),
        expiresAt: Type.Number({
          description: 'When the upload is given up, in milliseconds since 1970.',
        }),
        parts: Type.Array(MaterialPart, { description: 'The parts received, in order.' }),
      },
      { description: 'Only until the upload is complete.' },
    ),
  ),
});
export type MaterialSnapshot = Static<typeof MaterialSnapshot>;

export const RegisterMaterialBody = Type.Object({
  name: Type.String({ pattern: '\\S', maxLength: 512, description: 'The file’s name.' }),
  bytes: Type.Integer({ minimum: 1, description: 'The size of the whole file.' }),
  mimeType: Type.Optional(
    Type.String({ maxLength: 255, description: 'Left out, the file’s name decides.' }),
  ),
  folderId: Type.Optional(InFolder),
  sha256: Type.Optional(
    Type.String({
      pattern: '^[0-9a-fA-F]{64}$',
      description: 'Of the whole file: checked when the upload completes.',
    }),
  ),
});
export type RegisterMaterialBody = Static<typeof RegisterMaterialBody>;

export const RenameMaterialBody = Type.Object({
  name: Type.String({
    pattern: '\\S',
    maxLength: 255,
    description: 'Surrounding space is dropped.',
  }),
});
export type RenameMaterialBody = Static<typeof RenameMaterialBody>;

export const MoveMaterialBody = Type.Object({ folderId: InFolder });
export type MoveMaterialBody = Static<typeof MoveMaterialBody>;

export const MaterialFolder = Type.Object({
  id: MaterialFolderId,
  seq: Seq,
  name: Type.String(),
  materialCount: Type.Integer({
    minimum: 0,
    description:
      'The materials in it now. It is not part of what `seq` counts: when it changes, the stream names the material that was added, moved or deleted, not the folder.',
  }),
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  updatedAt: Type.Number({ description: 'Milliseconds since 1970.' }),
});
export type MaterialFolder = Static<typeof MaterialFolder>;

export const MaterialFolderList = Type.Object({ folders: Type.Array(MaterialFolder) });
export type MaterialFolderList = Static<typeof MaterialFolderList>;

export const DEFAULT_MATERIAL_PAGE = 100;

export const ListMaterialsQuery = Type.Object({
  limit: Type.Optional(
    Type.Integer({
      minimum: 1,
      maximum: 100,
      default: DEFAULT_MATERIAL_PAGE,
      description: 'How many materials a page holds.',
    }),
  ),
  cursor: Type.Optional(
    Type.String({ description: 'The `nextCursor` of the page before. Opaque.' }),
  ),
  folderId: Type.Optional(
    Type.String({ description: 'Only what is in this folder; `unfiled`: in no folder.' }),
  ),
  query: Type.Optional(
    Type.String({
      maxLength: 200,
      description: 'Only what has this text in its name, its file’s name or its type.',
    }),
  ),
});
