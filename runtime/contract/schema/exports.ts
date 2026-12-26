/**
 * The `exports` resource: a course as a file. The runtime makes the file in the
 * background from the course as it is when the export is asked for, and keeps it
 * for a while.
 */
import { Type, type Static } from 'typebox';

import { Seq } from './common';
import { CourseId } from './courses';

export const ExportId = Type.String({ pattern: '^[^\\u0000]+$' });

export const ExportFormat = Type.Union([
  Type.Literal('course-package', {
    description: 'The whole course with its media (`.maic.zip`), to import it again.',
  }),
]);
export type ExportFormat = Static<typeof ExportFormat>;

export const StartExportBody = Type.Object({ format: ExportFormat });
export type StartExportBody = Static<typeof StartExportBody>;

export const ExportStatus = Type.Union([
  Type.Literal('queued'),
  Type.Literal('exporting'),
  Type.Literal('succeeded'),
  Type.Literal('failed'),
  Type.Literal('cancelled'),
]);
export type ExportStatus = Static<typeof ExportStatus>;

export const ExportNotices = Type.Object(
  {
    missingMedia: Type.Integer({
      minimum: 0,
      description: 'Images, audio and videos of the course whose file is not there any more.',
    }),
    unavailableHosts: Type.Array(Type.String(), {
      description:
        'Where interactive pages load something from that could not be put into the file. They still need the network for it.',
    }),
  },
  { description: 'What the file lacks.' },
);
export type ExportNotices = Static<typeof ExportNotices>;

export const ExportSnapshot = Type.Object({
  id: ExportId,
  seq: Seq,
  courseId: CourseId,
  format: ExportFormat,
  name: Type.String({ description: 'The name of the file.' }),
  status: ExportStatus,
  progress: Type.Number({
    minimum: 0,
    maximum: 1,
    description: 'How much of the course is in the file, while it is `exporting`.',
  }),
  errorCode: Type.Optional(
    Type.String({ description: 'Why it failed. Stable and machine-readable.' }),
  ),
  bytes: Type.Optional(
    Type.Integer({ minimum: 0, description: 'The size of the file, once it succeeded.' }),
  ),
  notices: Type.Optional(ExportNotices),
  createdAt: Type.Number({ description: 'Milliseconds since 1970.' }),
  expiresAt: Type.Optional(
    Type.Number({
      description:
        'Once it has ended: when it is removed, with its file, in milliseconds since 1970.',
    }),
  ),
});
export type ExportSnapshot = Static<typeof ExportSnapshot>;

export const ExportList = Type.Object({
  exports: Type.Array(ExportSnapshot, {
    description: 'The owner’s, newest first, until they expire.',
  }),
});
export type ExportList = Static<typeof ExportList>;
