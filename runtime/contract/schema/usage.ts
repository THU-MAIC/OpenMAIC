/** What the model services were used for, and what a generation can use. */
import { Type, type Static } from 'typebox';

export const UsageQuery = Type.Object({
  months: Type.Optional(
    Type.String({
      pattern: '^\\d{4}-\\d{2}(,\\d{4}-\\d{2}){0,119}$',
      description: 'Months as `YYYY-MM`, separated by commas. Left out: all of them.',
    }),
  ),
});

export const UsageBucket = Type.Object({
  key: Type.String(),
  kind: Type.Union([
    Type.Literal('llm'),
    Type.Literal('image'),
    Type.Literal('video'),
    Type.Literal('tts'),
    Type.Literal('asr'),
  ]),
  unit: Type.Union([
    Type.Literal('token'),
    Type.Literal('image'),
    Type.Literal('second'),
    Type.Literal('character'),
  ]),
  requests: Type.Number(),
  inputTokens: Type.Number(),
  outputTokens: Type.Number(),
  cacheReadTokens: Type.Number(),
  cacheCreationTokens: Type.Number(),
  totalTokens: Type.Number(),
  quantity: Type.Number({ description: 'Images, seconds or characters; 0 for tokens.' }),
});
export type UsageBucket = Static<typeof UsageBucket>;

export const Usage = Type.Object({
  totals: Type.Object({ requests: Type.Number(), llmTokens: Type.Number() }),
  byModel: Type.Array(UsageBucket),
  byDay: Type.Array(UsageBucket),
  byKind: Type.Array(UsageBucket),
});
export type Usage = Static<typeof Usage>;

export const GenerationOptions = Type.Object({
  capabilities: Type.Object({
    webSearch: Type.Boolean(),
    imageGeneration: Type.Boolean(),
    videoGeneration: Type.Boolean(),
    tts: Type.Boolean(),
  }),
  materials: Type.Object({
    formats: Type.Array(Type.Record(Type.String(), Type.Unknown()), {
      description: 'The file formats that can be read, with `mime` and `extensions`.',
    }),
    maxCount: Type.Integer({ minimum: 0 }),
    maxTotalBytes: Type.Integer({ minimum: 0 }),
    maxDocumentBytes: Type.Integer({ minimum: 0 }),
    maxMediaBytes: Type.Integer({ minimum: 0 }),
  }),
});
export type GenerationOptions = Static<typeof GenerationOptions>;
