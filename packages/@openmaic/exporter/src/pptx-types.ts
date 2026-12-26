import type { PPTVideoElement } from '@openmaic/dsl';

export type PptxAssetKind = 'background' | 'image' | 'pattern' | 'video' | 'audio' | 'poster';

export interface PptxAssetRequest {
  ref: string | undefined;
  kind: PptxAssetKind;
  video?: PPTVideoElement;
}

export interface PptxExportOptions {
  viewportSize?: number;
  viewportRatio?: number;
  ratioPx2Inch?: number;
  ratioPx2Pt?: number;
  speakerNotes?: readonly (string | undefined)[];
  deck?: readonly PptxDeckEntry[];
  /** Supply the bytes for a non-data reference. The SDK never fetches it itself. */
  fetchAsset?: (ref: string) => Promise<Blob | null>;
  /** Map a document reference to the host's current asset reference or data URL. */
  resolveMedia?: (request: PptxAssetRequest) => Promise<string | undefined>;
  /** Optional browser-backed fallback when a video does not have its own poster. */
  captureVideoPoster?: (src: string, width: number, height: number) => Promise<string | undefined>;
  /**
   * Draw an SVG as PNG. PowerPoint files keep such a picture next to the SVG, for viewers that
   * cannot show SVG. Browsers draw it themselves; without this, Node writes a "broken image" one.
   */
  rasterizeSvg?: (svg: Uint8Array) => Promise<Uint8Array | undefined>;
  onWarning?: (message: string, error?: unknown) => void;
}

export interface ScenePlaceholder {
  /** Optional speaker notes for this placeholder slide. */
  notes?: string;
  sceneType: 'interactive' | 'quiz' | 'pbl';
  /** Localized scene-type label, e.g. "Interactive". */
  typeLabel: string;
  title: string;
  description: string;
  /** The scene in the online classroom: a button and a QR code of `url`. */
  online?: { url: string; label: string };
  /**
   * The scene's page in the Resource Pack. `target` is the URI-encoded
   * relative link; `path` is the readable pack path.
   */
  offline?: { label: string; hint: string; target: string; path: string };
  /** Plain line above `meta`, e.g. a PBL project's goal. */
  lead?: string;
  /** Bold summary line, e.g. the quiz question or PBL milestone count. */
  meta?: string;
  /**
   * Plain-text list items: quiz question stems (never answers) or PBL
   * milestone titles.
   */
  items?: string[];
}

/**
 * One PPTX slide in lesson order: either a slide scene (by index into the
 * `slides` / `slideScenes` arrays) or a placeholder for a non-slide scene.
 */
export type PptxDeckEntry =
  | { kind: 'slide'; slideIndex: number }
  | { kind: 'placeholder'; placeholder: ScenePlaceholder };
