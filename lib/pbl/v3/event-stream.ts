import { SandboxRequestError } from '@/components/sandbox/client';
import { studyClient } from '@/lib/pbl/study-client';
import type { PblStudyFrame } from '@/runtime/contract/generated/sdk';
import type { LearningView } from './types';
import type { LearningWorkbench } from './workbench';

export interface LearningSnapshot {
  view: LearningView;
  workbench: LearningWorkbench | null;
}

/** Subscription recovery only; this never limits or cancels Agent execution. */
export const LEARNING_STREAM_IDLE_MS = 90_000;

/** Watch both complete frames and progress transferring a large replacement. */
export async function readLearningStream(
  studyId: string,
  signal: AbortSignal,
  receive: (snapshot: LearningSnapshot) => void,
): Promise<void> {
  if (signal.aborted) return;
  const connection = new AbortController();
  const cancel = () => connection.abort(signal.reason);
  signal.addEventListener('abort', cancel, { once: true });
  let timer: ReturnType<typeof setTimeout>;
  const confirm = () => {
    clearTimeout(timer);
    timer = setTimeout(
      () => connection.abort(new LearningStreamError(408)),
      LEARNING_STREAM_IDLE_MS,
    );
  };
  let rejectAborted!: () => void;
  const aborted = new Promise<never>((_resolve, reject) => {
    rejectAborted = () => reject(connection.signal.reason);
    connection.signal.addEventListener('abort', rejectAborted, { once: true });
  });
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const read = async () => {
    const response = await studyClient.streamPblStudyEvents(
      { id: studyId },
      { signal: connection.signal },
    );
    if (connection.signal.aborted) {
      void response.body?.cancel().catch(() => {});
      return;
    }
    if (!response.ok) throw new LearningStreamError(response.status);
    if (!response.headers.get('content-type')?.includes('text/event-stream') || !response.body)
      throw new Error('Invalid learning event stream.');
    reader = response.body.getReader();
    const decoder = new TextDecoder();
    let pending = '';
    let receivedSnapshot = false;
    for (;;) {
      const { value, done } = await reader.read();
      if (connection.signal.aborted || done) return;
      pending += decoder.decode(value, { stream: true });
      let boundary: number;
      while ((boundary = pending.indexOf('\n\n')) >= 0) {
        const frame = pending.slice(0, boundary);
        pending = pending.slice(boundary + 2);
        const data = frame
          .split('\n')
          .filter((line) => line.startsWith('data: '))
          .map((line) => line.slice(6))
          .join('\n');
        if (!data) continue;
        const event = JSON.parse(data) as PblStudyFrame;
        if (event.type === 'snapshot') {
          if (event.view.id !== studyId) throw new Error('Unexpected learning session.');
          if (connection.signal.aborted) return;
          confirm();
          receivedSnapshot = true;
          receive({
            view: event.view as LearningView,
            workbench: (event.workbench ?? null) as LearningWorkbench | null,
          });
        } else if (event.type === 'observed') {
          // Confirmation of an unchanged projection cannot replace the initial snapshot.
          if (receivedSnapshot) confirm();
        }
      }
      // A large snapshot can take longer than the idle window to transfer.
      // Count its incoming data, but never transport-only comments such as ': ping'.
      if (value?.byteLength && pending.includes('event: snapshot\n') && pending.includes('\ndata:'))
        confirm();
    }
  };
  confirm();
  try {
    // Also settles if a transport implementation ignores cancellation.
    await Promise.race([read(), aborted]);
  } catch (error) {
    if (error instanceof SandboxRequestError) throw new LearningStreamError(error.status);
    throw error;
  } finally {
    clearTimeout(timer!);
    signal.removeEventListener('abort', cancel);
    connection.signal.removeEventListener('abort', rejectAborted);
    connection.abort();
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
}

export class LearningStreamError extends Error {
  constructor(readonly status: number) {
    super('Learning event stream is unavailable.');
  }
}
