/** `export`: a course as a file. The runtime makes the file; this waits for it and saves it. */
import { open, rm, stat } from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';

import type { ExportNotices, ExportSnapshot } from '../runtime/contract/generated/sdk';

import { send, usage, type Command, type Context, type Values } from './command';
import { CliError, EXIT } from './errors';
import { counted, plain } from './output';
import { exportProblem } from './refusals';

const FORMATS = ['course-package'] as const;

const POLL_INTERVAL_MS = 1000;
/** A connection that breaks in the middle of the file starts it again. */
const DOWNLOAD_ATTEMPTS = 3;

function formatOf({ format }: Values) {
  if (format === undefined) return FORMATS[0];
  const known = FORMATS.find((name) => name === format);
  if (!known) throw usage(`--format is one of ${FORMATS.join(', ')}`);
  return known;
}

const fileProblem = (error: unknown) => new CliError(EXIT.usage, plain((error as Error).message));

/** Refuses a file that is there before the runtime makes one. */
async function checkFree(file: string): Promise<void> {
  const found = await stat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw fileProblem(error);
  });
  if (found) throw usage(`There is already a file with this name: ${plain(file)}`);
}

async function finished({ connection, signal }: Context, id: string): Promise<ExportSnapshot> {
  for (;;) {
    const job = await connection.request((client, options) =>
      client.getExportSnapshot({ id }, options),
    );
    if (job.status === 'succeeded') return job;
    if (job.status === 'failed' || job.status === 'cancelled') {
      const problem =
        job.status === 'failed' ? exportProblem(job.errorCode) : 'The export was cancelled';
      throw new CliError(EXIT.unfinished, problem);
    }
    await sleep(POLL_INTERVAL_MS, undefined, { signal });
  }
}

/** Saves the file of an export, a piece at a time: it may be larger than the memory. */
async function save({ connection, signal }: Context, { id, bytes }: ExportSnapshot, file: string) {
  // Never over a file that is there.
  const target = await open(file, 'wx').catch((error: unknown) => {
    throw fileProblem(error);
  });
  let saved = false;
  try {
    for (let attempt = 1; !saved; attempt += 1) {
      const response = await connection.request((client, options) =>
        client.getExportContent({ id }, options),
      );
      let position = 0;
      try {
        for await (const piece of response.body as unknown as AsyncIterable<Uint8Array>) {
          // One write may take only a part of the piece, as on a disk that is nearly full.
          for (let rest = piece; rest.byteLength > 0; ) {
            const { bytesWritten } = await target
              .write(rest, 0, rest.byteLength, position)
              .catch((error: unknown) => {
                throw fileProblem(error);
              });
            rest = rest.subarray(bytesWritten);
            position += bytesWritten;
          }
        }
        saved = position === bytes;
      } catch (error) {
        signal.throwIfAborted();
        if (error instanceof CliError) throw error;
      }
      if (!saved && attempt === DOWNLOAD_ATTEMPTS) {
        throw new CliError(
          EXIT.connection,
          'The connection broke while the file was being saved. Export the course again.',
        );
      }
    }
  } finally {
    await target.close();
    if (!saved) await rm(file, { force: true });
  }
}

function noticeText({ missingMedia, unavailableHosts }: ExportNotices): string[] {
  return [
    ...(missingMedia
      ? [`${counted(missingMedia, 'image, audio or video file')} could not be included.`]
      : []),
    ...(unavailableHosts.length
      ? [`Some interactive pages still need the network for: ${plain(unavailableHosts.join(', '))}`]
      : []),
  ];
}

export const EXPORT_COMMANDS: Record<string, Command> = {
  export: {
    resource: 'export',
    arguments: ['<course-id>'],
    options: { format: { type: 'string' }, output: { type: 'string', short: 'o' } },
    async run(context, [courseId = ''], values) {
      const { connection, out } = context;
      const body = { format: formatOf(values) };
      const output = values.output as string | undefined;
      if (output === '') throw usage('--output takes the name of a file');
      if (output) await checkFree(output);
      const receipt = await send(connection, { id: courseId, body }, (client, command, options) =>
        client.startExport(command, options),
      );
      out.notice('Exporting the course...');
      const job = await finished(context, receipt.resource.id);
      const file = output ?? job.name;
      await save(context, job, file);
      const { id, bytes, notices } = job;
      out.result({ id, file, bytes, notices }, `Saved the course as ${plain(file)}`);
      if (notices && !out.json) noticeText(notices).forEach((text) => out.notice(text));
      return EXIT.ok;
    },
  },
};
