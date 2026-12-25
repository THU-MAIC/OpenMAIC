/**
 * The `renders` resource: video exports of a course. The client compiles the
 * course into an archive, sends it in parts like a material, and completes it;
 * the runtime has it rendered to an MP4 and keeps that for a while.
 */
import { Type, type Static } from 'typebox';

import { Seq } from './common';
import { CourseId } from './courses';

/** Every part of an archive has this size, except the last. */
export const RENDER_PART_BYTES = 8 * 1024 * 1024;

/**
 * The largest archive. The render service takes a request of 300 MiB by
 * default, which is the archive and a few form fields.
 */
export const RENDER_ARCHIVE_MAX_BYTES = 300 * 1024 * 1024 - 4096;

export const RenderId = Type.String({ pattern: '^[^\\u0000]+$' });

export const RenderStatus = Type.Union([
  Type.Literal('uploading'),
  Type.Literal('queued'),
  Type.Literal('rendering'),
  Type.Literal('succeeded'),
  Type.Literal('failed'),
  Type.Literal('cancelled'),
]);
export type RenderStatus = Static<typeof RenderStatus>;

export const RenderSnapshot = Type.Object({
  id: RenderId,
  seq: Seq,
  courseId: CourseId,
  name: Type.String({ description: 'The file name of the video.' }),
  status: RenderStatus,
  progress: Type.Number({ minimum: 0, maximum: 1, description: 'How much of it is rendered.' }),
  queuePosition: Type.Optional(
    Type.Integer({
      minimum: 0,
      description:
        'While it is `queued`: how many are ahead of it. It is not part of what `seq` counts.',
    }),
  ),
  errorCode: Type.Optional(
    Type.String({ description: 'Why it failed. Stable and machine-readable.' }),
  ),
  bytes: Type.Optional(
    Type.Integer({ minimum: 0, description: 'The size of the video, once it succeeded.' }),
  ),
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  expiresAt: Type.Optional(
    Type.Number({
      description:
        'Once it has ended: when it is removed, with its video, in milliseconds since 1970.',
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
export type RenderSnapshot = Static<typeof RenderSnapshot>;

export const RenderList = Type.Object({
  available: Type.Boolean({
    description: 'Whether this installation can render videos now.',
  }),
  accepting: Type.Boolean({ description: 'Whether there is room in the queue.' }),
  renders: Type.Array(RenderSnapshot, {
    description: 'The owner’s, newest first, until they expire.',
  }),
});
export type RenderList = Static<typeof RenderList>;

export const RegisterRenderBody = Type.Object({
  courseId: CourseId,
  name: Type.String({
    pattern: '\\S',
    maxLength: 512,
    description: 'The file name the video gets, such as `Tides.mp4`.',
  }),
  bytes: Type.Integer({ minimum: 1, description: 'The size of the archive.' }),
  fps: Type.Union([Type.Literal(24), Type.Literal(30), Type.Literal(60)]),
  quality: Type.Union([Type.Literal('draft'), Type.Literal('standard'), Type.Literal('high')]),
});
export type RegisterRenderBody = Static<typeof RegisterRenderBody>;
