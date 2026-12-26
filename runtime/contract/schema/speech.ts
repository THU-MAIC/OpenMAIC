/**
 * Speech: text to audio, audio to text, and the voices of the speech service.
 * Each is one call to the service that nothing is kept of.
 */
import { Type, type Static } from 'typebox';

import { ConfiguredVoice, ProviderId } from './model-settings';

/** What the largest recording takes in base64, and room for the other fields. */
export const AUDIO_BODY_BYTES = 36 * 1024 * 1024;
/** A recording of 25 MiB, the most the speech services take. */
const AUDIO_BASE64_CHARS = 4 * Math.ceil((25 * 1024 * 1024) / 3);

const Preview = Type.Object(
  { provider: ProviderId, model: Type.Optional(Type.String({ minLength: 1 })) },
  {
    additionalProperties: false,
    description:
      'Another configured provider than the one the model settings chose, to try it out.',
  },
);

const Base64Audio = Type.String({ minLength: 1, maxLength: AUDIO_BASE64_CHARS });

const Metadata = Type.Record(Type.String(), Type.String({ maxLength: 256 }), {
  maxProperties: 16,
  propertyNames: Type.String({ maxLength: 64 }),
  description:
    'What a host adds to relate the call to its own records. OpenMAIC does not read it. At most 16 entries, names up to 64 characters, values up to 256.',
});

export const SynthesizeSpeechBody = Type.Object(
  {
    text: Type.String({ minLength: 1, maxLength: 100_000 }),
    voice: Type.Optional(Type.String({ minLength: 1, maxLength: 256, pattern: '\\S' })),
    speed: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 4 })),
    providerOptions: Type.Optional(
      Type.Record(Type.String(), Type.Unknown(), {
        description: 'Settings of the speech service, as its own module defines them.',
      }),
    ),
    preview: Type.Optional(Preview),
    resumable: Type.Optional(
      Type.Boolean({
        description:
          'true: a connection that times out is tried again, and the call ends when the caller goes away.',
      }),
    ),
    metadata: Type.Optional(Metadata),
  },
  { additionalProperties: false },
);
export type SynthesizeSpeechBody = Static<typeof SynthesizeSpeechBody>;

export const SynthesizedSpeech = Type.Object({
  audio: Type.String({ description: 'Base64.' }),
  format: Type.String({ description: 'For example `mp3` or `wav`.' }),
});
export type SynthesizedSpeech = Static<typeof SynthesizedSpeech>;

export const TranscribeBody = Type.Object(
  {
    audio: Type.String({ ...Base64Audio, description: 'Base64.' }),
    mimeType: Type.String({ minLength: 1, maxLength: 128 }),
    fileName: Type.Optional(Type.String({ maxLength: 255 })),
    language: Type.Optional(
      Type.String({ maxLength: 35, description: 'Left out: the service tells it by itself.' }),
    ),
    preview: Type.Optional(Preview),
    metadata: Type.Optional(Metadata),
  },
  { additionalProperties: false },
);
export type TranscribeBody = Static<typeof TranscribeBody>;

export const Transcription = Type.Object({ text: Type.String() });
export type Transcription = Static<typeof Transcription>;

/**
 * Which speech service the caller means. A voice belongs to one account, so
 * the call is refused (409 CONFLICT) when the settings moved to another one.
 */
const expectedService = {
  provider: Type.String({ minLength: 1, maxLength: 128 }),
  service: Type.Optional(Type.String({ description: 'The account, as the caller last saw it.' })),
  expectedSeq: Type.Optional(
    Type.Integer({ minimum: 0, description: 'The `seq` of the model settings it goes by.' }),
  ),
};

export const ListVoicesQuery = Type.Object(expectedService);

export const VoiceList = Type.Object({
  voices: Type.Array(
    Type.Object({
      ...ConfiguredVoice.properties,
      kind: Type.Union([Type.Literal('system'), Type.Literal('clone'), Type.Literal('designed')]),
      canDelete: Type.Optional(Type.Boolean()),
    }),
  ),
  canDelete: Type.Boolean({ description: 'Whether the owner’s own account can delete voices.' }),
});
export type VoiceList = Static<typeof VoiceList>;

export const RegisterVoiceBody = Type.Object(
  {
    ...expectedService,
    provider: Type.Optional(expectedService.provider),
    voiceId: Type.String({ minLength: 1, maxLength: 256 }),
    design: Type.Optional(
      Type.Unknown({ description: 'What the voice should sound like, to make it from words.' }),
    ),
    language: Type.Optional(Type.String({ maxLength: 35 })),
    referenceAudio: Type.Optional(
      Type.String({ ...Base64Audio, description: 'A recording to clone, in base64.' }),
    ),
    mimeType: Type.Optional(Type.String({ maxLength: 128 })),
    referenceText: Type.Optional(
      Type.String({ maxLength: 10_000, description: 'What the recording says.' }),
    ),
  },
  { additionalProperties: false },
);
export type RegisterVoiceBody = Static<typeof RegisterVoiceBody>;

export const RegisteredVoice = Type.Object({
  voiceId: Type.String(),
  registered: Type.Boolean(),
  requiresVerification: Type.Optional(
    Type.Literal(true, { description: 'The service wants the person to confirm the voice first.' }),
  ),
  referenceAudio: Type.Optional(
    Type.String({ description: 'Base64: the recording a voice made from words was made with.' }),
  ),
  mimeType: Type.Optional(Type.String()),
});
export type RegisteredVoice = Static<typeof RegisteredVoice>;

export const DeleteVoiceBody = Type.Object(
  {
    ...expectedService,
    kind: Type.Union([Type.Literal('clone'), Type.Literal('designed')]),
  },
  { additionalProperties: false },
);
export type DeleteVoiceBody = Static<typeof DeleteVoiceBody>;

export const DeletedVoice = Type.Object({ voiceId: Type.String() });
export type DeletedVoice = Static<typeof DeletedVoice>;
