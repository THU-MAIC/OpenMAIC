import type { ShapePoolItem } from '@/configs/shapes';
import type { LinePoolItem } from '@/configs/lines';
import type { Gradient, PPTElementOutline, PPTElementShadow } from '@openmaic/dsl';

/** Pending text element waiting for draw-to-insert placement on the slide canvas. */
export interface CreatingTextElement {
  type: 'text';
  vertical?: boolean;
}

/** Pending shape element waiting for draw-to-insert placement on the slide canvas. */
export interface CreatingShapeElement {
  type: 'shape';
  data: ShapePoolItem;
}

/** Pending line/connector element waiting for draw-to-insert placement on the slide canvas. */
export interface CreatingLineElement {
  type: 'line';
  data: LinePoolItem;
}

/** Discriminated union for interactive canvas element creation modes. */
export type CreatingElement = CreatingTextElement | CreatingShapeElement | CreatingLineElement;

/** Style keys copied by the text format painter. */
export type TextFormatPainterKeys =
  | 'bold'
  | 'em'
  | 'underline'
  | 'strikethrough'
  | 'color'
  | 'backcolor'
  | 'fontsize'
  | 'fontname'
  | 'align';

/** Active text formatting brush state. */
export interface TextFormatPainter {
  keep: boolean;
  bold?: boolean;
  em?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  color?: string;
  backcolor?: string;
  fontsize?: string;
  fontname?: string;
  align?: 'left' | 'right' | 'center';
}

/** Active shape formatting brush state. */
export interface ShapeFormatPainter {
  keep: boolean;
  fill?: string;
  gradient?: Gradient;
  outline?: PPTElementOutline;
  opacity?: number;
  shadow?: PPTElementShadow;
}
