/**
 * What the server and its parser process exchange: files in a directory only
 * this user can read (see `./run.ts`).
 */
import type { MaterialExtractionReasonCode } from '@/lib/types/material-extraction-failure';

export type LocalParseJob =
  | {
      kind: 'pdf';
      /** Leave the images alone: the caller needs text only. */
      textOnly: boolean;
      /** Answer the images as the WebP files a material keeps, not as full-size PNG files. */
      derivedImages: boolean;
    }
  | { kind: 'pptx' }
  /** The slides in the course format, one text each, and their media. */
  | { kind: 'pptx-slides' }
  /** The PDF cut to its first pages, when it has more. */
  | { kind: 'pdf-first-pages'; maxPages: number };

export const LOCAL_PARSE_FILES = {
  job: 'job.json',
  input: 'input',
  /** The images as data URLs or the media, one after the other, then the texts; or the cut PDF. */
  output: 'output',
  /** Written last: a process that ended without it did not finish. */
  report: 'report.json',
  /** Exists when the process stopped itself over its memory limit. */
  overMemory: 'over-memory',
} as const;

export interface LocalParseImage {
  pageNumber: number;
  width: number;
  height: number;
  /** Its bytes in the output file. */
  bytes: number;
}

/** A picture, sound or video of a presentation. */
export interface LocalParseMedia {
  /** What the slides name it by. */
  ref: string;
  mimeType: string;
  /** Its bytes in the output file. */
  bytes: number;
}

export interface LocalParseText {
  /** The slide it is from; a PDF's text is one piece. */
  pageNumber?: number;
  /** Its bytes in the output file. */
  bytes: number;
}

export interface LocalParseResult {
  pageCount: number;
  images: LocalParseImage[];
  /** `pptx-slides` only. */
  media: LocalParseMedia[];
  /** Images left out over the count limit, or not readable. */
  imagesSkipped: number;
  texts: LocalParseText[];
  /** `pdf-first-pages`: the output file holds the cut PDF. */
  cut: boolean;
}

export interface LocalParseFailure {
  name: string;
  message: string;
  reasonCode?: MaterialExtractionReasonCode;
}

export type LocalParseReport =
  | { ok: true; result: LocalParseResult }
  | { ok: false; error: LocalParseFailure };

/**
 * The most output one file may produce. The callers put it into JSON, and a
 * JavaScript string holds at most about 512 MB.
 */
export const MAX_LOCAL_PARSE_OUTPUT_BYTES = 384 * 1024 * 1024;
/** The most text of that: the server handles a text in one piece. */
export const MAX_LOCAL_PARSE_TEXT_BYTES = 64 * 1024 * 1024;
