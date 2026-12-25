/**
 * Animation descriptor model — a declarative, render-backend-agnostic
 * description of an effect animation: *what property, from what value to what
 * value, over how long, with what easing*. No implementation, no `motion`, no
 * DOM. The app's effect components and the video exporter both interpret these,
 * so the animation values live in exactly one place and cannot drift.
 *
 * Descriptors are versioned (`spotlight.v1`) and schema-validated: the schema
 * is authored here with TypeBox, the TS types are inferred from it (single source),
 * and every shipped descriptor is checked against it in tests. The exporter can
 * reuse {@link AnimationDescriptorSchema} to validate anything it interprets.
 *
 * Pure — depends only on TypeBox, no React / DOM / render backend.
 */
import { Type, type Static } from 'typebox';

/** A field of the target element's percentage geometry (0-100 space). */
export const GeometryRefSchema = Type.Enum(['x', 'y', 'w', 'h', 'centerX', 'centerY']);

/**
 * A value derived linearly from the target element's geometry:
 * `value = geometry[ref] * scale + offset`. Used for effect positions that
 * track the highlighted element (e.g. a spotlight cutout inset by a few units).
 */
export const GeometryValueSchema = Type.Object({
  ref: GeometryRefSchema,
  /** Multiplier on the geometry field. Default 1. */
  scale: Type.Optional(Type.Number()),
  /** Added after scaling. Default 0. */
  offset: Type.Optional(Type.Number()),
});

/**
 * A corner/edge fly-in start value: pick one of two off-screen positions based
 * on which half of the viewport the element center sits in. Models the laser's
 * `center > 50 ? 105 : -5` start rule.
 */
export const CornerValueSchema = Type.Object({
  /** Which center axis to test. */
  axis: Type.Enum(['centerX', 'centerY']),
  /** Comparison threshold (percent). */
  threshold: Type.Number(),
  /** Value used when the center is strictly above the threshold. */
  whenAbove: Type.Number(),
  /** Value used otherwise. */
  whenBelow: Type.Number(),
});

/**
 * An animatable endpoint: a literal number, a literal string (colors; may carry
 * a `{param}` placeholder), or a geometry-/corner-derived value.
 */
export const AnimatableValueSchema = Type.Union([
  Type.Number(),
  Type.String(),
  GeometryValueSchema,
  CornerValueSchema,
]);

/** Easing curve. Omit on a track to use the consumer's engine default. */
export const EasingSchema = Type.Union([
  Type.Object({
    type: Type.Literal('cubicBezier'),
    points: Type.Tuple([Type.Number(), Type.Number(), Type.Number(), Type.Number()]),
  }),
  Type.Object({ type: Type.Literal('named'), name: Type.String() }),
  Type.Object({
    type: Type.Literal('spring'),
    stiffness: Type.Number(),
    damping: Type.Number(),
    mass: Type.Optional(Type.Number()),
  }),
]);

/** Which phase of the effect lifecycle a track belongs to. Default 'enter'. */
export const TrackPhaseSchema = Type.Enum(['enter', 'exit']);

/** A single animated property from `from` to `to` over `durationMs`. */
export const TrackSchema = Type.Object({
  /** The property name (e.g. 'x', 'width', 'opacity', 'scale', 'left', 'top'). */
  property: Type.String(),
  from: AnimatableValueSchema,
  to: AnimatableValueSchema,
  /** Omitted when the source specifies no explicit duration — use the consumer's engine default. */
  durationMs: Type.Optional(Type.Number()),
  delayMs: Type.Optional(Type.Number()),
  /** Omitted when the source specifies no explicit easing. */
  easing: Type.Optional(EasingSchema),
  phase: Type.Optional(TrackPhaseSchema),
  /** Number of repeats, or 'infinite'. Omit for no repeat. */
  repeat: Type.Optional(Type.Union([Type.Number(), Type.Literal('infinite')])),
  repeatDelayMs: Type.Optional(Type.Number()),
});

/** Non-animated static value on a layer; strings may carry `{param}` placeholders. */
const StaticPropsSchema = Type.Record(Type.String(), Type.Union([Type.Number(), Type.String()]));

/** Whether a layer is painted directly, or only defines geometry used as a mask. */
export const LayerRoleSchema = Type.Enum(['content', 'mask']);

/**
 * How a content layer is clipped by a `mask`-role layer:
 * - `subtract` — the mask region is removed (made transparent). Models an SVG
 *   `<mask>` of a white full-cover minus a black shape (the spotlight: the dim
 *   rect shows everywhere *except* the cutout).
 * - `intersect` — only the mask region is kept.
 */
export const MaskModeSchema = Type.Enum(['subtract', 'intersect']);

/** A content layer's clip relationship to a `mask`-role layer in the same descriptor. */
export const MaskRefSchema = Type.Object({
  /** `id` of the sibling layer (role `mask`) whose animated geometry clips this one. */
  layerId: Type.String(),
  mode: MaskModeSchema,
});

/** Which of a parent layer's animated properties a child inherits. */
export const InheritablePropSchema = Type.Enum(['left', 'top', 'x', 'y', 'opacity', 'scale']);

/**
 * A layer's inheritance from a parent layer in the same descriptor. In the
 * source, the effect nests some layers inside an animated wrapper so they ride
 * its motion (the laser ring/core sit inside the animated dot; the spotlight
 * border sits inside the fading SVG wrapper). A flat layer list can't express
 * that, so a child names its `parentId` and the `props` it rides — a literal
 * consumer composes the parent's animation for those props with the child's own
 * (e.g. the ring inherits the dot's left/top/opacity and adds its own scale
 * pulse). `props` defaults to all of the parent's animated properties.
 */
export const InheritRefSchema = Type.Object({
  /** `id` of the parent layer whose animation this layer rides. */
  parentId: Type.String(),
  /** Properties inherited from the parent. Omit to inherit all of them. */
  props: Type.Optional(Type.Array(InheritablePropSchema)),
});

/**
 * A visual layer of the effect (e.g. the spotlight cutout, its border, the
 * laser ring). Groups animated `tracks` with non-animated `staticProps`.
 *
 * A layer with `role: 'mask'` is not painted on its own — its animated geometry
 * is referenced by another layer's `maskedBy` to clip it. This lets a non-React
 * consumer reconstruct compositing relationships (e.g. the spotlight dim rect
 * with the cutout punched out) that independent layers alone cannot express.
 *
 * A layer with `inheritsFrom` rides a parent layer's animation for the named
 * properties (the source nests it inside that animated wrapper), on top of its
 * own `tracks`.
 */
export const LayerSchema = Type.Object({
  id: Type.String(),
  /** Default `content` (painted). `mask` layers only supply geometry for a `maskedBy` ref. */
  role: Type.Optional(LayerRoleSchema),
  /** This (content) layer is clipped by the referenced `mask`-role layer. */
  maskedBy: Type.Optional(MaskRefSchema),
  /** This layer rides a parent layer's animation (it is nested inside it in the source). */
  inheritsFrom: Type.Optional(InheritRefSchema),
  tracks: Type.Array(TrackSchema),
  staticProps: Type.Optional(StaticPropsSchema),
});

/** A versioned, declarative animation for one effect. */
export const AnimationDescriptorSchema = Type.Object({
  /** Stable id including version, e.g. 'spotlight.v1'. */
  id: Type.String(),
  /** Numeric version, bumped on any behavioral change. */
  version: Type.Number(),
  effect: Type.Enum(['spotlight', 'laser']),
  /** Default parameter values; consumers may override (e.g. dimness, color). */
  params: Type.Optional(StaticPropsSchema),
  /** Stacking order the effect renders at. */
  zIndex: Type.Number(),
  layers: Type.Array(LayerSchema),
});

// Types are inferred from the schemas so the schema stays the single source.
export type GeometryRef = Static<typeof GeometryRefSchema>;
export type GeometryValue = Static<typeof GeometryValueSchema>;
export type CornerValue = Static<typeof CornerValueSchema>;
export type AnimatableValue = Static<typeof AnimatableValueSchema>;
export type Easing = Static<typeof EasingSchema>;
export type TrackPhase = Static<typeof TrackPhaseSchema>;
export type Track = Static<typeof TrackSchema>;
export type LayerRole = Static<typeof LayerRoleSchema>;
export type MaskMode = Static<typeof MaskModeSchema>;
export type MaskRef = Static<typeof MaskRefSchema>;
export type InheritableProp = Static<typeof InheritablePropSchema>;
export type InheritRef = Static<typeof InheritRefSchema>;
export type Layer = Static<typeof LayerSchema>;
export type AnimationDescriptor = Static<typeof AnimationDescriptorSchema>;
