/**
 * The `generations` resource: a server-side course generation job.
 *
 * These shapes are the existing generation runs of
 * `lib/server/generation/run/types.ts` and `app/api/generation-runs/**`, as
 * the contract exposes them. Field names and values are kept as they are
 * (the event's `runId` is `generationId` here), so a handler maps a stored run
 * to a snapshot without translating it.
 *
 * Nested domain structures that other modules own (scene outlines, agent
 * rosters) type the fields clients read and accept the rest as they are. They
 * get full schemas when their owners move to TypeBox.
 */
import { Type, type Static } from 'typebox';

import { CaughtUpFrame, ResyncFrame, Seq } from './common';

/** A generation id, as the receipt of `POST /v1/generations` names it. */
export const GenerationId = Type.String({ pattern: '^run-[A-Za-z0-9_-]{16}$' });

/**
 * `preparing` (material analysis, research) → `outlining` →
 * `awaiting_outline_confirmation` → `generating` → `completed`. A failed step
 * leaves the job `paused` at that step; cancelling it, or deleting its course,
 * ends it (`ended`).
 */
export const GenerationState = Type.Union([
  Type.Literal('preparing'),
  Type.Literal('outlining'),
  Type.Literal('awaiting_outline_confirmation'),
  Type.Literal('generating'),
  Type.Literal('paused'),
  Type.Literal('completed'),
  Type.Literal('ended'),
]);
export type GenerationState = Static<typeof GenerationState>;

const AgentId = Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,128}$' });

export const GenerationAgents = Type.Union(
  [
    Type.Object({
      mode: Type.Literal('auto'),
      presetAgentIds: Type.Optional(
        Type.Array(AgentId, {
          maxItems: 20,
          description: 'Who teaches when generating course-specific agents fails.',
        }),
      ),
    }),
    Type.Object({
      mode: Type.Literal('preset'),
      agentIds: Type.Array(AgentId, { maxItems: 20 }),
    }),
  ],
  {
    description:
      '`auto` generates course-specific agents; `preset` teaches with these agents (built-in or the owner’s custom ones).',
  },
);
export type GenerationAgents = Static<typeof GenerationAgents>;

export const OutlineReview = Type.Union(
  [Type.Literal('wait'), Type.Literal('countdown'), Type.Literal('auto')],
  {
    description:
      '`wait` holds the job for confirm-outline; `countdown` confirms the outline itself after a short pause unless hold-outline turns it into `wait`; `auto` confirms it at once.',
  },
);
export type OutlineReview = Static<typeof OutlineReview>;

const LearnerProfile = Type.Object({
  nickname: Type.Optional(Type.String({ maxLength: 2000 })),
  bio: Type.Optional(Type.String({ maxLength: 2000 })),
});

const NarrationVoice = Type.Object({
  providerId: Type.String({ pattern: '^[A-Za-z0-9_.:-]{1,64}$' }),
  voiceId: Type.String({ minLength: 1, maxLength: 256 }),
  speed: Type.Optional(Type.Number({ exclusiveMinimum: 0, maximum: 4 })),
});

/**
 * The body of `POST /v1/generations`. No keys and no models: every model
 * resolves through the owner's model settings.
 */
export const StartGenerationBody = Type.Object({
  requirement: Type.String({ minLength: 1, maxLength: 20000 }),
  materialIds: Type.Optional(
    Type.Array(Type.String(), {
      description: 'Uploads in the owner’s material library, in order.',
    }),
  ),
  interactive: Type.Optional(Type.Boolean()),
  taskEngine: Type.Optional(Type.Boolean()),
  agents: Type.Optional(GenerationAgents),
  learnerProfile: Type.Optional(LearnerProfile),
  outlineReview: Type.Optional(OutlineReview),
  voice: Type.Optional(NarrationVoice),
});
export type StartGenerationBody = Static<typeof StartGenerationBody>;

const MediaElementId = Type.String({ minLength: 1, maxLength: 128 });

/** The body of `POST /v1/generations/media`. */
export const StartMediaGenerationBody = Type.Object({
  courseId: Type.String({ minLength: 1 }),
  elementIds: Type.Array(MediaElementId, {
    minItems: 1,
    maxItems: 100,
    description:
      'The images and videos to generate, by the `elementId` the course’s outline asks for them with.',
  }),
});
export type StartMediaGenerationBody = Static<typeof StartMediaGenerationBody>;

/** The input as the job stored it, with its defaults applied. */
export const GenerationInput = Type.Object({
  requirement: Type.String(),
  materialIds: Type.Array(Type.String()),
  interactive: Type.Boolean(),
  taskEngine: Type.Boolean(),
  agents: GenerationAgents,
  learnerProfile: Type.Optional(LearnerProfile),
  outlineReview: OutlineReview,
  voice: Type.Optional(NarrationVoice),
  releaseMaterials: Type.Optional(
    Type.Boolean({ description: 'Accepted from older clients; has no effect.' }),
  ),
  media: Type.Optional(
    Type.Object(
      { courseId: Type.String(), elementIds: Type.Array(Type.String()) },
      {
        description:
          'Set for a media-only generation (`POST /v1/generations/media`); the other fields then say nothing.',
      },
    ),
  ),
});
export type GenerationInput = Static<typeof GenerationInput>;

export const SceneOutline = Type.Object(
  {
    id: Type.String(),
    type: Type.Union([
      Type.Literal('slide'),
      Type.Literal('quiz'),
      Type.Literal('interactive'),
      Type.Literal('pbl'),
    ]),
    title: Type.String(),
    description: Type.String(),
    keyPoints: Type.Array(Type.String()),
    order: Type.Integer(),
  },
  {
    additionalProperties: true,
    description:
      'One planned scene. Other fields (design, quiz, interactive and PBL settings, media requests) are kept as the outline step wrote them.',
  },
);
export type SceneOutline = Static<typeof SceneOutline>;

export const GenerationOutline = Type.Object({
  outlines: Type.Array(SceneOutline),
  languageDirective: Type.String(),
  courseTitle: Type.Optional(Type.String()),
  taskEngineMode: Type.Boolean({
    description: 'The task-engine mode the outline was generated in.',
  }),
  revision: Type.Integer({
    minimum: 1,
    description: 'Changes with every edit; confirm-outline names the revision the caller saw.',
  }),
});
export type GenerationOutline = Static<typeof GenerationOutline>;

const AgentInfo = Type.Object(
  {
    id: Type.String(),
    name: Type.String(),
    role: Type.String(),
    persona: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);

const AgentProfile = Type.Object(
  { id: Type.String(), name: Type.String(), role: Type.String() },
  { additionalProperties: true },
);

export const GenerationAgentsResult = Type.Object({
  agents: Type.Array(AgentInfo),
  agentIds: Type.Array(Type.String()),
  generatedAgentConfigs: Type.Optional(Type.Array(AgentProfile)),
  customAgents: Type.Optional(Type.Array(AgentProfile)),
});
export type GenerationAgentsResult = Static<typeof GenerationAgentsResult>;

const ExecutableState = Type.Union([
  Type.Literal('preparing'),
  Type.Literal('outlining'),
  Type.Literal('generating'),
]);

export const GenerationFailure = Type.Object({
  step: Type.Union([Type.String(), Type.Null()]),
  message: Type.String(),
  errorCode: Type.Optional(
    Type.String({
      description:
        'RATE_LIMITED, UPSTREAM_ERROR, GENERATION_FAILED, MISSING_API_KEY, INTERNAL_ERROR, ...',
    }),
  ),
  statusCode: Type.Optional(Type.Integer({ description: "The provider's HTTP status." })),
  messageKey: Type.Optional(Type.String({ description: 'Translation key of a recovery message.' })),
  failureSeq: Type.Optional(Seq),
  resumeState: Type.Optional(ExecutableState),
});
export type GenerationFailure = Static<typeof GenerationFailure>;

export const GenerationMediaState = Type.Object({
  mediaType: Type.Union([Type.Literal('image'), Type.Literal('video')]),
  status: Type.Union([
    Type.Literal('pending'),
    Type.Literal('generating'),
    Type.Literal('done'),
    Type.Literal('disabled'),
    Type.Literal('failed'),
  ]),
  assetId: Type.Optional(Type.String()),
  posterAssetId: Type.Optional(Type.String()),
  message: Type.Optional(Type.String()),
  errorCode: Type.Optional(Type.String()),
  retryable: Type.Optional(Type.Boolean()),
  failureSeq: Type.Optional(Seq),
});
export type GenerationMediaState = Static<typeof GenerationMediaState>;

/** `GET /v1/generations/{id}/snapshot`. */
export const GenerationSnapshot = Type.Object({
  id: GenerationId,
  state: GenerationState,
  step: Type.Union([Type.String(), Type.Null()], {
    description: 'The step running now, the step a paused job stopped at, or null.',
  }),
  seq: Seq,
  input: GenerationInput,
  outline: Type.Union([GenerationOutline, Type.Null()]),
  agents: Type.Union([GenerationAgentsResult, Type.Null()]),
  stageId: Type.Union([Type.String(), Type.Null()], {
    description: 'The course, once its document exists.',
  }),
  progress: Type.Object({
    scenesTotal: Type.Integer({ minimum: 0 }),
    scenesCompleted: Type.Integer({ minimum: 0 }),
  }),
  error: Type.Union([GenerationFailure, Type.Null()]),
  media: Type.Record(Type.String(), GenerationMediaState, {
    description: 'Every generated image and video the job reached, by element id.',
  }),
  mediaSummary: Type.Optional(
    Type.Object(
      { total: Type.Integer({ minimum: 0 }), failed: Type.Integer({ minimum: 0 }) },
      { description: 'How many images and videos it had, once `media` no longer lists them.' },
    ),
  ),
  narrationUnvoiced: Type.Optional(
    Type.Integer({ minimum: 1, description: 'How many speeches have no audio.' }),
  ),
  materialKinds: Type.Optional(
    Type.Array(Type.Union([Type.Literal('document'), Type.Literal('media')])),
  ),
  materialTruncated: Type.Optional(
    Type.Object({
      textChars: Type.Optional(Type.Integer({ minimum: 0 })),
      images: Type.Optional(
        Type.Object({ total: Type.Integer({ minimum: 0 }), max: Type.Integer({ minimum: 0 }) }),
      ),
    }),
  ),
  outlineAutoConfirmAt: Type.Optional(
    Type.String({
      format: 'date-time',
      description: 'A countdown job waiting for its outline: when it confirms it itself.',
    }),
  ),
  createdAt: Type.String({ format: 'date-time' }),
  updatedAt: Type.String({ format: 'date-time' }),
});
export type GenerationSnapshot = Static<typeof GenerationSnapshot>;

/** One entry of `GET /v1/generations`: the snapshot without its media and material details. */
export const GenerationListItem = Type.Omit(GenerationSnapshot, [
  'media',
  'materialKinds',
  'materialTruncated',
]);
export type GenerationListItem = Static<typeof GenerationListItem>;

export const ListGenerationsQuery = Type.Object({
  courseId: Type.Optional(
    Type.String({
      minLength: 1,
      description:
        'Instead of the active generations: the media-only generations of this course with an image or video that is not in the course yet.',
    }),
  ),
});

/** `GET /v1/generations`. */
export const GenerationList = Type.Object({
  generations: Type.Array(GenerationListItem, {
    description: 'Oldest first. The media and material details are in the snapshot.',
  }),
  limits: Type.Object(
    {
      maxActive: Type.Integer({ description: 'In progress at once.' }),
      maxWaiting: Type.Integer({ description: 'Waiting for their outline at once.' }),
    },
    { description: 'How many generations the owner may have; one more answers 429.' },
  ),
});
export type GenerationList = Static<typeof GenerationList>;

/** `POST /v1/generations/{id}/confirm-outline`. */
export const ConfirmOutlineBody = Type.Object({
  outlineRevision: Type.Integer({
    minimum: 1,
    description:
      'The revision the caller saw; if the outline moved on, the command answers 409 RUN_STATE_CONFLICT.',
  }),
  outlines: Type.Optional(
    Type.Array(SceneOutline, {
      description: 'An edited outline replacing the current one. Scene order follows the list.',
    }),
  ),
});
export type ConfirmOutlineBody = Static<typeof ConfirmOutlineBody>;

/** `POST /v1/generations/{id}/retry`. */
export const RetryGenerationBody = Type.Object({
  media: Type.Optional(
    Type.Object(
      { elementId: MediaElementId },
      { description: 'Retry this failed image or video only; nothing else runs again.' },
    ),
  ),
});
export type RetryGenerationBody = Static<typeof RetryGenerationBody>;

/** A body-less command: hold-outline, cancel. */
export const EmptyCommandBody = Type.Object({});
export type EmptyCommandBody = Static<typeof EmptyCommandBody>;

export const GenerationEventType = Type.Union([
  Type.Literal('state', { description: '`{ state, step }`' }),
  Type.Literal('step_started', { description: '`{ step }`' }),
  Type.Literal('step_retry', { description: '`{ step, attempt, maxAttempts, reason }`' }),
  Type.Literal('step_completed', { description: '`{ step }`' }),
  Type.Literal('step_failed', { description: '`{ step, message }`; the job pauses.' }),
  Type.Literal('material_kinds', { description: '`{ kinds }`' }),
  Type.Literal('material_truncated', { description: '`{ textChars?, images?: { total, max } }`' }),
  Type.Literal('research_sources', { description: '`{ sources }`' }),
  Type.Literal('outline_reset', { description: 'Discard the outline items so far.' }),
  Type.Literal('outline_language_directive', { description: '`{ data }`' }),
  Type.Literal('outline_course_title', { description: '`{ data }`' }),
  Type.Literal('outline_item', { description: '`{ index, outline }`' }),
  Type.Literal('outline_ready', { description: '`{ revision, outline }`' }),
  Type.Literal('outline_confirmed', { description: '`{ revision, edited, automatic? }`' }),
  Type.Literal('outline_review', { description: '`{ outlineReview, autoConfirmAt }`' }),
  Type.Literal('agents', { description: '`{ agents }`' }),
  Type.Literal('course_created', { description: '`{ stageId }`' }),
  Type.Literal('scene_ready', { description: '`{ index, sceneId, order }`' }),
  Type.Literal('completed', { description: '`{ stageId }`' }),
  Type.Literal('ended', { description: '`{ stageId }`' }),
  Type.Literal('media', { description: '`{ elementId, mediaType, status, ... }`' }),
]);
export type GenerationEventType = Static<typeof GenerationEventType>;

/** One entry of a generation's ordered event log. The SSE frame's `id` is its `seq`. */
export const GenerationEvent = Type.Object({
  generationId: GenerationId,
  seq: Seq,
  ts: Type.Integer({ description: 'Commit time, in milliseconds since the epoch.' }),
  type: GenerationEventType,
  data: Type.Record(Type.String(), Type.Unknown(), {
    description: 'As documented for each `type`.',
  }),
  phase: Type.Union([Type.Literal('backlog'), Type.Literal('live')], {
    description: '`backlog` before the caught_up frame, `live` after it.',
  }),
});
export type GenerationEvent = Static<typeof GenerationEvent>;

/** What `GET /v1/generations/{id}/events` sends, one per SSE frame. */
export const GenerationStreamFrame = Type.Union([GenerationEvent, CaughtUpFrame, ResyncFrame]);
export type GenerationStreamFrame = Static<typeof GenerationStreamFrame>;
