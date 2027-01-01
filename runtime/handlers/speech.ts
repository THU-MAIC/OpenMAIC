/**
 * Speech, transcription and the voices of the speech service. Nothing is
 * stored, so none of these is a command: each is one call to the service, made
 * for the owner and ended with the request.
 */
import type { OperationId } from '@/runtime/contract';
import {
  json,
  refuse,
  type HandlerResult,
  type OperationAnswer,
  type OperationHandler,
  type RuntimeRequestContext,
} from '@/runtime/server/handler';
import {
  synthesizeSpeech as synthesize,
  transcribe as transcribeAudio,
} from '@/lib/server/audio/speech';
import { SpeechRefusal } from '@/lib/server/audio/speech-call';
import {
  deleteVoice as removeVoice,
  listVoices as readVoices,
  registerVoice as enrollVoice,
} from '@/lib/server/audio/voices';

import { commonRefusal } from './owner-command';
import { whileThePageWaits } from './service-calls';

/** A call to the speech service; an error that stands for no refusal is the transport's to answer. */
const call = <Id extends OperationId, Answer extends OperationAnswer<Id>>(
  headers: RuntimeRequestContext['headers'],
  work: () => Promise<Answer>,
): Promise<HandlerResult<Id>> =>
  whileThePageWaits<Id>(headers, async () => {
    try {
      return json<Id>(200, await work());
    } catch (error) {
      const refusal =
        error instanceof SpeechRefusal
          ? refuse(error.status, error.code, error.message)
          : commonRefusal(error);
      if (!refusal) throw error;
      return refusal;
    }
  });

export const synthesizeSpeech: OperationHandler<'synthesizeSpeech'> = (context) =>
  call(context.headers, () => synthesize(context.caller.principal, context.body, context.signal));

export const transcribe: OperationHandler<'transcribe'> = (context) =>
  call(context.headers, () =>
    transcribeAudio(context.caller.principal, context.body, context.signal),
  );

export const listVoices: OperationHandler<'listVoices'> = (context) =>
  call(context.headers, () => readVoices(context.caller.principal, context.query, context.signal));

export const registerVoice: OperationHandler<'registerVoice'> = (context) =>
  call(context.headers, () => enrollVoice(context.caller.principal, context.body, context.signal));

export const deleteVoice: OperationHandler<'deleteVoice'> = ({
  caller,
  params,
  body,
  signal,
  headers,
}) => call(headers, () => removeVoice(caller.principal, params.id!, body, signal));
