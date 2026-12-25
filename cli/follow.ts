/**
 * Follows one generation until it is over or needs a retry, across
 * disconnects and restarts of the runtime. Leaving never affects it.
 */
import type { GenerationSnapshot, GenerationStreamFrame } from '../runtime/contract/generated/sdk';

import type { RuntimeConnection } from './connection';
import { CliError, EXIT } from './errors';
import { eventText, nextStep, snapshotText, type Output } from './output';

/** Whether nothing more happens to it unless somebody asks. */
function isOver({ state, media }: GenerationSnapshot): boolean {
  if (state === 'paused' || state === 'ended') return true;
  // A completed course may still get an image or a video that is tried again.
  const working = Object.values(media).some(
    ({ status }) => status === 'pending' || status === 'generating',
  );
  return state === 'completed' && !working;
}

/** The live events after which a generation may be over, or wait for the user. */
const TURNING_POINTS: ReadonlySet<string> = new Set(['state', 'outline_review', 'media']);

export interface FollowContext {
  readonly connection: RuntimeConnection;
  readonly out: Output;
  readonly signal: AbortSignal;
}

/** Answers the exit code. */
export async function follow(
  { connection, out, signal }: FollowContext,
  id: string,
  afterSeq: number,
): Promise<number> {
  let seen = afterSeq;
  let live = false;
  /** Where the generation is over: what is left to print before leaving. */
  let over: GenerationSnapshot | undefined;
  let announcedRevision: number | undefined;
  const read = () =>
    connection.request((client, options) => client.getGenerationSnapshot({ id }, options));

  try {
    for await (const frame of connection.frames<GenerationStreamFrame>(
      (client, seq, options) => client.streamGenerationEvents({ id, afterSeq: seq }, options),
      afterSeq,
    )) {
      let settle = false;
      if (frame.type === 'caught_up') {
        live = true;
        settle = true;
      } else if (frame.type === 'resync') {
        const snapshot = await read();
        out.notice(
          `The events ${frame.from + 1} to ${frame.oldestSeq - 1} are no longer kept. The current state:`,
        );
        if (out.json) out.result(frame, '');
        out.result({ type: 'snapshot', snapshot }, snapshotText(snapshot));
        seen = frame.oldestSeq - 1;
      } else {
        out.result(frame, eventText(frame));
        seen = frame.seq;
        // An older state in the backlog says nothing about now.
        settle = live && TURNING_POINTS.has(frame.type);
      }
      if (settle) {
        const snapshot = await read();
        over = isOver(snapshot) ? snapshot : undefined;
        const { outline } = snapshot;
        const next = over ? null : nextStep(snapshot);
        if (next && outline?.revision !== announcedRevision) {
          announcedRevision = outline?.revision;
          out.notice(`${next}\nStill following; Ctrl-C stops following only.`);
        }
      }
      if (over && seen >= over.seq) return finish(out, over);
    }
  } catch (error) {
    const resume = `Go on from here with: openmaic runs follow ${id} --after ${seen}`;
    if (signal.aborted) {
      out.notice(`Stopped following; the generation goes on.\n${resume}`);
      return EXIT.interrupted;
    }
    if (error instanceof CliError && error.exitCode === EXIT.connection) {
      throw new CliError(error.exitCode, `${error.message}\n${resume}`);
    }
    throw error;
  }
  throw new Error('The frames of a generation do not end on their own');
}

function finish(out: Output, snapshot: GenerationSnapshot): number {
  if (out.json) out.result({ type: 'snapshot', snapshot }, '');
  if (snapshot.state === 'completed') {
    const failed = Object.values(snapshot.media).filter(({ status }) => status === 'failed').length;
    if (failed) {
      out.notice(
        `${failed} image(s) or video(s) could not be generated; see: openmaic runs show ${snapshot.id} --json`,
      );
    }
    return EXIT.ok;
  }
  out.notice(nextStep(snapshot) ?? 'The generation ended without finishing its course.');
  return EXIT.unfinished;
}
