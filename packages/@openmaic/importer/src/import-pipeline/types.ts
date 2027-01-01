import type { Slide, SlideTheme } from '@openmaic/dsl';
import type { ShapePoolItem } from '../openmaic/configs/shapes';

export interface ImportContext {
  ratio: number;
  /** Reserved for host-level fixed-viewport policy configuration. */
  fixedViewport: boolean;
  viewportWidth: number;
  theme: SlideTheme;
  shapeList: ShapePoolItem[];
  uploadBase64Image: (base64: string, filename: string, dir: string) => Promise<string>;
  uploadBlobMedia: (blob: Blob, filename: string, dir: string) => Promise<string>;
  /** Reserved for host-side video poster frame extraction. */
  extractVideoFirstFrame: (videoUrl: string) => Promise<string | null>;
  /**
   * Optional degrade-not-fail telemetry sink invoked when content survives
   * import only partially (e.g., formula fallback or unconvertible media).
   */
  onWarning?: (warning: ImportWarning) => void;
}

/** A single content-degradation event surfaced to the importing caller. */
export interface ImportWarning {
  /** Stable machine code, e.g. `media-unconvertible` | `formula-fallback-image` | `element-dropped`. */
  code: string;
  /** 0-based index of the slide the warning belongs to. */
  slideIndex: number;
  message: string;
}

export interface TransformResult {
  slides: Slide[];
  uploadTasks: Promise<unknown>[];
}
