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
  Type.Literal('video', { description: 'An MP4 video.' }),
  Type.Literal('video-project', {
    description: 'The project the video is rendered from, as a ZIP.',
  }),
  Type.Literal('subtitles-srt'),
  Type.Literal('subtitles-vtt'),
  Type.Literal('course-package', {
    description: 'The whole course with its media (`.maic.zip`), to import it again.',
  }),
  Type.Literal('pptx', { description: 'The slides, as an editable PowerPoint file.' }),
  Type.Literal('resource-pack', {
    description: 'A ZIP of the PowerPoint file and the interactive pages, each an HTML file.',
  }),
  Type.Literal('html', {
    description:
      'The course as one page that plays without a network. One that would be too large to open is a ZIP of the page and its media, and is named so.',
  }),
  Type.Literal('script-md', { description: 'The narration, as Markdown.' }),
  Type.Literal('script-docx', { description: 'The narration, as a Word document.' }),
]);
export type ExportFormat = Static<typeof ExportFormat>;

export const StartExportBody = Type.Object({
  format: ExportFormat,
  resolution: Type.Optional(
    Type.Union([Type.Literal('720p'), Type.Literal('1080p'), Type.Literal('4k')], {
      default: '1080p',
    }),
  ),
  fps: Type.Optional(
    Type.Union([Type.Literal(24), Type.Literal(30), Type.Literal(60)], { default: 30 }),
  ),
  quality: Type.Optional(
    Type.Union([Type.Literal('draft'), Type.Literal('standard'), Type.Literal('high')], {
      default: 'standard',
    }),
  ),
  burnInSubtitles: Type.Optional(Type.Boolean({ default: false })),
  language: Type.Optional(
    Type.String({
      minLength: 1,
      maxLength: 35,
      description:
        'The language of what the file says besides the course, such as `en-US`, which is also what one OpenMAIC lacks becomes.',
    }),
  ),
  classroomUrl: Type.Optional(
    Type.String({
      pattern: '^https?://',
      maxLength: 2000,
      description:
        'Where the course is on the web. A `pptx`, `resource-pack` or `html` links there for what only works online. Without it the installation’s own address is used, where it has one.',
    }),
  ),
  placeholders: Type.Optional(
    Type.Boolean({
      description:
        'Whether a `pptx` or `resource-pack` has a slide for each quiz, project and interactive page. True unless said otherwise.',
    }),
  ),
  narration: Type.Optional(
    Type.Boolean({
      description:
        'Whether an `html` has the narration and videos in it. False unless said otherwise.',
    }),
  ),
});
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
    skippedVideos: Type.Optional(Type.Integer({ minimum: 0 })),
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
  queuePosition: Type.Optional(
    Type.Integer({
      minimum: 0,
      description: 'Queued videos ahead of this one. Changes independently of seq.',
    }),
  ),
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
  videoAvailable: Type.Boolean({
    description:
      'Whether `video` and `video-project` can be made: a render service of this version answers.',
  }),
  exports: Type.Array(ExportSnapshot, {
    description: 'The owner’s, newest first, until they expire.',
  }),
});
export type ExportList = Static<typeof ExportList>;
