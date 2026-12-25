/**
 * `VideoTimeline` IR — the system contract for classroom-video export.
 *
 * Issue #864 (first architecture slice of #854) makes this IR, not the
 * Hyperframes composition, the contract: the compiler turns classroom data into
 * a `VideoTimeline` with **pure** passes (no FFmpeg / Chrome / DOM), and a thin
 * downstream emitter renders it. Keeping the IR the contract buys testability,
 * subtitle derivation, and human-diffable review, and lets the emitter absorb
 * Hyperframes' pre-1.0 API churn without touching the compiler.
 *
 * Two deliberate modeling choices carried from the issue:
 *
 * - **Effects reference an animation descriptor id** (`spotlight.v1`) rather than
 *   inlining animation params — *what/where happened* lives here in the IR;
 *   *what it looks like* lives in the shared spec (`lib/choreography` descriptors,
 *   #863). The exporter resolves the id against `DESCRIPTORS` at render time.
 * - **Diagnostics are first-class** — estimated durations, skipped media,
 *   unresolved elements and unsupported scenes are all recorded, so the manifest
 *   doubles as an export report and nothing is ever silently dropped.
 *
 * The schema is authored with TypeBox and the TS types are inferred from it (single
 * source), mirroring the descriptor model in `lib/choreography/descriptors`. A
 * consumer (or the `emit` pass' own self-check) can validate any emitted JSON
 * against {@link VideoTimelineSchema}.
 *
 * Pure: depends only on `@openmaic/dsl` (the `SceneType` set) and TypeBox.
 */
import { Type, type Static } from 'typebox';
import { SCENE_TYPES } from '@openmaic/dsl';

import { integer, record } from '../utils/typebox';

/** Manifest `schema` tag — stable across versions; the shape is versioned by {@link VIDEO_TIMELINE_VERSION}. */
export const VIDEO_TIMELINE_SCHEMA = 'openmaic.videoTimeline';

/** IR/manifest version. Bump on any breaking shape change. */
export const VIDEO_TIMELINE_VERSION = 4;

/** Compiler identity stamped into the manifest for provenance. */
export const VIDEO_TIMELINE_COMPILER = 'openmaic-video-timeline';

// ---------------------------------------------------------------------------
// Leaf value schemas
// ---------------------------------------------------------------------------

/**
 * Percentage geometry (0–100 space), the coordinate system the animation
 * descriptors and the runtime spotlight/laser overlays use. Mirrors the
 * `PercentageGeometry` shape produced by the pure geometry helper.
 */
export const PercentageGeometrySchema = Type.Object({
  x: Type.Number(),
  y: Type.Number(),
  w: Type.Number(),
  h: Type.Number(),
  centerX: Type.Number(),
  centerY: Type.Number(),
});

/** Severity of a compile {@link Diagnostic}. */
export const DiagnosticSeveritySchema = Type.Enum(['info', 'warn', 'error']);

/**
 * Stable diagnostic codes. Every non-fatal degradation the compiler makes gets
 * one, so the manifest is an auditable export report:
 * - `estimated-duration` — a speech dwell was estimated (no stored audio duration).
 * - `missing-audio` — a speech has text but no resolvable audio asset.
 * - `unresolved-element` — an effect's `elementId` had no geometry (degraded).
 * - `skipped-media` — a referenced media/audio asset is absent from the source.
 * - `unsupported-scene` — a remaining runtime-only scene family is not rendered,
 *   represented by markers instead.
 * - `cover-card` — a Quiz/PBL scene is rendered as a deterministic static cover.
 * - `quiz-layout-unavailable` — a Quiz question list could not be measured and
 *   safely remained on the cover-only path.
 * - `unknown-action` — an action with an unrecognized `type` was dropped.
 * - `invalid-action` — an action missing a required field was dropped.
 * - `interactive-static-html` — an interactive scene uses packaged HTML driven by the export clock.
 * - `missing-interactive-html` — an interactive scene has no embedded HTML.
 * - `interactive-html-packaging` — HTML preparation failed or exceeded its bound.
 * - `unresolved-interactive-resource` — an external/relative resource remained.
 */
export const DiagnosticCodeSchema = Type.Enum([
  'estimated-duration',
  'missing-audio',
  'unresolved-element',
  'skipped-media',
  'unsupported-scene',
  'cover-card',
  'quiz-layout-unavailable',
  'unknown-action',
  'invalid-action',
  'interactive-static-html',
  'missing-interactive-html',
  'interactive-html-packaging',
  'unresolved-interactive-resource',
]);

/** A recorded compile-time degradation or note. Never thrown away — first-class in the IR. */
export const DiagnosticSchema = Type.Object({
  severity: DiagnosticSeveritySchema,
  code: DiagnosticCodeSchema,
  sceneId: Type.Optional(Type.String()),
  actionId: Type.Optional(Type.String()),
  message: Type.String(),
});

// ---------------------------------------------------------------------------
// Segment schemas (per-scene buckets)
// ---------------------------------------------------------------------------

/** Where a segment's audio duration came from. */
export const DurationSourceSchema = Type.Enum(['stored', 'estimated']);

/** The scene's visual base layer. */
export const BaseSegmentSchema = Type.Union([
  Type.Object({
    kind: Type.Literal('slide-snapshot'),
    /** Asset-plan path for the base frame image, when one is planned. */
    assetRef: Type.Optional(Type.String()),
  }),
  Type.Object({ kind: Type.Literal('visual-segments') }),
  Type.Object({
    kind: Type.Literal('placeholder'),
    /** Why a placeholder was used (unsupported scene family or failed HTML capture). */
    reason: Type.Optional(Type.String()),
  }),
  Type.Object({
    kind: Type.Literal('interactive-html'),
    /** Stable prepared-content identity; the asset pass maps it to assetRef. */
    assetId: Type.String(),
    /** Asset-plan path for the packaged HTML page. */
    assetRef: Type.Optional(Type.String()),
    /** SHA-256 of the exact packaged HTML bytes. */
    contentHash: Type.String(),
    /** Bounded load/readiness deadline used by the emitted parent bridge. */
    readyTimeoutMs: integer({ min: 1 }),
    /** Quiet period before the child page is frozen. */
    settleMs: integer({ min: 0 }),
  }),
]);

const TimedVisualSegmentSchema = Type.Object({
  startMs: Type.Number(),
  durationMs: Type.Number(),
});

/** Static Quiz title card. Questions/answers stay out of the cover IR by design. */
export const QuizCoverVisualSchema = Type.Object({
  ...TimedVisualSegmentSchema.properties,
  kind: Type.Literal('quiz-cover'),
  title: Type.String(),
  questionCount: Type.Number(),
  totalPoints: Type.Number(),
});

/** One learner-visible option on the exported static Quiz question list. */
export const QuizQuestionListOptionSchema = Type.Object({
  value: Type.String(),
  label: Type.String(),
});

/**
 * Safe, display-only Quiz projection. Correct answers, analysis, grading
 * prompts, points and learner runtime state are deliberately not representable.
 */
export const QuizQuestionListQuestionSchema = Type.Object({
  id: Type.String(),
  type: Type.Enum(['single', 'multiple', 'short_answer']),
  question: Type.String(),
  options: Type.Optional(Type.Array(QuizQuestionListOptionSchema)),
});

/** Measured and fully timed static Quiz question-list visual. */
export const QuizQuestionListVisualSchema = Type.Object({
  ...TimedVisualSegmentSchema.properties,
  kind: Type.Literal('quiz-question-list'),
  title: Type.String(),
  questions: Type.Array(QuizQuestionListQuestionSchema),
  contentHeightPx: Type.Number(),
  viewportHeightPx: Type.Number(),
  scrollDistancePx: Type.Number(),
  pixelsPerSecond: Type.Number(),
  transitionDurationMs: Type.Number(),
  topHoldDurationMs: Type.Number(),
  scrollDurationMs: Type.Number(),
  bottomHoldDurationMs: Type.Number(),
});

/** Static PBL Hero-style card built only from authored, learner-visible design fields. */
export const PblCoverVisualSchema = Type.Object({
  ...TimedVisualSegmentSchema.properties,
  kind: Type.Literal('pbl-cover'),
  title: Type.String(),
  description: Type.String(),
  gains: Type.Array(Type.String()),
  stageCount: Type.Number(),
  taskCount: Type.Number(),
  instructorName: Type.Optional(Type.String()),
  instructorDescription: Type.Optional(Type.String()),
  scenarioCharacterName: Type.Optional(Type.String()),
});

/**
 * Timed visual layers are a union told apart by `kind`, so later slices can add visual
 * states (for example #986's Quiz question list) without changing scene timing.
 */
export const VisualSegmentSchema = Type.Union([
  QuizCoverVisualSchema,
  QuizQuestionListVisualSchema,
  PblCoverVisualSchema,
]);

/** Narration (speech) segment — one authored `speech` action laid on the wall-clock. */
export const NarrationSegmentSchema = Type.Object({
  actionId: Type.Optional(Type.String()),
  actionIndex: Type.Number(),
  startMs: Type.Number(),
  durationMs: Type.Number(),
  text: Type.String(),
  audio: Type.Object({
    assetId: Type.Optional(Type.String()),
    /** Asset-plan path, present only when the clip is bundled. */
    assetRef: Type.Optional(Type.String()),
    durationMs: Type.Number(),
    source: DurationSourceSchema,
    present: Type.Boolean(),
  }),
});

/**
 * Effect segment (spotlight/laser). References a versioned animation descriptor
 * id — the animation *values* live in `lib/choreography/descriptors`, not here.
 * `geometry` is the resolved target geometry (null when the element could not be
 * located, in which case `degraded` is true and an `unresolved-element`
 * diagnostic was emitted).
 *
 * `params` carries the **effective** per-instance parameters: the descriptor's
 * defaults with the authored action overrides merged in (spotlight `dimOpacity`,
 * laser `color`). An IR-only emitter reads these directly — descriptor defaults
 * alone cannot recover an authored override.
 */
export const EffectSegmentSchema = Type.Object({
  actionId: Type.Optional(Type.String()),
  actionIndex: Type.Number(),
  type: Type.Enum(['spotlight', 'laser']),
  /** Versioned descriptor id, e.g. `spotlight.v1`, resolved against `DESCRIPTORS`. */
  descriptorId: Type.String(),
  startMs: Type.Number(),
  durationMs: Type.Number(),
  elementId: Type.String(),
  geometry: Type.Union([PercentageGeometrySchema, Type.Null()]),
  /** Effective params: descriptor defaults merged with authored overrides. */
  params: record(Type.Union([Type.Number(), Type.String()])),
  degraded: Type.Boolean(),
});

/**
 * Video-playback segment (`play_video`). Carries the target element's placement
 * (`geometry` in 0–100 space + `rotate` in degrees) so an IR-only emitter can
 * position the real clip without re-reading the scene DSL, and the resolved
 * media identity (`assetId` / `assetRef` / `present`) so a referenced-but-missing
 * clip is represented structurally, not only in a diagnostic.
 *
 * `durationSource`:
 * - `stored` — a real clip duration within the safety cap.
 * - `capped` — a resolved duration clamped to `MAX_VIDEO_WAIT_MS`, or an
 *   available clip whose duration was unknown (assumed the cap).
 * - `zero` — an unresolved duration under the explicit `'zero'` policy.
 * - `skipped` — the media is unavailable (no association or bytes missing); the
 *   segment occupies **0ms** so later actions are not shifted (skip + diagnostic),
 *   or a short beat when nothing else on the page would keep it on screen.
 */
export const VideoSegmentSchema = Type.Object({
  actionId: Type.Optional(Type.String()),
  actionIndex: Type.Number(),
  startMs: Type.Number(),
  durationMs: Type.Number(),
  elementId: Type.String(),
  geometry: Type.Union([PercentageGeometrySchema, Type.Null()]),
  /** Element rotation in degrees; 0 when unresolved. */
  rotate: Type.Number(),
  assetId: Type.Optional(Type.String()),
  assetRef: Type.Optional(Type.String()),
  present: Type.Boolean(),
  /** True when the target element's geometry could not be resolved. */
  degraded: Type.Boolean(),
  durationSource: Type.Enum(['stored', 'capped', 'zero', 'skipped']),
});

/** Any JSON value. */
const JsonSchema = Type.Cyclic(
  {
    Json: Type.Union([
      Type.String(),
      Type.Number(),
      Type.Boolean(),
      Type.Null(),
      Type.Array(Type.Ref('Json')),
      record(Type.Ref('Json')),
    ]),
  },
  'Json',
);

const widgetContent = { content: Type.Optional(Type.Union([Type.String(), Type.Null()])) };
const widgetTarget = { ...widgetContent, target: Type.String() };
export const WidgetMessageSchema = Type.Union([
  Type.Object({
    type: Type.Literal('SET_WIDGET_STATE'),
    state: record(JsonSchema),
    ...widgetContent,
  }),
  Type.Object({ type: Type.Literal('REVEAL_ELEMENT'), ...widgetTarget }),
  Type.Object({ type: Type.Literal('HIGHLIGHT_ELEMENT'), ...widgetTarget }),
  Type.Object({ type: Type.Literal('ANNOTATE_ELEMENT'), ...widgetTarget }),
]);

/** Other timed beats, including widget messages that can be replayed in the iframe. */
export const MarkerSchema = Type.Object({
  actionId: Type.Optional(Type.String()),
  actionIndex: Type.Number(),
  /** The action `type`, or a synthetic kind (`unsupported-scene` / `implicit-wb-open` / `empty-scene`). */
  kind: Type.String(),
  startMs: Type.Number(),
  durationMs: Type.Number(),
  note: Type.Optional(Type.String()),
  widgetMessage: Type.Optional(WidgetMessageSchema),
});

// ---------------------------------------------------------------------------
// Scene + top-level schemas
// ---------------------------------------------------------------------------

export const VideoTimelineSceneSchema = Type.Object({
  id: Type.String(),
  index: Type.Number(),
  title: Type.String(),
  type: Type.Enum(SCENE_TYPES),
  startMs: Type.Number(),
  durationMs: Type.Number(),
  /** False for scene families the compiler cannot render or that failed preparation. */
  supported: Type.Boolean(),
  base: BaseSegmentSchema,
  visuals: Type.Array(VisualSegmentSchema),
  narration: Type.Array(NarrationSegmentSchema),
  effects: Type.Array(EffectSegmentSchema),
  videos: Type.Array(VideoSegmentSchema),
  markers: Type.Array(MarkerSchema),
});

/** One subtitle cue — one per non-empty `speech` action. */
export const SubtitleCueSchema = Type.Object({
  index: Type.Number(),
  sceneId: Type.String(),
  actionId: Type.Optional(Type.String()),
  startMs: Type.Number(),
  endMs: Type.Number(),
  text: Type.String(),
});

/** The kind of asset a plan entry bundles. */
export const AssetKindSchema = Type.Enum(['audio', 'image', 'video', 'poster', 'frame', 'html']);

/**
 * A single planned asset in the export zip. The plan is layout + naming only —
 * the actual bytes are collected by the browser-side implementation in the next
 * phase (P1d). `dedupOf` points a later reference at the first entry that owns
 * the shared asset id.
 */
export const AssetPlanEntrySchema = Type.Object({
  assetId: Type.String(),
  kind: AssetKindSchema,
  /** Path within the export zip, e.g. `audio/001-intro/speech-001.mp3`. */
  path: Type.String(),
  /** Whether the source has the bytes; false → `skipped-media` diagnostic. */
  present: Type.Boolean(),
  /** Set on a duplicate reference: the `assetId` of the first entry that owns it. */
  dedupOf: Type.Optional(Type.String()),
});

export const AssetPlanSchema = Type.Object({
  entries: Type.Array(AssetPlanEntrySchema),
});

export const CanvasSchema = Type.Object({
  /** 0–100 percentage space (matches descriptors + geometry). */
  viewBox: Type.Object({ width: Type.Number(), height: Type.Number() }),
  /** Pixel base the runtime uses to compute percentages (1000 × 562.5, 16:9). */
  pixelBase: Type.Object({ width: Type.Number(), height: Type.Number() }),
  aspectRatio: Type.String(),
});

/** The determinism inputs the timeline was resolved under. */
export const TimelineConfigSchema = Type.Object({
  playbackSpeed: Type.Number(),
  /** Whether any narration had stored TTS audio (vs. all durations estimated). */
  ttsEnabled: Type.Boolean(),
  whiteboardInitiallyOpen: Type.Boolean(),
});

/** The full IR / manifest. */
export const VideoTimelineSchema = Type.Object({
  schema: Type.Literal(VIDEO_TIMELINE_SCHEMA),
  version: Type.Literal(VIDEO_TIMELINE_VERSION),
  compiler: Type.String(),
  stage: Type.Object({ id: Type.String(), name: Type.String() }),
  canvas: CanvasSchema,
  config: TimelineConfigSchema,
  totalDurationMs: Type.Number(),
  scenes: Type.Array(VideoTimelineSceneSchema),
  subtitles: Type.Array(SubtitleCueSchema),
  assets: AssetPlanSchema,
  diagnostics: Type.Array(DiagnosticSchema),
});

// ---------------------------------------------------------------------------
// Inferred types (schema is the single source)
// ---------------------------------------------------------------------------

export type PercentageGeometry = Static<typeof PercentageGeometrySchema>;
export type DiagnosticSeverity = Static<typeof DiagnosticSeveritySchema>;
export type DiagnosticCode = Static<typeof DiagnosticCodeSchema>;
export type Diagnostic = Static<typeof DiagnosticSchema>;
export type DurationSource = Static<typeof DurationSourceSchema>;
export type BaseSegment = Static<typeof BaseSegmentSchema>;
export type QuizCoverVisual = Static<typeof QuizCoverVisualSchema>;
export type QuizQuestionListOption = Static<typeof QuizQuestionListOptionSchema>;
export type QuizQuestionListQuestion = Static<typeof QuizQuestionListQuestionSchema>;
export type QuizQuestionListVisual = Static<typeof QuizQuestionListVisualSchema>;
export type PblCoverVisual = Static<typeof PblCoverVisualSchema>;
export type VisualSegment = Static<typeof VisualSegmentSchema>;
export type NarrationSegment = Static<typeof NarrationSegmentSchema>;
export type EffectSegment = Static<typeof EffectSegmentSchema>;
export type VideoSegment = Static<typeof VideoSegmentSchema>;
export type Marker = Static<typeof MarkerSchema>;
export type VideoTimelineScene = Static<typeof VideoTimelineSceneSchema>;
export type SubtitleCue = Static<typeof SubtitleCueSchema>;
export type AssetKind = Static<typeof AssetKindSchema>;
export type AssetPlanEntry = Static<typeof AssetPlanEntrySchema>;
export type AssetPlan = Static<typeof AssetPlanSchema>;
export type Canvas = Static<typeof CanvasSchema>;
export type TimelineConfig = Static<typeof TimelineConfigSchema>;
export type VideoTimeline = Static<typeof VideoTimelineSchema>;

/** The canvas constants the runtime renders at (16:9, 1000px base). */
export const CANVAS: Canvas = {
  viewBox: { width: 100, height: 100 },
  pixelBase: { width: 1000, height: 562.5 },
  aspectRatio: '16:9',
};

/** Thrown for structural failures the compiler cannot degrade past (e.g. no scenes). */
export class VideoTimelineCompileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VideoTimelineCompileError';
  }
}
